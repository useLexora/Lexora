import type { HistorySearchInput, HistorySearchPage } from '@buddy-shared/conversation/historySearchApi'
import { formatLocalChatPublicError } from '@buddy-shared/runtime/localChatError'
import { deferred } from '@buddy-tests/deferred'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, shallowRef } from 'vue'
import { useTaskHistorySearch } from '../useTaskHistorySearch'

const scopes: ReturnType<typeof effectScope>[] = []
beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  scopes.splice(0).forEach(scope => scope.stop())
  vi.useRealTimers()
})

function page(id: string, nextCursor: string | null = null): HistorySearchPage {
  return {
    items: [{
      kind: 'message',
      conversationId: id,
      title: id,
      branchId: 'branch',
      spaceId: null,
      matchCount: 2,
      messageId: `message-${id}`,
      role: 'assistant',
      snippet: 'text',
      createdAt: '2026-09-01T00:00:00.000Z',
    }],
    nextCursor,
    total: 2,
    indexing: false,
  }
}

function create(search: (input: HistorySearchInput) => Promise<HistorySearchPage>) {
  const scope = effectScope()
  scopes.push(scope)
  const show = shallowRef(true)
  const history = scope.run(() => useTaskHistorySearch({ show: () => show.value, search }))!
  return { ...history, show, scope }
}

const ids = (state: ReturnType<typeof create>) => state.items.value.map(item => item.conversationId)

describe('history search', () => {
  it('steps within a message locally, wraps across messages and invalidates pending navigation on a branch change', async () => {
    const scope = effectScope()
    scopes.push(scope)
    const branchId = shallowRef('fork')
    const requests: HistorySearchInput[] = []
    const late = deferred<HistorySearchPage>()
    const history = scope.run(() => useTaskHistorySearch({
      show: () => true,
      conversation: () => ({ conversationId: 'task', branchId: branchId.value, scope: 'archived' }),
      async search(input) {
        requests.push(input)
        if (requests.length === 3)
          return late.promise
        const result = page('task')
        const hit = result.items[0]!
        if (hit.kind !== 'message')
          throw new Error('Expected a message')
        const last = input.matchIndex === 2
        return { ...result, total: 3, match: { start: last ? 2 : 0, index: input.matchIndex ?? 0 }, items: [{ ...hit, matchCount: last ? 1 : 2, messageId: last ? 'last' : 'first' }] }
      },
    }))!
    history.query.value = 'needle'
    await vi.advanceTimersByTimeAsync(65)
    expect(requests[0]).toMatchObject({ query: 'needle', conversationId: 'task', branchId: 'fork', scope: 'archived', matchIndex: 0 })
    expect(history.match.value).toEqual({ messageId: 'first', position: 0, index: 0 })
    history.moveMatch(1)
    expect(history.match.value).toEqual({ messageId: 'first', position: 1, index: 1 })
    history.moveMatch(-1)
    history.moveMatch(-1)
    await vi.advanceTimersByTimeAsync(0)
    expect(requests[1]?.matchIndex).toBe(2)
    expect(history.match.value).toEqual({ messageId: 'last', position: 2, index: 0 })
    history.moveMatch(1)
    expect(requests[2]?.matchIndex).toBe(0)
    branchId.value = 'main'
    late.resolve(page('old'))
    await vi.advanceTimersByTimeAsync(0)
    expect(history.match.value).toBeNull()
    await vi.advanceTimersByTimeAsync(65)
    expect(requests[3]).toMatchObject({ branchId: 'main', matchIndex: 0 })
  })

  it('invalidates previous results immediately, before the next debounce expires', async () => {
    const requests: HistorySearchInput[] = []
    const first = deferred<HistorySearchPage>()
    const second = deferred<HistorySearchPage>()
    const state = create((input) => {
      requests.push(input)
      return input.query === 'old' ? first.promise : second.promise
    })
    state.query.value = 'o'
    await vi.advanceTimersByTimeAsync(40)
    state.query.value = ' old '
    await vi.advanceTimersByTimeAsync(80)
    expect(requests).toEqual([{ query: 'old', limit: 20, scope: 'active', cursor: null }])
    state.query.value = 'new'
    first.resolve(page('old-result'))
    await Promise.resolve()
    expect(ids(state)).toEqual([])
    expect(state.loading.value).toBe(true)
    await vi.advanceTimersByTimeAsync(220)
    second.resolve(page('unloaded-task'))
    await Promise.resolve()
    expect(ids(state)).toEqual(['unloaded-task'])
    expect(state.total.value).toBe(2)
    expect(state.loading.value).toBe(false)
  })

  it('distinguishes unbound, scoped and global queries and ignores a stale failed filter', async () => {
    const requests: HistorySearchInput[] = []
    const first = deferred<HistorySearchPage>()
    const state = create(async (input) => {
      requests.push(input)
      return input.spaceId === 'a' ? first.promise : page(input.spaceId === null ? 'unbound' : 'all', 'next')
    })
    state.query.value = 'hello'
    state.spaceId.value = 'a'
    await vi.advanceTimersByTimeAsync(220)
    state.spaceId.value = null
    await vi.advanceTimersByTimeAsync(220)
    first.reject(new Error('late'))
    await vi.advanceTimersByTimeAsync(0)
    expect(ids(state)).toEqual(['unbound'])
    expect(state.failed.value).toBe(false)
    state.spaceId.value = undefined
    expect(state.nextCursor.value).toBeNull()
    expect(ids(state)).toEqual([])
    await vi.advanceTimersByTimeAsync(220)
    expect(ids(state)).toEqual(['all'])
    expect(requests.map(input => input.spaceId)).toEqual(['a', null, undefined])
    expect(requests[2]).not.toHaveProperty('spaceId')
  })

  it('deduplicates tasks and retains previous hits and cursor on a retryable page failure', async () => {
    let failure = true
    const requests: (string | null | undefined)[] = []
    const state = create(async ({ cursor }) => {
      requests.push(cursor)
      if (!cursor)
        return page('first', 'cursor-a')
      if (failure)
        throw new Error('unavailable')
      return { ...page('older'), items: [...page('first').items, ...page('older').items] }
    })
    state.query.value = 'archive'
    await vi.advanceTimersByTimeAsync(220)
    await state.loadMore()
    expect(ids(state)).toEqual(['first'])
    expect(state.nextCursor.value).toBe('cursor-a')
    expect(state.failed.value).toBe(true)
    failure = false
    await state.loadMore()
    expect(requests).toEqual([null, 'cursor-a', 'cursor-a'])
    expect(ids(state)).toEqual(['first', 'older'])
    expect(state.nextCursor.value).toBeNull()
    expect(state.failed.value).toBe(false)
  })

  it('restarts an expired cursor from page one without mixing revisions or retrying indefinitely', async () => {
    let revision = 0
    const refreshed = deferred<HistorySearchPage>()
    const state = create(async ({ cursor }) => {
      if (cursor)
        throw new Error(formatLocalChatPublicError({ code: 'CURSOR_EXPIRED', retryable: true }))
      return ++revision === 1 ? page('removed', 'stale') : refreshed.promise
    })
    state.query.value = 'old'
    await vi.advanceTimersByTimeAsync(220)
    const more = state.loadMore()
    await vi.advanceTimersByTimeAsync(0)
    expect(ids(state)).toEqual([])
    expect(state.nextCursor.value).toBeNull()
    expect(state.loading.value).toBe(true)
    refreshed.resolve(page('current'))
    await more
    expect(ids(state)).toEqual(['current'])
    expect(state.failed.value).toBe(false)
    expect(revision).toBe(2)
  })

  it('replaces partial results until indexing finishes, then paginates only the completed index', async () => {
    let indexing = true
    const state = create(async ({ cursor }) => indexing
      ? { ...page('partial'), indexing }
      : cursor ? page('second') : page('complete', 'fresh'))
    state.query.value = 'archive'
    await vi.advanceTimersByTimeAsync(80)
    expect(state.indexing.value).toBe(true)
    expect(ids(state)).toEqual(['partial'])
    indexing = false
    await vi.advanceTimersByTimeAsync(120)
    expect(ids(state)).toEqual(['complete'])
    expect(state.indexing.value).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    await state.loadMore()
    expect(ids(state)).toEqual(['complete', 'second'])
  })

  it('does not resurrect closed results or show stale errors after disposal', async () => {
    const request = deferred<HistorySearchPage>()
    const state = create(() => request.promise)
    state.query.value = 'old'
    await vi.advanceTimersByTimeAsync(220)
    state.show.value = false
    request.reject(new Error('late'))
    await Promise.resolve()
    expect(state.failed.value).toBe(false)
    expect(ids(state)).toEqual([])
    expect(state.loading.value).toBe(false)

    const late = deferred<HistorySearchPage>()
    const disposed = create(() => late.promise)
    disposed.query.value = 'old'
    await vi.advanceTimersByTimeAsync(220)
    disposed.scope.stop()
    late.resolve({ ...page('late-result'), indexing: true })
    await Promise.resolve()
    expect(ids(disposed)).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('distinguishes an initial failure from an empty partial index, then finds messages automatically', async () => {
    let attempt = 0
    const state = create(async () => {
      if (++attempt === 1)
        throw new Error('unavailable')
      return attempt === 2 ? { items: [], nextCursor: null, total: 0, indexing: true } : page('indexed')
    })
    state.query.value = 'missing'
    await vi.advanceTimersByTimeAsync(220)
    expect(state.failed.value).toBe(true)
    await state.loadMore()
    expect(state.failed.value).toBe(false)
    expect(state.indexing.value).toBe(true)
    expect(ids(state)).toEqual([])
    await vi.advanceTimersByTimeAsync(1500)
    expect(ids(state)).toEqual(['indexed'])
    expect(state.indexing.value).toBe(false)
  })
})
