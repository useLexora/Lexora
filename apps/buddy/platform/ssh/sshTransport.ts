import type { SshWorkspace } from '../../shared/spaces/linuxWorkspace.ts'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { win32 } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { sshAliasSchema, sshWorkspaceSchema } from '../../shared/spaces/linuxWorkspace.ts'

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

function ssh(alias: string, script: string, args: string[], service = false) {
  const { SystemRoot, SystemDrive, USERPROFILE, LOCALAPPDATA, TEMP, TMP, HOME, PATH, SSH_AUTH_SOCK } = process.env
  const binary = process.platform === 'win32' ? win32.join(SystemRoot!, 'System32', 'OpenSSH', 'ssh.exe') : '/usr/bin/ssh'
  const command = ['exec /bin/sh -c', quote(script), 'lexora-workspace-runtime', ...args.map(quote)].join(' ')
  return {
    binary,
    args: [
      '-T',
      '-oLogLevel=ERROR',
      '-oBatchMode=yes',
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
      ...controlOptions(alias, service),
      '--',
      sshAliasSchema.parse(alias),
      command,
    ],
    env: { SystemRoot, SystemDrive, USERPROFILE, LOCALAPPDATA, TEMP, TMP, HOME, PATH, SSH_AUTH_SOCK, SSH_ASKPASS_REQUIRE: 'never' },
  }
}

export function sshCommand(workspace: SshWorkspace, bootstrap: string, args: string[]) {
  const { alias, identity, uid, user, home } = sshWorkspaceSchema.parse(workspace)
  return ssh(alias, verify + bootstrap, [identity, String(uid), user, home, ...args], args[0] === 'files')
}

export async function probeSshWorkspace(alias: string, signal?: AbortSignal): Promise<SshWorkspace> {
  const probe = ssh(alias, `${identify}printf '%s\\0' "$identity" "$(id -u)" "$(id -un)" "$HOME"`, [])
  const { stdout } = await execute(probe.binary, probe.args, { env: probe.env, signal, windowsHide: true, timeout: 25_000, maxBuffer: 8192 }).catch((error: NodeJS.ErrnoException) => {
    signal?.throwIfAborted()
    throw new Error(Number(error.code) === 9 ? 'SSH_TARGET_UNSUPPORTED' : 'SSH_CONNECTION_FAILED')
  })
  const [identity, uid, user, home, end, ...extra] = stdout.split('\0')
  if (end !== '' || extra.length || !uid || !/^\d+$/.test(uid))
    throw new Error('SSH_IDENTITY_INVALID')
  return sshWorkspaceSchema.parse({ alias, uid: Number(uid), user, home, identity })
}
