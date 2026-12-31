import type { BashOperations } from '@earendil-works/pi-coding-agent'
import type { OwnedProcessSettlement } from '../../../platform/process/supervisedShellProcess'
import type { EventSnapshot } from '../../../shared/events/eventTypes'
import type { SandboxLifecycleEvent } from '../../../shared/permissions/sandboxLifecycle'
import type { SandboxCommand, SandboxDispatchRejection, SandboxNetworkTarget, SandboxResult } from '../../../shared/permissions/shellSandbox'
import type { RuntimeRpcPeerContract } from '../../../shared/runtime/rpcPeer'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import process from 'node:process'
import { Emitter } from '../../../shared/events/Emitter'
import { copyEventSnapshot } from '../../../shared/events/eventSnapshot'
import { sandboxLifecycleNotificationSchema } from '../../../shared/permissions/sandboxLifecycle'
import { SANDBOX_RPC_TIMEOUT_MS, sandboxNetworkRequestSchema, sandboxOutputSchema, sandboxRejectionCodeSchema, sandboxResultSchema, sandboxSettlementSchema, ShellSandboxError } from '../../../shared/permissions/shellSandbox'

type ExecOptions = Parameters<BashOperations['exec']>[2]

type SandboxClientDetails
  = | { readonly kind: 'requested' }
    | { readonly kind: 'cancel-requested', readonly delivery: 'sent' | 'unavailable' }
    | { readonly kind: 'returned', readonly result: Readonly<SandboxResult> }
    | { readonly kind: 'transport-failed' }
    | { readonly kind: 'backend', readonly event: Readonly<SandboxLifecycleEvent> }

export type SandboxClientEvent = EventSnapshot<SandboxClientDetails & { readonly requestId: string, readonly revision: number }>

export type SandboxClientSettlement = OwnedProcessSettlement & { notStarted?: SandboxDispatchRejection }

interface PendingCommand {
  approve: (target: SandboxNetworkTarget) => Promise<boolean>
  cancel: () => void
  settled: Promise<void>
  record: (settlement: OwnedProcessSettlement) => Promise<void>
}

export class ShellSandboxClient {
  readonly #peer: Omit<RuntimeRpcPeerContract, 'close'>
  readonly #pending = new Map<string, PendingCommand>()
  readonly #dispose: () => void
  readonly #changes = new Emitter<SandboxClientEvent>(() => console.error('SANDBOX_CLIENT_OBSERVER_FAILED'))
  readonly onDidChange = this.#changes.event
  #revision = 0
  #disposed = false

  constructor(peer: Omit<RuntimeRpcPeerContract, 'close'>) {
    this.#peer = peer
    const network = peer.onRequest('sandbox.network', async (params) => {
      const { requestId, ...target } = sandboxNetworkRequestSchema.parse(params)
      return { allowed: await this.#pending.get(requestId)?.approve(target) ?? false }
    })
    const settlement = peer.onRequest('sandbox.settlement', async (params) => {
      const { requestId, ...record } = sandboxSettlementSchema.parse(params)
      const pending = this.#pending.get(requestId)
      if (!pending || this.#disposed)
        throw new ShellSandboxError('SANDBOX_CANCELLED')
      await pending.record(record)
      return { accepted: true }
    })
    this.#dispose = () => {
      network()
      settlement()
    }
  }

  async prepare(roots: readonly string[]): Promise<void> {
    if (this.#disposed)
      throw new ShellSandboxError('SANDBOX_UNAVAILABLE')
    await this.#peer.request('host.sandbox.prepare', { roots }, 70_000)
  }

  async exec(
    input: Omit<SandboxCommand, 'requestId' | 'executionId' | 'dispatchId'>,
    options: ExecOptions,
    approveNetwork: (target: SandboxNetworkTarget) => Promise<boolean>,
    supervision?: { onLifecycle?: (event: Readonly<SandboxLifecycleEvent>) => void, onSettlement: (settlement: SandboxClientSettlement) => void | Promise<void> },
  ): Promise<{ exitCode: number | null }> {
    if (this.#disposed)
      throw new ShellSandboxError('SANDBOX_UNAVAILABLE')
    options.signal?.throwIfAborted()
    const requestId = randomUUID()
    const executionId = randomUUID()
    const dispatchId = randomUUID()
    const dispatchProcessId = JSON.stringify({ kind: 'sandbox-dispatch', platform: process.platform, version: 3, requestId, executionId, dispatchId })
    const processes = new Map<string, OwnedProcessSettlement['settlement']>()
    const dispatch = { processId: dispatchProcessId, executionId, dispatchId }
    let observedActivity = false
    let sealed = false
    let dispatched = false
    let returned = false
    let cancelled = false
    let backendRevision = 0
    const publish = (details: SandboxClientDetails) => this.#changes.fire(copyEventSnapshot({ ...details, requestId, revision: ++this.#revision }))
    const cancel = () => {
      if (cancelled || returned)
        return
      cancelled = true
      let delivery: 'sent' | 'unavailable' = 'sent'
      try {
        this.#peer.notify('host.sandbox.cancel', { requestId })
      }
      catch { delivery = 'unavailable' }
      publish({ kind: 'cancel-requested', delivery })
    }
    const unsubscribe = this.#peer.onNotification((method, params) => {
      if (returned)
        return
      if (method === 'host.sandbox.lifecycle') {
        const parsed = sandboxLifecycleNotificationSchema.safeParse(params)
        if (parsed.success && parsed.data.requestId === requestId && parsed.data.revision > backendRevision) {
          backendRevision = parsed.data.revision
          const { requestId: _, ...event } = parsed.data
          observedActivity ||= event.snapshot.started || !!event.snapshot.process || event.kind === 'started'
          publish({ kind: 'backend', event })
          supervision?.onLifecycle?.(event)
        }
        return
      }
      if (method !== 'host.sandbox.output')
        return
      const parsed = sandboxOutputSchema.safeParse(params)
      if (parsed.success && parsed.data.requestId === requestId && !this.#disposed && !options.signal?.aborted) {
        observedActivity = true
        options.onData(Buffer.from(parsed.data.data, 'base64'))
      }
    })
    let settle!: () => void
    const settled = new Promise<void>((resolve) => {
      settle = resolve
    })
    this.#pending.set(requestId, {
      async approve(target) {
        if (!dispatched || returned || cancelled || options.signal?.aborted)
          return false
        observedActivity = true
        return approveNetwork(target)
      },
      cancel,
      settled,
      async record(record) {
        if (!dispatched || returned || record.executionId !== executionId || record.dispatchId !== dispatchId
          || (record.launchState !== 'settled' && (cancelled || options.signal?.aborted))) {
          throw new ShellSandboxError('SANDBOX_CANCELLED')
        }
        observedActivity = true
        const processId = associateRequest(record.processId, requestId, executionId, dispatchId)
        // Reserve the identity before awaiting persistence: a concurrent response must not seal over it.
        if (!processes.has(processId))
          processes.set(processId, 'pending')
        await supervision?.onSettlement({ ...record, processId })
        if (record.launchState !== 'settled' && (returned || cancelled || options.signal?.aborted))
          throw new ShellSandboxError('SANDBOX_CANCELLED')
        processes.set(processId, record.settlement)
      },
    })
    options.signal?.addEventListener('abort', cancel, { once: true })
    try {
      publish({ kind: 'requested' })
      options.signal?.throwIfAborted()
      if (this.#disposed || cancelled)
        throw new ShellSandboxError('SANDBOX_CANCELLED')
      await supervision?.onSettlement({ ...dispatch, settlement: 'pending', launchState: 'prepared' })
      options.signal?.throwIfAborted()
      if (this.#disposed || cancelled)
        throw new ShellSandboxError('SANDBOX_CANCELLED')
      dispatched = true
      const result = sandboxResultSchema.parse(await this.#peer.request('host.sandbox.exec', { ...input, requestId, executionId, dispatchId }, SANDBOX_RPC_TIMEOUT_MS))
      returned = true
      if (!result.ok && result.notStarted) {
        // Only the correlated host RPC response can supply this fact. Notifications can only contradict it.
        const code = sandboxRejectionCodeSchema.safeParse(result.code)
        if (code.success && !observedActivity && !cancelled && !options.signal?.aborted) {
          try {
            await supervision?.onSettlement({ ...dispatch, settlement: 'released', launchState: 'settled', notStarted: { requestId, code: code.data } })
            sealed = true
          }
          catch { /* Fall back to an unconfirmed dispatch in finally. */ }
        }
        if (!sealed)
          delete result.notStarted
      }
      publish({ kind: 'returned', result })
      options.signal?.throwIfAborted()
      if (!result.ok)
        throw new ShellSandboxError(result.code, sealed ? 'not-started' : 'unknown')
      return { exitCode: result.exitCode }
    }
    catch (error) {
      if (dispatched && !returned) {
        publish({ kind: 'transport-failed' })
        options.signal?.throwIfAborted()
        throw new ShellSandboxError('SANDBOX_FAILED', 'unknown', { cause: error })
      }
      throw error
    }
    finally {
      if (!returned)
        cancel()
      try {
        if (dispatched && !sealed) {
          for (const [processId, settlement] of processes) {
            if (settlement !== 'released')
              await supervision?.onSettlement({ processId, settlement: 'unknown', executionId, dispatchId, launchState: 'settled' })
          }
          const proof = processes.size > 0 && [...processes.values()].every(state => state === 'released')
          await supervision?.onSettlement({ ...dispatch, settlement: proof ? 'released' : 'unknown', launchState: 'settled' })
        }
      }
      finally {
        unsubscribe()
        this.#pending.delete(requestId)
        options.signal?.removeEventListener('abort', cancel)
        settle()
      }
    }
  }

  async dispose(): Promise<void> {
    if (!this.#disposed) {
      this.#disposed = true
      this.#dispose()
      for (const pending of this.#pending.values()) pending.cancel()
    }
    await Promise.all([...this.#pending.values()].map(pending => pending.settled))
    this.#changes.dispose()
  }
}

function associateRequest(processId: string, requestId: string, executionId: string, dispatchId: string): string {
  let identity: unknown
  try {
    identity = JSON.parse(processId)
  }
  catch { return processId }
  if (!identity || typeof identity !== 'object' || Array.isArray(identity))
    return processId
  if (('kind' in identity && identity.kind === 'sandbox-dispatch')
    || ('requestId' in identity && identity.requestId !== requestId)
    || ('executionId' in identity && identity.executionId !== executionId)
    || ('dispatchId' in identity && identity.dispatchId !== dispatchId)) {
    throw new ShellSandboxError('SANDBOX_FAILED')
  }
  return JSON.stringify({ ...identity, requestId })
}
