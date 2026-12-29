import type { ChatMessageScrollMetrics } from '@/modules/tasks/widgets/transcript/chatMessageViewport'

import { isNearChatTail } from '@/modules/tasks/widgets/transcript/chatMessageViewport'

export {
  isNearChatTail,
  resolvePrependedChatScrollTop,
} from '@/modules/tasks/widgets/transcript/chatMessageViewport'

export type ChatScrollOwnership = 'detached' | 'following' | 'returning'

export interface ChatScrollState {
  observedTop: number
  ownership: ChatScrollOwnership
}

export interface ObservedChatScroll {
  movedByReader: boolean
  state: ChatScrollState
}

export interface ObserveChatScrollOptions {
  userInitiated?: boolean
}

const CHAT_SCROLL_POSITION_EPSILON_PX = 0.5

export function createChatScrollState(): ChatScrollState {
  return {
    observedTop: 0,
    ownership: 'following',
  }
}

export function beginReturningToChatTail(state: ChatScrollState): ChatScrollState {
  return {
    ...state,
    ownership: 'returning',
  }
}

export function detachChatScroll(state: ChatScrollState): ChatScrollState {
  return {
    ...state,
    ownership: 'detached',
  }
}

export function resetChatScrollToTail(metrics?: ChatMessageScrollMetrics | null): ChatScrollState {
  return {
    observedTop: metrics?.scrollTop ?? 0,
    ownership: 'following',
  }
}

export function observeChatScroll(
  state: ChatScrollState,
  metrics: ChatMessageScrollMetrics,
  options?: ObserveChatScrollOptions,
): ObservedChatScroll {
  const isTail = isNearChatTail(metrics)
  const floor = Math.max(0, metrics.scrollHeight - metrics.clientHeight)
  const expectedTop = Math.min(state.observedTop, floor)
  const movedByPosition = Math.abs(metrics.scrollTop - expectedTop)
    > CHAT_SCROLL_POSITION_EPSILON_PX
  const movedUp = metrics.scrollTop < expectedTop - CHAT_SCROLL_POSITION_EPSILON_PX
  const movedByReader = (options?.userInitiated ?? movedByPosition) && (movedUp || !isTail)
  const returnedByReader = options?.userInitiated
    && metrics.scrollTop > expectedTop + CHAT_SCROLL_POSITION_EPSILON_PX
    && isAtChatTail(metrics)

  let ownership: ChatScrollOwnership
  if (movedByReader) {
    ownership = 'detached'
  }
  else if (returnedByReader) {
    ownership = 'following'
  }
  else {
    ownership = resolveChatTailOwnership(state.ownership, metrics)
  }

  return {
    movedByReader,
    state: {
      observedTop: metrics.scrollTop,
      ownership,
    },
  }
}

export function recordProgrammaticChatScroll(
  state: ChatScrollState,
  metrics: ChatMessageScrollMetrics,
): ChatScrollState {
  return {
    observedTop: metrics.scrollTop,
    ownership: resolveChatTailOwnership(state.ownership, metrics),
  }
}

export function reconcileChatScrollOwnership(
  state: ChatScrollState,
  metrics: ChatMessageScrollMetrics,
): ChatScrollState {
  const ownership = resolveChatTailOwnership(state.ownership, metrics)
  if (ownership !== state.ownership)
    return { observedTop: metrics.scrollTop, ownership }
  const observedTop = Math.min(state.observedTop, Math.max(0, metrics.scrollHeight - metrics.clientHeight))
  return observedTop === state.observedTop ? state : { observedTop, ownership }
}

function resolveChatTailOwnership(
  ownership: ChatScrollOwnership,
  metrics: ChatMessageScrollMetrics,
): ChatScrollOwnership {
  return ownership === 'returning' && isNearChatTail(metrics) ? 'following' : ownership
}

export function isAtChatTail(metrics: ChatMessageScrollMetrics): boolean {
  return metrics.scrollHeight - metrics.clientHeight - metrics.scrollTop <= CHAT_SCROLL_POSITION_EPSILON_PX
}
