import type { RunEventWriter } from '../../events/RunEventPorts'
import type { RunContinuityService } from '../../runs/RunContinuityService'
import type {
  PiEventBridge,
  PiEventBridgeSettlement,
  PiTurnEventChannel,
} from '../events/PiEventBridge'
import type { BuddySessionIdentity } from '../sessions/BuddySessionBlueprint'
import type { BuddySessionFactoryInput } from '../sessions/BuddySessionFactory'
import type {
  BuddySessionBinding,
  BuddySessionRegistry,
} from '../sessions/BuddySessionRegistry'
import type { ReusableBuddySession } from '../sessions/ReusableBuddySession'
import type { ExecutionContinuationPort, ExecutionMailboxReceipt } from './ExecutionContinuationPort'
import type { RunExecutionBackend, RunExecutionOutcome } from './RunExecutionBackend'
import { diagnosticContext } from '../../diagnostics/diagnosticContext'
import { RunEventLogUnavailableError } from '../../events/RunEventFailure'
import { BuddyAgentRunError, readStableRunErrorCode } from '../../runs/runError'
import { CodemodeCleanupIncompleteError } from '../extensions/codemodeExtension'

export const AUTOMATION_SESSION_STARTUP_TIMEOUT_MS = 60_000

type PiTurnSessions = Pick<
  BuddySessionRegistry<ReusableBuddySession>,
  'getOrCreate' | 'invalidateSession' | 'acknowledgeRecovery'
> & Partial<Pick<BuddySessionRegistry<ReusableBuddySession>, 'reclaimSession'>>

export interface PiTurnExecutorOptions {
  automationSessionStartupTimeoutMs?: number
  eventLog: RunEventWriter
  piEvents: Pick<PiEventBridge, 'createCompaction' | 'createTurn'>
  continuity: Pick<RunContinuityService, 'bindSession' | 'clearForRun'>
  sessionFactory: (
    input: BuddySessionFactoryInput,
  ) => Promise<BuddySessionBinding<ReusableBuddySession>>
  sessions: PiTurnSessions
}

type ExecutePiTurnInput = Parameters<RunExecutionBackend['executeTurn']>[0]
type ExecutePiCompactionInput = Parameters<RunExecutionBackend['executeCompaction']>[0]

export interface InvalidatePiSessionContinuityInput {
  error: unknown
  identity: BuddySessionIdentity
  runId: string
}

export class PiTurnExecutor implements RunExecutionBackend {
  readonly #automationSessionStartupTimeoutMs: number
  readonly #eventLog: PiTurnExecutorOptions['eventLog']
  readonly #piEvents: PiTurnExecutorOptions['piEvents']
  readonly #continuity: PiTurnExecutorOptions['continuity']
  readonly #sessionFactory: PiTurnExecutorOptions['sessionFactory']
  readonly #sessions: PiTurnSessions

  constructor(options: PiTurnExecutorOptions) {
    this.#automationSessionStartupTimeoutMs = options.automationSessionStartupTimeoutMs
      ?? AUTOMATION_SESSION_STARTUP_TIMEOUT_MS
    this.#eventLog = options.eventLog
    this.#piEvents = options.piEvents
    this.#continuity = options.continuity
    this.#sessionFactory = options.sessionFactory
    this.#sessions = options.sessions
  }

  async executeTurn(execution: ExecutePiTurnInput): Promise<RunExecutionOutcome> {
    const { identity, input, run, signal } = execution
    const bindingPromise = this.#sessions.getOrCreate(
      identity,
      run.piSessionFile,
      () => this.#sessionFactory({
        blueprint: input.session,
        piSessionFile: run.piSessionFile,
        runId: run.id,
        signal,
        thinkingLevel: input.thinkingLevel,
      }),
    )
    const binding = identity.sessionMode === 'automation_background'
      ? await this.#withAutomationSessionStartupTimeout(
          bindingPromise,
          execution.onSessionStartupTimeout,
        )
      : await bindingPromise
    signal.throwIfAborted()
    if (!this.#continuity.bindSession(run.id, binding.piSessionFile))
      throw new BuddyAgentRunError('RUN_NOT_FOUND')
    await this.#recordSessionRecovery(run.id, identity, binding)
    signal.throwIfAborted()

    let acceptingInput = false
    const reclaimController = new AbortController()
    const sessionClaim = { owned: true }
    execution.onSessionActivated({
      abort: () => binding.session.abort(),
      abortCompaction: () => binding.session.abortCompaction(),
      reclaim: () => this.#reclaimTurnSession(binding, identity, run.id, reclaimController, sessionClaim),
      steer: (prepare, skills) => acceptingInput && execution.continuation.acceptInput(() => binding.session.steer?.(prepare, skills) ?? false),
      followUp: (prepare, skills) => acceptingInput && execution.continuation.acceptInput(() => binding.session.followUp?.(prepare, skills) ?? false),
    })
    const piEvents = this.#piEvents.createTurn({
      conversationId: run.conversationId,
      branchId: run.branchId,
      canonicalRoot: input.session.canonicalRoot,
      model: run.model,
      provider: run.provider,
      runId: run.id,
      session: binding.session,
      timestamp: execution.timestamp,
    })
    const releaseTurn = await binding.session.activateTurn({
      branchId: run.branchId,
      actorIdentity: input.session.actor
        ? {
            id: input.session.actor.id,
            kind: input.session.actor.kind,
            name: input.session.actor.name,
            description: input.session.actor.description,
          }
        : undefined,
      contextWindow: run.contextWindow,
      generation: run.generation,
      deferQueuedInputs: true,
      flushProjectedEvents: () => piEvents.flush(),
      maxTokens: run.maxTokens,
      model: run.model,
      onToolExecutionAuthorized: event => piEvents.projectToolExecutionAuthorized(event),
      onToolExecutionPhase: event => piEvents.projectToolExecutionPhase(event),
      onToolExecutionDenied: event => piEvents.projectToolExecutionDenied(event),
      provider: run.provider,
      runId: run.id,
      serviceTier: input.serviceTier ?? null,
      signal,
      thinkingLevel: input.thinkingLevel,
    })
    const releaseInputs = execution.continuation.bindInputs(binding.session)
    acceptingInput = true
    const unsubscribe = piEvents.subscribe()
    const consumed = new Map<string, ExecutionMailboxReceipt>()
    let continuityFailure: unknown

    const runSegment = async (operation: () => Promise<void>): Promise<RunExecutionOutcome> => {
      let outcome: RunExecutionOutcome
      try {
        signal.throwIfAborted()
        await diagnosticContext.run({ ...diagnosticContext.getStore(), runId: run.id, conversationId: run.conversationId, branchId: run.branchId }, () => abortableOnReclaim(operation(), reclaimController.signal))
        await abortableOnReclaim(binding.session.waitForIdle(), reclaimController.signal)
        await piEvents.flush()
        outcome = readTurnOutcome(piEvents, signal)
      }
      catch (error) {
        await settlePiEventsAfterFailure(error, piEvents)
        continuityFailure = error
        outcome = outcomeFromError(error, signal)
      }
      if (!signal.aborted) {
        try {
          const snapshot = await execution.continuation.readPending()
          const receipts = await binding.session.readInternalMessageReceipts(snapshot.messages)
          await execution.continuation.acceptInContext(receipts)
          if (outcome.status === 'completed') {
            for (const receipt of receipts)
              consumed.set(JSON.stringify([receipt.sourceRunId, receipt.messageId]), receipt)
          }
        }
        catch (error) {
          await settlePiEventsAfterFailure(error, piEvents)
          continuityFailure = error
          outcome = outcomeFromError(error, signal)
        }
      }
      return outcome
    }

    try {
      let outcome = await runSegment(() => binding.session.prompt(input.userInput.prompt, {
        expandPromptTemplates: false,
        inputReference: input.userInput,
        source: 'rpc',
      }))
      outcome = await continueExecution({
        continuation: execution.continuation,
        consumed,
        outcome,
        runSegment,
        session: binding.session,
        signal,
      })
      try {
        await binding.session.finishTurn()
        await piEvents.flush()
      }
      catch (error) {
        await settlePiEventsAfterFailure(error, piEvents)
        continuityFailure = error
        outcome = { ...outcomeFromError(error, signal), closingGeneration: outcome.closingGeneration }
      }
      if (continuityFailure) {
        await this.invalidateSessionContinuityAfterFailure({ error: continuityFailure, identity, runId: run.id })
      }
      if (signal.aborted)
        return { status: 'cancelled', errorCode: null, closingGeneration: outcome.closingGeneration }
      return outcome
    }
    finally {
      acceptingInput = false
      releaseInputs()
      unsubscribe()
      try {
        if (await releaseTurn() === 'degraded')
          execution.markCleanupDegraded('turn')
      }
      finally {
        sessionClaim.owned = false
      }
    }
  }

  async executeCompaction(
    execution: ExecutePiCompactionInput,
  ): Promise<RunExecutionOutcome> {
    const { identity, input, run, signal } = execution
    const binding = await this.#sessions.getOrCreate(
      identity,
      run.piSessionFile,
      () => this.#sessionFactory({
        blueprint: input.session,
        piSessionFile: run.piSessionFile,
        runId: run.id,
        signal,
        thinkingLevel: input.thinkingLevel,
      }),
    )
    signal.throwIfAborted()
    if (!this.#continuity.bindSession(run.id, binding.piSessionFile))
      throw new BuddyAgentRunError('RUN_NOT_FOUND')
    await this.#recordSessionRecovery(run.id, identity, binding)
    signal.throwIfAborted()

    if (!binding.session.canCompact())
      throw new BuddyAgentRunError('CONTEXT_COMPACTION_NOT_NEEDED')

    const reclaimController = new AbortController()
    const sessionClaim = { owned: true }
    execution.onSessionActivated({
      abort: () => binding.session.abort(),
      abortCompaction: () => binding.session.abortCompaction(),
      reclaim: () => this.#reclaimTurnSession(binding, identity, run.id, reclaimController, sessionClaim),
    })
    const releaseTurn = await binding.session.activateTurn({
      branchId: run.branchId,
      contextWindow: run.contextWindow,
      generation: run.generation,
      flushProjectedEvents: async () => {},
      maxTokens: run.maxTokens,
      model: run.model,
      onToolExecutionAuthorized: async () => {},
      onToolExecutionDenied: async () => {},
      provider: run.provider,
      runId: run.id,
      serviceTier: null,
      signal,
      thinkingLevel: input.thinkingLevel,
    })
    const piEvents = this.#piEvents.createCompaction({
      conversationId: run.conversationId,
      branchId: run.branchId,
      canonicalRoot: input.session.canonicalRoot,
      model: run.model,
      provider: run.provider,
      runId: run.id,
      session: binding.session,
      timestamp: execution.timestamp,
    })
    const unsubscribe = piEvents.subscribe()

    try {
      signal.throwIfAborted()
      const result = await diagnosticContext.run({ ...diagnosticContext.getStore(), runId: run.id, conversationId: run.conversationId, branchId: run.branchId }, () => abortableOnReclaim(binding.session.compact(
        input.customInstructions?.trim() || undefined,
      ), reclaimController.signal))
      await binding.session.finishTurn()
      await piEvents.flush()
      await piEvents.recordCompactionResult(result)
    }
    catch (error) {
      await settlePiEventsAfterFailure(error, piEvents)
      await binding.session.finishTurn()
      if (signal.aborted || isAbortError(error))
        throw error
      if (readStableRunErrorCode(error) === 'SESSION_STORAGE_UNAVAILABLE')
        throw error
      throw new BuddyAgentRunError('COMPACTION_FAILED')
    }
    finally {
      unsubscribe()
      try {
        if (await releaseTurn() === 'degraded')
          execution.markCleanupDegraded('turn')
      }
      finally {
        sessionClaim.owned = false
      }
    }

    if (signal.aborted)
      return { errorCode: 'RUN_CANCELLED', status: 'cancelled' }
    return { status: 'completed' }
  }

  async invalidateSessionContinuityAfterFailure(
    input: InvalidatePiSessionContinuityInput,
  ): Promise<void> {
    const errorCode = readStableRunErrorCode(input.error)
    if (errorCode === 'SESSION_STORAGE_UNAVAILABLE')
      await this.#invalidateSessionContinuity(input.identity, input.runId)
    else if (errorCode === 'AUTOMATION_RUN_TIMEOUT' || input.error instanceof CodemodeCleanupIncompleteError)
      await this.#sessions.invalidateSession(input.identity)
  }

  #reclaimTurnSession(
    binding: BuddySessionBinding<ReusableBuddySession>,
    identity: BuddySessionIdentity,
    runId: string,
    reclaimController: AbortController,
    sessionClaim: { owned: boolean },
  ): void {
    if (!sessionClaim.owned || reclaimController.signal.aborted)
      return
    reclaimController.abort(new DOMException('Cancelled Pi session did not settle in time', 'AbortError'))
    try {
      binding.session.reclaim?.()
    }
    catch {}
    try {
      if (this.#sessions.reclaimSession)
        void this.#sessions.reclaimSession(identity, binding.session, runId).catch(() => {})
      else
        void this.#sessions.invalidateSession(identity).catch(() => {})
    }
    catch {}
  }

  async #recordSessionRecovery(
    runId: string,
    identity: BuddySessionIdentity,
    binding: BuddySessionBinding<ReusableBuddySession>,
  ): Promise<void> {
    if (!binding.recoveredFromProductHistory)
      return
    const degradation = binding.recoveryDegradation
    await this.#eventLog.appendBatch([
      {
        payload: { source: 'sqlite' },
        runId,
        type: 'session.recovered',
      },
      ...(degradation
        ? [{
            payload: {
              missingAttachmentCount: degradation.missingAttachmentIds.length,
              missingAttachmentIds: degradation.missingAttachmentIds,
              recoveredImageCount: degradation.recoveredImageCount,
              source: 'sqlite',
            },
            runId,
            type: 'session.recovery.degraded',
          }]
        : []),
    ])
    this.#sessions.acknowledgeRecovery(identity, binding)
  }

  async #withAutomationSessionStartupTimeout<T>(
    operation: Promise<T>,
    onTimeout: () => void,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        onTimeout()
        reject(new BuddyAgentRunError('AUTOMATION_RUN_TIMEOUT'))
      }, this.#automationSessionStartupTimeoutMs)
      timer.unref?.()
    })
    try {
      return await Promise.race([operation, timeout])
    }
    finally {
      if (timer)
        clearTimeout(timer)
    }
  }

  async #invalidateSessionContinuity(
    identity: BuddySessionIdentity,
    runId: string,
  ): Promise<void> {
    this.#continuity.clearForRun(runId)
    await this.#sessions.invalidateSession(identity)
  }
}

async function continueExecution(input: {
  continuation: ExecutionContinuationPort
  consumed: Map<string, ExecutionMailboxReceipt>
  outcome: RunExecutionOutcome
  runSegment: (operation: () => Promise<void>) => Promise<RunExecutionOutcome>
  session: ReusableBuddySession
  signal: AbortSignal
}): Promise<RunExecutionOutcome> {
  const { continuation, consumed, session, signal } = input
  let outcome = input.outcome
  for (;;) {
    if (signal.aborted)
      outcome = { errorCode: null, status: 'cancelled' }
    if (outcome.status === 'completed' && !session.hasPendingInput()) {
      try {
        const pending = await continuation.readPending()
        if (!pending.shouldResume || pending.messages.every(message => consumed.has(JSON.stringify([message.sourceRunId, message.messageId]))))
          await continuation.followUp()
      }
      catch (error) {
        if (error instanceof RunEventLogUnavailableError || !signal.aborted)
          throw error
        outcome = { errorCode: null, status: 'cancelled' }
      }
    }
    const closing = await continuation.prepareClose({ outcome, consumedReceipts: [...consumed.values()] })
    if (closing.kind === 'sealed')
      return { ...outcome, closingGeneration: closing.closingGeneration }
    if (outcome.status === 'completed') {
      let snapshot
      try {
        snapshot = await continuation.readPending()
      }
      catch (error) {
        if (error instanceof RunEventLogUnavailableError || (!signal.aborted && !isAbortError(error)))
          throw error
        outcome = { errorCode: null, status: 'cancelled' }
        continue
      }
      if (snapshot.shouldResume && snapshot.messages.length) {
        let receipts: readonly ExecutionMailboxReceipt[] = []
        outcome = await input.runSegment(async () => {
          receipts = await session.appendInternalMessages(snapshot.messages)
          await continuation.acceptInContext(receipts)
          signal.throwIfAborted()
          await session.resumeInternal(receipts)
        })
        if (outcome.status === 'completed') {
          for (const receipt of receipts)
            consumed.set(JSON.stringify([receipt.sourceRunId, receipt.messageId]), receipt)
        }
        continue
      }
      if (session.hasPendingInput()) {
        outcome = await input.runSegment(() => session.resumeInput())
        continue
      }
      if (await continuation.followUp())
        continue
      if (snapshot.revision !== closing.revision)
        continue
    }
    try {
      await continuation.waitForChange({
        afterRevision: closing.revision,
        signal: outcome.status === 'completed' ? signal : undefined,
      })
    }
    catch (error) {
      if (error instanceof RunEventLogUnavailableError || !signal.aborted)
        throw error
      outcome = { errorCode: null, status: 'cancelled' }
    }
  }
}

function readTurnOutcome(channel: PiTurnEventChannel, signal: AbortSignal): RunExecutionOutcome {
  const { failureCode, failureMessage, launchFailure } = channel.outcome
  if (signal.aborted || failureCode === 'MODEL_REQUEST_ABORTED')
    return { errorCode: null, status: 'cancelled' }
  if (failureCode)
    return { errorCode: failureCode, errorMessage: failureMessage, launchFailure, status: 'failed' }
  return { status: 'completed' }
}

function outcomeFromError(error: unknown, signal: AbortSignal): RunExecutionOutcome {
  if (signal.aborted || isAbortError(error))
    return { errorCode: null, status: 'cancelled' }
  return { errorCode: readStableRunErrorCode(error), status: 'failed' }
}

async function settlePiEventsAfterFailure(
  executionError: unknown,
  channel: { settle: () => Promise<PiEventBridgeSettlement> },
): Promise<PiEventBridgeSettlement> {
  const settlement = await channel.settle()
  const fatalError = [
    executionError,
    settlement.eventError,
    settlement.writerError,
  ].find(candidate => candidate instanceof RunEventLogUnavailableError)
  if (fatalError)
    throw fatalError
  return settlement
}

function abortableOnReclaim<T>(operation: T | PromiseLike<T>, signal: AbortSignal): Promise<T> {
  const task = Promise.resolve(operation)
  if (signal.aborted) {
    void task.catch(() => {})
    return Promise.reject(signal.reason)
  }
  const result = Promise.withResolvers<T>()
  const onAbort = () => result.reject(signal.reason)
  signal.addEventListener('abort', onAbort, { once: true })
  void task.then(result.resolve, result.reject)
  return result.promise.finally(() => signal.removeEventListener('abort', onAbort))
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}
