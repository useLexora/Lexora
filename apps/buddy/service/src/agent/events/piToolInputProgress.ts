import type { AssistantMessage, AssistantMessageEvent } from '@earendil-works/pi-ai'
import type { BuddyRunProgress } from '../../../../shared/runs/runProgress'
import { redactSensitiveText } from '../../../../shared/permissions/approvalReviewPayload'
import { displayToolPath } from './toolPresentation'

const SAMPLE_INTERVAL_MS = 750
const SAMPLE_GROWTH_CHARS = 256

export interface PiToolInputObservation {
  type: 'toolcall_start' | 'toolcall_delta' | 'toolcall_end'
  contentIndex: number
  toolCallId?: string
  toolName: string | null
  path?: string
  deltaChars: number
  unusable: boolean
}

export function observePiToolInput(event: AssistantMessageEvent): PiToolInputObservation | null {
  if (event.type !== 'toolcall_start' && event.type !== 'toolcall_delta' && event.type !== 'toolcall_end')
    return null
  const block = event.type === 'toolcall_end' ? event.toolCall : event.partial.content[event.contentIndex]
  const call = block?.type === 'toolCall' ? block : undefined
  const toolName = call?.name && call.name.length <= 256 ? call.name : null
  const detailed = toolName === 'write' || toolName === 'edit' || toolName === 'codemode'
  const toolCallId = detailed && call?.id && call.id.length <= 1024 ? call.id : undefined
  const path = toolCallId && (toolName === 'write' || toolName === 'edit') ? call?.arguments.path : undefined
  return {
    type: event.type,
    contentIndex: event.contentIndex,
    toolName,
    toolCallId,
    path: typeof path === 'string' && path.length <= 1024 && path.trim() && !/\p{Cc}/u.test(path) ? path : undefined,
    deltaChars: event.type === 'toolcall_delta' ? event.delta.length : 0,
    unusable: event.type === 'toolcall_end' && (call?.argumentsError !== undefined || preventsDispatch(event.partial.stopReason)),
  }
}

function preventsDispatch(reason: AssistantMessage['stopReason']): boolean {
  return reason === 'length' || reason === 'aborted' || reason === 'error'
}

export function isAbandonedPiToolInput(progress: BuddyRunProgress | null, message: AssistantMessage): boolean {
  if (progress?.phase === 'tool_input_generating')
    return true
  if (progress?.phase !== 'tool_input_ready')
    return false
  return preventsDispatch(message.stopReason) || !message.content.some(block => (
    block.type === 'toolCall' && block.argumentsError === undefined && block.name === progress.toolName
    && (!progress.toolInput || block.id === progress.toolInput.toolCallId)
  ))
}

interface InputSample {
  toolName: string | null
  toolCallId?: string
  chars: number
  publishedChars: number
  publishedAt: number
  publishedPath?: string
  publishedTarget: boolean
}

export class PiToolInputProgress {
  readonly #streams = new Map<number, InputSample>()

  clear(): void {
    this.#streams.clear()
  }

  sample(observation: PiToolInputObservation, now: number, canonicalRoot: string | undefined, recovering: boolean): BuddyRunProgress | null {
    const { type, contentIndex, deltaChars, toolCallId, toolName, path } = observation
    let stream = this.#streams.get(contentIndex)
    if (type === 'toolcall_start' || (stream?.toolCallId && toolCallId && stream.toolCallId !== toolCallId))
      stream = undefined
    if (type === 'toolcall_delta' && !deltaChars && !toolName)
      return null
    const newIdentity = !stream || stream.toolName !== toolName || stream.toolCallId !== toolCallId
    stream ??= { toolName, toolCallId, chars: 0, publishedChars: 0, publishedAt: now, publishedTarget: false }
    stream.chars = Math.min(Number.MAX_SAFE_INTEGER, stream.chars + deltaChars)
    if (type === 'toolcall_end') {
      this.#streams.delete(contentIndex)
      if (observation.unusable)
        return null
    }
    else {
      this.#streams.set(contentIndex, stream)
      const sizeChanged = stream.chars - stream.publishedChars >= SAMPLE_GROWTH_CHARS
      const pathChanged = stream.publishedPath !== path
      const firstDetails = (path && !stream.publishedTarget) || (sizeChanged && !stream.publishedChars)
      const sampleDue = toolCallId && (firstDetails || (now - stream.publishedAt >= SAMPLE_INTERVAL_MS && (sizeChanged || pathChanged)))
      if (!newIdentity && !recovering && !sampleDue)
        return null
    }
    stream.toolName = toolName
    stream.toolCallId = toolCallId
    stream.publishedChars = stream.chars
    stream.publishedAt = now
    stream.publishedPath = path
    stream.publishedTarget ||= Boolean(path)
    const target = path ? redactSensitiveText(displayToolPath(path, canonicalRoot)) : undefined
    return {
      phase: type === 'toolcall_end' ? 'tool_input_ready' : 'tool_input_generating',
      toolName,
      ...(toolCallId
        ? {
            toolInput: {
              toolCallId,
              ...(target && target.length <= 1024 ? { target } : {}),
              ...(stream.chars ? { argumentChars: stream.chars } : {}),
            },
          }
        : {}),
    }
  }
}
