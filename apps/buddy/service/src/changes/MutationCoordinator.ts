import type { ToolResourceBlocker } from '../../../shared/runs/toolExecutionPhase'
import type { FileResourceCoordinator } from '../files/FileResourceCoordinator'
import type { MutationEvidenceRepository } from './mutationEvidenceRepository'
import type { MutationExecutionUpdate, MutationRepository, MutationToolCall, OwnedProcessSettlement } from './mutationRepository'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { containsCanonicalPath, filePaths } from '../../../platform/filesystem/filePaths'
import { Emitter } from '../../../shared/events/Emitter'
import { copyEventSnapshot } from '../../../shared/events/eventSnapshot'

export type MutationClaim
  = { kind: 'file' | 'tree', canonicalPath: string }
    | { kind: 'host' }

export type MutationLifetime = 'runtime' | 'external'
export type MutationCoordination = 'exclusive' | 'observe'

export interface MutationIdentity {
  runId: string
  invocationId: string
}

interface MutationScope {
  claims: readonly MutationClaim[]
  linuxTarget?: string
}

export interface MutationHazard extends MutationIdentity, MutationScope {
  reason: string
}

export interface MutationRunState {
  pending: number
  active: number
  hazards: readonly MutationHazard[]
}

export interface MutationLease extends MutationIdentity, MutationScope {
  acquiredAt: number
  segmentId: string
  lifetime: MutationLifetime
  sequence: number
  coordination: MutationCoordination
  captureBoundary: boolean
  hasConcurrentChanges: () => boolean
  release: () => Promise<void>
  markHazard: (reason: string) => Promise<void>
}

interface PendingMutation extends MutationIdentity, MutationScope {
  toolCall?: MutationToolCall
  queuedAt: number
  onWait?: (blocker: ToolResourceBlocker) => void
  lastBlocker?: string
  captureBoundary: boolean
  coordination: MutationCoordination
  lifetime: MutationLifetime
  signal: AbortSignal
  resolve: (lease: MutationLease) => void
  reject: (error: unknown) => void
  unsubscribe: () => void
}

export class MutationCoordinatorError extends Error {
  readonly code: 'MUTATION_RESOURCE_UNSAFE' | 'MUTATION_COORDINATOR_STOPPED' | 'MUTATION_INVOCATION_CONFLICT'

  constructor(code: MutationCoordinatorError['code']) {
    super(code)
    this.code = code
    this.name = 'MutationCoordinatorError'
  }
}

export class MutationCoordinator {
  readonly #active = new Map<string, MutationLease>()
  readonly #closing = new Set<string>()
  readonly #overlapping = new Set<string>()
  readonly #hazards = new Map<string, MutationHazard>()
  readonly #pending: PendingMutation[] = []
  readonly #invocation = new AsyncLocalStorage<MutationLease>()
  readonly #processes = new Map<string, Map<string, OwnedProcessSettlement>>()
  readonly #resources: Pick<FileResourceCoordinator, 'acquire' | 'release' | 'reconcile'> | undefined
  readonly #settlements = new Map<string, Promise<void>>()
  readonly #repository: MutationRepository | undefined
  readonly #getRunTitle: ((runId: string) => string | undefined) | undefined
  readonly #evidence: MutationEvidenceRepository | undefined
  readonly #resolutions = new Map<string, Promise<void>>()
  readonly #changes = new Emitter<{ runId: string }>(() => console.error('MUTATION_OBSERVER_FAILED'))
  readonly onDidChange = this.#changes.event
  readonly #recoveryNeeded = new Emitter<{ invocationId: string }>(() => console.error('MUTATION_RECOVERY_OBSERVER_FAILED'))
  readonly onDidNeedRecovery = this.#recoveryNeeded.event
  #lastWriter: { runId: string, segmentId: string, linuxTarget?: string } | undefined
  #sequence = 0
  #disposed = false

  constructor(options: { repository?: MutationRepository, evidence?: MutationEvidenceRepository, resources?: Pick<FileResourceCoordinator, 'acquire' | 'release' | 'reconcile'>, getRunTitle?: (runId: string) => string | undefined } = {}) {
    this.#getRunTitle = options.getRunTitle
    this.#resources = options.resources
    this.#evidence = options.evidence
    const repository = options.repository
    this.#repository = repository
    if (!repository)
      return
    for (const stored of repository.listUnreleased()) {
      const knownReleased = stored.processes.length ? stored.processes.every(process => process.settlement === 'released') : stored.lifetime === 'runtime'
      if (knownReleased && !this.#evidence) {
        repository.settle(stored.invocationId, 'released', null)
        continue
      }
      this.#processes.set(stored.invocationId, new Map(stored.processes.map(process => [process.processId, process.settlement])))
      this.restoreHazard({ runId: stored.runId, invocationId: stored.invocationId, claims: stored.claims, reason: knownReleased && !stored.processes.length ? 'RUNTIME_OWNERSHIP_ENDED' : stored.reason ?? 'MUTATION_INTERRUPTED' })
    }
  }

  async acquire(input: MutationIdentity & MutationScope & { toolCall?: MutationToolCall, lifetime: MutationLifetime, coordination?: MutationCoordination, captureBoundary?: boolean, signal: AbortSignal, onWait?: (blocker: ToolResourceBlocker) => void }): Promise<MutationLease> {
    if (this.#disposed)
      return Promise.reject(new MutationCoordinatorError('MUTATION_COORDINATOR_STOPPED'))
    input.signal.throwIfAborted()
    if (this.#active.has(input.invocationId) || this.#hazards.has(input.invocationId) || this.#repository?.isReleased(input.invocationId) || this.#pending.some(pending => pending.invocationId === input.invocationId))
      return Promise.reject(new MutationCoordinatorError('MUTATION_INVOCATION_CONFLICT'))
    if (input.linuxTarget !== undefined && (!input.linuxTarget || input.claims.length || input.coordination !== 'observe'))
      throw new MutationCoordinatorError('MUTATION_RESOURCE_UNSAFE')
    const claims = normalizeClaims(input.claims)
    const lease = await new Promise<MutationLease>((resolve, reject) => {
      const pending: PendingMutation = {
        toolCall: input.toolCall,
        queuedAt: Date.now(),
        onWait: input.onWait,
        captureBoundary: input.captureBoundary === true,
        coordination: input.coordination ?? 'exclusive',
        runId: input.runId,
        invocationId: input.invocationId,
        linuxTarget: input.linuxTarget,
        claims,
        lifetime: input.lifetime,
        signal: input.signal,
        resolve,
        reject,
        unsubscribe: () => {},
      }
      const cancel = () => {
        const index = this.#pending.indexOf(pending)
        if (index < 0)
          return
        this.#pending.splice(index, 1)
        pending.unsubscribe()
        reject(input.signal.reason)
        this.#publish(input.runId)
        this.#drain()
      }
      pending.unsubscribe = () => input.signal.removeEventListener('abort', cancel)
      input.signal.addEventListener('abort', cancel, { once: true })
      this.#pending.push(pending)
      this.#publish(input.runId)
      this.#drain()
    })
    try {
      if (lease.coordination === 'exclusive' && lease.claims.length)
        await this.#resources?.acquire(lease.invocationId, lease.claims, lease.lifetime, input.signal)
      input.signal.throwIfAborted()
      return lease
    }
    catch (error) {
      await lease.release()
      throw error
    }
  }

  async initialize(): Promise<void> {
    await this.#resources?.reconcile([...this.#hazards.values()].filter(hazard => hazard.claims.length), id => this.#repository?.isReleased(id) === true)
    for (const hazard of this.#hazards.values())
      void this.resumeRecovery(hazard.invocationId).catch(() => {})
  }

  async resumeRecovery(invocationId: string): Promise<boolean> {
    if (this.#disposed)
      throw new MutationCoordinatorError('MUTATION_COORDINATOR_STOPPED')
    const decision = this.#evidence?.decision(invocationId)
    if (decision?.outcome === 'requested' && decision.kind === 'waived') {
      await this.#resolveProtection(invocationId, 'waived')
    }
    else {
      if (this.#hazards.get(invocationId)?.reason === 'OWNED_PROCESS_CLEANUP_UNCONFIRMED')
        this.#settleUnstartedDispatch(invocationId)
      if (this.#canConfirmReleased(invocationId))
        await this.confirmReleased(invocationId)
    }
    return !this.#hazards.has(invocationId)
  }

  getHazards(): readonly MutationHazard[] {
    return copyEventSnapshot([...this.#hazards.values()])
  }

  getOwnedProcesses(invocationId: string): readonly { processId: string, settlement: OwnedProcessSettlement }[] {
    return [...(this.#processes.get(invocationId) ?? [])].map(([processId, settlement]) => ({ processId, settlement }))
  }

  async waitForSettlements(): Promise<void> {
    while (this.#settlements.size || this.#resolutions.size)
      await Promise.allSettled([...this.#settlements.values(), ...this.#resolutions.values()])
  }

  getRunState(runId: string): MutationRunState {
    return copyEventSnapshot({
      pending: this.#pending.filter(pending => pending.runId === runId).length,
      active: [...this.#active.values()].filter(lease => lease.runId === runId).length,
      hazards: [...this.#hazards.values()].filter(hazard => hazard.runId === runId),
    })
  }

  withInvocation<T>(lease: MutationLease, operation: () => Promise<T>): Promise<T> {
    return this.#invocation.run(lease, operation)
  }

  getCurrentInvocation(): MutationIdentity | null {
    const lease = this.#invocation.getStore()
    return lease ? Object.freeze({ runId: lease.runId, invocationId: lease.invocationId }) : null
  }

  recordOwnedProcessSettlement(input: { invocationId?: string, processId: string, settlement: 'pending' | 'released' | 'unknown' } & MutationExecutionUpdate): boolean {
    const invocationId = input.invocationId ?? this.#invocation.getStore()?.invocationId
    if (!invocationId || (!this.#active.has(invocationId) && !this.#hazards.has(invocationId)))
      return false
    const launching = input.launchState === 'prepared' || input.launchState === 'authorized'
    if (input.notStarted && (input.launchState !== 'settled' || input.settlement !== 'released' || !this.#active.has(invocationId)
      || this.#closing.has(invocationId) || this.#processes.get(invocationId)?.get(input.processId) !== 'pending')) {
      return false
    }
    if (launching && input.settlement !== 'pending')
      return false
    if ((input.settlement === 'pending' || launching) && (this.#disposed || this.#closing.has(invocationId) || !this.#active.has(invocationId)))
      return false
    return this.#recordProcess({ ...input, invocationId })
  }

  recordRecoveryCheckpoint(invocationId: string, processId: string): boolean {
    if (this.#disposed || !this.#hazards.has(invocationId))
      return false
    return this.#recordProcess({ invocationId, processId, settlement: 'pending' })
  }

  #recordProcess(input: { invocationId: string, processId: string, settlement: OwnedProcessSettlement } & MutationExecutionUpdate): boolean {
    const { invocationId } = input
    const processes = this.#processes.get(invocationId) ?? new Map<string, 'pending' | 'released' | 'unknown'>()
    const previous = processes.get(input.processId)
    const alreadyReleased = previous === 'released'
    if (alreadyReleased && (!input.launchState || input.launchState === 'authorized'))
      return input.launchState !== 'authorized'
    this.#repository?.recordProcess(invocationId, input.processId, input.settlement, input)
    processes.set(input.processId, alreadyReleased ? 'released' : input.settlement)
    this.#processes.set(invocationId, processes)
    if (previous !== processes.get(input.processId))
      this.#requestRecovery(invocationId)
    if (this.#hazards.has(invocationId) && [...processes.values()].every(value => value === 'released'))
      void this.confirmReleased(invocationId).catch(() => {})
    return true
  }

  getInvocationSettlement(invocationId: string): 'none' | 'released' | 'unknown' {
    const processes = this.#processes.get(invocationId)
    if (!processes?.size)
      return 'none'
    return [...processes.values()].every(value => value === 'released') ? 'released' : 'unknown'
  }

  #settleUnstartedDispatch(invocationId: string): void {
    const processes = this.#processes.get(invocationId)
    if (!this.#repository || processes?.size !== 1)
      return
    const processId = processes.keys().next().value
    if (processId && this.#repository.releaseUnstartedLinuxSandboxDispatch(invocationId, processId))
      processes.set(processId, 'released')
  }

  async waitForRun(runId: string, signal?: AbortSignal): Promise<MutationRunState> {
    signal?.throwIfAborted()
    const current = this.getRunState(runId)
    if (!current.pending && !current.active)
      return current
    return new Promise((resolve, reject) => {
      let subscription: { dispose: () => void } | undefined
      const abort = () => {
        subscription?.dispose()
        signal?.removeEventListener('abort', abort)
        reject(signal?.reason)
      }
      subscription = this.onDidChange((event) => {
        if (event.runId !== runId)
          return
        const state = this.getRunState(runId)
        if (!state.pending && !state.active) {
          subscription?.dispose()
          signal?.removeEventListener('abort', abort)
          resolve(state)
        }
      })
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted)
        abort()
    })
  }

  restoreHazard(hazard: MutationHazard): void {
    if (this.#active.has(hazard.invocationId))
      throw new MutationCoordinatorError('MUTATION_INVOCATION_CONFLICT')
    this.#hazards.set(hazard.invocationId, copyEventSnapshot({ ...hazard, claims: normalizeClaims(hazard.claims) }))
    for (const lease of this.#active.values()) {
      if (scopesOverlap(lease, hazard))
        this.#overlapping.add(lease.invocationId)
    }
    this.#lastWriter = undefined
    this.#publish(hazard.runId)
    this.#drain()
    this.#requestRecovery(hazard.invocationId)
  }

  confirmReleased(invocationId: string): Promise<void> {
    return this.#resolveProtection(invocationId, 'quiesced')
  }

  #canConfirmReleased(invocationId: string): boolean {
    const state = this.getInvocationSettlement(invocationId)
    return state === 'released' || (state === 'none' && ['FILE_RESOURCE_SETTLEMENT_FAILED', 'RUNTIME_OWNERSHIP_ENDED'].includes(this.#hazards.get(invocationId)?.reason ?? ''))
  }

  #resolveProtection(invocationId: string, kind: 'quiesced' | 'waived'): Promise<void> {
    const pending = this.#resolutions.get(invocationId)
    if (pending)
      return pending
    const hazard = this.#hazards.get(invocationId)
    if (!hazard)
      return Promise.resolve()
    if (kind === 'quiesced' && !this.#canConfirmReleased(invocationId))
      return Promise.reject(new Error('PROCESS_RELEASE_EVIDENCE_MISSING'))
    const prior = this.#evidence?.decision(invocationId)
    if (kind === 'quiesced' && (prior?.outcome !== 'requested' || prior.kind !== kind))
      this.#evidence?.append({ invocationId, kind, outcome: 'requested', actor: 'system', reason: 'PROCESS_RELEASE_CONFIRMED' })
    const finish = async () => {
      if (this.#resources && hazard.claims.length)
        await this.#settleResource(invocationId, false)
      if (kind === 'quiesced' && !this.#canConfirmReleased(invocationId)) {
        if (hazard.claims.length)
          await this.#resources?.reconcile([hazard], () => false)
        throw new Error('PROCESS_RELEASE_EVIDENCE_MISSING')
      }
      if (this.#evidence)
        this.#evidence.applyResolution(invocationId, kind)
      else
        this.#repository?.settle(invocationId, 'released', null)
      this.#hazards.delete(invocationId)
      this.#processes.delete(invocationId)
      this.#publish(hazard.runId)
      this.#drain()
    }
    const resolution = finish().finally(() => this.#resolutions.delete(invocationId))
    this.#resolutions.set(invocationId, resolution)
    return resolution
  }

  stopAdmission(): void {
    this.#disposed = true
    for (const pending of this.#pending.splice(0)) {
      pending.unsubscribe()
      pending.reject(new MutationCoordinatorError('MUTATION_COORDINATOR_STOPPED'))
      this.#publish(pending.runId)
    }
  }

  async dispose(): Promise<void> {
    this.stopAdmission()
    await this.waitForSettlements()
  }

  #drain(): void {
    for (let index = 0; index < this.#pending.length;) {
      const pending = this.#pending[index]!
      const blocker = pending.coordination === 'exclusive'
        ? [...this.#active.values()].find(lease => lease.coordination === 'exclusive' && claimsOverlap(lease.claims, pending.claims))
        ?? this.#pending.slice(0, index).find(earlier => earlier.coordination === 'exclusive' && claimsOverlap(earlier.claims, pending.claims))
        : undefined
      if (blocker) {
        const state = 'acquiredAt' in blocker ? 'active' : 'queued'
        const key = `${state}:${blocker.invocationId}`
        if (pending.onWait && pending.lastBlocker !== key) {
          pending.lastBlocker = key
          try {
            pending.onWait({ runId: blocker.runId, title: this.#getRunTitle?.(blocker.runId)?.slice(0, 256), since: 'acquiredAt' in blocker ? blocker.acquiredAt : blocker.queuedAt, state })
          }
          catch { console.error('MUTATION_OBSERVER_FAILED') }
        }
        index++
        continue
      }
      this.#pending.splice(index, 1)
      pending.unsubscribe()
      const active = [...this.#active.values()]
      const concurrent = active.filter(lease => (lease.captureBoundary || pending.captureBoundary) && scopesOverlap(lease, pending))
      const uncertain = concurrent.length > 0 || [...this.#hazards.values()].some(hazard => scopesOverlap(hazard, pending))
      const overlappingLinuxWrites = pending.linuxTarget !== undefined && active.some(lease => lease.linuxTarget === pending.linuxTarget)
      const captureBoundary = pending.captureBoundary || uncertain || overlappingLinuxWrites
      const segmentId = !captureBoundary && this.#lastWriter?.runId === pending.runId && this.#lastWriter.linuxTarget === pending.linuxTarget ? this.#lastWriter.segmentId : randomUUID()
      if (pending.claims.length || pending.linuxTarget)
        this.#lastWriter = captureBoundary ? undefined : { runId: pending.runId, segmentId, linuxTarget: pending.linuxTarget }
      const settled = Promise.withResolvers<void>()
      const lease: MutationLease = {
        acquiredAt: Date.now(),
        runId: pending.runId,
        invocationId: pending.invocationId,
        segmentId,
        sequence: ++this.#sequence,
        claims: pending.claims,
        linuxTarget: pending.linuxTarget,
        coordination: pending.coordination,
        captureBoundary: pending.captureBoundary,
        hasConcurrentChanges: () => this.#overlapping.has(pending.invocationId),
        lifetime: pending.lifetime,
        release: () => {
          this.#release(lease, settled.resolve)
          return settled.promise
        },
        markHazard: (reason) => {
          this.#release(lease, settled.resolve, reason)
          return settled.promise
        },
      }
      try {
        this.#repository?.createLease(lease, pending.toolCall)
      }
      catch (error) {
        pending.reject(error)
        this.#publish(pending.runId)
        continue
      }
      this.#active.set(lease.invocationId, lease)
      for (const other of concurrent)
        this.#overlapping.add(other.invocationId)
      if (uncertain)
        this.#overlapping.add(lease.invocationId)
      pending.resolve(lease)
      this.#publish(lease.runId)
    }
  }

  #release(lease: MutationLease, onSettled: () => void, hazard?: string): void {
    if (this.#active.get(lease.invocationId) !== lease || this.#closing.has(lease.invocationId))
      return
    this.#closing.add(lease.invocationId)
    try {
      if (hazard === 'OWNED_PROCESS_CLEANUP_UNCONFIRMED') {
        this.#settleUnstartedDispatch(lease.invocationId)
        if (this.getInvocationSettlement(lease.invocationId) === 'released')
          hazard = undefined
      }
      this.#repository?.settle(lease.invocationId, hazard ? 'hazard' : 'released', hazard ?? null)
    }
    catch {
      hazard = 'MUTATION_SETTLEMENT_PERSISTENCE_FAILED'
    }
    const finish = (reason?: string) => {
      this.#closing.delete(lease.invocationId)
      this.#active.delete(lease.invocationId)
      this.#overlapping.delete(lease.invocationId)
      if (lease.captureBoundary && (lease.claims.length || lease.linuxTarget))
        this.#lastWriter = undefined
      if (reason) {
        this.#hazards.set(lease.invocationId, copyEventSnapshot({
          runId: lease.runId,
          invocationId: lease.invocationId,
          claims: lease.claims,
          linuxTarget: lease.linuxTarget,
          reason,
        }))
      }
      else {
        this.#processes.delete(lease.invocationId)
      }
      this.#publish(lease.runId)
      this.#drain()
      if (reason)
        this.#requestRecovery(lease.invocationId)
      onSettled()
    }
    if (!this.#resources || lease.coordination === 'observe' || !lease.claims.length) {
      finish(hazard)
      return
    }
    void this.#settleResource(lease.invocationId, Boolean(hazard)).then(() => finish(hazard), () => {
      const reason = hazard ?? 'FILE_RESOURCE_SETTLEMENT_FAILED'
      try {
        this.#repository?.settle(lease.invocationId, 'hazard', reason)
      }
      catch {}
      finish(reason)
    })
  }

  #settleResource(id: string, hazard: boolean): Promise<void> {
    const previous = this.#settlements.get(id) ?? Promise.resolve()
    const pending = previous.catch(() => {}).then(() => this.#resources?.release(id, hazard)).finally(() => {
      if (this.#settlements.get(id) === pending)
        this.#settlements.delete(id)
    })
    this.#settlements.set(id, pending)
    return pending
  }

  #requestRecovery(invocationId: string): void {
    if (!this.#disposed && this.#hazards.has(invocationId))
      this.#recoveryNeeded.fire(Object.freeze({ invocationId }))
  }

  #publish(runId: string): void {
    this.#changes.fire(Object.freeze({ runId }))
  }
}

function normalizeClaims(claims: readonly MutationClaim[]): readonly MutationClaim[] {
  if (claims.some(claim => claim.kind === 'host'))
    return Object.freeze([Object.freeze({ kind: 'host' as const })])
  const result: MutationClaim[] = []
  for (const claim of claims) {
    if (claim.kind === 'host')
      continue
    const canonicalPath = filePaths.resolveInput(claim.canonicalPath)
    if (!result.some(existing => existing.kind !== 'host' && existing.kind === claim.kind && pathKey(existing.canonicalPath) === pathKey(canonicalPath)))
      result.push({ kind: claim.kind, canonicalPath })
  }
  return copyEventSnapshot(result)
}

function scopesOverlap(left: MutationScope, right: MutationScope): boolean {
  return left.linuxTarget || right.linuxTarget ? left.linuxTarget === right.linuxTarget : claimsOverlap(left.claims, right.claims)
}

function claimsOverlap(left: readonly MutationClaim[], right: readonly MutationClaim[]): boolean {
  return left.some(a => right.some((b) => {
    if (a.kind === 'host' || b.kind === 'host')
      return true
    const leftPath = pathKey(a.canonicalPath)
    const rightPath = pathKey(b.canonicalPath)
    return leftPath === rightPath
      || (a.kind === 'tree' && containsCanonicalPath(leftPath, rightPath))
      || (b.kind === 'tree' && containsCanonicalPath(rightPath, leftPath))
  }))
}

function pathKey(path: string): string {
  return filePaths.sensitiveKey(path)
}
