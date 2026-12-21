import type { ChildProcess } from 'node:child_process'
import type { Socket } from 'node:net'
import type { SshWorkspace } from '../../shared/spaces/linuxWorkspace.ts'
import type { ManualSshHost, SshHostKey } from '../../shared/spaces/sshPassword.ts'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, statSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { isAbsolute, join, win32 } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { manualSshSchema, sshKeySchema, sshPasswordSchema } from '../../shared/spaces/sshPassword.ts'
import { windowsProgramDataEnvironment } from '../process/windowsHostShellDirectories.ts'

export interface SshLogin {
  host: ManualSshHost
  key: SshHostKey
  helper: string
  read: () => Promise<string>
}

const logins = new WeakMap<SshWorkspace, SshLogin>()
export function bindSshLogin(workspace: SshWorkspace, login: SshLogin) {
  if (workspace.user !== login.host.user)
    throw new Error('SSH_IDENTITY_CHANGED')
  logins.set(workspace, login)
}

export function sshLogin(workspace: SshWorkspace) {
  return logins.get(workspace)
}

export function sshBinary(tool: 'ssh' | 'ssh-keyscan') {
  if (process.platform !== 'win32')
    return `/usr/bin/${tool}`
  const { ProgramFiles, SystemRoot } = process.env
  // The inbox Windows 9.5 key scanner can fail negotiation even when ssh.exe works.
  if (tool === 'ssh-keyscan' && ProgramFiles && /^[a-z]:[\\/]/i.test(ProgramFiles)) {
    const scanner = win32.join(ProgramFiles, 'OpenSSH', 'ssh-keyscan.exe')
    if (statSync(scanner, { throwIfNoEntry: false })?.isFile())
      return scanner
  }
  return win32.join(SystemRoot!, 'System32', 'OpenSSH', `${tool}.exe`)
}

export function openSshEnvironment() {
  const { SystemRoot, SystemDrive, TEMP, TMP } = process.env
  return { SystemRoot, SystemDrive, TEMP, TMP, ...windowsProgramDataEnvironment() }
}

export function sshFingerprint(key: SshHostKey) {
  return `SHA256:${createHash('sha256').update(Buffer.from(key.data, 'base64')).digest('base64').replace(/=+$/, '')}`
}

export async function scanHostKey(input: ManualSshHost, signal: AbortSignal) {
  const { hostname, port } = manualSshSchema.parse(input)
  const { stdout } = await promisify(execFile)(sshBinary('ssh-keyscan'), ['-T', '7', '-t', 'ed25519,ecdsa,rsa', '-p', String(port), hostname], {
    signal,
    windowsHide: true,
    timeout: 15000,
    maxBuffer: 65536,
    env: openSshEnvironment(),
  }).catch(() => { throw new Error('SSH_HOST_KEY_UNAVAILABLE') })
  const keys = stdout.split(/\r?\n/).flatMap((line) => {
    const [, type, data] = line.trim().split(/\s+/)
    const key = sshKeySchema.safeParse({ type, data })
    return key.success ? [key.data] : []
  })
  const key = keys.find(key => key.type === 'ssh-ed25519') ?? keys.find(key => key.type.startsWith('ecdsa-')) ?? keys[0]
  if (!key)
    throw new Error('SSH_HOST_KEY_UNAVAILABLE')
  return key
}

export function createAskpass(login: SshLogin) {
  if (!isAbsolute(login.helper))
    throw new Error('SSH_CONNECTION_FAILED')
  const windows = process.platform === 'win32'
  const directory = mkdtempSync(join(windows ? tmpdir() : '/tmp', 'lexora-ssh-'))
  const knownHosts = join(directory, 'known_hosts').replaceAll('\\', '/')
  const endpoint = windows ? `\\\\.\\pipe\\lexora-ssh-${randomUUID()}` : join(directory, 'askpass')
  const token = randomBytes(32).toString('hex')
  const sockets = new Set<Socket>()
  const server = createServer()
  let child: ChildProcess | undefined
  let closed = false
  let claimed = false
  let delivered = false
  let unavailable = false
  const expiration = setTimeout(close, 25000).unref()
  function close() {
    if (closed)
      return
    closed = true
    clearTimeout(expiration)
    server.close()
    for (const socket of sockets)
      socket.destroy()
    void rm(directory, { recursive: true, force: true, maxRetries: 2 }).catch(() => {
      process.emitWarning('SSH_TEMP_CLEANUP_FAILED')
    })
  }
  try {
    if (/["%\r\n]|\$\{/.test(knownHosts))
      throw new Error('SSH_CONNECTION_FAILED')
    const key = sshKeySchema.parse(login.key)
    writeFileSync(knownHosts, `lexora-pinned ${key.type} ${key.data}\n`, { flag: 'wx', mode: 0o600 })
    server.on('error', close)
    server.on('connection', (socket) => {
      if (closed || claimed || !child?.pid || sockets.size >= 4) {
        socket.destroy()
        return
      }
      sockets.add(socket)
      socket.on('error', () => socket.destroy())
      socket.on('close', () => sockets.delete(socket))
      socket.setTimeout(12000, () => socket.destroy())
      const expected = `${token}:${windows ? 0 : child.pid}\n`
      let received = ''
      socket.on('data', (chunk: Buffer) => {
        received += chunk.toString('utf8')
        if (claimed || !expected.startsWith(received))
          return socket.destroy()
        if (received !== expected)
          return
        claimed = true
        socket.pause()
        void login.read().then((secret) => {
          if (closed || socket.destroyed || child?.exitCode !== null || child.killed || !sshPasswordSchema.safeParse(secret).success)
            return socket.destroy()
          delivered = true
          socket.end(secret, 'utf8')
        }).catch((error: unknown) => {
          unavailable = error instanceof Error && error.message === 'SSH_VAULT_UNAVAILABLE'
          socket.destroy()
        })
      })
    })
    server.listen(endpoint).unref()
  }
  catch (error) {
    close()
    throw error
  }
  return {
    knownHosts,
    env: { SSH_ASKPASS: login.helper, SSH_ASKPASS_REQUIRE: 'force', LEXORA_SSH_ASKPASS_PIPE: endpoint, LEXORA_SSH_ASKPASS_TOKEN: token },
    attach(process: ChildProcess) {
      child = process
      child.once('error', close)
      child.once('exit', close)
    },
    close,
    delivered: () => delivered,
    unavailable: () => unavailable,
  }
}
