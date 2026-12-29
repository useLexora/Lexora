import type { TaskResultIntent } from '../../contracts'
import type { BuddyChatMessageListHandle, ChatMessageScrollAnchor, ChatMessageScrollMetrics, ChatReadingPositions, ChatSearchPosition } from '@/modules/tasks/widgets/transcript/chatMessageViewport'
import type { ObserveChatScrollOptions } from '@/modules/tasks/widgets/workspace/chatScroll'
import { computed, nextTick, onScopeDispose, shallowRef, watch } from 'vue'
import {
  beginReturningToChatTail,
  createChatScrollState,
  detachChatScroll,
  isAtChatTail,
  observeChatScroll,
  reconcileChatScrollOwnership,
  recordProgrammaticChatScroll,
  resetChatScrollToTail,
} from '@/modules/tasks/widgets/workspace/chatScroll'

interface ValueRef<T> {
  readonly value: T
}

interface ChatViewportTimelineItem {
  id: string
  kind: string
}

interface UseChatViewportOptions {
  readingPositions?: ChatReadingPositions
  activeBranchId: ValueRef<string | null>
  activeConversationId: ValueRef<string | null>
  resultIntent?: ValueRef<TaskResultIntent | null>
  revealMessageId: ValueRef<string | null>
  searchQuery?: string
  onRevealed?: (found: boolean) => void
  hasOlderMessages: ValueRef<boolean>
  isLoading: ValueRef<boolean>
  isLoadingOlderMessages: ValueRef<boolean>
  list: ValueRef<BuddyChatMessageListHandle | null>
  loadOlderMessages: () => Promise<boolean>
  hasNewerMessages?: ValueRef<boolean>
  loadNewerMessages?: () => Promise<boolean>
  seekMessage?: (id: string, current: () => boolean) => Promise<boolean>
  showLatest?: () => void
  timelineItems: ValueRef<ReadonlyArray<ChatViewportTimelineItem>>
}

interface RevealMessageOptions {
  result?: TaskResultIntent
  behavior?: ScrollBehavior
  highlight?: boolean
  search?: ChatSearchPosition
  onRevealed?: (found: boolean) => void
}

interface ScrollOperation {
  generation: number
  list: BuddyChatMessageListHandle | null
}

export function useChatViewport(options: UseChatViewportOptions) {
  const scrollState = shallowRef(createChatScrollState())
  const isPositioning = shallowRef(false)
  const isRestoringPosition = shallowRef(false)
  const showReturnToLatest = computed(() => !!options.hasNewerMessages?.value || scrollState.value.ownership === 'detached')
  const readingPositions = options.readingPositions ?? new Map<string, ChatMessageScrollAnchor | null>()
  const scopeKey = () => `${options.activeConversationId.value}:${options.activeBranchId.value}`
  let positionedScopeKey = scopeKey()
  let readingAnchor: ChatMessageScrollAnchor | null = null
  let pendingPosition: ChatMessageScrollAnchor | null = readingPositions.get(scopeKey()) ?? null
  if (pendingPosition)
    scrollState.value = detachChatScroll(scrollState.value)
  let operationGeneration = 0
  let pendingHistory: ScrollOperation | null = null
  let pendingPage: Promise<boolean> | null = null
  let pendingRevealMessageId: string | null = null
  let disposed = false
  let replacementScopeKey: string | null = null
  let replacementList: BuddyChatMessageListHandle | null = null

  watch(
    [
      () => options.activeConversationId.value,
      () => options.activeBranchId.value,
      () => options.list.value,
    ],
    ([conversationId, branchId], [previousConversationId, previousBranchId, previousList]) => {
      const contextChanged = conversationId !== previousConversationId || branchId !== previousBranchId
      if (!isPositioning.value && !isRestoringPosition.value && (contextChanged || previousList)) {
        rememberPosition(previousList)
        if (!contextChanged)
          pendingPosition = readingPositions.get(positionedScopeKey) ?? null
      }
      operationGeneration += 1
      isRestoringPosition.value = false
      pendingHistory = null
      pendingPage = null
      if (contextChanged && replacementScopeKey === scopeKey() && replacementList === options.list.value) {
        replacementScopeKey = null
        pendingRevealMessageId = null
        finishPositioning()
        const operation = { generation: operationGeneration, list: options.list.value }
        void nextTick(() => {
          if (!isCurrent(operation))
            return
          if (readingAnchor && operation.list?.hasScrollAnchor(readingAnchor)) {
            restoreReadingPosition()
          }
          else {
            if (readingAnchor)
              clearTurnReplacement()
            readingAnchor = null
            scrollState.value = createChatScrollState()
            writeTailPosition()
          }
        })
        return
      }
      clearTurnReplacement()
      if (contextChanged)
        pendingRevealMessageId = null
      readingAnchor = null
      if (contextChanged)
        pendingPosition = readingPositions.get(scopeKey()) ?? null
      scrollState.value = pendingPosition || (!contextChanged && scrollState.value.ownership === 'detached')
        ? detachChatScroll(createChatScrollState())
        : createChatScrollState()
      isPositioning.value = Boolean(conversationId && branchId)
      if (!resumePendingReveal())
        void scrollToTailAfterRender()
    },
    { flush: 'sync' },
  )
  watch([() => options.revealMessageId.value, () => options.resultIntent?.value], ([messageId, result]) => {
    const target = result?.location?.triggeringMessageId ?? messageId
    // Propagation of our own cancellation can arrive during the next render,
    // after a reader command has already begun (e.g. Return to latest).
    if (!target && !pendingRevealMessageId)
      return
    operationGeneration += 1
    pendingRevealMessageId = target
    if (!resumePendingReveal() && (isPositioning.value || isRestoringPosition.value))
      void scrollToTailAfterRender()
  }, { flush: 'sync', immediate: true })
  watch(() => options.isLoading.value, () => {
    if (!resumePendingReveal() && (isPositioning.value || scrollState.value.ownership === 'following'))
      void scrollToTailAfterRender()
  })
  onScopeDispose(() => {
    if (!isPositioning.value && !isRestoringPosition.value)
      rememberPosition(options.list.value)
    clearTurnReplacement()
    disposed = true
    operationGeneration += 1
    pendingHistory = null
    pendingPage = null
    pendingRevealMessageId = null
    if (!options.readingPositions)
      readingPositions.clear()
  })

  function prepareTurnReplacement(messageId: string, branchId: string) {
    if (disposed)
      return
    finishTurnReplacement()
    readingAnchor = scrollState.value.ownership === 'detached'
      ? options.list.value?.captureScrollAnchor() ?? null
      : null
    replacementList = options.list.value
    replacementScopeKey = `${options.activeConversationId.value}:${branchId}`
    replacementList?.prepareTurnReplacement(messageId, !readingAnchor)
  }

  function clearTurnReplacement() {
    replacementScopeKey = null
    replacementList?.finishTurnReplacement()
    replacementList = null
  }

  function finishTurnReplacement() {
    if (!replacementList)
      return
    const anchor = scrollState.value.ownership === 'detached'
      ? replacementList.captureScrollAnchor()
      : null
    clearTurnReplacement()
    if (anchor) {
      readingAnchor = anchor
      restoreReadingPosition()
    }
    else {
      writeTailPosition()
    }
  }

  function rememberPosition(list: BuddyChatMessageListHandle | null) {
    const anchor = scrollState.value.ownership === 'detached'
      ? list?.captureScrollAnchor() ?? readingAnchor
      : null
    readingPositions.delete(positionedScopeKey)
    readingPositions.set(positionedScopeKey, anchor)
    if (readingPositions.size > 20)
      readingPositions.delete(readingPositions.keys().next().value!)
  }

  function resumePendingReveal(): boolean {
    const messageId = pendingRevealMessageId
    if (!messageId || disposed)
      return false
    scrollState.value = detachChatScroll(scrollState.value)
    if (!options.list.value || options.isLoading.value)
      return true
    const result = options.resultIntent?.value ?? undefined
    const onRevealed = result ? undefined : options.onRevealed
    const search = !result && options.searchQuery ? { query: options.searchQuery, index: 0 } : undefined
    const revealing = revealMessage(messageId, () => pendingRevealMessageId === messageId && (!result || result.current()), { result, onRevealed, search })
    const generation = operationGeneration
    void revealing.then(() => {
      if (generation === operationGeneration)
        pendingRevealMessageId = null
    })
    return true
  }

  function beginOperation(): ScrollOperation {
    return { generation: ++operationGeneration, list: options.list.value }
  }

  function isCurrent(operation: ScrollOperation): boolean {
    return !disposed
      && operation.generation === operationGeneration
      && operation.list === options.list.value
  }

  function finishPositioning() {
    pendingPosition = null
    positionedScopeKey = scopeKey()
    isPositioning.value = false
    isRestoringPosition.value = false
  }

  function cancelPositioning() {
    operationGeneration += 1
    pendingRevealMessageId = null
    finishPositioning()
  }

  function handleScroll(
    metrics: ChatMessageScrollMetrics,
    scrollOptions?: ObserveChatScrollOptions,
  ) {
    if (disposed || (isPositioning.value && !scrollOptions?.userInitiated))
      return
    const unchangedProgrammaticScroll = scrollOptions?.userInitiated === false
      && metrics.scrollTop === scrollState.value.observedTop
    const observation = observeChatScroll(scrollState.value, metrics, scrollOptions)
    scrollState.value = options.hasNewerMessages?.value ? detachChatScroll(observation.state) : observation.state
    if (scrollOptions?.userInitiated ?? observation.movedByReader)
      requestNewerNearEnd(metrics)
    if (observation.movedByReader || (isRestoringPosition.value && scrollOptions?.userInitiated))
      cancelPositioning()
    if (scrollState.value.ownership !== 'detached')
      readingAnchor = null
    else if (!unchangedProgrammaticScroll || !readingAnchor)
      readingAnchor = options.list.value?.captureScrollAnchor() ?? null
    if (
      metrics.scrollTop <= Math.max(64, metrics.clientHeight)
      && !options.isLoading.value
      && observation.movedByReader
      && options.hasOlderMessages.value
      && !options.isLoadingOlderMessages.value
      && pendingHistory === null
    ) {
      void loadOlderHistory()
    }
  }

  function handleContentResize(metrics: ChatMessageScrollMetrics) {
    if (disposed || options.isLoading.value || isPositioning.value)
      return
    if (!replacementList && !options.hasNewerMessages?.value)
      scrollState.value = reconcileChatScrollOwnership(scrollState.value, metrics)
  }

  function restoreReadingPosition() {
    const metrics = readingAnchor && options.list.value?.restoreScrollAnchor(readingAnchor)
    if (metrics)
      scrollState.value = { observedTop: metrics.scrollTop, ownership: 'detached' }
  }

  function requestNewerNearEnd(metrics: ChatMessageScrollMetrics) {
    if (options.hasNewerMessages?.value && metrics.scrollHeight - metrics.clientHeight - metrics.scrollTop < metrics.clientHeight)
      void options.loadNewerMessages?.()
  }

  function handleReaderScrollIntent(towardTail = false) {
    options.resultIntent?.value?.cancel()
    if (disposed)
      return
    const metrics = options.list.value?.readScrollMetrics()
    if (metrics)
      requestNewerNearEnd(metrics)
    if (replacementList || isPositioning.value || isRestoringPosition.value || pendingRevealMessageId) {
      cancelPositioning()
      scrollState.value = detachChatScroll(scrollState.value)
      readingAnchor = options.list.value?.captureScrollAnchor() ?? null
    }
    if (towardTail && metrics && !options.hasNewerMessages?.value && isAtChatTail(metrics)) {
      scrollState.value = resetChatScrollToTail(metrics)
      readingAnchor = null
    }
  }

  function handleReaderLayoutIntent() {
    options.resultIntent?.value?.cancel()
    if (disposed)
      return
    finishTurnReplacement()
    const metrics = options.list.value?.readScrollMetrics()
    if (!isRestoringPosition.value && metrics && metrics.scrollHeight <= metrics.clientHeight)
      return
    cancelPositioning()
    readingAnchor = null
    scrollState.value = detachChatScroll(scrollState.value)
  }

  function resetToTail() {
    if (disposed)
      return
    options.resultIntent?.value?.cancel()
    clearTurnReplacement()
    options.showLatest?.()
    operationGeneration += 1
    pendingRevealMessageId = null
    readingAnchor = null
    pendingPosition = null
    pendingHistory = null
    pendingPage = null
    const currentScope = scopeKey()
    readingPositions.set(currentScope, null)
    readingPositions.set(positionedScopeKey, null)
    scrollState.value = createChatScrollState()
    finishPositioning()
    const operation = { generation: operationGeneration, list: options.list.value }
    void nextTick(() => {
      if (isCurrent(operation) && scrollState.value.ownership === 'following')
        writeTailPosition()
    })
  }

  async function returnToLatest() {
    if (disposed)
      return
    options.resultIntent?.value?.cancel()
    cancelPositioning()
    options.showLatest?.()
    readingAnchor = null
    readingPositions.set(scopeKey(), null)
    const operation = beginOperation()
    scrollState.value = beginReturningToChatTail(scrollState.value)
    await nextTick()
    if (isCurrent(operation) && scrollState.value.ownership !== 'detached')
      writeTailPosition()
  }

  async function scrollToTailAfterRender() {
    if (options.isLoading.value || !options.list.value)
      return
    const operation = beginOperation()
    await nextTick()
    while (isCurrent(operation) && !options.isLoading.value && options.hasOlderMessages.value) {
      const metrics = operation.list?.readScrollMetrics()
      if (pendingPosition
        ? operation.list?.hasScrollAnchor(pendingPosition)
        : !metrics || metrics.scrollHeight > metrics.clientHeight) {
        break
      }
      isPositioning.value = false
      isRestoringPosition.value = true
      if (pendingPosition || scrollState.value.ownership !== 'detached')
        writeTailPosition()
      try {
        if (pendingPosition?.messageId && options.seekMessage) {
          await options.seekMessage(pendingPosition.messageId, () => isCurrent(operation))
          await nextTick()
          break
        }
        if (!await loadOlderPage())
          break
      }
      catch {
        break
      }
      await nextTick()
    }
    if (!isCurrent(operation) || options.isLoading.value)
      return
    if (pendingPosition && operation.list?.hasScrollAnchor(pendingPosition)) {
      scrollState.value = detachChatScroll(scrollState.value)
      readingAnchor = pendingPosition
      restoreReadingPosition()
    }
    else if (pendingPosition || scrollState.value.ownership !== 'detached') {
      if (pendingPosition)
        scrollState.value = createChatScrollState()
      writeTailPosition()
    }
    finishPositioning()
  }

  function writeTailPosition() {
    const metrics = options.list.value?.scrollToTail()
    if (metrics)
      scrollState.value = recordProgrammaticChatScroll(scrollState.value, metrics)
  }

  function loadOlderPage(): Promise<boolean> {
    if (pendingPage)
      return pendingPage
    const request = options.loadOlderMessages()
    pendingPage = request
    void request.then(clearPendingPage, clearPendingPage)
    return request

    function clearPendingPage() {
      if (pendingPage === request)
        pendingPage = null
    }
  }

  async function loadOlderHistory() {
    const list = options.list.value
    if (!list)
      return
    const operation = { generation: operationGeneration, list }
    pendingHistory = operation
    scrollState.value = detachChatScroll(scrollState.value)
    try {
      await loadOlderPage()
    }
    catch {}
    finally {
      if (pendingHistory === operation)
        pendingHistory = null
    }
  }

  async function revealMessage(
    messageId: string,
    isRequested: () => boolean = () => true,
    revealOptions: RevealMessageOptions = {},
  ) {
    if (disposed)
      return
    const operation = beginOperation()
    scrollState.value = detachChatScroll(scrollState.value)
    const isActive = () => isCurrent(operation) && isRequested()
    let loadedHistory = false
    try {
      while (isActive() && shouldLoadOlderMessage(messageId)) {
        if (isPositioning.value)
          writeTailPosition()
        isPositioning.value = false
        isRestoringPosition.value = true
        if (options.seekMessage) {
          loadedHistory = await options.seekMessage(messageId, isActive)
          break
        }
        const loaded = await loadOlderPage()
        if (!loaded)
          break
        loadedHistory = true
      }
    }
    catch {}
    await nextTick()
    if (!isActive()) {
      if (isCurrent(operation) && revealOptions.search?.signal?.aborted)
        finishPositioning()
      return
    }
    // Loading is keyed by the persisted trigger; the virtual row we reveal must
    // contain the exact terminal result, never the trigger or another run.
    const metrics = revealOptions.result
      ? operation.list?.scrollToResult(revealOptions.result.resultRunId, revealOptions.result.current)
      : operation.list?.scrollToMessage(messageId, loadedHistory ? 'auto' : revealOptions.behavior, revealOptions.search)
    if (metrics) {
      if (revealOptions.highlight)
        operation.list?.highlightMessage(messageId)
      scrollState.value = recordProgrammaticChatScroll(scrollState.value, metrics)
      readingAnchor = operation.list?.captureScrollAnchor() ?? null
    }
    finishPositioning()
    revealOptions.onRevealed?.(!!metrics)
  }

  function revealSearchMatch(messageId: string, search: ChatSearchPosition) {
    options.resultIntent?.value?.cancel()
    pendingRevealMessageId = null
    return revealMessage(messageId, () => !search.signal?.aborted, { search })
  }

  function revealOutlineMessage(messageId: string) {
    options.resultIntent?.value?.cancel()
    pendingRevealMessageId = null
    return revealMessage(messageId, () => true, {
      behavior: 'smooth',
      highlight: true,
    })
  }

  function shouldLoadOlderMessage(messageId: string) {
    return (options.hasOlderMessages.value || !!options.hasNewerMessages?.value)
      && !options.timelineItems.value.some(
        item => item.kind === 'message' && item.id === messageId,
      )
  }

  return {
    prepareTurnReplacement,
    finishTurnReplacement,
    handleContentResize,
    handleReaderLayoutIntent,
    handleReaderScrollIntent,
    handleScroll,
    isPositioning,
    isRestoringPosition,
    resetToTail,
    revealOutlineMessage,
    revealSearchMatch,
    revealMessage,
    returnToLatest,
    showReturnToLatest,
  }
}
