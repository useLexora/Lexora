export interface ChatMessageScrollMetrics {
  clientHeight: number
  scrollHeight: number
  scrollTop: number
}

export interface ChatMessageScrollAnchor {
  rowKey?: string
  rowSize?: number
  contentOffsetTop?: number
  messageId: string
  messageOffsetTop: number
  metrics: ChatMessageScrollMetrics
}

export type ChatReadingPositions = Map<string, ChatMessageScrollAnchor | null>

export interface ChatSearchPosition {
  query: string
  index: number
  signal?: AbortSignal
}

interface ChatMessageViewportHandle {
  prepareTurnReplacement: (messageId: string, following: boolean) => void
  finishTurnReplacement: () => void
  captureScrollAnchor: () => ChatMessageScrollAnchor | null
  hasScrollAnchor: (anchor: ChatMessageScrollAnchor) => boolean
  readScrollMetrics: () => ChatMessageScrollMetrics | null
  restoreScrollAnchor: (anchor: ChatMessageScrollAnchor) => ChatMessageScrollMetrics | null
  scrollToResult: (resultRunId: string, current: () => boolean) => ChatMessageScrollMetrics | null
  scrollToMessage: (messageId: string, behavior?: ScrollBehavior, search?: ChatSearchPosition) => ChatMessageScrollMetrics | null
  scrollToTail: () => ChatMessageScrollMetrics | null
}

export interface BuddyChatMessageListHandle extends ChatMessageViewportHandle {
  highlightMessage: (messageId: string) => void
}

export interface BuddyChatTranscriptViewportHandle extends ChatMessageViewportHandle {
  scrollBy: (deltaY: number) => void
}

export function createChatFrameTask(
  task: () => void,
  requestFrame: (callback: FrameRequestCallback) => number,
  cancelFrame: (frameId: number) => void,
) {
  let frameId: number | null = null

  return {
    cancel() {
      if (frameId === null)
        return
      cancelFrame(frameId)
      frameId = null
    },
    schedule() {
      if (frameId !== null)
        return
      frameId = requestFrame(() => {
        frameId = null
        task()
      })
    },
  }
}

const CHAT_TAIL_TOLERANCE_PX = 48

export function isNearChatTail(metrics: ChatMessageScrollMetrics): boolean {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <= CHAT_TAIL_TOLERANCE_PX
}

export function resolvePrependedChatScrollTop(
  anchor: ChatMessageScrollMetrics,
  current: ChatMessageScrollMetrics,
): number {
  const nextTop = anchor.scrollTop + current.scrollHeight - anchor.scrollHeight
  return Math.min(Math.max(0, nextTop), Math.max(0, current.scrollHeight - current.clientHeight))
}
