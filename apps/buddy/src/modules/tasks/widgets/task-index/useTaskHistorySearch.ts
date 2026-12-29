import type { HistorySearchHit, HistorySearchInput } from '@buddy-shared/conversation/historySearchApi'
import type { TaskIndex } from '../../contracts'
import { computed, shallowRef, watch } from 'vue'
import { readChatCommandFailure } from '@/shared/lib/localChatError'

export interface ConversationSearchScope {
  conversationId: string
  branchId: string
  scope: 'active' | 'archived'
}

export function useTaskHistorySearch(options: {
  conversation?: () => ConversationSearchScope | undefined
  anchor?: () => { messageId: string, closestIndex: (query: string) => number } | undefined
  show: () => boolean
  search: TaskIndex['history']['search']
}) {
  const query = shallowRef('')
  const spaceId = shallowRef<string | null>()
  const items = shallowRef<readonly HistorySearchHit[]>([])
  const nextCursor = shallowRef<string | null>(null)
  const total = shallowRef(0)
  const indexing = shallowRef(false)
  const loading = shallowRef(false)
  const failed = shallowRef(false)
  const normalizedQuery = computed(() => query.value.trim())
  let request: HistorySearchInput | undefined
  let timer: ReturnType<typeof setTimeout>

  const match = shallowRef<{ messageId: string, index: number, position: number } | null>(null)
  let matchStart = 0

  function selectMatch(position: number) {
    const hit = items.value[0]
    const index = position - matchStart
    if (hit?.kind !== 'message' || index < 0 || index >= hit.matchCount)
      return false
    match.value = { messageId: hit.messageId, index, position }
    return true
  }

  function moveMatch(delta: number) {
    if (!request || !match.value || indexing.value || !total.value)
      return
    const current = loading.value && request.matchIndex !== undefined ? request.matchIndex : match.value.position
    const matchIndex = (current + delta + total.value) % total.value
    request = { ...request, nearMessageId: undefined, matchIndex }
    if (selectMatch(matchIndex)) {
      loading.value = false
      failed.value = false
    }
    else {
      void fetchPage(request, null)
    }
  }

  async function fetchPage(input: HistorySearchInput, cursor: string | null, refreshDelay = 24) {
    loading.value = true
    failed.value = false
    try {
      const page = await options.search({ ...input, cursor })
      if (request !== input)
        return
      if (cursor) {
        const hits = [...items.value, ...page.items]
        items.value = [...new Map(hits.map(item => [item.conversationId, item])).values()]
      }
      else {
        items.value = page.items
      }
      nextCursor.value = page.nextCursor
      total.value = page.total
      indexing.value = page.indexing
      if (page.indexing) {
        timer = setTimeout(() => void fetchPage(input, null, Math.min(refreshDelay * 2, 1_500)), refreshDelay)
      }
      else if (page.match) {
        matchStart = page.match.start
        const hit = page.items[0]
        const anchor = input.nearMessageId && options.anchor?.()
        const position = anchor && hit?.kind === 'message' && hit.messageId === anchor.messageId && hit.matchCount > 1
          ? matchStart + Math.min(hit.matchCount - 1, anchor.closestIndex(input.query))
          : page.match.index
        selectMatch(position)
      }
      else {
        match.value = null
      }
    }
    catch (error) {
      if (request !== input)
        return
      if (cursor && readChatCommandFailure(error)?.code === 'CURSOR_EXPIRED') {
        items.value = []
        total.value = 0
        nextCursor.value = null
        await fetchPage(input, null)
      }
      else {
        failed.value = true
      }
    }
    finally {
      if (request === input)
        loading.value = false
    }
  }

  watch([normalizedQuery, spaceId, options.show, () => options.conversation?.()], ([value, filter, show, conversation], _, cleanup) => {
    items.value = []
    nextCursor.value = null
    total.value = 0
    match.value = null
    indexing.value = false
    failed.value = false
    loading.value = Boolean(show && value)
    if (!show || !value)
      return
    const anchor = options.anchor?.()
    const input: HistorySearchInput = conversation
      ? { query: value, ...conversation, ...(anchor ? { nearMessageId: anchor.messageId } : { matchIndex: 0 }) }
      : { query: value, scope: 'active', limit: 20, ...(filter === undefined ? {} : { spaceId: filter }) }
    request = input
    timer = setTimeout(() => void fetchPage(input, null), 60)
    cleanup(() => {
      request = undefined
      clearTimeout(timer)
    })
  }, { immediate: true, flush: 'sync' })

  async function loadMore() {
    if (request && !loading.value && (nextCursor.value || failed.value))
      await fetchPage(request, nextCursor.value)
  }

  return { query, spaceId, normalizedQuery, items, nextCursor, total, indexing, loading, failed, loadMore, match, moveMatch }
}
