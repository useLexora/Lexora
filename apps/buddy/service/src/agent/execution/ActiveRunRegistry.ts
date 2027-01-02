import type { SkillReference } from '../../../../shared/skills/skillApi'
import type { RunRecord } from '../../storage/runRecord'
import type { BuddyInputReferenceV1 } from '../context/BuddyInputReference'
import type { BuddySessionIdentity } from '../sessions/BuddySessionBlueprint'
import type { BuddyTurnHandle } from './turnTypes'
import { randomUUID } from 'node:crypto'
import { Emitter } from '../../../../shared/events/Emitter'
import { copyEventSnapshot } from '../../../../shared/events/eventSnapshot'
import { BuddyAgentRunError } from '../../runs/runError'

export interface ExecutionSettled {
  readonly conversationId: string
  readonly branchId: string
  readonly runId: string
  readonly executionId: string
  readonly cleanup: 'completed' | 'degraded'
  readonly stopping: boolean
}

export const CANCEL_FALLBACK_TIMEOUT_MS = 5_000

export interface ActiveRunSession {
  steer?: (prepare: () => BuddyInputReferenceV1, skills?: readonly SkillReference[]) => boolean
  followUp?: (prepare: () => BuddyInputReferenceV1, skills?: readonly SkillReference[]) => boolean
  abort: () => Promise<void>
  abortCompaction: () => void
  reclaim?: () => void | Promise<void>
}

export interface ActiveRunContext {
  activateSession: (session: ActiveRunSession) => void
  getCancellationCode: () => string | null
  getCleanupState: () => ExecutionSettled['cleanup']
  identity: BuddySessionIdentity
  requestCancellation: (errorCode: string) => void
  markCleanupDegraded: (scope?: 'turn' | 'runtime') => void
  runId: string
  signal: AbortSignal
}

interface ActiveRunState {
  fallbackTimer: ReturnType<typeof setTimeout> | null
  fallbackTriggered: boolean
  cancellationCode: string | null
  controller: AbortController
  identity: BuddySessionIdentity
  runId: string
  session: ActiveRunSession | null
}

interface ActiveRunExecution {
  completion: Promise<RunRecord>
  state: ActiveRunState
}

interface StartActiveRunInput {
  execute: (context: ActiveRunContext) => Promise<RunRecord>
  identity: BuddySessionIdentity
  runId: string
}

export class ActiveRunRegistry {
  readonly #executions = new Map<string, ActiveRunExecution>()
  readonly #degradedCleanup = new Map<string, { conversationId: string, branchId: string }>()
  readonly #settled: Emitter<ExecutionSettled>
  readonly onDidSettle: Emitter<ExecutionSettled>['event']

  #disposed = false

  constructor(onObserverError: (error: unknown) => void = () => {}) {
    this.#settled = new Emitter(onObserverError)
    this.onDidSettle = this.#settled.event
  }

  hasActiveExecution(conversationId: string, actorId?: string, branchId?: string): boolean {
    return [...this.#executions.values()].some(execution => execution.state.identity.conversationId === conversationId && (!actorId || execution.state.identity.actorId === actorId) && (!branchId || execution.state.identity.branchId === branchId))
  }

  activeRunIds(canonicalRoot: string): string[] {
    return [...this.#executions.values()].filter(execution => execution.state.identity.canonicalRoot === canonicalRoot).map(execution => execution.state.runId)
  }

  get hasActiveExecutions(): boolean {
    return this.#executions.size > 0
  }

  get isStopping(): boolean {
    return this.#disposed
  }

  stopAccepting(): void {
    this.#disposed = true
  }

  hasDegradedCleanup(conversationId: string, branchId?: string): boolean {
    return [...this.#degradedCleanup.values()].some(identity => identity.conversationId === conversationId && (!branchId || identity.branchId === branchId))
  }

  start(input: StartActiveRunInput): BuddyTurnHandle {
    if (this.#disposed)
      throw new DOMException('Runtime is stopping', 'AbortError')
    if (this.#executions.has(input.runId))
      throw new BuddyAgentRunError('VALIDATION_FAILED')

    const executionId = randomUUID()
    let cleanup: ExecutionSettled['cleanup'] = 'completed'
    let runtimeCleanupFailed = false
    const state: ActiveRunState = {
      fallbackTimer: null,
      fallbackTriggered: false,
      cancellationCode: null,
      controller: new AbortController(),
      identity: { ...input.identity },
      runId: input.runId,
      session: null,
    }
    const context: ActiveRunContext = {
      activateSession: session => this.#activateSession(state, session),
      getCancellationCode: () => state.cancellationCode,
      getCleanupState: () => cleanup,
      identity: state.identity,
      requestCancellation: errorCode => this.#requestCancellation(state, errorCode),
      markCleanupDegraded: (scope = 'runtime') => {
        cleanup = 'degraded'
        runtimeCleanupFailed ||= scope === 'runtime'
      },
      runId: state.runId,
      signal: state.controller.signal,
    }
    const completion = Promise.resolve()
      .then(() => input.execute(context))
      .catch((error) => {
        context.markCleanupDegraded()
        throw error
      })
      .finally(() => {
        this.#clearCancelFallback(state)
        const execution = this.#executions.get(state.runId)
        if (execution?.state === state)
          this.#executions.delete(state.runId)
        if (runtimeCleanupFailed)
          this.#degradedCleanup.set(state.runId, { conversationId: state.identity.conversationId, branchId: state.identity.branchId })
        else
          this.#degradedCleanup.delete(state.runId)
        this.#settled.fire(copyEventSnapshot({
          conversationId: state.identity.conversationId,
          branchId: state.identity.branchId,
          runId: state.runId,
          executionId,
          cleanup,
          stopping: this.#disposed,
        }))
      })
    this.#executions.set(state.runId, { completion, state })
    return { completion, runId: state.runId }
  }

  steer(runId: string, prepare: () => BuddyInputReferenceV1, skills?: readonly SkillReference[]): boolean {
    const state = this.#executions.get(runId)?.state
    return state && !state.controller.signal.aborted ? state.session?.steer?.(prepare, skills) ?? false : false
  }

  followUp(runId: string, prepare: () => BuddyInputReferenceV1, skills?: readonly SkillReference[]): boolean {
    const state = this.#executions.get(runId)?.state
    return state && !state.controller.signal.aborted ? state.session?.followUp?.(prepare, skills) ?? false : false
  }

  async cancel(runId: string, errorCode = 'RUN_CANCELLED'): Promise<boolean> {
    const execution = this.#executions.get(runId)
    if (!execution)
      return false
    this.#requestCancellation(execution.state, errorCode)
    this.#scheduleCancelFallback(execution.state)
    // The SDK abort may never resolve. The execution owns finalization and mutation leases.
    void this.#abortSession(execution.state.session)
    await execution.completion.catch(() => {})
    return true
  }

  async dispose(): Promise<void> {
    this.#disposed = true
    const executions = [...this.#executions.values()]
    await Promise.allSettled(executions.map(execution => this.cancel(execution.state.runId)))
    this.#executions.clear()
    this.#degradedCleanup.clear()
    this.#settled.dispose()
  }

  #activateSession(state: ActiveRunState, session: ActiveRunSession): void {
    state.session = session
    if (state.fallbackTriggered)
      this.#reclaimSession(session)
    if (state.controller.signal.aborted)
      void this.#abortSession(session)
  }

  async #abortSession(session: ActiveRunSession | null): Promise<void> {
    if (!session)
      return
    try {
      session.abortCompaction()
    }
    catch {}
    try {
      await session.abort()
    }
    catch {}
  }

  #scheduleCancelFallback(state: ActiveRunState): void {
    if (state.fallbackTimer || state.fallbackTriggered)
      return
    state.fallbackTimer = setTimeout(() => {
      state.fallbackTimer = null
      this.#triggerCancelFallback(state)
    }, CANCEL_FALLBACK_TIMEOUT_MS)
    state.fallbackTimer.unref?.()
  }

  #clearCancelFallback(state: ActiveRunState): void {
    if (state.fallbackTimer) {
      clearTimeout(state.fallbackTimer)
      state.fallbackTimer = null
    }
  }

  #triggerCancelFallback(state: ActiveRunState): void {
    if (state.fallbackTriggered)
      return
    if (this.#executions.get(state.runId)?.state !== state) {
      this.#clearCancelFallback(state)
      return
    }
    state.fallbackTriggered = true
    // Reclaiming a wedged SDK session is safe once disposed; real shutdown or mutation hazards drive degradation.
    if (state.session)
      this.#reclaimSession(state.session)
  }

  #reclaimSession(session: ActiveRunSession): void {
    try {
      void Promise.resolve(session.reclaim?.()).catch(() => {})
    }
    catch {}
  }

  #requestCancellation(state: ActiveRunState, errorCode: string): void {
    if (state.controller.signal.aborted)
      return
    state.cancellationCode = errorCode
    state.controller.abort()
  }
}
