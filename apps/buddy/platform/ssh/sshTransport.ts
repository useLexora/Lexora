import type { ChildProcess } from 'node:child_process'
import type { SshWorkspace } from '../../shared/spaces/linuxWorkspace.ts'
import type { SshLogin } from './sshPassword.ts'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import process from 'node:process'
import { promisify } from 'node:util'
import { openSshAliasSchema, sshWorkspaceSchema } from '../../shared/spaces/linuxWorkspace.ts'
import { manualAliasSchema, manualSshSchema } from '../../shared/spaces/sshPassword.ts'
import { bindSshLogin, createAskpass, sshBinary, sshLogin } from './sshPassword.ts'

const execute = promisify(execFile)

const identify = `set -eu
[ "$(uname -s)" = Linux ] || exit 9
case "$(uname -m)" in x86_64|aarch64) ;; *) exit 9 ;; esac
[ -s /etc/machine-id ] || exit 9
machine=$(sha256sum /etc/machine-id) || exit 9
identity=$({
  printf '%s\\n' "$machine"
  for key in /etc/ssh/ssh_host_*_key.pub; do
    if [ -r "$key" ]; then cut -d ' ' -f 1,2 "$key"; fi
  done
} | sha256sum)
identity=\${identity%% *}
`

const verify = `${identify}
[ "$identity" = "$1" ] && [ "$(id -u)" = "$2" ] && [ "$(id -un)" = "$3" ] && [ "$HOME" = "$4" ] || exit 7
shift 4
`

function quote(value: string) {
  if (value.includes('\0'))
    throw new Error('SSH_ARGUMENT_INVALID')
  return `'${value.replaceAll('\'', '\'\\\'\'')}'`
}

let socketDirectory: string | undefined

function controlOptions(alias: string, service: boolean) {
  if (process.platform === 'win32')
    return ['-oControlMaster=no', '-oControlPath=none']
  if (!socketDirectory) {
    const directory = mkdtempSync('/tmp/lexora-ssh-')
    process.once('exit', () => rmSync(directory, { recursive: true, force: true }))
    socketDirectory = directory
  }
  const key = createHash('sha256').update(alias).digest('hex').slice(0, 12)
  return [`-oControlMaster=${service ? 'auto' : 'no'}`, '-oControlPersist=no', `-oControlPath=${socketDirectory}/${key}-%C`]
}

function ssh(alias: string, script: string, args: string[], service = false, login?: SshLogin) {
  const { SystemRoot, SystemDrive, USERPROFILE, LOCALAPPDATA, TEMP, TMP, HOME, PATH, SSH_AUTH_SOCK } = process.env
  const command = ['exec /bin/sh -c', quote(script), 'lexora-workspace-runtime', ...args.map(quote)].join(' ')
  const host = login && manualSshSchema.parse(login.host)
  const destination = host ? host.hostname : openSshAliasSchema.parse(alias)
  if (login)
    manualAliasSchema.parse(alias)
  const askpass = login && createAskpass(login)
  return {
    binary: sshBinary('ssh'),
    askpass,
    args: [
      '-T',
      '-oLogLevel=ERROR',
      ...askpass && host && login
        ? [
            '-F',
            'none',
            '-p',
            String(host.port),
            '-l',
            host.user,
            '-oBatchMode=no',
            '-oPreferredAuthentications=password',
            '-oPasswordAuthentication=yes',
            '-oNumberOfPasswordPrompts=1',
            '-oPubkeyAuthentication=no',
            '-oKbdInteractiveAuthentication=no',
            '-oControlMaster=no',
            '-oControlPath=none',
            '-oHostKeyAlias=lexora-pinned',
            `-oHostKeyAlgorithms=${login.key.type === 'ssh-rsa' ? 'rsa-sha2-512,rsa-sha2-256' : login.key.type}`,
            `-oUserKnownHostsFile="${askpass.knownHosts}"`,
            '-oGlobalKnownHostsFile=none',
            '-oVerifyHostKeyDNS=no',
            '-oCheckHostIP=no',
          ]
        : ['-oBatchMode=yes', ...controlOptions(alias, service)],
      '-oStrictHostKeyChecking=yes',
      '-oUpdateHostKeys=no',
      '-oConnectTimeout=12',
      '-oServerAliveInterval=15',
      '-oServerAliveCountMax=2',
      '-oClearAllForwardings=yes',
      '-oForwardAgent=no',
      '-oForwardX11=no',
      '-oPermitLocalCommand=no',
      '-oRemoteCommand=none',
      '--',
      destination,
      command,
    ],
    env: { SystemRoot, SystemDrive, USERPROFILE, LOCALAPPDATA, TEMP, TMP, HOME, PATH, ...askpass ? askpass.env : { SSH_AUTH_SOCK, SSH_ASKPASS_REQUIRE: 'never' } },
  }
}

export function sshCommand(workspace: SshWorkspace, bootstrap: string, args: string[]) {
  const { alias, identity, uid, user, home } = sshWorkspaceSchema.parse(workspace)
  return ssh(alias, verify + bootstrap, [identity, String(uid), user, home, ...args], args[0] === 'files', sshLogin(workspace))
}

export function launchTransport<T extends ChildProcess | { child: ChildProcess }>(call: { binary: string, askpass?: ReturnType<typeof createAskpass> }, start: () => T): T {
  try {
    const result = start()
    call.askpass?.attach('child' in result ? result.child : result)
    return result
  }
  catch (error) {
    call.askpass?.close()
    throw error
  }
}

export function checkSshLoginFailure(askpass: ReturnType<typeof createAskpass> | undefined, error: { code?: unknown, stderr?: string }) {
  if (!askpass)
    return
  if (askpass.unavailable())
    throw new Error('SSH_VAULT_UNAVAILABLE')
  if (error.code !== 255)
    return
  if (/host key verification failed|remote host identification has changed|no matching host key/i.test(error.stderr ?? ''))
    throw new Error('SSH_HOST_KEY_CHANGED')
  if (/permission denied/i.test(error.stderr ?? ''))
    throw new Error('SSH_AUTHENTICATION_FAILED')
}

export async function probeSshWorkspace(alias: string, signal?: AbortSignal, login?: SshLogin): Promise<SshWorkspace> {
  const probe = ssh(alias, `${identify}printf '%s\\0' "$identity" "$(id -u)" "$(id -un)" "$HOME"`, [], false, login)
  const { stdout } = await launchTransport(probe, () => execute(probe.binary, probe.args, { env: probe.env, signal, windowsHide: true, timeout: 25_000, maxBuffer: 8192 })).catch((error: NodeJS.ErrnoException & { stderr?: string }) => {
    signal?.throwIfAborted()
    checkSshLoginFailure(probe.askpass, error)
    throw new Error(Number(error.code) === 9 ? 'SSH_TARGET_UNSUPPORTED' : 'SSH_CONNECTION_FAILED')
  })
  if (probe.askpass && !probe.askpass.delivered())
    throw new Error('SSH_AUTHENTICATION_FAILED')
  const [identity, uid, user, home, end, ...extra] = stdout.split('\0')
  if (end !== '' || extra.length || !uid || !/^\d+$/.test(uid))
    throw new Error('SSH_IDENTITY_INVALID')
  const workspace = sshWorkspaceSchema.parse({ alias, uid: Number(uid), user, home, identity, ...login && { name: login.host.name } })
  if (login)
    bindSshLogin(workspace, login)
  return workspace
}
