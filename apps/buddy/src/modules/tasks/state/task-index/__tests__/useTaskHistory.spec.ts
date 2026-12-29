import type { ConversationHistoryQuery, LocalConversationHistoryItem, LocalConversationHistoryPage } from '@buddy-shared/conversation/conversationHistoryApi'
import { deferred } from '@buddy-tests/deferred'
import { describe, expect, it, vi } from 'vitest'
import { useTaskHistory } from '../useTaskHistory'

function item(index: number, spaceId: string | null = null): LocalConversationHistoryItem {
  const id = `task-${index}`
  const time = new Date(Date.UTC(2026, 8, 1, 0, index)).toISOString()
  return {
    conversation: { id, title: id, spaceId, createdAt: time, updatedAt: time, lastActivityAt: time, deletedAt: null, buddyId: 'default', activeBranchId: `${id}-branch`, approvalPolicy: 'policy', executionProfile: 'workspace_write', modelSelection: null, activity: 'idle', automationOccurrence: null },
    markState: { conversationId: id, markId: null, resultRunId: null, unread: false, readRevision: 0 },
  }
}

function fixture() {
  let items = [...Array.from({ length: 40 }, (_, index) => item(index)), ...Array.from({ length: 20 }, (_, index) => item(100 + index, 'space'))]
  const queries: ConversationHistoryQuery[] = []
  let intercept: ((query: ConversationHistoryQuery) => Promise<LocalConversationHistoryPage> | undefined) | undefined
  let interceptLookup: ((ids: readonly string[]) => Promise<readonly LocalConversationHistoryItem[]> | undefined) | undefined
  function page(query: ConversationHistoryQuery): LocalConversationHistoryPage {
    const attention = (entry: LocalConversationHistoryItem) => entry.markState.markId !== null || entry.markState.unread || entry.conversation.activity !== 'idle'
    const filtered = items.filter(entry => query.kind === 'attention'
      ? attention(entry)
      : entry.conversation.spaceId === query.spaceId && !attention(entry) && !query.excludeIds?.includes(entry.conversation.id))
      .sort((a, b) => b.conversation.lastActivityAt.localeCompare(a.conversation.lastActivityAt))
    const offset = query.cursor ? Number(query.cursor) : 0
    const end = offset + (query.limit ?? 10)
    return { items: filtered.slice(offset, end).map(entry => structuredClone(entry)), nextCursor: end < filtered.length ? String(end) : null }
  }
  const history = useTaskHistory({
    searchHistory: async ({ query }) => {
      const hits = items.filter(({ conversation }) => !conversation.archivedAt && !conversation.deletedAt && conversation.title?.includes(query)).map(({ conversation }) => ({
        kind: 'task' as const,
        conversationId: conversation.id,
        branchId: conversation.activeBranchId!,
        title: conversation.title,
        spaceId: conversation.spaceId,
        createdAt: conversation.createdAt,
        matchCount: 0,
      }))
      return { items: hits, total: hits.length, nextCursor: null, indexing: false }
    },
    listHistory: async (query) => {
      queries.push(query)
      return await intercept?.(query) ?? page(query)
    },
    getHistoryEntries: async (ids) => {
      return await interceptLookup?.(ids) ?? items.filter(entry => ids.includes(entry.conversation.id)).map(entry => structuredClone(entry))
    },
  })
  return {
    ...history,
    queries,
    page,
    intercept(value: typeof intercept) { intercept = value },
    interceptLookup(value: typeof interceptLookup) { interceptLookup = value },
    add(value: LocalConversationHistoryItem) { items.push(value) },
    replace(value: LocalConversationHistoryItem) { items = items.map(entry => entry.conversation.id === value.conversation.id ? value : entry) },
    remove(id: string) { items = items.filter(entry => entry.conversation.id !== id) },
  }
}

const ids = (f: ReturnType<typeof fixture>) => f.conversations.value.map(task => task.id)

describe('progressive task history', () => {
  it.each([false, true])('observes only the first successful global ordinary page (populated: %s)', async (populated) => {
    const f = fixture()
    const durations: number[] = []
    f.onDidReceiveFirstGlobalPage(duration => durations.push(duration))
    expect(f.queries).toHaveLength(0)
    await f.refreshAttention()
    await f.history.ensureScope('space')
    await f.history.search({ query: 'fixture' })
    f.intercept(() => Promise.reject(new Error('offline')))
    await expect(f.history.ensureScope(null)).rejects.toThrow('offline')

    const pending = deferred<LocalConversationHistoryPage>()
    f.intercept(() => pending.promise)
    const clock = vi.spyOn(performance, 'now').mockReturnValue(700)
    try {
      const first = f.history.ensureScope(null)
      await Promise.resolve()
      expect(durations).toEqual([])
      clock.mockReturnValue(713)
      pending.resolve({ items: populated ? [item(1)] : [], nextCursor: null })
      await first
      expect(durations).toEqual([13])
    }
    finally {
      clock.mockRestore()
    }
    f.intercept(undefined)
    await f.history.ensureScope(null)
    await f.refreshConversations()
    expect(durations).toEqual([13])
  })

  it('does not report discarded pages after invalidation or disposal', async () => {
    const f = fixture()
    await f.refreshAttention()
    const durations: number[] = []
    f.onDidReceiveFirstGlobalPage(duration => durations.push(duration))
    const stale = deferred<LocalConversationHistoryPage>()
    const retry = deferred<LocalConversationHistoryPage>()
    const retryStarted = deferred<void>()
    let initial = true
    f.intercept((query) => {
      if (query.kind !== 'ordinary')
        return
      if (initial) {
        initial = false
        return stale.promise
      }
      retryStarted.resolve()
      return retry.promise
    })
    const reading = f.history.ensureScope(null)
    await Promise.resolve()
    const refresh = f.refreshConversations()
    stale.resolve({ items: [item(1)], nextCursor: null })
    await retryStarted.promise
    expect(durations).toEqual([])
    f.dispose()
    retry.resolve({ items: [], nextCursor: null })
    await Promise.all([reading, refresh])
    expect(durations).toEqual([])
  })

  it('refreshes and reorders a completed task when only its activity clock changes', async () => {
    const f = fixture()
    await f.refreshConversations()
    const completed = { ...item(0), conversation: { ...item(0).conversation, lastActivityAt: '2026-09-02T00:00:00.000Z' } }
    f.replace(completed)
    await f.applyConversation(completed.conversation)
    expect(ids(f)[0]).toBe('task-0')
    expect(f.conversations.value[0]).toMatchObject({ lastActivityAt: completed.conversation.lastActivityAt, updatedAt: item(0).conversation.updatedAt })
  })

  it('hides archived tasks from normal, pinned, active and search projections and restores them explicitly', async () => {
    const f = fixture()
    await f.setPinnedIds(['task-39'])
    await f.history.setActiveTask('task-39')
    await f.refreshConversations()
    const archived = { ...item(39), conversation: { ...item(39).conversation, archivedAt: '2026-09-02T00:00:00Z' } }
    f.replace(archived)
    await f.applyConversation(archived.conversation)
    expect(ids(f)).not.toContain('task-39')
    expect((await f.history.search({ query: 'task-39' })).items).toEqual([])
    await f.refreshConversations()
    expect(ids(f)).not.toContain('task-39')
    f.replace(item(39))
    await f.applyConversation({ ...item(39).conversation, archivedAt: null })
    expect(ids(f)).toContain('task-39')
  })

  it('counts attention within each scope quota while retaining independent old pins', async () => {
    const f = fixture()
    const marked = { ...item(0), markState: { ...item(0).markState, markId: 'keep' } }
    f.replace(marked)
    await f.setPinnedIds(['task-1'])
    await f.refreshConversations()
    expect(ids(f)).toHaveLength(11)
    expect(ids(f)).toEqual(expect.arrayContaining(['task-0', 'task-1', 'task-39']))
    await f.history.ensureScope('space')
    expect(ids(f).filter(id => Number(id.split('-')[1]) >= 100)).toHaveLength(5)
    await f.history.loadMore('space')
    expect(ids(f).filter(id => Number(id.split('-')[1]) >= 100)).toHaveLength(15)
    expect(ids(f).filter(id => Number(id.split('-')[1]) < 100)).toHaveLength(11)
    await f.refreshConversations()
    expect(ids(f)).toHaveLength(26)
    expect(f.history.scopes.value.get('space:space')).toEqual({ initialized: true, loading: false, hasMore: true })
    await f.setPinnedIds(['task-0'])
    expect(ids(f)).toHaveLength(26)
    expect(ids(f)).toContain('task-30')
  })

  it('keeps the continuation accurate when marks fill the quota but an ordinary task remains', async () => {
    const f = fixture()
    for (let index = 100; index < 107; index++)
      f.replace({ ...item(index, 'space'), markState: { ...item(index).markState, markId: 'keep' } })
    for (let index = 107; index < 119; index++)
      f.remove(`task-${index}`)
    await f.refreshAttention()
    await f.history.ensureScope('space')
    expect(ids(f)).toHaveLength(7)
    expect(ids(f)).not.toContain('task-119')
    expect(f.history.scopes.value.get('space:space')?.hasMore).toBe(true)
    await f.history.loadMore('space')
    expect(ids(f)).toHaveLength(8)
    expect(f.history.scopes.value.get('space:space')?.hasMore).toBe(false)
  })

  it.each([false, true])('adds a new space task without evicting any displayed history (expanded: %s)', async (expanded) => {
    const f = fixture()
    await f.history.ensureScope('space')
    if (expanded)
      await f.history.loadMore('space')
    const before = ids(f)
    expect(before).toHaveLength(expanded ? 15 : 5)
    const next = item(120, 'space')
    f.add(next)
    await f.applyConversation(next.conversation)
    expect(ids(f)).toEqual([next.conversation.id, ...before])
    await f.refreshConversations()
    const inSpace = () => f.conversations.value.filter(task => task.spaceId === 'space').map(task => task.id)
    expect(inSpace()).toEqual([next.conversation.id, ...before])
    await f.history.loadMore('space')
    const count = expanded ? 21 : 16
    expect(inSpace()).toEqual(Array.from({ length: count }, (_, i) => `task-${120 - i}`))
    expect(f.history.scopes.value.get('space:space')?.hasMore).toBe(!expanded)
  })

  it('retains tasks when marks enter and leave the window, and pages only unseen history', async () => {
    const f = fixture()
    await f.history.ensureScope('space')
    expect(ids(f)).not.toContain('task-100')
    for (let index = 100; index < 107; index++) {
      const entry = { ...item(index, 'space'), markState: { ...item(index).markState, markId: 'keep' } }
      f.replace(entry)
      await f.applyMarkState(entry.markState)
      expect(ids(f)).toContain(entry.conversation.id)
      expect(f.markStates.value.get(entry.conversation.id)?.markId).toBe('keep')
      expect(ids(f)).toHaveLength(5 + index - 99)
    }
    for (let index = 103; index < 107; index++) {
      f.replace(item(index, 'space'))
      await f.applyMarkState(item(index).markState)
    }
    expect(ids(f)).toEqual([119, 118, 117, 116, 115, 106, 105, 104, 103, 102, 101, 100].map(i => `task-${i}`))
    await f.history.loadMore('space')
    expect(ids(f)).toEqual(Array.from({ length: 20 }, (_, i) => `task-${119 - i}`))
    expect(f.history.scopes.value.get('space:space')?.hasMore).toBe(false)
    f.replace(item(100, 'space'))
    await f.applyMarkState(item(100).markState)
    expect(ids(f)).toHaveLength(20)
    expect(f.history.scopes.value.get('space:space')?.hasMore).toBe(false)
  })

  it('rebalances both scopes when a marked task moves during an attention refresh', async () => {
    const f = fixture()
    const marked = { ...item(100, 'space'), markState: { ...item(100).markState, markId: 'keep' } }
    f.replace(marked)
    await f.refreshConversations()
    await f.history.ensureScope('space')
    f.replace({ ...marked, conversation: { ...marked.conversation, spaceId: null, activity: 'awaiting_approval' } })
    await f.refreshAttention()
    expect(f.conversations.value.filter(task => task.spaceId === 'space')).toHaveLength(5)
    expect(f.conversations.value.filter(task => task.spaceId === null).map(task => task.id)).toEqual(['task-100', ...Array.from({ length: 10 }, (_, i) => `task-${39 - i}`)])
    expect(new Set(ids(f)).size).toBe(16)
    expect(f.conversations.value.find(task => task.id === 'task-100')?.activity).toBe('awaiting_approval')
  })

  it('applies model controls without invalidating loaded history or changing its order', async () => {
    const f = fixture()
    await f.history.ensureScope('space')
    const before = f.conversations.value
    const selection = { providerId: 'fixture', modelId: 'model-2', reasoning: 'high' as const, serviceTier: 'priority' as const }
    const updated = { ...item(117, 'space'), conversation: { ...item(117, 'space').conversation, modelSelection: selection } }
    f.replace(updated)
    await f.applyConversation(updated.conversation)
    expect(ids(f)).toEqual(before.map(task => task.id))
    expect(f.conversations.value.find(task => task.id === 'task-117')).toMatchObject({ modelSelection: selection, updatedAt: updated.conversation.updatedAt })
    await f.history.loadMore('space')
    expect(f.conversations.value).toHaveLength(15)
    expect(f.conversations.value.find(task => task.id === 'task-117')?.modelSelection).toEqual(selection)
  })

  it('coalesces pagination and appends the next page without losing or duplicating loaded tasks', async () => {
    const f = fixture()
    await f.history.ensureScope(null)
    const pending = deferred<LocalConversationHistoryPage>()
    f.intercept(query => query.kind === 'ordinary' && query.cursor ? pending.promise : undefined)
    const count = f.queries.length
    const first = f.history.loadMore(null)
    const second = f.history.loadMore(null)
    await Promise.resolve()
    const query = f.queries.at(-1)!
    expect(query).toMatchObject({ cursor: '10', limit: 10 })
    pending.resolve(f.page(query))
    await Promise.all([first, second])
    expect(f.queries).toHaveLength(count + 1)
    expect(ids(f)).toEqual(Array.from({ length: 20 }, (_, index) => `task-${39 - index}`))
  })

  it('preserves loaded rows on failure and retries the same page', async () => {
    const f = fixture()
    await f.history.ensureScope(null)
    const before = f.conversations.value
    f.intercept(query => query.cursor ? Promise.reject(new Error('offline')) : undefined)
    await expect(f.history.loadMore(null)).rejects.toThrow('offline')
    expect(f.conversations.value).toEqual(before)
    expect(f.history.scopes.value.get('global')).toEqual({ initialized: true, loading: false, hasMore: true })
    f.intercept(undefined)
    await f.history.loadMore(null)
    expect(ids(f)).toHaveLength(20)
  })

  it('discards an old page after marking a task and refills ordinary capacity without duplicates', async () => {
    const f = fixture()
    await f.history.ensureScope(null)
    const pending = deferred<LocalConversationHistoryPage>()
    let intercepted = false
    let stale: LocalConversationHistoryPage | undefined
    f.intercept((query) => {
      if (query.cursor && !intercepted) {
        intercepted = true
        stale = f.page(query)
        return pending.promise
      }
    })
    const loading = f.history.loadMore(null)
    await Promise.resolve()
    const marked = { ...item(39), markState: { ...item(39).markState, markId: 'keep' } }
    f.replace(marked)
    const assigning = f.applyMarkState(marked.markState)
    pending.resolve(stale!)
    await Promise.all([loading, assigning])
    expect(ids(f)).toHaveLength(20)
    expect(new Set(ids(f)).size).toBe(20)
    expect(f.markStates.value.get('task-39')?.markId).toBe('keep')
  })

  it('retains an opened old task without adding search results or counting it again during pagination', async () => {
    const f = fixture()
    await f.refreshConversations()
    const result = await f.history.search({ query: 'task-0' })
    expect(result.items.map(entry => entry.conversationId)).toEqual(['task-0'])
    expect(ids(f)).not.toContain('task-0')
    await f.history.setActiveTask('task-25')
    await f.history.setActiveTask('task-39')
    expect(ids(f)).toHaveLength(11)
    expect(ids(f)).toContain('task-25')
    await f.history.loadMore(null)
    expect(ids(f)).toEqual(Array.from({ length: 21 }, (_, i) => `task-${39 - i}`))
  })

  it('does not offer another page when the last ordinary row was already opened', async () => {
    const f = fixture()
    for (let i = 100; i < 104; i++)
      f.remove(`task-${i}`)
    await f.history.ensureScope('space')
    await f.history.setActiveTask('task-104')
    await f.history.loadMore('space')
    expect(ids(f)).toHaveLength(16)
    expect(f.history.scopes.value.get('space:space')?.hasMore).toBe(false)
  })

  it('catches up to the retained boundary in bounded pages instead of querying each new task', async () => {
    const f = fixture()
    for (let i = 100; i < 104; i++)
      f.replace({ ...item(i, 'space'), markState: { ...item(i).markState, unread: true } })
    await f.history.ensureScope('space')
    for (let i = 120; i < 220; i++)
      f.add(item(i, 'space'))
    const before = f.queries.length
    await f.refreshConversations()
    const requests = f.queries.slice(before).filter(q => q.kind === 'ordinary' && q.spaceId === 'space')
    expect(requests.length).toBeLessThanOrEqual(4)
    expect(f.conversations.value.filter(task => task.spaceId === 'space')).toHaveLength(105)
    await f.history.loadMore('space')
    expect(f.conversations.value.filter(task => task.spaceId === 'space')).toHaveLength(115)
  })

  it('does not restore a deleted task from a pending page', async () => {
    const f = fixture()
    await f.history.ensureScope(null)
    const pending = deferred<LocalConversationHistoryPage>()
    let stale: LocalConversationHistoryPage | undefined
    let intercepted = false
    f.intercept((query) => {
      if (query.cursor && !intercepted) {
        intercepted = true
        stale = f.page(query)
        return pending.promise
      }
    })
    const loading = f.history.loadMore(null)
    await Promise.resolve()
    f.remove('task-25')
    const deleting = f.applyConversation({ ...item(25).conversation, deletedAt: '2026-09-02T00:00:00.000Z' })
    pending.resolve(stale!)
    await Promise.all([loading, deleting])
    expect(ids(f)).not.toContain('task-25')
    expect(ids(f)).toHaveLength(20)
  })

  it('does not revive a row from an earlier page after an authoritative lookup removes it', async () => {
    const f = fixture()
    await f.history.ensureScope('space')
    await f.history.setActiveTask('task-118')
    f.add(item(120, 'space'))
    const secondPage = deferred<LocalConversationHistoryPage>()
    const started = deferred<void>()
    f.intercept((query) => {
      if (query.spaceId === 'space' && query.cursor) {
        f.intercept(undefined)
        f.remove('task-118')
        started.resolve()
        return secondPage.promise
      }
    })
    const refresh = f.refreshConversations()
    await started.promise
    await vi.waitFor(() => expect(ids(f)).not.toContain('task-118'))
    secondPage.resolve({ items: [], nextCursor: null })
    await refresh
    expect(f.conversations.value.filter(task => task.spaceId === 'space').map(task => task.id)).toEqual(['task-120', 'task-119', 'task-117', 'task-116', 'task-115'])
  })

  it('refills both scopes without promoting an older task after moving it', async () => {
    const f = fixture()
    await f.refreshConversations()
    await f.history.ensureScope('space')
    const moved = { ...item(39), conversation: { ...item(39).conversation, spaceId: 'space', updatedAt: '2026-09-03T00:00:00.000Z' } }
    f.replace(moved)
    await f.applyConversation(moved.conversation)
    expect(f.conversations.value.filter(task => task.spaceId === null)).toHaveLength(10)
    expect(f.conversations.value.filter(task => task.spaceId === 'space')).toHaveLength(5)
    expect(ids(f)).toContain('task-29')
    expect(ids(f)).not.toContain('task-39')
  })

  it('does not overwrite a new unread result with an earlier in-flight pinned lookup', async () => {
    const f = fixture()
    await f.history.ensureScope(null)
    const pending = deferred<readonly LocalConversationHistoryItem[]>()
    const started = deferred<void>()
    let intercepted = false
    f.interceptLookup((ids) => {
      if (ids.includes('task-0') && !intercepted) {
        intercepted = true
        started.resolve()
        return pending.promise
      }
    })
    const pinning = f.setPinnedIds(['task-0'])
    await started.promise
    const next = { ...item(0), markState: { ...item(0).markState, resultRunId: 'new-result', unread: true } }
    f.replace(next)
    await f.refreshAttention()
    expect(f.markStates.value.get('task-0')?.unread).toBe(true)
    pending.resolve([item(0)])
    await pinning
    expect(f.markStates.value.get('task-0')).toEqual(next.markState)
  })
})
