import type { HistorySearchHit, HistorySearchInput } from '@buddy-shared/conversation/historySearchApi'
import type { TaskIndex } from '../../contracts'
import { computed, shallowRef, watch } from 'vue'
import { readChatCommandFailure } from '@/shared/lib/localChatError'

export function useTaskHistorySearch(options: {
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

  async function fetchPage(input: HistorySearchInput, cursor: string | null, refreshDelay = 24) {
    loading.value = true
    failed.value = false
    try {
      const page = await options.search({ ...input, cursor })
      if (request !== input)
        return
      const hits = cursor ? [...items.value, ...page.items] : page.items
      items.value = [...new Map(hits.map(item => [item.conversationId, item])).values()]
      nextCursor.value = page.nextCursor
      total.value = page.total
      indexing.value = page.indexing
      if (page.indexing)
        timer = setTimeout(() => void fetchPage(input, null, Math.min(refreshDelay * 2, 1_500)), refreshDelay)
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

  watch([normalizedQuery, spaceId, options.show], ([value, filter, show], _, cleanup) => {
    items.value = []
    nextCursor.value = null
    total.value = 0
    indexing.value = false
    failed.value = false
    loading.value = Boolean(show && value)
    if (!show || !value)
      return
    const input: HistorySearchInput = { query: value, scope: 'active', limit: 20, ...(filter === undefined ? {} : { spaceId: filter }) }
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

  return { query, spaceId, normalizedQuery, items, nextCursor, total, indexing, loading, failed, loadMore }
}
