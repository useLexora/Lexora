import type { ExecutionMailboxDraft, ExecutionMailboxReceipt } from '../../../../shared/executions/executionApi'
import type { ToolExecutionTarget } from '../../approvals/toolClassification'
import type { MutationCoordinator } from '../../changes/MutationCoordinator'
import type { RunEventAvailability, RunEventObservation, RunEventWriter } from '../../events/RunEventPorts'
import type { FinalizeRunInput, RunLifecycleService } from '../../runs/RunLifecycleService'
import type { AdmitChildExecutionInput, ExecutionRepository, ExecutionStateRecord } from '../../storage/executionRepository'
import type { MailboxRepository } from '../../storage/mailboxRepository'
import type { RunRecord } from '../../storage/runRecord'
import type { ExecutionContinuationPort, ExecutionInputState } from './ExecutionContinuationPort'
import type { ExecutionLifecyclePort } from './ExecutionLifecyclePort'
import type { RunExecutionOutcome } from './RunExecutionBackend'
import type { BuddyTurnHandle } from './turnTypes'
import { Emitter } from '../../../../shared/events/Emitter'
import { isExecutionProgress } from '../../../../shared/executions/executionApi'
import { RunEventCorruptionError, RunEventLogUnavailableError } from '../../events/RunEventFailure'
import { readStableRunErrorCode } from '../../runs/runError'
import { RejectedRunInput } from '../../runs/runInputFailure'
import { ExecutionAdmissionError, executionFence } from '../../storage/executionRepository'
import { previewExecutionResult } from './readExecutionResult'

type FinalizeExecutionInput = Parameters<ExecutionLifecyclePort['finalize']>[0] & Pick<FinalizeRunInput, 'failureStage'>

interface Preparation {
  controller: AbortController
  settled: Promise<void>
  release: () => void
}

export interface ExecutionCoordinatorOptions {
  availability?: Pick<RunEventAvailability, 'assertRunExecutable'>
  assertRunAdmission?: (runId: string) => void
  executions: ExecutionRepository
  mailbox: MailboxRepository
  events: RunEventWriter & RunEventObservation
  lifecycle: Pick<RunLifecycleService, 'finalize'>
  mutations: Pick<MutationCoordinator, 'waitForRun' | 'getRunState'>
  readResult: (runId: string) => string | Promise<string>
  launchChild: (runId: string) => Promise<BuddyTurnHandle>
  stopExecution: (runId: string) => Promise<boolean>
  listIncomplete: () => readonly RunRecord[]
  getFileAccessCeiling?: (runId: string) => 'read_only' | undefined
  onObserverError?: (error: unknown) => void
  hostShellSupervision?: boolean
  recoverQuarantinedRun?: (runId: string) => boolean
  followUp?: (runId: string, signal: AbortSignal) => Promise<boolean>
}

class ShellSupervisionUnavailableError extends Error {
  readonly code = 'SHELL_SUPERVISION_UNAVAILABLE'

  constructor() {
    super('Shell descendants cannot be supervised on this platform. Use file tools during delegation, or complete shell work in a separate task.')
    this.name = 'ShellSupervisionUnavailableError'
  }
}

export class ExecutionCoordinator implements ExecutionLifecyclePort {
  readonly #options: ExecutionCoordinatorOptions
  readonly #tails = new Map<string, Promise<unknown>>()
  readonly #revisions = new Map<string, number>()
  readonly #inputs = new Map<string, ExecutionInputState>()
  readonly #changes: Emitter<{ rootRunId: string }>
  readonly #preparations = new Map<string, Preparation>()
  readonly #children = new Map<string, Promise<RunRecord>>()
  readonly #uncontainedShellRoots = new Set<string>()
  readonly #subscription: ReturnType<RunEventObservation['onDidCommit']>
  readonly onDidChange: Emitter<{ rootRunId: string }>['event']
  #stopped = false

  constructor(options: ExecutionCoordinatorOptions) {
    this.#options = options
    this.#changes = new Emitter(options.onObserverError ?? (() => {}))
    this.onDidChange = this.#changes.event
    this.#subscription = options.events.onDidCommit((event) => {
      const execution = options.executions.find(event.runId)
      if (execution?.phase === 'closed')
        this.#closed(execution)
      else if (execution)
        this.#changed(execution.run.rootRunId)
    })
  }

  prepare(runId: string, signal?: AbortSignal): { signal: AbortSignal, release: () => void } {
    signal?.throwIfAborted()
    this.#options.assertRunAdmission?.(runId)
    const current = this.#require(runId)
    if (this.#stopped || current.cancelRequestedAt || current.phase !== 'queued')
      throw new ExecutionAdmissionError('stale')
    if (this.#options.getFileAccessCeiling?.(runId) === 'read_only')
      this.#options.executions.setFileAccessCeiling(runId)
    this.#options.executions.beginPreparing(this.#fence(current))
    const controller = new AbortController()
    const settled = Promise.withResolvers<void>()
    const cancel = () => controller.abort(signal?.reason)
    const release = () => {
      signal?.removeEventListener('abort', cancel)
      if (this.#preparations.get(runId)?.controller === controller)
        this.#preparations.delete(runId)
      settled.resolve()
    }
    signal?.addEventListener('abort', cancel, { once: true })
    this.#preparations.set(runId, { controller, settled: settled.promise, release })
    this.#changed(current.run.rootRunId)
    return { signal: controller.signal, release }
  }

  assertPrepared(runId: string): void {
    this.#options.assertRunAdmission?.(runId)
    const current = this.#require(runId)
    if (this.#stopped || current.cancelRequestedAt || current.phase !== 'preparing')
      throw new ExecutionAdmissionError('stale')
    this.#options.executions.assertCurrent(this.#fence(current))
  }

  async begin(runId: string, signal: AbortSignal): Promise<ExecutionContinuationPort> {
    const accepted = this.#require(runId)
    await this.#claimWorking(runId, signal)
    return {
      bindInputs: (state) => {
        this.#inputs.set(runId, state)
        return () => {
          if (this.#inputs.get(runId) === state)
            this.#inputs.delete(runId)
        }
      },
      acceptInput: (deliver) => {
        this.#options.assertRunAdmission?.(runId)
        const current = this.#require(runId)
        if (this.#stopped || signal.aborted || current.cancelRequestedAt || current.run.generation !== accepted.run.generation
          || !['working', 'waiting'].includes(current.phase)) {
          return false
        }
        if (!deliver())
          return false
        this.#changed(current.run.rootRunId)
        return true
      },
      followUp: () => this.#options.followUp?.(runId, signal) ?? Promise.resolve(false),
      readPending: async () => {
        signal.throwIfAborted()
        const current = this.#require(runId)
        if (current.run.generation !== accepted.run.generation || current.cancelRequestedAt)
          throw new DOMException('Execution has been cancelled', 'AbortError')
        this.#options.executions.assertCurrent(this.#fence(current))
        const messages = this.#options.mailbox.listUnconsumed(runId)
        const shouldResume = messages.length > 0 && !(messages.every(isExecutionProgress)
          && this.#options.executions.listChildren(current.run.rootRunId, runId).some(child => child.phase !== 'closed'))
        if ((shouldResume || this.#inputs.get(runId)?.hasPendingInput()) && current.phase === 'waiting')
          await this.#claimWorking(runId, signal)
        return { revision: this.#revision(current.run.rootRunId), messages, shouldResume }
      },
      acceptInContext: receipts => this.#serialize(accepted.run.rootRunId, async () => {
        const current = this.#require(runId)
        if (current.run.generation !== accepted.run.generation || current.cancelRequestedAt)
          throw new DOMException('Execution has been cancelled', 'AbortError')
        const unseen = this.#validateReceipts(runId, receipts).filter(receipt => !this.#options.mailbox.find(receipt.messageId)?.receipt)
        if (unseen.length)
          await this.#options.events.appendBatch(unseen.map(payload => ({ runId, type: 'execution.mailbox.accepted', payload })))
      }),
      waitForChange: input => this.#wait(accepted.run.rootRunId, input.afterRevision, input.signal),
      prepareClose: input => this.#prepareClose(runId, input.outcome, input.consumedReceipts),
    }
  }

  notifyQueuedInput(runId: string): void {
    const current = this.#options.executions.find(runId)
    if (current && !this.#stopped)
      this.#changed(current.run.rootRunId)
  }

  assertShellExecutionAllowed(runId: string, target: ToolExecutionTarget = 'desktop'): void {
    this.#options.assertRunAdmission?.(runId)
    this.#options.availability?.assertRunExecutable(runId)
    if (target === 'workspace' || this.#options.hostShellSupervision !== false)
      return
    const current = this.#require(runId)
    this.#options.executions.assertCurrent(this.#fence(current))
    if (current.run.parentRunId !== null || this.#options.executions.treeSummary(current.run.rootRunId).childAttempts > 0)
      throw new ShellSupervisionUnavailableError()
    this.#uncontainedShellRoots.add(current.run.rootRunId)
  }

  async admitChild(input: AdmitChildExecutionInput): Promise<ExecutionStateRecord> {
    await this.#options.mutations.waitForRun(input.callerId)
    const rootRunId = this.#require(input.callerId).run.rootRunId
    return this.#serialize(rootRunId, async () => {
      if (this.#stopped)
        throw new ExecutionAdmissionError('stale')
      if (this.#uncontainedShellRoots.has(rootRunId))
        throw new ShellSupervisionUnavailableError()
      const currentEffects = this.#options.mutations.getRunState(input.callerId)
      if (currentEffects.active || currentEffects.pending)
        throw new ExecutionAdmissionError('busy')
      this.#options.assertRunAdmission?.(input.callerId)
      this.#options.availability?.assertRunExecutable(input.callerId)
      const accepted = this.#options.executions.admitChild(input)
      if (accepted.created) {
        this.#changed(rootRunId)
        const id = accepted.execution.run.id
        const completion = Promise.resolve().then(async () => {
          const handle = await this.#options.launchChild(id)
          return handle.completion
        }).catch(error => this.failBeforeStart(id, error))
        this.#children.set(id, completion)
        void completion.finally(() => {
          this.#children.delete(id)
          this.#changed(rootRunId)
        }).catch(() => {})
      }
      return accepted.execution
    })
  }

  send(sourceRunId: string, message: ExecutionMailboxDraft): Promise<void> {
    const source = this.#require(sourceRunId)
    return this.#serialize(source.run.rootRunId, async () => {
      const current = this.#require(sourceRunId)
      const target = this.#require(message.targetRunId)
      const previous = this.#options.mailbox.find(message.messageId)
      if (previous) {
        const expected = previous.message
        if (expected.sourceRunId !== sourceRunId || expected.targetRunId !== message.targetRunId || expected.targetGeneration !== message.targetGeneration
          || expected.kind !== message.kind || expected.text !== message.text
          || ('questionId' in expected ? expected.questionId : null) !== ('questionId' in message ? message.questionId : null)
          || ('audience' in expected ? expected.audience : null) !== ('audience' in message ? message.audience : null)
          || ('origin' in expected ? expected.origin : null) !== ('origin' in message ? message.origin : null)
          || ('purpose' in expected ? expected.purpose : null) !== ('purpose' in message ? message.purpose : null)) {
          throw new ExecutionAdmissionError('conflict')
        }
        return
      }
      this.#options.assertRunAdmission?.(sourceRunId)
      this.#options.assertRunAdmission?.(message.targetRunId)
      this.#options.executions.assertCurrent(this.#fence(current))
      this.#options.executions.assertCurrent(this.#fence(target))
      if (current.run.rootRunId !== target.run.rootRunId || current.phase === 'closed' || current.phase === 'closing' || current.cancelRequestedAt
        || target.phase === 'closed' || target.phase === 'closing' || target.cancelRequestedAt
        || target.run.generation !== message.targetGeneration) {
        throw new ExecutionAdmissionError('stale')
      }
      await this.#options.events.append({ runId: sourceRunId, type: 'execution.mailbox.sent', payload: message })
    })
  }

  forward(callerRunId: string, targetRunId: string, inputSourceId: string) {
    const source = this.#require(callerRunId)
    const target = this.#options.executions.requirePublicWork(callerRunId, targetRunId)
    return this.#serializeRoots([source.run.rootRunId, target.run.rootRunId], async () => {
      const current = this.#require(callerRunId)
      const receiver = this.#options.executions.requirePublicWork(callerRunId, targetRunId)
      const input = this.#options.executions.findAcceptedUserInput(callerRunId, inputSourceId)
      if (!input)
        throw new ExecutionAdmissionError('unauthorized')
      const metadata = {
        runId: targetRunId,
        rootRunId: receiver.run.rootRunId,
        workId: receiver.work.workId,
        actorId: receiver.run.buddyId,
        inputSourceId,
        inputRunId: callerRunId,
        messageId: input.messageId,
        origin: 'user' as const,
      }
      const previous = this.#options.mailbox.find(input.messageId)
      if (previous) {
        const message = previous.message
        if (message.kind !== 'supplement' || message.origin !== 'user' || message.purpose
          || message.sourceRunId !== targetRunId || message.targetRunId !== targetRunId || message.text !== input.text) {
          throw new ExecutionAdmissionError('conflict')
        }
        return { ...metadata, status: 'accepted' as const, replayed: true, targetGeneration: message.targetGeneration, payloadHash: message.payloadHash, deliveryState: previous.state }
      }
      if (this.#stopped)
        throw new ExecutionAdmissionError('stale')
      this.#options.executions.assertCurrent(this.#fence(current))
      if (input.text === null)
        return { ...metadata, status: 'unsupported_input' as const, replayed: false }
      const chain = [receiver]
      while (chain.at(-1)!.run.parentRunId)
        chain.push(this.#require(chain.at(-1)!.run.parentRunId!))
      if (chain.some(record => record.phase === 'closing' || record.phase === 'closed' || record.cancelRequestedAt
        || !['queued', 'running'].includes(record.run.status))) {
        return { ...metadata, status: 'closed' as const, replayed: false, phase: receiver.phase, targetStatus: receiver.run.status }
      }
      this.#options.executions.assertCurrent(this.#fence(receiver))
      this.#options.assertRunAdmission?.(callerRunId)
      this.#options.assertRunAdmission?.(targetRunId)
      this.#options.availability?.assertRunExecutable(callerRunId)
      this.#options.availability?.assertRunExecutable(targetRunId)
      await this.#options.events.append({ runId: targetRunId, type: 'execution.mailbox.sent', payload: {
        kind: 'supplement',
        origin: 'user',
        messageId: input.messageId,
        text: input.text,
        targetRunId,
        targetGeneration: receiver.run.generation,
      } })
      const accepted = this.#options.mailbox.find(input.messageId)!
      return { ...metadata, status: 'accepted' as const, replayed: false, targetGeneration: accepted.message.targetGeneration, payloadHash: accepted.message.payloadHash, deliveryState: accepted.state }
    })
  }

  answerQuestion(sourceRunId: string | null, questionId: string, text: string, messageId?: string): Promise<void> {
    const question = this.#options.mailbox.findQuestion(questionId)
    if (!question || question.message.kind !== 'question')
      return Promise.reject(new ExecutionAdmissionError('stale'))
    const target = this.#require(question.message.sourceRunId)
    return this.#serialize(target.run.rootRunId, async () => {
      const current = this.#options.mailbox.findQuestion(questionId)
      if (!current || current.message.kind !== 'question'
        || (sourceRunId === null ? current.message.audience !== 'user' : current.message.audience === 'user' || current.message.targetRunId !== sourceRunId)) {
        throw new ExecutionAdmissionError('unauthorized')
      }
      if (current.answer) {
        if (current.answer.text !== text || (messageId && current.answer.messageId !== messageId))
          throw new ExecutionAdmissionError('conflict')
        return
      }
      if (!current.open)
        throw new ExecutionAdmissionError('stale')
      this.#options.assertRunAdmission?.(target.run.id)
      const receiver = this.#require(target.run.id)
      this.#options.executions.assertCurrent(this.#fence(receiver))
      await this.#options.events.append({ runId: sourceRunId ?? receiver.run.id, type: 'execution.mailbox.sent', payload: {
        messageId: messageId ?? `answer:${questionId}`,
        questionId,
        kind: 'answer',
        targetRunId: receiver.run.id,
        targetGeneration: receiver.run.generation,
        text,
      } })
    })
  }

  async waitForUser<T>(runId: string, wait: (signal: AbortSignal) => Promise<T>, signal: AbortSignal, deliveredMessageIds: readonly string[] = []): Promise<T | null> {
    await this.#options.mutations.waitForRun(runId, signal)
    const controller = new AbortController()
    const waitingSignal = AbortSignal.any([signal, controller.signal])
    const input = async () => {
      for (;;) {
        waitingSignal.throwIfAborted()
        const record = this.#require(runId)
        this.#options.executions.assertCurrent(this.#fence(record))
        const revision = this.#revision(record.run.rootRunId)
        if (this.#options.mailbox.listUnconsumed(runId).some(message => !deliveredMessageIds.includes(message.messageId) && !isExecutionProgress(message))
          || this.#inputs.get(runId)?.hasPendingSteering()) {
          return null
        }
        if (record.phase === 'working') {
          this.#options.executions.markWaiting(this.#fence(record))
          this.#changed(record.run.rootRunId)
        }
        await this.#wait(record.run.rootRunId, revision, waitingSignal)
      }
    }
    try {
      const result = await Promise.race([input(), wait(waitingSignal)])
      signal.throwIfAborted()
      return result
    }
    finally {
      controller.abort()
      if (!signal.aborted)
        await this.#claimWorking(runId, signal)
    }
  }

  async wait(runId: string, targetRunIds: readonly string[], timeoutMs: number, signal: AbortSignal, deliveredMessageIds: readonly string[] = []): Promise<'changed' | 'timedout'> {
    const deadline = AbortSignal.timeout(timeoutMs)
    const waitingSignal = AbortSignal.any([signal, deadline])
    try {
      await this.#options.mutations.waitForRun(runId, waitingSignal)
      for (;;) {
        signal.throwIfAborted()
        const caller = this.#require(runId)
        this.#options.executions.assertCurrent(this.#fence(caller))
        const revision = this.#revision(caller.run.rootRunId)
        const pending = this.#options.mailbox.listUnconsumed(runId).some(message =>
          !deliveredMessageIds.includes(message.messageId)
          && !isExecutionProgress(message)
          && (!targetRunIds.length || message.kind !== 'result' || targetRunIds.includes(message.sourceRunId)),
        )
        if (pending || this.#inputs.get(runId)?.hasPendingSteering() || targetRunIds.some(id => this.#require(id).phase === 'closed'))
          return 'changed'
        if (deadline.aborted)
          return 'timedout'
        if (caller.phase === 'working') {
          this.#options.executions.markWaiting(this.#fence(caller))
          this.#changed(caller.run.rootRunId)
        }
        await this.#wait(caller.run.rootRunId, revision, waitingSignal)
      }
    }
    catch (error) {
      if (!deadline.aborted || signal.aborted)
        throw error
      return 'timedout'
    }
    finally {
      if (!signal.aborted)
        await this.#claimWorking(runId, signal)
    }
  }

  async cancel(runId: string, errorCode: string, stop: (runId: string) => Promise<boolean>, onAccepted?: () => void): Promise<boolean> {
    const source = this.#options.executions.find(runId)
    if (!source || source.phase === 'closed')
      return false
    try {
      this.#options.availability?.assertRunExecutable(runId)
    }
    catch (error) {
      if (!(error instanceof RunEventCorruptionError)) {
        if (!(error instanceof RunEventLogUnavailableError))
          throw error
        const records = this.#options.executions.listTree(source.run.rootRunId)
        for (const record of records)
          this.#preparations.get(record.run.id)?.controller.abort(error)
        const stopped = await Promise.allSettled(records.map(record => stop(record.run.id)))
        const failures = stopped.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
        throw new AggregateError([error, ...failures], 'Execution cleanup could not settle an unavailable tree')
      }
    }
    const affected = await this.#serialize(source.run.rootRunId, async () => {
      const records = this.#options.executions.requestCancel(runId, new Date().toISOString())
      for (const record of records)
        this.#preparations.get(record.run.id)?.controller.abort()
      this.#changed(source.run.rootRunId)
      return records.filter(record => record.phase !== 'closed')
    })
    const stopping = Promise.allSettled(affected.map(async (record) => {
      const preparation = this.#preparations.get(record.run.id)
      const owned = await stop(record.run.id)
      if (preparation)
        await preparation.settled
      if (!owned)
        await this.#children.get(record.run.id)
    }))
    // The cancellation is recorded and every owner has been signalled. Cleanup retains ownership.
    onAccepted?.()
    const stopped = await stopping
    const failures = stopped.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    if (failures.length)
      throw new AggregateError(failures, 'Execution cleanup could not stop all owners')
    for (const record of affected.toReversed()) {
      if (await this.#recoverQuarantined(record.run.id))
        continue
      const current = this.#require(record.run.id)
      if (current.phase !== 'closed' && !this.#children.has(record.run.id))
        await this.finalize({ runId: record.run.id, cleanup: current.cleanupState === 'degraded' ? 'degraded' : 'completed', outcome: { status: 'cancelled', errorCode } })
    }
    return true
  }

  async failBeforeStart(runId: string, error: unknown, launch?: { planning: boolean, signal?: AbortSignal }): Promise<RunRecord> {
    if (error instanceof RunEventLogUnavailableError && (!(error instanceof RunEventCorruptionError) || error.runId !== runId))
      throw error
    const current = this.#options.executions.find(runId)
    if (!current)
      throw new ExecutionAdmissionError('stale')
    if (current.phase === 'closed')
      return current.run
    // A rejected duplicate launcher must not close the run owned by another preparation or runner.
    if (launch && current.phase !== 'queued' && (current.phase !== 'preparing' || !launch.signal || this.#preparations.get(runId)?.controller.signal !== launch.signal))
      throw error
    const cancelled = current.cancelRequestedAt || launch?.signal?.aborted
    return this.finalize({
      runId,
      cleanup: 'completed',
      ...(!cancelled && launch?.planning && error instanceof RejectedRunInput ? { failureStage: 'input_validation' } : {}),
      outcome: cancelled ? { status: 'cancelled', errorCode: 'RUN_CANCELLED' } : { status: 'failed', errorCode: readStableRunErrorCode(error) },
    })
  }

  async finalize(input: FinalizeExecutionInput): Promise<RunRecord> {
    try {
      return await this.#finalize(input)
    }
    catch (error) {
      if (!(error instanceof RunEventCorruptionError) || error.runId !== input.runId)
        throw error
      return this.#finalizeQuarantined(input.runId, error)
    }
  }

  async #finalizeQuarantined(runId: string, error: RunEventCorruptionError): Promise<RunRecord> {
    const source = this.#options.executions.find(runId)
    if (!source || !this.#options.recoverQuarantinedRun)
      throw error
    if (source.phase === 'closed')
      return source.run
    const affected = this.#options.executions.requestCancel(runId, new Date().toISOString())
    for (const record of affected)
      this.#preparations.get(record.run.id)?.controller.abort(error)
    const children = affected.filter(record => record.run.parentRunId === runId && record.phase !== 'closed')
    await Promise.all(children.map(child => this.cancel(child.run.id, 'RUN_CANCELLED', id => this.#options.stopExecution(id))))
    const result = await this.#recoverQuarantined(runId)
    if (!result)
      throw error
    return result
  }

  async #recoverQuarantined(runId: string): Promise<RunRecord | null> {
    try {
      this.#options.availability?.assertRunExecutable(runId)
      return null
    }
    catch (error) {
      if (!(error instanceof RunEventCorruptionError) || error.runId !== runId || !this.#options.recoverQuarantinedRun)
        throw error
      await this.#options.mutations.waitForRun(runId)
      this.#options.recoverQuarantinedRun(runId)
      const current = this.#options.executions.find(runId)
      if (!current || current.phase !== 'closed')
        throw error
      this.#closed(current)
      return current.run
    }
  }

  async #finalize(input: FinalizeExecutionInput): Promise<RunRecord> {
    const initial = this.#require(input.runId)
    if (initial.phase === 'closed')
      return initial.run
    if (initial.phase !== 'closing')
      await this.#prepareClose(input.runId, input.outcome, [])
    const effects = await this.#options.mutations.waitForRun(input.runId)
    return this.#serialize(initial.run.rootRunId, async () => {
      const current = this.#require(input.runId)
      if (current.phase === 'closed')
        return current.run
      if (current.phase !== 'closing')
        throw new ExecutionAdmissionError('pending')
      if (input.outcome.closingGeneration !== undefined && input.outcome.closingGeneration !== current.run.generation && !current.cancelRequestedAt)
        throw new ExecutionAdmissionError('stale')
      const degraded = input.cleanup === 'degraded' || effects.hazards.length > 0
        || (current.run.parentRunId === null && this.#options.executions.treeSummary(current.run.rootRunId).degraded)
      this.#options.executions.recordCleanup(input.runId, degraded ? 'degraded' : 'clean', degraded ? 'EXECUTION_CLEANUP_DEGRADED' : null)
      const outcome: RunExecutionOutcome = current.cancelRequestedAt
        ? { status: 'cancelled', errorCode: input.outcome.status === 'cancelled' ? input.outcome.errorCode : 'RUN_CANCELLED' }
        : input.outcome
      const errorCode = outcome.status === 'completed' ? null : outcome.status === 'cancelled' ? outcome.errorCode ?? 'RUN_CANCELLED' : outcome.errorCode
      const body = await this.#options.readResult(input.runId)
      const resultText = [outcome.status === 'completed' ? '' : `${outcome.status}: ${errorCode ?? 'RUN_CANCELLED'}`, degraded ? 'EXECUTION_CLEANUP_DEGRADED' : '', body].filter(Boolean).join('\n') || outcome.status
      const precedingEvents = current.run.parentRunId && current.resultMailboxId
        ? [{ runId: input.runId, type: 'execution.mailbox.sent', payload: {
            messageId: current.resultMailboxId,
            targetRunId: current.run.parentRunId,
            targetGeneration: current.admittedParentGeneration,
            kind: 'result' as const,
            text: previewExecutionResult(resultText, input.runId),
          } }]
        : []
      const result = await this.#options.lifecycle.finalize({
        runId: input.runId,
        status: outcome.status,
        errorCode,
        ...(outcome.status === 'failed' ? { errorMessage: outcome.errorMessage, launchFailure: outcome.launchFailure, failureStage: input.failureStage } : {}),
        completedAt: new Date().toISOString(),
        precedingEvents,
      })
      this.#closed(current)
      return result
    })
  }

  async #prepareClose(runId: string, outcome: RunExecutionOutcome, consumed: readonly ExecutionMailboxReceipt[]) {
    await this.#options.mutations.waitForRun(runId)
    const current = this.#require(runId)
    const prepared = await this.#serialize(current.run.rootRunId, async () => {
      let record = this.#require(runId)
      const stopChildren = record.cancelRequestedAt !== null || outcome.status !== 'completed'
      if (record.phase === 'closing')
        return { result: { kind: 'sealed' as const, closingGeneration: record.run.generation }, stopChildren }
      if (record.phase === 'closed')
        throw new ExecutionAdmissionError('stale')
      if (consumed.length && !record.cancelRequestedAt) {
        const receipts = this.#validateReceipts(runId, consumed).filter(receipt => this.#options.mailbox.find(receipt.messageId)?.state !== 'consumed')
        if (receipts.length)
          await this.#options.events.appendBatch(receipts.map(payload => ({ runId, type: 'execution.mailbox.consumed', payload })))
      }
      record = this.#require(runId)
      const mode = record.cancelRequestedAt || outcome.status === 'cancelled' ? 'cancel' : outcome.status === 'failed' ? 'failure' : 'success'
      try {
        if (mode === 'success' && this.#inputs.get(runId)?.hasPendingInput())
          throw new ExecutionAdmissionError('pending')
        const root = this.#options.executions.find(record.run.rootRunId)
        if (!root)
          throw new ExecutionAdmissionError('stale')
        const closing = this.#options.executions.beginClosing(executionFence(record, root), mode)
        this.#changed(record.run.rootRunId)
        return { result: { kind: 'sealed' as const, closingGeneration: closing.run.generation }, stopChildren }
      }
      catch (error) {
        if (!(error instanceof ExecutionAdmissionError) || error.code !== 'pending')
          throw error
        if (record.phase === 'working') {
          this.#options.executions.markWaiting(this.#fence(record))
          this.#changed(record.run.rootRunId)
        }
        return { result: { kind: 'pending' as const, revision: this.#revision(record.run.rootRunId) }, stopChildren: false }
      }
    })
    if (prepared.stopChildren) {
      const children = this.#options.executions.listChildren(current.run.rootRunId, runId).filter(child => child.phase !== 'closed')
      await Promise.all(children.map(child => this.cancel(child.run.id, 'RUN_CANCELLED', id => this.#options.stopExecution(id))))
      await Promise.all(children.flatMap(child => this.#children.has(child.run.id) ? [this.#children.get(child.run.id)!] : []))
    }
    return prepared.result
  }

  #validateReceipts(runId: string, receipts: readonly ExecutionMailboxReceipt[]): ExecutionMailboxReceipt[] {
    return receipts.map((receipt) => {
      const record = this.#options.mailbox.find(receipt.messageId)
      if (!record || record.message.targetRunId !== runId || record.message.sourceRunId !== receipt.sourceRunId
        || record.message.payloadHash !== receipt.payloadHash || (record.receipt && record.receipt.contextEntryId !== receipt.contextEntryId)) {
        throw new ExecutionAdmissionError('conflict')
      }
      return receipt
    })
  }

  async #claimWorking(runId: string, signal: AbortSignal): Promise<void> {
    for (;;) {
      signal.throwIfAborted()
      this.#options.assertRunAdmission?.(runId)
      const record = this.#require(runId)
      if (record.phase === 'working') {
        this.#options.executions.assertCurrent(this.#fence(record))
        return
      }
      try {
        this.#options.executions.claimWorking(this.#fence(record))
        this.#changed(record.run.rootRunId)
        return
      }
      catch (error) {
        if (!(error instanceof ExecutionAdmissionError) || error.code !== 'busy')
          throw error
        await this.#wait(record.run.rootRunId, this.#revision(record.run.rootRunId), signal)
      }
    }
  }

  #wait(rootRunId: string, afterRevision: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    if (this.#stopped)
      return Promise.reject(new DOMException('Execution runtime is stopping', 'AbortError'))
    return new Promise((resolve, reject) => {
      let subscription: { dispose: () => void } | undefined
      const abort = () => {
        subscription?.dispose()
        signal?.removeEventListener('abort', abort)
        reject(signal?.reason ?? new DOMException('Execution cancelled', 'AbortError'))
      }
      const finish = () => {
        subscription?.dispose()
        signal?.removeEventListener('abort', abort)
        resolve()
      }
      subscription = this.#changes.event((event) => {
        if (event.rootRunId === rootRunId)
          finish()
      })
      signal?.addEventListener('abort', abort, { once: true })
      if (this.#revisions.get(rootRunId) !== afterRevision)
        finish()
    })
  }

  #require(runId: string): ExecutionStateRecord {
    this.#options.availability?.assertRunExecutable(runId)
    const record = this.#options.executions.find(runId)
    if (!record)
      throw new ExecutionAdmissionError('stale')
    return record
  }

  #fence(record: ExecutionStateRecord) {
    return executionFence(record, this.#require(record.run.rootRunId))
  }

  #revision(rootRunId: string): number {
    const revision = this.#revisions.get(rootRunId)
    if (revision !== undefined)
      return revision
    this.#revisions.set(rootRunId, 0)
    return 0
  }

  #closed({ run }: ExecutionStateRecord): void {
    if (run.parentRunId === null) {
      this.#revisions.delete(run.rootRunId)
      this.#uncontainedShellRoots.delete(run.rootRunId)
    }
    this.#changed(run.rootRunId)
  }

  #changed(rootRunId: string): void {
    const revision = this.#revisions.get(rootRunId)
    if (revision !== undefined)
      this.#revisions.set(rootRunId, revision + 1)
    this.#changes.fire({ rootRunId })
  }

  #serializeRoots<T>(rootRunIds: string[], operation: () => Promise<T>): Promise<T> {
    const roots = [...new Set(rootRunIds)].sort()
    const next = (index: number): Promise<T> => index === roots.length
      ? operation()
      : this.#serialize(roots[index]!, () => next(index + 1))
    return next(0)
  }

  #serialize<T>(rootRunId: string, operation: () => Promise<T>): Promise<T> {
    const before = this.#tails.get(rootRunId) ?? Promise.resolve()
    const pending = before.catch(() => {}).then(operation)
    this.#tails.set(rootRunId, pending)
    void pending.finally(() => {
      if (this.#tails.get(rootRunId) === pending)
        this.#tails.delete(rootRunId)
    }).catch(() => {})
    return pending
  }

  async dispose(): Promise<void> {
    this.#stopped = true
    try {
      await this.cancelAll({}, id => this.#options.stopExecution(id))
    }
    finally {
      for (const preparation of this.#preparations.values())
        preparation.controller.abort()
      for (const rootRunId of this.#revisions.keys())
        this.#changed(rootRunId)
      await Promise.allSettled([...this.#children.values(), ...this.#tails.values()])
      this.#subscription.dispose()
      this.#revisions.clear()
      this.#changes.dispose()
    }
  }

  async cancelAll(filter: { conversationId?: string, runIds?: readonly string[] }, stop: (runId: string) => Promise<boolean>): Promise<number> {
    const requested = filter.runIds ? new Set(filter.runIds.map(id => this.#options.executions.find(id)?.run.rootRunId).filter((id): id is string => Boolean(id))) : null
    const pending = this.#options.listIncomplete()
    const roots = new Set(pending.filter(run => (!filter.conversationId || run.conversationId === filter.conversationId) && (!requested || requested.has(run.rootRunId))).map(run => run.rootRunId))
    const settled = await Promise.allSettled([...roots].map(id => this.cancel(id, 'RUN_CANCELLED', stop)))
    const failures = settled.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    if (failures.length)
      throw new AggregateError(failures, 'Execution cleanup could not settle every root')
    return roots.size
  }
}
