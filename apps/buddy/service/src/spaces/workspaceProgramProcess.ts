import type { Readable } from 'node:stream'
import type { WorkspaceProgramOperation } from '../../../shared/spaces/workspaceProgram'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import process from 'node:process'
import { resolveLocalProgram } from '../../../platform/process/localProgram'
import { ServiceChildProcess } from '../../../platform/service/ServiceChildProcess'
import { isWindows } from '../../../shared/platform/identifiers'
import { WORKSPACE_PROGRAM_MAX_BYTES as maxOutput } from '../../../shared/spaces/workspaceProgram'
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

export async function resolveWorkspaceProgram(location: { cwd: string, requestedRoot: string, signal: AbortSignal }, operation: Run, executable?: string): Promise<Launch | undefined> {
  const { cwd, requestedRoot, signal } = location
  const { program, args, stdin, env } = operation
  if (Object.keys(env ?? {}).some(key => key.toUpperCase() === 'PATH'))
    throw new BuddyServiceError('VALIDATION_FAILED')
  const resolved = await resolveLocalProgram(program, { executable, excludedRoots: [cwd, requestedRoot], includePath: true, signal })
  if (resolved === 'invalid')
    throw new BuddyServiceError('VALIDATION_FAILED')
  if (!resolved)
    return
  const source = Object.fromEntries(inherited.map(key => [key, process.env[key]]))
  return { file: resolved.file, cwd, args, stdin, env: { ...source, ...env, PATH: resolved.searchPath } }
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
