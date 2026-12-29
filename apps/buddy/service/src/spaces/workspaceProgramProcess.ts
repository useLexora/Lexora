import type { Readable } from 'node:stream'
import type { WorkspaceProgramOperation } from '../../../shared/spaces/workspaceProgram'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { basename, delimiter, isAbsolute, join } from 'node:path'
import process from 'node:process'
import { containsCanonicalPath, filePaths } from '../../../platform/filesystem/filePaths'
import { ServiceChildProcess } from '../../../platform/service/ServiceChildProcess'
import { isWindows } from '../../../shared/platform/identifiers'
import { WORKSPACE_PROGRAM_MAX_BYTES as maxOutput, workspaceProgramNameSchema } from '../../../shared/spaces/workspaceProgram'
import { BuddyServiceError } from '../rpc/runtimeRequest'
import windowsLauncher from './workspaceProgramLauncher.mjs?raw'

type Run = Extract<WorkspaceProgramOperation, { kind: 'run' }>
interface Launch {
  file: string
  cwd: string
  args: string[]
  stdin?: string
  env: NodeJS.ProcessEnv
}

const windows = isWindows(process.platform)
const inherited = ['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_CONFIG_HOME', 'SystemRoot', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP']

async function programDirectories(allowed: (path: string) => boolean, signal: AbortSignal) {
  const directories = new Set<string>()
  for (const path of (process.env.PATH ?? '').split(delimiter)) {
    signal.throwIfAborted()
    if (!allowed(path))
      continue
    const directory = await realpath(path).catch(() => undefined)
    if (directory && !directory.includes(delimiter) && allowed(directory))
      directories.add(directory)
  }
  return [...directories]
}

export async function resolveWorkspaceProgram(location: { cwd: string, requestedRoot: string, signal: AbortSignal }, operation: Run, executable?: string): Promise<Launch | undefined> {
  const { cwd, requestedRoot, signal } = location
  const { program, args, stdin, env } = operation
  const roots = [...new Set([cwd, requestedRoot].map(filePaths.sensitiveKey))]
  const allowed = (path: string) => (windows ? /^[a-z]:[\\/]/i.test(path) : isAbsolute(path))
    && !roots.some(root => containsCanonicalPath(root, filePaths.sensitiveKey(path)))
  if (!workspaceProgramNameSchema.safeParse(program).success || Object.keys(env ?? {}).some(key => key.toUpperCase() === 'PATH'))
    throw new BuddyServiceError('VALIDATION_FAILED')
  const name = windows ? `${program}.exe` : program
  if (executable !== undefined && (!allowed(executable) || filePaths.sensitiveKey(basename(executable)) !== name || executable.includes('\0')))
    throw new BuddyServiceError('VALIDATION_FAILED')

  const directories = await programDirectories(allowed, signal)
  for (const candidate of executable ? [executable] : directories.map(directory => join(directory, name))) {
    signal.throwIfAborted()
    const file = await realpath(candidate).catch(() => undefined)
    if (!file || !allowed(file))
      continue
    if (!(await stat(file).catch(() => undefined))?.isFile() || !await access(file, constants.X_OK).then(() => true, () => false))
      continue
    const source = Object.fromEntries(inherited.map(key => [key, process.env[key]]))
    return { file, cwd, args, stdin, env: { ...source, ...env, PATH: directories.join(delimiter) || undefined } }
  }
}

function capture(stream: Readable) {
  const chunks: Buffer[] = []
  let size = 0
  let failed = false
  stream.once('error', () => {
    failed = true
  })
  stream.on('data', (bytes: Buffer) => {
    if (size < maxOutput)
      chunks.push(bytes.subarray(0, maxOutput - size))
    size += bytes.length
  })
  return () => {
    if (failed)
      throw new BuddyServiceError('RUNTIME_UNAVAILABLE')
    const bytes = Buffer.concat(chunks)
    const truncated = size > maxOutput
    try {
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes, { stream: truncated })
      return { text, binary: false, truncated }
    }
    catch {
      return { text: bytes.toString('utf8'), binary: true, truncated }
    }
  }
}

function output(stdout: Readable, stderr: Readable) {
  const readOut = capture(stdout)
  const readErr = capture(stderr)
  return (code: number) => {
    const out = readOut()
    const err = readErr()
    return { code, stdout: out.text, stderr: err.text, binary: out.binary || err.binary, truncated: out.truncated || err.truncated }
  }
}

async function runPosix({ file, args, cwd, env, stdin }: Launch, signal: AbortSignal) {
  const child = spawn(file, args, { cwd, env, detached: true, stdio: 'pipe' })
  const result = output(child.stdout, child.stderr)
  let stopped = false
  let failure: unknown
  const stop = () => {
    if (stopped || !child.pid)
      return
    stopped = true
    try {
      process.kill(-child.pid, 'SIGKILL')
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        failure = error
        child.kill('SIGKILL')
      }
    }
  }
  const cancel = () => {
    stop()
    child.stdout.destroy()
    child.stderr.destroy()
  }
  const closed = new Promise<number>((resolve) => {
    child.once('error', (error) => {
      failure = error
    })
    child.once('exit', stop)
    child.once('close', code => resolve(code ?? -1))
  })
  signal.addEventListener('abort', cancel, { once: true })
  try {
    child.stdin.on('error', () => {})
    child.stdin.end(stdin)
    const code = await closed
    if (failure)
      throw failure
    return result(code)
  }
  finally {
    signal.removeEventListener('abort', cancel)
    stop()
  }
}

async function runWindows(launch: Launch, signal: AbortSignal) {
  const supervisor = new ServiceChildProcess({
    executable: process.execPath,
    args: ['--input-type=module', '-e', windowsLauncher],
    env: { SystemRoot: process.env.SystemRoot, ELECTRON_RUN_AS_NODE: '1' },
    processControl: process.env.LEXORA_BUDDY_PROCESS_CONTROL,
    runtimeGuard: process.env.LEXORA_BUDDY_RUNTIME_GUARD,
  })
  const { child } = supervisor
  const result = output(child.stdout!, child.stderr!)
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  const cancel = () => child.kill('SIGKILL')
  signal.addEventListener('abort', cancel, { once: true })
  try {
    await supervisor.ready(launch)
    const { code } = await supervisor.exited
    await supervisor.stopAndVerify()
    await closed
    return result(code === null || code === 0xFFFFFFFF ? -1 : code)
  }
  finally {
    signal.removeEventListener('abort', cancel)
    if (child.exitCode === null && child.signalCode === null)
      cancel()
  }
}

export async function runWorkspaceProgram(launch: Launch, signal: AbortSignal) {
  signal.throwIfAborted()
  try {
    const result = await (windows ? runWindows : runPosix)(launch, signal)
    signal.throwIfAborted()
    return result
  }
  catch (error) {
    signal.throwIfAborted()
    if (!windows && (error as NodeJS.ErrnoException).code === 'ENOENT')
      return { code: -1, stdout: '', stderr: '', binary: false, truncated: false }
    throw new BuddyServiceError('RUNTIME_UNAVAILABLE')
  }
}
