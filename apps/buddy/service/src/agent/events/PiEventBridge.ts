import type { ApplicationDiagnosticReporter } from '../../../../shared/diagnostics/applicationDiagnostic'
import type { ToolExecutionPhaseChange, ToolExecutionTiming } from '../../../../shared/runs/toolExecutionPhase'
import type { RunEventWriter } from '../../events/RunEventPorts'
import type { BuddyUsagePurpose } from '../../usage/recordPiUsage'
import type { UsageService } from '../../usage/UsageService'
import type { AgentSessionEvent, CompactionResult } from '../contracts/session'
import type { BuddySessionEventSource } from '../sessions/ReusableBuddySession'
import type { PiToolInputObservation } from './piToolInputProgress'
import type { BuddyProjectedEvent, PiEventProjection } from './projectPiEvent'
import { safeDiagnosticReporter } from '../../../../shared/diagnostics/applicationDiagnostic'
import { RunEventLogUnavailableError } from '../../events/RunEventFailure'
import { isShellToolName } from '../extensions/piBuiltinTools'
import { inputObserver } from '../native/contextHandlers'
import { BufferedRunEventWriter } from './BufferedRunEventWriter'
import { PiApplicationObserver } from './PiApplicationObserver'
import { observePiToolInput } from './piToolInputProgress'
import {
  createPiEventProjectionState,
  projectAssistantMessageEnd,
  projectPiEvent,
  projectPiToolInput,
  projectToolExecutionAuthorized,
  projectToolExecutionDenied,
} from './projectPiEvent'

type PiEventLog = RunEventWriter
type PiUsageService = Pick<UsageService, 'record' | 'recordMessage'>
type PiToolExecutionUpdateEvent = Extract<AgentSessionEvent, { type: 'tool_execution_update' }>

const TERMINAL_TOOL_UPDATE_WINDOW_MS = 25

export interface CreatePiEventChannelInput {
  conversationId?: string
  branchId?: string
  canonicalRoot: string
  model: string
  provider: string
  runId: string
  session: BuddySessionEventSource
  timestamp: () => string
}

export interface PiToolExecutionAuthorizedEvent {
  arguments: unknown
  toolCallId: string
  toolName: string
}

export interface PiToolExecutionDeniedEvent {
  denialCode: string
  toolCallId: string
  toolName: string
}

export interface PiEventBridgeSettlement {
  eventError: unknown | null
  writerError: unknown | null
}

export type PiTurnEventOutcome = Pick<PiEventProjection, 'failureCode' | 'failureMessage' | 'launchFailure'>

interface PiEventChannel {
  flush: () => Promise<void>
  settle: () => Promise<PiEventBridgeSettlement>
  subscribe: () => () => void
}

export interface PiTurnEventChannel extends PiEventChannel {
  projectToolExecutionPhase: (event: ToolExecutionPhaseChange) => void
  readonly outcome: PiTurnEventOutcome
  projectToolExecutionAuthorized: (
    event: PiToolExecutionAuthorizedEvent,
  ) => Promise<void>
  projectToolExecutionDenied: (
    event: PiToolExecutionDeniedEvent,
  ) => Promise<void>
}

export interface PiCompactionEventChannel extends PiEventChannel {
  recordCompactionResult: (result: CompactionResult) => Promise<void>
}

export interface PiEventBridgeOptions {
  record?: ApplicationDiagnosticReporter
  eventLog: PiEventLog
  usage: PiUsageService
}

export class PiEventBridge {
  readonly #record: ApplicationDiagnosticReporter
  readonly #eventLog: PiEventLog
  readonly #usage: PiUsageService

  constructor(options: PiEventBridgeOptions) {
    this.#record = safeDiagnosticReporter(options.record)
    this.#eventLog = options.eventLog
    this.#usage = options.usage
  }

  createTurn(input: CreatePiEventChannelInput): PiTurnEventChannel {
    return new ActivePiEventChannel({
      ...input,
      eventLog: this.#eventLog,
      recordEventUsage: true,
      record: this.#record,
      usage: this.#usage,
    })
  }

  createCompaction(input: CreatePiEventChannelInput): PiCompactionEventChannel {
    return new ActivePiEventChannel({
      ...input,
      eventLog: this.#eventLog,
      recordEventUsage: false,
      record: this.#record,
      usage: this.#usage,
    })
  }
}

interface ActivePiEventChannelOptions extends CreatePiEventChannelInput {
  record: ApplicationDiagnosticReporter
  eventLog: PiEventLog
  recordEventUsage: boolean
  usage: PiUsageService
}

class ActivePiEventChannel implements PiCompactionEventChannel, PiTurnEventChannel {
  readonly #observer: PiApplicationObserver
  readonly #eventLog: PiEventLog
  readonly #eventWriter: BufferedRunEventWriter
  readonly #model: string
  readonly #projectionState: ReturnType<typeof createPiEventProjectionState>
  readonly #provider: string
  readonly #recordEventUsage: boolean
  readonly #runId: string
  readonly #session: BuddySessionEventSource
  readonly #timestamp: () => string
  readonly #usage: PiUsageService
  readonly #toolPhases = new Map<string, ToolExecutionTiming & { since: number }>()
  #eventTail = Promise.resolve()
  #outcome: PiTurnEventOutcome = {}
  #pendingFailedMessage?: Extract<AgentSessionEvent, { type: 'message_end' }>
  #pendingTerminalToolUpdates = new Map<string, PiToolExecutionUpdateEvent>()
  #terminalToolUpdateTimer: NodeJS.Timeout | undefined

  constructor(options: ActivePiEventChannelOptions) {
    this.#observer = new PiApplicationObserver({ ...options, report: options.record })
    this.#eventLog = options.eventLog
    this.#eventWriter = new BufferedRunEventWriter(
      options.eventLog,
      options.runId,
      options.timestamp,
    )
    this.#model = options.model
    this.#projectionState = createPiEventProjectionState({
      canonicalRoot: options.canonicalRoot,
    })
    this.#provider = options.provider
    this.#recordEventUsage = options.recordEventUsage
    this.#runId = options.runId
    this.#session = options.session
    this.#timestamp = options.timestamp
    this.#usage = options.usage
  }

  get outcome(): PiTurnEventOutcome {
    return { ...this.#outcome }
  }

  async flush(): Promise<void> {
    this.#flushPendingTerminalToolUpdates()
    this.#finishFailedMessage(false)
    await this.#eventTail
    await this.#eventWriter.drain()
  }

  projectToolExecutionPhase(event: ToolExecutionPhaseChange): void {
    const now = performance.now()
    const previous = event.phase === 'authorizing' ? undefined : this.#toolPhases.get(event.toolCallId)
    if (previous?.phase === 'finished' && (event.phase !== 'finished' || previous.outcome || !event.outcome))
      return
    if (previous?.phase === event.phase && previous.outcome === event.outcome && JSON.stringify(previous.waitingFor) === JSON.stringify(event.waitingFor))
      return
    const durations = { ...previous?.durations }
    if (previous && previous.phase !== 'finished')
      durations[previous.phase] = (durations[previous.phase] ?? 0) + Math.max(0, now - previous.since)
    const timing: ToolExecutionTiming = { phase: event.phase, durations, executionBasis: event.executionBasis ?? previous?.executionBasis, ...(event.waitingFor ? { waitingFor: event.waitingFor } : {}), ...(event.outcome ? { outcome: event.outcome } : {}) }
    this.#toolPhases.set(event.toolCallId, { ...timing, since: now })
    this.#eventWriter.append({ type: 'tool.phase', payload: { toolCallId: event.toolCallId, toolName: event.toolName, timing } })
  }

  async projectToolExecutionAuthorized(
    event: PiToolExecutionAuthorizedEvent,
  ): Promise<void> {
    await this.flush()
    const projected = projectToolExecutionAuthorized(event, this.#projectionState)
    this.#appendProjectedEvents(projected.events)
    await this.#eventWriter.drain()
    this.#observer.authorized(event.toolCallId)
    this.projectToolExecutionPhase({ ...event, phase: 'preparing' })
  }

  async projectToolExecutionDenied(
    event: PiToolExecutionDeniedEvent,
  ): Promise<void> {
    await this.flush()
    this.#eventWriter.appendBatch(projectToolExecutionDenied(event).events)
    await this.#eventWriter.drain()
    this.#observer.denied(event.toolCallId, event.denialCode)
    this.projectToolExecutionPhase({ ...event, phase: 'finished' })
  }

  async recordCompactionResult(result: CompactionResult): Promise<void> {
    await this.#recordUsageWithDegradation('compaction', () => (
      this.#recordCompactionResultUsage(result)
    ))
  }

  async settle(): Promise<PiEventBridgeSettlement> {
    this.#flushPendingTerminalToolUpdates()
    this.#finishFailedMessage(false)
    const eventError = await settledError(this.#eventTail)
    const writerError = await settledError(this.#eventWriter.drain())
    this.#observer.settle()
    return { eventError, writerError }
  }

  subscribe(): () => void {
    return this.#session.subscribe(inputObserver((event) => {
      this.#observer.handle(event)
      if (isTerminalToolExecutionUpdate(event)) {
        this.#queueTerminalToolUpdate(event)
        return
      }
      this.#flushPendingTerminalToolUpdates()
      if (event.type === 'agent_end' || event.type === 'agent_settled' || event.type === 'message_start' || event.type === 'message_end')
        this.#finishFailedMessage(event.type === 'agent_end' && event.willRetry)
      // Pi announces the retry decision at agent_end, after the failed message_end.
      if (event.type === 'message_end' && event.message.role === 'assistant' && event.message.stopReason === 'error' && event.message.content.some(block => block.type === 'text')) {
        this.#pendingFailedMessage = event
        return
      }
      this.#enqueueEvent(event)
    }))
  }

  #queueWork(work: () => void | Promise<void>): void {
    this.#eventTail = this.#eventTail.then(work)
    // Native events can arrive in separate event-loop ticks. Observe rejection
    // immediately and keep the rejected tail for drain() and settle().
    void this.#eventTail.catch(() => {})
  }

  #finishFailedMessage(retrying: boolean): void {
    const pending = this.#pendingFailedMessage
    if (!pending)
      return
    this.#pendingFailedMessage = undefined
    this.#queueWork(() => this.#handleEvent(pending, Date.now(), retrying))
  }

  #enqueueEvent(event: AgentSessionEvent): void {
    const observedAt = Date.now()
    // Pi shares the mutable partial message across updates; queue only the observed input metadata.
    const input = event.type === 'message_update' ? observePiToolInput(event.assistantMessageEvent) : null
    if (input)
      return this.#enqueueToolInput(input, observedAt)
    const message = this.#recordEventUsage && event.type === 'message_start' && event.message.role === 'assistant'
      ? event.message
      : null
    const estimate = message ? this.#session.getContextUsageEstimate?.() : null
    const contextUsage = estimate && estimate.totalTokens > 0 && message
      ? { ...estimate, model: message.model, provider: message.provider }
      : null
    this.#queueWork(async () => {
      await this.#handleEvent(event, observedAt)
      if (contextUsage) {
        await this.#eventWriter.drain()
        await this.#eventLog.append({
          runId: this.#runId,
          type: 'context.usage.updated',
          payload: contextUsage,
        })
      }
    })
  }

  #enqueueToolInput(input: PiToolInputObservation, observedAt: number): void {
    this.#queueWork(() => {
      this.#appendProjectedEvents(projectPiToolInput(input, this.#projectionState, observedAt).events)
    })
  }

  #flushPendingTerminalToolUpdates(): void {
    if (this.#terminalToolUpdateTimer) {
      clearTimeout(this.#terminalToolUpdateTimer)
      this.#terminalToolUpdateTimer = undefined
    }
    if (this.#pendingTerminalToolUpdates.size === 0)
      return
    const updates = [...this.#pendingTerminalToolUpdates.values()]
    this.#pendingTerminalToolUpdates.clear()
    for (const event of updates)
      this.#enqueueEvent(event)
    this.#queueWork(() => this.#eventWriter.drain())
  }

  #queueTerminalToolUpdate(event: PiToolExecutionUpdateEvent): void {
    this.#pendingTerminalToolUpdates.delete(event.toolCallId)
    this.#pendingTerminalToolUpdates.set(event.toolCallId, event)
    if (this.#terminalToolUpdateTimer)
      return
    this.#terminalToolUpdateTimer = setTimeout(
      () => this.#flushPendingTerminalToolUpdates(),
      TERMINAL_TOOL_UPDATE_WINDOW_MS,
    )
    this.#terminalToolUpdateTimer.unref()
  }

  async #handleEvent(event: AgentSessionEvent, observedAt: number, retrying = false): Promise<void> {
    const projected = retrying && event.type === 'message_end' && event.message.role === 'assistant'
      ? projectAssistantMessageEnd(event.message, this.#projectionState, true)
      : projectPiEvent(event, this.#projectionState, observedAt)
    if (projected.failureCode) {
      const { failureCode, failureMessage, launchFailure } = projected
      this.#outcome = { failureCode, failureMessage, launchFailure }
    }
    else if ((event.type === 'message_end' && event.message.role === 'assistant') || (event.type === 'auto_retry_end' && event.success)) {
      this.#outcome = {}
    }
    else if (event.type === 'auto_retry_start') {
      delete this.#outcome.launchFailure
    }
    if (event.type === 'tool_execution_end')
      this.projectToolExecutionPhase({ toolCallId: event.toolCallId, toolName: event.toolName, phase: 'finished' })
    this.#appendProjectedEvents(projected.events)
    if (event.type === 'tool_execution_start')
      this.projectToolExecutionPhase({ toolCallId: event.toolCallId, toolName: event.toolName, phase: 'authorizing' })
    if (this.#recordEventUsage)
      await this.#recordUsageFromEvent(event, projected.sourceMessageId)
  }

  #appendProjectedEvents(events: readonly BuddyProjectedEvent[]): void {
    this.#eventWriter.appendBatch(events.map((event) => {
      if (event.type !== 'tool.preparing' && event.type !== 'tool.started' && event.type !== 'tool.completed')
        return event
      const payload = event.payload
      if (!payload || typeof payload !== 'object' || !('toolName' in payload) || typeof payload.toolName !== 'string')
        return event
      const toolLabel = this.#session.getToolLabel?.(payload.toolName)?.trim().slice(0, 256)
      return toolLabel ? { ...event, payload: { ...payload, toolLabel } } : event
    }))
  }

  async #recordUsageFromEvent(
    event: AgentSessionEvent,
    sourceMessageId: string | undefined,
  ): Promise<void> {
    if (event.type === 'entry_appended' && event.entry.type === 'usage' && event.entry.kind === 'cache_warm') {
      const { entry } = event
      await this.#eventWriter.drain()
      await this.#recordUsageWithDegradation('cache_warm', () => this.#usage.record({
        createdAt: entry.timestamp,
        model: entry.model,
        provider: entry.provider,
        purpose: 'cache_warm',
        runId: this.#runId,
        sourceEntryId: entry.id,
        usage: entry.usage,
      }))
    }
    if (event.type === 'message_end' && sourceMessageId) {
      const message = event.message
      const purpose = message.role === 'assistant'
        ? 'turn'
        : message.role === 'toolResult' && message.usage
          ? 'tool'
          : null
      if (purpose) {
        await this.#eventWriter.drain()
        const usageRecord = await this.#recordUsageWithDegradation(purpose, () => (
          this.#usage.recordMessage({
            createdAt: this.#timestamp(),
            fallbackModel: this.#model,
            fallbackProvider: this.#provider,
            message,
            runId: this.#runId,
            sourceMessageId,
          })
        ))
        if (purpose === 'turn' && usageRecord) {
          const contextTokens = usageRecord.inputTokens
            + usageRecord.cacheReadTokens
            + usageRecord.cacheWriteTokens
            || Math.max(0, usageRecord.totalTokens - usageRecord.outputTokens)
          const breakdown = await this.#session.getContextUsageBreakdown?.(contextTokens)
          if (breakdown) {
            await this.#eventLog.append({
              payload: {
                ...breakdown,
                model: usageRecord.model,
                provider: usageRecord.provider,
                totalTokens: contextTokens,
              },
              runId: this.#runId,
              type: 'context.usage.updated',
            })
          }
        }
      }
    }
    if (event.type === 'compaction_end') {
      const result = event.result
      if (result?.usage) {
        await this.#eventWriter.drain()
        await this.#recordUsageWithDegradation('compaction', () => (
          this.#recordCompactionResultUsage(result)
        ))
      }
    }
  }

  async #recordUsageWithDegradation<TResult>(
    purpose: BuddyUsagePurpose,
    record: () => Promise<TResult>,
  ): Promise<TResult | null> {
    try {
      return await record()
    }
    catch (error) {
      if (error instanceof RunEventLogUnavailableError)
        throw error
      await this.#eventLog.append({
        payload: {
          errorCode: 'USAGE_RECORDING_FAILED',
          purpose,
        },
        runId: this.#runId,
        type: 'usage.recording.degraded',
      })
      return null
    }
  }

  #recordCompactionResultUsage(
    result: CompactionResult,
  ): ReturnType<UsageService['record']> {
    if (!result.usage)
      return Promise.resolve(null)
    return this.#usage.record({
      createdAt: this.#timestamp(),
      model: this.#model,
      provider: this.#provider,
      purpose: 'compaction',
      runId: this.#runId,
      sourceEntryId: `compaction:${result.firstKeptEntryId}`,
      usage: result.usage,
    })
  }
}

function isTerminalToolExecutionUpdate(
  event: AgentSessionEvent,
): event is PiToolExecutionUpdateEvent {
  return event.type === 'tool_execution_update' && (isShellToolName(event.toolName) || event.toolName === 'lexora_host_shell')
}

async function settledError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
    return null
  }
  catch (error) {
    return error
  }
}
