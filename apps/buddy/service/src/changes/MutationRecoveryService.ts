import type { ApplicationDiagnosticReporter } from '../../../shared/diagnostics/applicationDiagnostic'
import type { MutationCoordinator, MutationHazard } from './MutationCoordinator'
import type { MutationEvidenceRepository } from './mutationEvidenceRepository'
import process from 'node:process'
import { z } from 'zod'
import { captureProcessRecoveryCheckpoint, reverifyOwnedProcess, supervisedProcessIdentitySchema } from '../../../platform/process/ownedProcessRecovery'
import { safeDiagnosticReporter } from '../../../shared/diagnostics/applicationDiagnostic'

const identitySchema = z.object({
  kind: z.string(),
  nonce: z.string().optional(),
  requestId: z.string().optional(),
}).passthrough()

type ProcessIdentity = z.infer<typeof identitySchema>

interface RecoveryWork {
  invocationId: string
  promise: Promise<void>
  resolve: () => void
  reject: (error: unknown) => void
}

interface RecoveryRetry {
  attempt: number
  dirty: boolean
  timer?: ReturnType<typeof setTimeout>
}

const retryDelays = [1_000, 5_000, 15_000]
const verificationTimeout = 5_000

export interface MutationRecoveryOptions {
  mutations: MutationCoordinator
  verify?: typeof reverifyOwnedProcess
  checkpoint?: typeof captureProcessRecoveryCheckpoint
  record?: ApplicationDiagnosticReporter
  evidence?: MutationEvidenceRepository
  receiptDirectory?: string
}

export class MutationRecoveryService {
  readonly #options: MutationRecoveryOptions
  readonly #record: ApplicationDiagnosticReporter
  readonly #stopped = new AbortController()
  readonly #pending: RecoveryWork[] = []
  readonly #running = new Set<RecoveryWork>()
  readonly #checks = new Map<string, RecoveryWork>()
  readonly #retries = new Map<string, RecoveryRetry>()
  readonly #unregister: (() => void)[] = []
  #startPromise: Promise<void> | undefined
  #disposePromise: Promise<void> | undefined

  constructor(options: MutationRecoveryOptions) {
    this.#options = options
    this.#record = safeDiagnosticReporter(options.record)
  }

  start(): Promise<void> {
    if (this.#stopped.signal.aborted)
      return Promise.resolve()
    this.#startPromise ??= this.#start()
    return this.#startPromise
  }

  async #start(): Promise<void> {
    const mutations = this.#options.mutations
    const subscription = mutations.onDidNeedRecovery(({ invocationId }) => {
      if (this.#stopped.signal.aborted)
        return
      const previous = this.#retries.get(invocationId)
      clearTimeout(previous?.timer)
      this.#retries.set(invocationId, { attempt: 0, dirty: this.#checks.has(invocationId) })
      if (!this.#checks.has(invocationId))
        void this.recheck({ invocationIds: [invocationId] })
    })
    this.#unregister.push(() => subscription.dispose())
    for (const hazard of mutations.getHazards())
      this.#retries.set(hazard.invocationId, { attempt: 0, dirty: false })
    void this.recheck()
  }

  dispose(): Promise<void> {
    this.#disposePromise ??= this.#dispose()
    return this.#disposePromise
  }

  async #dispose(): Promise<void> {
    this.#stopped.abort()
    for (const unregister of this.#unregister.splice(0).reverse())
      unregister()
    for (const retry of this.#retries.values())
      clearTimeout(retry.timer)
    this.#retries.clear()
    for (const work of this.#pending.splice(0)) {
      this.#checks.delete(work.invocationId)
      work.reject(this.#stopped.signal.reason)
    }
    await Promise.allSettled([...this.#running].map(work => work.promise))
  }

  async recheck(input: { signal?: AbortSignal, invocationIds?: readonly string[] } = {}): Promise<void> {
    if (this.#stopped.signal.aborted || input.signal?.aborted)
      return
    const signal = input.signal ? AbortSignal.any([input.signal, this.#stopped.signal]) : this.#stopped.signal
    const invocationIds = input.invocationIds ?? this.#options.mutations.getHazards().map(hazard => hazard.invocationId)
    const checks = [...new Set(invocationIds)].map((invocationId) => {
      const existing = this.#checks.get(invocationId)
      if (existing)
        return existing.promise
      clearTimeout(this.#retries.get(invocationId)?.timer)
      const work = { invocationId, ...Promise.withResolvers<void>() }
      this.#pending.push(work)
      this.#checks.set(invocationId, work)
      return work.promise
    })
    this.#drain()
    await waitForVerification(Promise.allSettled(checks).then(() => {}), signal).catch(() => {})
  }

  async #verify(invocationId: string): Promise<void> {
    this.#stopped.signal.throwIfAborted()
    const hazard = this.#options.mutations.getHazards().find(item => item.invocationId === invocationId)
    if (!hazard)
      return
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(), verificationTimeout)
    timer.unref()
    const signal = AbortSignal.any([this.#stopped.signal, timeout.signal])
    try {
      await waitForVerification(this.#recheck(hazard, signal), signal)
    }
    catch {
      if (!signal.aborted)
        this.#observe(hazard, 'unknown', 'RECOVERY_VERIFICATION_FAILED')
    }
    finally { clearTimeout(timer) }
  }

  #drain(): void {
    while (!this.#stopped.signal.aborted && this.#running.size < 2) {
      const work = this.#pending.shift()
      if (!work)
        return
      this.#running.add(work)
      void Promise.resolve().then(() => this.#verify(work.invocationId)).then(work.resolve, work.reject).finally(() => {
        this.#running.delete(work)
        this.#checks.delete(work.invocationId)
        this.#scheduleRetry(work.invocationId)
        this.#drain()
      })
    }
  }

  #scheduleRetry(invocationId: string): void {
    const retry = this.#retries.get(invocationId)
    if (!retry || this.#stopped.signal.aborted)
      return
    if (!this.#hasHazard(invocationId)) {
      clearTimeout(retry.timer)
      this.#retries.delete(invocationId)
      return
    }
    if (retry.dirty) {
      retry.dirty = false
      void this.recheck({ invocationIds: [invocationId] })
      return
    }
    const delay = retryDelays[retry.attempt++]
    if (delay === undefined) {
      this.#retries.delete(invocationId)
      return
    }
    retry.timer = setTimeout(() => {
      void this.recheck({ invocationIds: [invocationId] })
    }, delay)
    retry.timer.unref()
  }

  #hasHazard(invocationId: string): boolean {
    return this.#options.mutations.getHazards().some(hazard => hazard.invocationId === invocationId)
  }

  #observe(hazard: MutationHazard, outcome: 'active' | 'unknown', reason: string): void {
    if (this.#stopped.signal.aborted || !this.#hasHazard(hazard.invocationId))
      return
    this.#options.evidence?.append({ invocationId: hazard.invocationId, kind: 'observed', outcome, reason, actor: 'system' })
    this.#record({ event: outcome === 'active' ? 'mutation.recovery.active' : 'mutation.recovery.protected', level: 'warn', runId: hazard.runId, operationId: hazard.invocationId, errorCode: reason })
  }

  async #recheck(hazard: MutationHazard, signal: AbortSignal): Promise<void> {
    const mutations = this.#options.mutations
    signal.throwIfAborted()
    if (!this.#hasHazard(hazard.invocationId))
      return
    const resumed = await waitForVerification(mutations.resumeRecovery(hazard.invocationId), signal)
    signal.throwIfAborted()
    if (resumed)
      return
    if (!this.#hasHazard(hazard.invocationId))
      return
    const records = mutations.getOwnedProcesses(hazard.invocationId).map(record => ({ ...record, identity: parseIdentity(record.processId) }))
    const checkpoint = records.find(record => record.identity?.kind === 'recovery-boot')
    const owned = records.filter(record => record.identity?.kind === 'native-shell' || record.identity?.kind === 'sandbox-job')
    const verifiable = records.filter(record => owned.includes(record) || (record.identity?.version === 3 && ['native-shell-dispatch', 'sandbox-dispatch'].includes(record.identity.kind)))
    const released = new Set(records.filter(record => record.settlement === 'released').map(record => record.processId))
    let active = false
    let reason = owned.length ? 'PROCESS_RELEASE_EVIDENCE_MISSING' : records.length ? 'DISPATCH_IDENTITY_MISSING' : 'PROCESS_IDENTITY_MISSING'
    const verify = this.#options.verify ?? reverifyOwnedProcess
    for (const record of verifiable) {
      if (released.has(record.processId))
        continue
      if (signal.aborted)
        return
      const outcome = await verify(record.processId, { signal, checkpoint: checkpoint?.processId, receiptDirectory: this.#options.receiptDirectory })
      signal.throwIfAborted()
      if (!this.#hasHazard(hazard.invocationId))
        return
      if (outcome.status === 'active' || (!active && outcome.status === 'unknown'))
        reason = outcome.reason
      active ||= outcome.status === 'active'
      this.#options.evidence?.append({ invocationId: hazard.invocationId, kind: outcome.status === 'released' ? 'quiesced' : 'observed', outcome: outcome.status === 'released' ? 'applied' : outcome.status, reason: outcome.reason, actor: 'system', processId: record.processId })
      if (outcome.status === 'released') {
        released.add(record.processId)
        mutations.recordOwnedProcessSettlement({ invocationId: hazard.invocationId, processId: record.processId, settlement: 'released' })
      }
    }
    const sandboxDispatches = records.filter(record => record.identity?.kind === 'sandbox-dispatch')
    const dispatchRecords = [...records.filter(record => record.identity?.kind === 'native-shell-dispatch'), ...sandboxDispatches]
    for (const record of dispatchRecords) {
      if (released.has(record.processId))
        continue
      const identity = record.identity
      if (identity?.kind === 'native-shell-dispatch') {
        const children = owned.filter(child => identity.version === 3
          ? identity.executionId && identity.dispatchId && child.identity?.executionId === identity.executionId && child.identity?.dispatchId === identity.dispatchId
          : identity.nonce && child.identity?.nonce === identity.nonce)
        if (children.length && children.every(child => released.has(child.processId)))
          released.add(record.processId)
      }
      if (identity?.kind === 'sandbox-dispatch' && identity.requestId) {
        const children = records.filter(child => child.identity?.requestId === identity.requestId && child.processId !== record.processId && child.identity?.kind !== 'recovery-boot')
        const legacyChildren = sandboxDispatches.length === 1 && owned.every(child => !child.identity?.requestId) ? owned : []
        const associated = children.length ? children : legacyChildren
        if (associated.length && associated.every(child => released.has(child.processId)))
          released.add(record.processId)
      }
    }
    const withoutCheckpoint = records.filter(record => record.identity?.kind !== 'recovery-boot')
    const complete = withoutCheckpoint.length > 0 && withoutCheckpoint.every(record => released.has(record.processId))
    if (complete || (hazard.reason === 'FILE_RESOURCE_SETTLEMENT_FAILED' && withoutCheckpoint.every(record => released.has(record.processId)))) {
      for (const record of records)
        mutations.recordOwnedProcessSettlement({ invocationId: hazard.invocationId, processId: record.processId, settlement: 'released' })
      try {
        signal.throwIfAborted()
        await waitForVerification(mutations.confirmReleased(hazard.invocationId), signal)
        signal.throwIfAborted()
        this.#record({ event: 'mutation.recovery.released', level: 'info', runId: hazard.runId, operationId: hazard.invocationId })
      }
      catch {
        signal.throwIfAborted()
        this.#record({ event: 'mutation.recovery.protected', level: 'warn', runId: hazard.runId, operationId: hazard.invocationId, errorCode: 'FILE_RESOURCE_SETTLEMENT_FAILED' })
      }
      return
    }
    for (const record of owned) {
      if (released.has(record.processId))
        mutations.recordOwnedProcessSettlement({ invocationId: hazard.invocationId, processId: record.processId, settlement: 'released' })
    }
    const canCheckpoint = owned.length > 0 && owned.every(record => hasCompleteLocalIdentity(record.identity))
      && withoutCheckpoint.every(record => record.identity && ['native-shell', 'sandbox-job', 'native-shell-dispatch', 'sandbox-dispatch'].includes(record.identity.kind))
    if (!checkpoint && canCheckpoint && !signal.aborted) {
      const baseline = await (this.#options.checkpoint ?? captureProcessRecoveryCheckpoint)({ signal })
      signal.throwIfAborted()
      if (!this.#hasHazard(hazard.invocationId))
        return
      if (baseline) {
        mutations.recordRecoveryCheckpoint(hazard.invocationId, baseline)
        this.#record({ event: 'mutation.recovery.checkpoint_saved', level: 'info', runId: hazard.runId, operationId: hazard.invocationId })
      }
    }
    this.#observe(hazard, active ? 'active' : 'unknown', reason)
  }
}

async function waitForVerification<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: () => void = () => {}
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted)
      abort()
  })
  try {
    return await Promise.race([operation, cancelled])
  }
  finally { signal.removeEventListener('abort', abort) }
}

function hasCompleteLocalIdentity(record: ProcessIdentity | null): boolean {
  if (!record || !record.nonce || record.platform !== process.platform || !['linux', 'win32'].includes(process.platform))
    return false
  const { kind: _kind, platform: _platform, nonce: _nonce, requestId: _requestId, ...identity } = record
  return supervisedProcessIdentitySchema.safeParse(identity).success
}

function parseIdentity(processId: string): ProcessIdentity | null {
  try {
    const parsed = identitySchema.safeParse(JSON.parse(processId))
    return parsed.success ? parsed.data : null
  }
  catch { return null }
}
