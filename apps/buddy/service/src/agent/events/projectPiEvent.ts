import type {
  AssistantMessage,
  AssistantMessageEvent,
  TextContent,
  ToolResultMessage,
} from '@earendil-works/pi-ai'
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent'
import type { ModelLaunchFailureRecord } from '../../../../shared/providers/modelLaunchFailure'
import type { BuddyAssistantTextPhase } from '../../../../shared/runs/assistantTextPhase'
import type { BuddyToolPresentation } from '../../../../shared/runs/runEventPresentation'
import type { BuddyRunProgress, BuddyRunRetry } from '../../../../shared/runs/runProgress'
import type { ModelRequestFailureCode } from '../../providers/modelRequestFailure'
import type { PiToolInputObservation } from './piToolInputProgress'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'

import { MAX_BUDDY_MESSAGE_TEXT_LENGTH } from '../../../../shared/conversation/buddyMessageContent'
import { buddyAssistantTextPhaseSchema } from '../../../../shared/runs/assistantTextPhase'
import { isToolFailureCode } from '../../../../shared/runs/toolFailure'
import { normalizeModelRequestFailure } from '../../providers/modelRequestFailure'
import { isAbandonedPiToolInput, observePiToolInput, PiToolInputProgress } from './piToolInputProgress'
import {
  createBuddyRunOutputs,
  createBuddyToolPresentation,
} from './toolPresentation'

export type BuddyProjectedEventType
  = 'context.compaction.cancelled'
    | 'context.compaction.completed'
    | 'context.compaction.failed'
    | 'context.compaction.started'
    | 'message.completed'
    | 'message.block.completed'
    | 'message.block.delta'
    | 'message.block.started'
    | 'message.delta'
    | 'message.started'
    | 'message.tool_result'
    | 'output.produced'
    | 'run.progress'
    | 'tool.phase'
    | 'tool.completed'
    | 'tool.denied'
    | 'tool.failed'
    | 'tool.preparing'
    | 'tool.started'
    | 'tool.updated'

export interface BuddyProjectedEvent {
  payload: unknown
  type: BuddyProjectedEventType
}

export interface PiEventProjection {
  events: BuddyProjectedEvent[]
  failureCode?: ModelRequestFailureCode | 'MODEL_REQUEST_ABORTED'
  failureMessage?: string
  launchFailure?: ModelLaunchFailureRecord
  sourceMessageId?: string
}

interface ToolCallState {
  arguments: unknown
  presentation: BuddyToolPresentation
  toolName: string
}

export interface PiEventProjectionState {
  assistantMessageId: string | null
  canonicalRoot?: string
  completedCommentaryBlockIndexes: Set<number>
  progress: BuddyRunProgress | null
  toolInputs: PiToolInputProgress
  toolCalls: Map<string, ToolCallState>
}

export interface AuthorizedToolExecution {
  arguments: unknown
  toolCallId: string
  toolName: string
}

export interface DeniedToolExecution {
  denialCode: string
  toolCallId: string
  toolName: string
}

type SessionMessage = Extract<AgentSessionEvent, { type: 'message_end' }>['message']

const MAX_DELTA_LENGTH = 64 * 1024
const TERMINAL_PRESENTATION_CHECKPOINT_INTERVAL = 16 * 1024
export function createPiEventProjectionState(
  options: { canonicalRoot?: string } = {},
): PiEventProjectionState {
  return {
    assistantMessageId: null,
    canonicalRoot: options.canonicalRoot,
    completedCommentaryBlockIndexes: new Set(),
    progress: null,
    toolInputs: new PiToolInputProgress(),
    toolCalls: new Map(),
  }
}

export function projectPiEvent(
  event: AgentSessionEvent,
  state: PiEventProjectionState,
  now = Date.now(),
): PiEventProjection {
  switch (event.type) {
    case 'agent_start':
      return progressProjection(state, 'preparing')
    case 'agent_settled':
      state.toolInputs.clear()
      return {
        ...progressProjection(state, 'idle', null, null),
        ...(event.aborted ? { failureCode: 'MODEL_REQUEST_ABORTED' as const } : {}),
      }
    case 'turn_start':
    case 'summarization_retry_attempt_start':
      state.toolInputs.clear()
      return progressProjection(state, 'model_requesting', null, state.progress?.retry ? { ...state.progress.retry, retryAt: null } : null)
    case 'auto_retry_start':
    case 'summarization_retry_scheduled':
      state.toolInputs.clear()
      return progressProjection(state, 'model_requesting', null, {
        attempt: event.attempt,
        maxAttempts: event.maxAttempts === Number.POSITIVE_INFINITY ? 'unlimited' : event.maxAttempts,
        retryAt: new Date(now + event.delayMs).toISOString(),
      })
    case 'auto_retry_end':
    case 'summarization_retry_finished':
      return progressProjection(state, state.progress?.phase ?? 'model_requesting', state.progress?.toolName ?? null, null, state.progress?.toolInput)
    case 'compaction_start':
      return {
        events: [{
          payload: { reason: event.reason },
          type: 'context.compaction.started',
        }],
      }
    case 'compaction_end':
      return projectCompactionEnd(event)
    case 'message_start':
      return projectMessageStart(event.message, state)
    case 'message_update': {
      const update = event.assistantMessageEvent
      const input = observePiToolInput(update)
      return input ? projectPiToolInput(input, state, now) : projectMessageUpdate(update, state)
    }
    case 'message_end':
      return projectMessageEnd(event.message, state)
    case 'tool_execution_start': {
      const presentation = createBuddyToolPresentation({
        arguments: event.args,
        canonicalRoot: state.canonicalRoot,
        toolName: event.toolName,
      })
      state.toolCalls.set(event.toolCallId, {
        arguments: event.args,
        presentation,
        toolName: event.toolName,
      })
      return {
        events: [
          {
            payload: {
              presentation,
              toolCallId: event.toolCallId,
              toolName: event.toolName,
            },
            type: 'tool.preparing',
          },
          ...progressProjection(state, 'preparing', event.toolName).events,
        ],
      }
    }
    case 'tool_execution_update': {
      const previous = state.toolCalls.get(event.toolCallId)
      const presentation = createBuddyToolPresentation({
        arguments: event.args,
        canonicalRoot: state.canonicalRoot,
        result: event.partialResult,
        previous: previous?.presentation,
        toolName: event.toolName,
      })
      state.toolCalls.set(event.toolCallId, {
        arguments: previous?.arguments ?? event.args,
        presentation,
        toolName: event.toolName,
      })
      const presentationUpdate = projectToolPresentationUpdate(
        previous?.presentation,
        presentation,
      )
      return {
        events: [
          ...(presentationUpdate
            ? [{
                payload: {
                  ...presentationUpdate,
                  toolCallId: event.toolCallId,
                  toolName: event.toolName,
                },
                type: 'tool.updated' as const,
              }]
            : []),
          ...progressProjection(state, 'tool_executing', event.toolName).events,
        ],
      }
    }
    case 'tool_execution_end': {
      const tool = state.toolCalls.get(event.toolCallId)
      state.toolCalls.delete(event.toolCallId)
      const presentation = createBuddyToolPresentation({
        arguments: tool?.arguments,
        canonicalRoot: state.canonicalRoot,
        isError: event.isError,
        result: event.result,
        toolName: event.toolName,
        previous: tool?.presentation,
      })
      const outputs = createBuddyRunOutputs({
        arguments: tool?.arguments,
        canonicalRoot: state.canonicalRoot,
        isError: event.isError,
        result: event.result,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
      })
      return {
        events: [
          {
            payload: {
              isError: event.isError,
              presentation,
              toolCallId: event.toolCallId,
              toolName: event.toolName,
            },
            type: 'tool.completed',
          },
          ...outputs.map(payload => ({
            payload,
            type: 'output.produced' as const,
          })),
        ],
      }
    }
  }
  return { events: [] }
}

export function projectToolExecutionAuthorized(
  event: AuthorizedToolExecution,
  state: PiEventProjectionState,
): PiEventProjection {
  const tool = state.toolCalls.get(event.toolCallId) ?? createToolCallState(event, state)
  state.toolCalls.set(event.toolCallId, tool)
  return {
    events: [
      {
        payload: {
          presentation: tool.presentation,
          toolCallId: event.toolCallId,
          toolName: tool.toolName,
        },
        type: 'tool.started',
      },
      ...progressProjection(state, 'tool_executing', tool.toolName).events,
    ],
  }
}

export function projectToolExecutionDenied(
  event: DeniedToolExecution,
): PiEventProjection {
  const failed = isToolFailureCode(event.denialCode)
  return {
    events: [{
      payload: {
        ...(failed ? { errorCode: event.denialCode } : { denialCode: event.denialCode }),
        toolCallId: event.toolCallId,
        toolName: event.toolName,
      },
      type: failed ? 'tool.failed' : 'tool.denied',
    }],
  }
}

function createToolCallState(
  event: AuthorizedToolExecution,
  state: PiEventProjectionState,
): ToolCallState {
  return {
    arguments: event.arguments,
    presentation: createBuddyToolPresentation({
      arguments: event.arguments,
      canonicalRoot: state.canonicalRoot,
      toolName: event.toolName,
    }),
    toolName: event.toolName,
  }
}

function projectToolPresentationUpdate(
  previous: BuddyToolPresentation | undefined,
  current: BuddyToolPresentation,
): Record<string, unknown> | null {
  if (
    previous?.card !== 'terminal'
    || current.card !== 'terminal'
    || previous.output === null
    || current.output === null
    || previous.command !== current.command
    || previous.cwd !== current.cwd
    || previous.description !== current.description
    || previous.exitCode !== current.exitCode
    || previous.signal !== current.signal
    || previous.shellDialect !== current.shellDialect
    || !current.output.startsWith(previous.output)
    || crossesTerminalPresentationCheckpoint(previous.output.length, current.output.length)
  ) {
    return { presentation: current }
  }
  if (previous.output === current.output && previous.truncated === current.truncated)
    return null
  return {
    presentationDelta: {
      card: 'terminal',
      outputDelta: current.output.slice(previous.output.length),
      outputStart: previous.output.length,
      truncated: current.truncated,
    },
  }
}

function crossesTerminalPresentationCheckpoint(previousLength: number, currentLength: number): boolean {
  return Math.floor(previousLength / TERMINAL_PRESENTATION_CHECKPOINT_INTERVAL)
    < Math.floor(currentLength / TERMINAL_PRESENTATION_CHECKPOINT_INTERVAL)
}

function projectCompactionEnd(
  event: Extract<AgentSessionEvent, { type: 'compaction_end' }>,
): PiEventProjection {
  if (event.result) {
    return {
      events: [{
        payload: {
          estimatedTokensAfter: event.result.estimatedTokensAfter ?? null,
          reason: event.reason,
          tokensBefore: event.result.tokensBefore,
          willRetry: event.willRetry,
        },
        type: 'context.compaction.completed',
      }],
    }
  }
  if (event.aborted) {
    return {
      events: [{
        payload: { reason: event.reason, willRetry: event.willRetry },
        type: 'context.compaction.cancelled',
      }],
    }
  }
  return {
    events: [{
      payload: {
        errorCode: 'COMPACTION_FAILED',
        reason: event.reason,
        willRetry: event.willRetry,
      },
      type: 'context.compaction.failed',
    }],
  }
}

function projectMessageStart(
  message: { role: string },
  state: PiEventProjectionState,
): PiEventProjection {
  if (message.role !== 'assistant')
    return { events: [] }
  const messageId = randomUUID()
  state.assistantMessageId = messageId
  state.toolInputs.clear()
  state.completedCommentaryBlockIndexes.clear()
  return {
    events: [
      {
        payload: { messageId, role: 'assistant' },
        type: 'message.started',
      },
      ...progressProjection(state, 'model_streaming').events,
    ],
  }
}

function progressProjection(
  state: PiEventProjectionState,
  phase: BuddyRunProgress['phase'],
  toolName: string | null = null,
  retry: BuddyRunRetry | null = state.progress?.retry ?? null,
  toolInput?: BuddyRunProgress['toolInput'],
): PiEventProjection {
  const progress: BuddyRunProgress = {
    phase,
    toolName: toolName?.slice(0, 256) || null,
    ...(retry ? { retry } : {}),
    ...(toolInput ? { toolInput } : {}),
  }
  if (
    state.progress?.phase === progress.phase
    && state.progress.toolName === progress.toolName
    && state.progress.toolInput?.toolCallId === toolInput?.toolCallId
    && state.progress.toolInput?.target === toolInput?.target
    && state.progress.toolInput?.argumentChars === toolInput?.argumentChars
    && state.progress.retry?.attempt === progress.retry?.attempt
    && state.progress.retry?.maxAttempts === progress.retry?.maxAttempts
    && state.progress.retry?.retryAt === progress.retry?.retryAt
  ) {
    return { events: [] }
  }
  state.progress = progress
  return {
    events: [{ payload: progress, type: 'run.progress' }],
  }
}

export function projectPiToolInput(
  input: PiToolInputObservation,
  state: PiEventProjectionState,
  now: number,
): PiEventProjection {
  const recovering = Boolean(state.progress?.retry && (input.deltaChars || input.type === 'toolcall_end'))
  const next = state.toolInputs.sample(input, now, state.canonicalRoot, recovering)
  if (input.unusable && state.progress?.phase === 'tool_input_generating'
    && state.progress.toolName === input.toolName && state.progress.toolInput?.toolCallId === input.toolCallId) {
    return progressProjection(state, 'model_streaming', null, null)
  }
  return next
    ? progressProjection(state, next.phase, next.toolName, recovering ? null : state.progress?.retry, next.toolInput)
    : { events: [] }
}

function projectMessageUpdate(
  event: AssistantMessageEvent,
  state: PiEventProjectionState,
): PiEventProjection {
  const content = projectMessageContentUpdate(event, state)
  let phase: BuddyRunProgress['phase'] | null = null
  if ((event.type === 'thinking_delta' || event.type === 'text_delta') && !event.delta)
    return content
  switch (event.type) {
    case 'thinking_start':
    case 'thinking_delta':
      phase = 'model_thinking'
      break
    case 'text_start':
    case 'text_delta':
      phase = resolvePiTextPhase(event.partial.content[event.contentIndex]) === 'commentary' ? 'model_streaming' : 'model_responding'
      break
    case 'thinking_end':
      phase = state.progress?.phase === 'model_thinking' ? 'model_streaming' : null
      break
    case 'text_end':
      phase = state.progress?.phase === 'model_responding' ? 'model_streaming' : null
      break
  }
  const retry = event.type === 'thinking_delta' || event.type === 'text_delta' ? null : state.progress?.retry
  return { events: [...content.events, ...(phase ? progressProjection(state, phase, null, retry).events : [])] }
}

function projectMessageContentUpdate(
  event: AssistantMessageEvent,
  state: PiEventProjectionState,
): PiEventProjection {
  const messageId = state.assistantMessageId ?? randomUUID()
  state.assistantMessageId = messageId
  if (event.type === 'thinking_start') {
    return {
      events: [{
        payload: {
          contentIndex: event.contentIndex,
          kind: 'reasoning',
          messageId,
        },
        type: 'message.block.started',
      }],
    }
  }
  if (event.type === 'thinking_delta' && event.delta) {
    return {
      events: [{
        payload: {
          contentIndex: event.contentIndex,
          delta: event.delta.slice(0, MAX_DELTA_LENGTH),
          kind: 'reasoning',
          messageId,
        },
        type: 'message.block.delta',
      }],
    }
  }
  if (event.type === 'thinking_end') {
    return {
      events: [{
        payload: {
          content: event.content.slice(0, MAX_BUDDY_MESSAGE_TEXT_LENGTH),
          contentIndex: event.contentIndex,
          kind: 'reasoning',
          messageId,
        },
        type: 'message.block.completed',
      }],
    }
  }
  if (event.type === 'text_start') {
    const phase = resolvePiTextPhase(event.partial.content[event.contentIndex])
    return {
      events: [{
        payload: {
          contentIndex: event.contentIndex,
          kind: 'text',
          messageId,
          ...(phase ? { phase } : {}),
        },
        type: 'message.block.started',
      }],
    }
  }
  if (event.type === 'text_delta' && event.delta) {
    const phase = resolvePiTextPhase(event.partial.content[event.contentIndex])
    return {
      events: splitPublicTextDelta(event.delta).map(delta => ({
        payload: { contentIndex: event.contentIndex, delta, messageId, ...(phase ? { phase } : {}) },
        type: 'message.delta',
      })),
    }
  }
  if (event.type === 'text_end') {
    const phase = resolvePiTextPhase(event.partial.content[event.contentIndex])
    if (phase !== 'commentary')
      return { events: [] }
    state.completedCommentaryBlockIndexes.add(event.contentIndex)
    return {
      events: [{
        payload: {
          content: event.content.slice(0, MAX_BUDDY_MESSAGE_TEXT_LENGTH),
          contentIndex: event.contentIndex,
          kind: 'text',
          messageId,
          phase,
        },
        type: 'message.block.completed',
      }],
    }
  }
  return { events: [] }
}

function projectMessageEnd(
  message: SessionMessage,
  state: PiEventProjectionState,
): PiEventProjection {
  if (message.role === 'assistant')
    return projectAssistantMessageEnd(message, state)
  if (message.role === 'toolResult')
    return projectToolMessageEnd(message)
  return { events: [] }
}

export function projectAssistantMessageEnd(
  message: AssistantMessage,
  state: PiEventProjectionState,
  retrying = false,
): PiEventProjection {
  const messageId = state.assistantMessageId ?? randomUUID()
  state.assistantMessageId = null
  state.toolInputs.clear()
  const textBlocks = message.content.flatMap((content, contentIndex) => (
    content.type === 'text'
      ? [{ content, contentIndex, phase: resolvePiTextPhase(content) }]
      : []
  ))
  const visibleBlocks = retrying ? [] : textBlocks
  const content = selectCompletedText(visibleBlocks)
  const phase = resolveCompletedTextPhase(visibleBlocks)
    ?? (message.stopReason === 'toolUse' && content.text.trim() ? 'commentary' : undefined)
  const commentaryEvents: BuddyProjectedEvent[] = textBlocks.flatMap((block) => {
    if (block.phase !== 'commentary' || (!retrying && state.completedCommentaryBlockIndexes.has(block.contentIndex)))
      return []
    return [{
      payload: {
        content: retrying ? '' : block.content.text.slice(0, MAX_BUDDY_MESSAGE_TEXT_LENGTH),
        contentIndex: block.contentIndex,
        kind: 'text',
        messageId,
        phase: block.phase,
      },
      type: 'message.block.completed' as const,
    }]
  })
  state.completedCommentaryBlockIndexes.clear()
  const modelFailure = message.stopReason === 'error'
    ? normalizeModelRequestFailure(message)
    : null
  const failureCode = modelFailure?.code
    ?? (message.stopReason === 'aborted' ? 'MODEL_REQUEST_ABORTED' : undefined)
  const stopReason = normalizeStopReason(message.stopReason)
  const abandonedInput = isAbandonedPiToolInput(state.progress, message)
  return {
    events: [
      ...commentaryEvents,
      {
        payload: {
          content: {
            ...content,
            modelId: message.model,
            providerId: message.provider,
          },
          messageId,
          ...(phase ? { phase } : {}),
          role: 'assistant',
          stopReason,
        },
        type: 'message.completed',
      },
      ...(abandonedInput ? progressProjection(state, 'idle', null, null).events : []),
    ],
    ...(failureCode ? { failureCode } : {}),
    ...(modelFailure?.message ? { failureMessage: modelFailure.message } : {}),
    ...(modelFailure?.launchFailure ? { launchFailure: modelFailure.launchFailure } : {}),
    sourceMessageId: messageId,
  }
}

interface ProjectedTextBlock {
  content: TextContent
  contentIndex: number
  phase: BuddyAssistantTextPhase | undefined
}

function splitPublicTextDelta(text: string): string[] {
  if (Buffer.byteLength(text) <= MAX_DELTA_LENGTH)
    return [text]
  const parts: string[] = []
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + Math.floor(MAX_DELTA_LENGTH / 3), text.length)
    if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(end)))
      end--
    parts.push(text.slice(start, end))
    start = end
  }
  return parts
}

function selectCompletedText(blocks: readonly ProjectedTextBlock[]): { text: string, truncated?: true } {
  const selected = blocks.some(block => block.phase === 'final_answer')
    ? blocks.filter(block => block.phase === 'final_answer')
    : blocks
  let text = ''
  for (const block of selected) {
    const remaining = MAX_BUDDY_MESSAGE_TEXT_LENGTH - text.length
    text += block.content.text.slice(0, remaining)
    if (block.content.text.length > remaining)
      return { text: text.replace(/[\uD800-\uDBFF]$/, ''), truncated: true }
  }
  return { text }
}

function resolveCompletedTextPhase(
  blocks: readonly ProjectedTextBlock[],
): BuddyAssistantTextPhase | undefined {
  if (blocks.some(block => block.phase === 'final_answer'))
    return 'final_answer'
  return blocks.length > 0 && blocks.every(block => block.phase === 'commentary')
    ? 'commentary'
    : undefined
}

function resolvePiTextPhase(
  content: AssistantMessage['content'][number] | undefined,
): BuddyAssistantTextPhase | undefined {
  if (content?.type !== 'text' || !content.textSignature)
    return undefined
  try {
    const signature = JSON.parse(content.textSignature) as unknown
    if (!signature || typeof signature !== 'object' || Array.isArray(signature))
      return undefined
    const record = signature as Record<string, unknown>
    if (record.v !== 1 || typeof record.id !== 'string')
      return undefined
    const phase = buddyAssistantTextPhaseSchema.safeParse(record.phase)
    return phase.success ? phase.data : undefined
  }
  catch {
    return undefined
  }
}

function projectToolMessageEnd(message: ToolResultMessage): PiEventProjection {
  const messageId = randomUUID()
  return {
    events: [{
      payload: {
        content: {
          isError: message.isError,
          toolCallId: message.toolCallId,
          toolName: message.toolName,
        },
        messageId,
        role: 'tool',
      },
      type: 'message.tool_result',
    }],
    sourceMessageId: messageId,
  }
}

function normalizeStopReason(reason: AssistantMessage['stopReason']): string {
  if (reason === 'error' || reason === 'aborted')
    return 'failed'
  if (reason === 'toolUse')
    return 'tool_use'
  if (reason === 'length')
    return 'length'
  if (reason === 'deferred')
    return 'deferred'
  return 'completed'
}
