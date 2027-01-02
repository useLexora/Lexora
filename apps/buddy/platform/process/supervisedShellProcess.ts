import type { Buffer } from 'node:buffer'
import type { LinuxShellTarget } from '../linuxWorkspace/workspaceRuntime'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import process from 'node:process'
import { createInterface } from 'node:readline'
import { z } from 'zod'
import { spawnLinuxShellSupervisor } from '../linuxWorkspace/workspaceRuntime'
import { supervisedProcessIdentitySchema } from './ownedProcessRecovery'

export interface OwnedProcessSettlement {
  processId: string
  settlement: 'pending' | 'released' | 'unknown'
  executionId?: string
  dispatchId?: string
  launchState?: 'prepared' | 'authorized' | 'settled'
}

export interface OwnedProcessSupervision {
  executionId?: string
  dispatchId?: string
  receiptDirectory?: string
  onSettlement: (settlement: OwnedProcessSettlement) => void | Promise<void>
}

const diagnosticSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready'), protocol: z.literal(2), identity: supervisedProcessIdentitySchema }).strict(),
  z.object({ type: z.literal('children_reaped'), protocol: z.literal(1) }).strict(),
  z.object({ type: z.literal('released'), protocol: z.literal(1) }).strict(),
  z.object({ type: z.literal('failed'), code: z.literal('SHELL_SUPERVISION_FAILED'), nativeCode: z.number().nullable() }).strict(),
])

function sshBootstrapDiagnostic(line: string) {
  if (line === 'WSL_WORKSPACE_DIRECTORY_UNAVAILABLE' || line === 'SSH_WORKSPACE_DIRECTORY_UNAVAILABLE')
    return 'SSH_WORKSPACE_DIRECTORY_UNAVAILABLE'
  if (line === 'WSL_WORKSPACE_USER_CHANGED')
    return 'SSH_IDENTITY_CHANGED'
  return 'SSH_RUNTIME_EXECUTION'
}

function parseDiagnostic(line: string) {
  try {
    return diagnosticSchema.parse(JSON.parse(line))
  }
  catch {
    return null
  }
}

export async function runSupervisedShellProcess(input: {
  shell: string
  args: readonly string[]
  command: string
  commandTransport?: 'argv' | 'stdin'
  cwd: string
  environment: NodeJS.ProcessEnv
}, options: OwnedProcessSupervision & {
  signal?: AbortSignal
  timeout?: number
  onDispatched?: () => void
  onData: (data: Buffer) => void
  onProcess?: (state: { phase: 'exited' | 'closed', pid?: number, exitCode: number | null }) => void
  linux?: LinuxShellTarget
  executable?: string
}): Promise<{ exitCode: number | null, childrenReaped?: boolean }> {
  options.signal?.throwIfAborted()
  const executable = options.executable ?? process.env.LEXORA_BUDDY_PROCESS_CONTROL
  const { linux } = options
  if ('linux' in options ? !linux?.workspace : !executable)
    throw new Error('SHELL_SUPERVISION_UNAVAILABLE')
  if (options.timeout !== undefined && (!Number.isFinite(options.timeout) || options.timeout <= 0 || options.timeout * 1000 > 2_147_483_647))
    throw new Error('Invalid shell timeout')
  const executionId = z.uuid().parse(options.executionId ?? randomUUID())
  const dispatchId = z.uuid().parse(options.dispatchId ?? randomUUID())
  const workspace = linux?.workspace
  const ssh = workspace && 'alias' in workspace
  const owner = ssh
    ? { kind: 'ssh-shell', platform: 'linux', identity: workspace.identity, alias: workspace.alias, uid: workspace.uid }
    : workspace
      ? { kind: 'wsl-shell', platform: 'linux', distributionId: workspace.distributionId, uid: workspace.uid }
      : { kind: 'native-shell', platform: process.platform }
  const dispatchProcessId = JSON.stringify({ ...owner, kind: `${owner.kind}-dispatch`, version: 3, executionId, dispatchId })
  const settle = (processId: string, settlement: OwnedProcessSettlement['settlement'], launchState: OwnedProcessSettlement['launchState']) =>
    options.onSettlement({ processId, settlement, executionId, dispatchId, launchState })
  await settle(dispatchProcessId, 'pending', 'prepared')
  options.signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const launch = JSON.stringify({ executionId, dispatchId, receiptDirectory: linux ? undefined : options.receiptDirectory })
    const child = linux
      ? spawnLinuxShellSupervisor(linux, input.cwd, launch)
      : spawn(executable!, ['--supervise-shell', launch], { cwd: input.cwd, stdio: 'pipe', windowsHide: true })
    let commandDispatched = false
    let processId: string | undefined
    let released = false
    let childrenReaped = false
    let failed = false
    let timedOut = false
    let closed = false
    let cancelled = false
    let launchError: Error | undefined
    let sshDiagnostic: ReturnType<typeof sshBootstrapDiagnostic> | undefined
    let forceKill: ReturnType<typeof setTimeout> | undefined
    let timeout: ReturnType<typeof setTimeout> | undefined
    let exited = false
    let protocol = Promise.resolve()
    const cannotDispatch = () => closed || exited || cancelled || options.signal?.aborted || timedOut || launchError !== undefined
      || child.stdin.destroyed || child.stdin.writableEnded || child.stderr.readableEnded
    const closeUnknownOutput = () => {
      // A cancelled command may leave stdout open after the supervisor exits.
      if (exited && child.stderr.readableEnded && (cancelled || !released))
        child.stdout.destroy()
    }
    const cancel = () => {
      cancelled = true
      closeUnknownOutput()
      child.stdin.end()
      if (!closed) {
        forceKill ??= setTimeout(() => child.kill(), 10_000)
        forceKill.unref()
      }
    }
    const lines = createInterface({ input: child.stderr })
    lines.on('line', (line) => {
      protocol = protocol.then(async () => {
        if (failed)
          return
        const preamble = linux && !processId && !line.startsWith('{')
        const diagnostic = preamble ? null : parseDiagnostic(line)
        if (!diagnostic) {
          if (ssh && !processId) {
            sshDiagnostic = sshBootstrapDiagnostic(line)
            failed = true
            return cancel()
          }
          if (preamble) {
            if (line.startsWith('wsl:'))
              return
            throw new Error(/^WSL_[A-Z_]+$/.test(line) ? line : 'WSL_RUNTIME_EXECUTION')
          }
          throw new Error('SHELL_SUPERVISION_FAILED')
        }
        if (diagnostic.type === 'ready') {
          const { identity } = diagnostic
          if (processId || !('executionId' in identity) || identity.executionId !== executionId || identity.dispatchId !== dispatchId
            || (linux ? !identity.bootId || identity.jobName || identity.bootEvidence : identity.pid !== child.pid)) {
            throw new Error('SHELL_SUPERVISION_INVALID_IDENTITY')
          }
          processId = JSON.stringify({ ...owner, ...identity })
          if (cannotDispatch())
            return cancel()
          await settle(processId, 'pending', 'authorized')
          if (cannotDispatch())
            return cancel()
          options.onDispatched?.()
          commandDispatched = true
          child.stdin.write(`${JSON.stringify({ ...input, executionId, dispatchId, wslEnvironment: linux ? true : undefined, commandTransport: input.commandTransport ?? 'argv', environment: Object.fromEntries(Object.entries(input.environment).filter((entry): entry is [string, string] => entry[1] !== undefined)) })}\n`)
        }
        if (diagnostic.type === 'children_reaped') {
          if (!linux || !commandDispatched || released)
            throw new Error('SHELL_SUPERVISION_FAILED')
          childrenReaped = true
        }
        if (diagnostic.type === 'released') {
          if (!processId || released)
            throw new Error('SHELL_SUPERVISION_FAILED')
          released = true
        }
        if (diagnostic.type === 'failed')
          failed = true
      }).catch((error) => {
        launchError ??= error instanceof Error ? error : new Error('SHELL_SUPERVISION_FAILED')
        failed = true
        cancel()
      })
    })
    child.stdout.on('data', (data: Buffer) => {
      if (!linux || commandDispatched)
        options.onData(data)
    })
    child.stdin.on('error', () => {})
    child.once('error', (error) => {
      launchError = error
    })
    child.stderr.once('end', closeUnknownOutput)
    child.once('exit', (exitCode) => {
      exited = true
      options.onProcess?.({ phase: 'exited', pid: linux ? undefined : child.pid, exitCode })
      closeUnknownOutput()
    })
    child.once('close', (exitCode) => {
      closed = true
      options.signal?.removeEventListener('abort', cancel)
      clearTimeout(timeout)
      clearTimeout(forceKill)
      lines.close()
      void (async () => {
        await protocol
        options.onProcess?.({ phase: 'closed', pid: linux ? undefined : child.pid, exitCode })
        const settlement = released || !commandDispatched ? 'released' : 'unknown'
        if (processId)
          await settle(processId, settlement, 'settled')
        await settle(dispatchProcessId, settlement, 'settled')
        if (options.signal?.aborted)
          throw options.signal.reason ?? new Error('aborted')
        if (timedOut)
          throw new Error(`timeout:${options.timeout}`)
        if (launchError)
          throw launchError
        if (ssh && !processId && !commandDispatched) {
          if (exitCode === 255)
            throw new Error('SSH_CONNECTION_FAILED')
          if (exitCode === 7)
            throw new Error('SSH_IDENTITY_CHANGED')
          if (exitCode === 9)
            throw new Error('SSH_TARGET_UNSUPPORTED')
          if (sshDiagnostic)
            throw new Error(sshDiagnostic)
        }
        if (!commandDispatched || failed || !released)
          throw new Error('SHELL_SUPERVISION_FAILED')
        return linux ? { exitCode, childrenReaped } : { exitCode }
      })().then(resolve, reject)
    })
    options.signal?.addEventListener('abort', cancel, { once: true })
    if (options.timeout !== undefined) {
      timeout = setTimeout(() => {
        timedOut = true
        cancel()
      }, options.timeout * 1000)
      timeout.unref()
    }
    if (options.signal?.aborted)
      cancel()
  })
}
