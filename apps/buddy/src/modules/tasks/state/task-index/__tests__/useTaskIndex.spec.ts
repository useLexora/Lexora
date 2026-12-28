import type { LexoraDesktopApi } from '@buddy-electron/shared/desktopApi'
import type { LocalConversationSummary } from '@buddy-shared/conversation/conversationApi'
import type { ConversationHistoryQuery } from '@buddy-shared/conversation/conversationHistoryApi'
import type { LocalSpace, SpaceChangeNotice } from '@buddy-shared/spaces/spaceApi'
import type { ApplicationSettings } from '@/modules/settings'
import { deferred } from '@buddy-tests/deferred'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, shallowRef } from 'vue'
import { useTaskIndex } from '../useTaskIndex'
import { useTaskSpaces } from '../useTaskSpaces'

const scopes: ReturnType<typeof effectScope>[] = []
afterEach(() => {
  scopes.splice(0).forEach(scope => scope.stop())
  vi.useRealTimers()
})
function space(): LocalSpace {
  return { id: 'created', name: 'Created', icon: 'folder', iconColor: 'default', activeRunCount: 0, additionalDirectories: [], createdAt: '2026-09-08T00:00:00.000Z', memoryScope: 'space_only', primaryDirectory: null, revokedAt: null, updatedAt: '2026-09-08T00:00:00.000Z' }
}
function fixture(initialSpace?: LocalSpace, initialTasks?: LocalConversationSummary[]) {
  const scope = effectScope()
  const paneScope = effectScope()
  scopes.push(scope, paneScope)
  const draftId = shallowRef('global-draft')
  const spaceId = shallowRef<string | null>(null)
  const creation = deferred<LocalSpace>()
  let savedSpaces: LocalSpace[] = initialSpace ? [initialSpace] : []
  let savedTasks: LocalConversationSummary[] = initialTasks ?? [{
    buddyId: 'default',
    id: 'task',
    title: 'Task',
    activity: 'idle',
    activeBranchId: 'branch',
    spaceId: initialSpace?.id ?? null,
    deletedAt: null,
    createdAt: '2026-09-18T00:00:00Z',
    lastActivityAt: '2026-09-18T00:00:00Z',
    updatedAt: '2026-09-18T00:00:00Z',
    approvalPolicy: 'policy',
    executionProfile: 'workspace_write',
    modelSelection: null,
    automationOccurrence: null,
  }]
  const spaceListeners = new Set<(event: SpaceChangeNotice) => void>()
  const listeners = new Set<(event: { conversationId: string }) => void>()
  const beforeDelete = vi.fn(async () => true)
  const deleted: string[] = []
  const listSpaces = vi.fn(async () => savedSpaces)
  const persistWorkspaceState = vi.fn<() => Promise<boolean>>().mockResolvedValue(true)
  const errors: unknown[] = []
  const api = {
    spaces: { onChanged: (listener: (event: SpaceChangeNotice) => void) => {
      spaceListeners.add(listener)
      return () => spaceListeners.delete(listener)
    }, list: listSpaces, create: async () => {
      const value = await creation.promise
      savedSpaces = [value]
      return value
    }, update: async () => {
      savedSpaces = [space()]
      return savedSpaces[0]
    }, delete: async () => ({ ok: true }), selectDirectory: async () => null, revealFile: async () => {} },
    conversations: { onHistoryChanged: (listener: (event: { conversationId: string }) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }, onChanged: () => () => {}, list: async () => savedTasks, listHistory: async (query: ConversationHistoryQuery) => ({ items: savedTasks.filter(task => query.kind === 'attention' ? task.activity !== 'idle' : task.activity === 'idle').map(historyItem), nextCursor: null }), getHistoryEntries: async (ids: readonly string[]) => savedTasks.filter(task => ids.includes(task.id)).map(historyItem), delete: async (id: string) => {
      savedTasks = savedTasks.filter(task => task.id !== id)
      return true
    } },
    executions: { activity: async () => ({ hasBlockingAnswer: false }), list: async () => [], onChanged: () => () => {} },
    taskMarks: { list: async () => [], states: async () => [] },
    workspaceState: { read: async () => null },
  } as unknown as LexoraDesktopApi['localChat']
  const config = shallowRef<{ desktop: { taskSidebar: { collapsed: boolean, collapsedSections: string[], collapsedSpaces: string[], width: number | null, spaceOrder: string[], taskOrder: Record<string, string[]>, autoSortByActivity: boolean }, taskSidebarPinnedItems: readonly unknown[] } } | null>(null)
  const settingsWrites: Array<{ desktop?: { taskSidebar?: { autoSortByActivity?: boolean, taskOrder?: Record<string, string[]> } } }> = []
  const applicationSettings = {
    config,
    language: shallowRef('zh-CN'),
    updateSettings: async (patch: { desktop?: { taskSidebar?: { autoSortByActivity?: boolean, taskOrder?: Record<string, string[]> } } }) => {
      settingsWrites.push(patch)
      if (config.value && patch.desktop?.taskSidebar) {
        config.value = {
          desktop: {
            ...config.value.desktop,
            taskSidebar: { ...config.value.desktop.taskSidebar, ...patch.desktop.taskSidebar },
          },
        }
      }
      return true
    },
  } as unknown as ApplicationSettings
  const index = scope.run(() => useTaskIndex({ api, applicationSettings, ready: shallowRef(true), beforeTaskDelete: beforeDelete, onTaskRemoved: id => deleted.push(id) }))!
  const owner = paneScope.run(() => useTaskSpaces({
    index,
    activateDraftScope: (id) => {
      spaceId.value = id
      draftId.value = `${id}-draft`
    },
    draftId,
    onError: error => errors.push(error),
    persistWorkspaceState,
    selectDefaultModel() {},
    spaceId,
  }))!
  return { index, config, settingsWrites, changeSpace(value: LocalSpace, revision: number) {
    savedSpaces = [value]
    for (const listener of spaceListeners) listener({ sourceId: 'source', spaceId: value.id, kind: 'updated', revision })
  }, creation, draftId, errors, owner, persistWorkspaceState, listSpaces, scope, paneScope, spaceId, beforeDelete, deleted, activity(value: LocalConversationSummary['activity'], conversationId = 'task') {
    savedTasks = savedTasks.map(task => task.id === conversationId ? { ...task, activity: value } : task)
    for (const listener of listeners) listener({ conversationId })
  } }
}
function historyItem(conversation: LocalConversationSummary) {
  return { conversation, markState: { conversationId: conversation.id, markId: null, resultRunId: null, unread: false, readRevision: 0 } }
}
const input = { icon: 'folder' as const, iconColor: 'default' as const, name: 'Created', memoryScope: 'space_only' as const, primaryDirectory: null }

describe('shared task index ownership', () => {
  it('refreshes internal Space commits, drops replayed notices and detaches at scope disposal', async () => {
    vi.useFakeTimers()
    const f = fixture()
    await f.index.initialize()
    f.changeSpace({ ...space(), name: 'Updated by a tool' }, 2)
    await vi.advanceTimersByTimeAsync(60)
    expect(f.index.index.spaces.value[0]?.name).toBe('Updated by a tool')
    f.changeSpace({ ...space(), name: 'Stale replay' }, 1)
    await vi.advanceTimersByTimeAsync(60)
    expect(f.index.index.spaces.value[0]?.name).toBe('Updated by a tool')
    f.scope.stop()
    f.changeSpace({ ...space(), name: 'After disposal' }, 3)
    await vi.advanceTimersByTimeAsync(60)
    expect(f.index.index.spaces.value[0]?.name).toBe('Updated by a tool')
  })

  it('updates background task activity without an open task view', async () => {
    vi.useFakeTimers()
    const f = fixture()
    f.paneScope.stop()
    await f.index.initialize()
    expect(f.index.index.tasks.value[0]?.activity).toBe('idle')
    f.activity('awaiting_approval')
    await vi.advanceTimersByTimeAsync(100)
    expect(f.index.index.tasks.value[0]?.activity).toBe('awaiting_approval')
  })

  it('keeps the space locked until the last task stops, including tasks outside the loaded history', async () => {
    vi.useFakeTimers()
    const f = fixture(space())
    f.paneScope.stop()
    await f.index.initialize()
    const activeRunCount = () => f.index.index.spaces.value[0]?.activeRunCount
    expect(activeRunCount()).toBe(0)

    f.listSpaces.mockResolvedValue([{ ...space(), activeRunCount: 2 }])
    f.activity('running')
    f.activity('running', 'background')
    await vi.advanceTimersByTimeAsync(100)
    expect(activeRunCount()).toBe(2)

    f.listSpaces.mockResolvedValue([{ ...space(), activeRunCount: 1 }])
    f.activity('idle')
    await vi.advanceTimersByTimeAsync(100)
    expect(activeRunCount()).toBe(1)

    f.listSpaces.mockResolvedValue([space()])
    f.activity('idle', 'background')
    await vi.advanceTimersByTimeAsync(100)
    expect(activeRunCount()).toBe(0)
  })

  it('preserves the task when closing its working copies is cancelled', async () => {
    const f = fixture()
    await f.index.initialize()
    f.beforeDelete.mockResolvedValueOnce(false)
    await f.index.index.deleteTask('task')
    expect(f.index.index.tasks.value.map(task => task.id)).toEqual(['task'])
    expect(f.deleted).toEqual([])
    await f.index.index.deleteTask('task')
    expect(f.index.index.tasks.value).toEqual([])
    expect(f.deleted).toEqual(['task'])
  })
  it('does not surface an old persistence failure in another draft', async () => {
    const f = fixture()
    const persistence = deferred<boolean>()
    f.index.data.applySpace(space())
    f.persistWorkspaceState.mockReturnValueOnce(persistence.promise)
    const activating = f.owner.activateSpaceDraft('created')
    f.draftId.value = 'other-draft'
    persistence.reject(new Error('old persistence failed'))
    await activating
    expect(f.draftId.value).toBe('other-draft')
    expect(f.errors).toEqual([])
  })
  it('retains a successful creation when refreshing the index fails', async () => {
    const f = fixture()
    f.listSpaces.mockRejectedValueOnce(new Error('refresh unavailable'))
    const creating = f.owner.createSpace(input)
    f.creation.resolve(space())
    expect(await creating).toBe(true)
    expect(f.index.index.spaces.value.map(space => space.id)).toEqual(['created'])
    expect(f.spaceId.value).toBe('created')
    expect(f.index.errorMessage.value).not.toBeNull()
  })
  it('does not replace a newer Space selection in the same stable draft', async () => {
    const f = fixture()
    const creating = f.owner.createSpace(input)
    f.spaceId.value = 'newer-space'
    f.creation.resolve(space())
    expect(await creating).toBe(true)
    expect(f.index.index.spaces.value.map(space => space.id)).toEqual(['created'])
    expect(f.draftId.value).toBe('global-draft')
    expect(f.spaceId.value).toBe('newer-space')
  })
  it('freezes the visible task order into manual positions when automatic time sorting is turned off', async () => {
    const make = (id: string, time: string) => ({ buddyId: 'default', id, title: id, activity: 'idle', activeBranchId: `branch-${id}`, spaceId: null, deletedAt: null, createdAt: time, lastActivityAt: time, updatedAt: time, approvalPolicy: 'policy', executionProfile: 'workspace_write', modelSelection: null, automationOccurrence: null }) as LocalConversationSummary
    const f = fixture(undefined, [
      make('old', '2026-01-01T00:00:00Z'),
      make('new', '2026-01-03T00:00:00Z'),
      make('mid', '2026-01-02T00:00:00Z'),
    ])
    const setAutoSort = async (autoSortByActivity: boolean) => {
      f.config.value = { desktop: { taskSidebar: { collapsed: false, collapsedSections: [], collapsedSpaces: [], width: null, spaceOrder: [], taskOrder: f.config.value?.desktop.taskSidebar.taskOrder ?? {}, autoSortByActivity }, taskSidebarPinnedItems: [] } }
      await nextTick()
    }
    await setAutoSort(true)
    await f.index.initialize()
    await setAutoSort(false)
    await nextTick()
    await Promise.resolve()
    await Promise.resolve()
    const writer = f.settingsWrites.find(write => write.desktop?.taskSidebar?.taskOrder)
    expect(writer?.desktop?.taskSidebar?.taskOrder?.tasks).toEqual(['new', 'mid', 'old'])
    expect(f.index.index.sidebar.taskOrder.value.tasks).toEqual(['new', 'mid', 'old'])

    await setAutoSort(true)
    await nextTick()
    await Promise.resolve()
    await Promise.resolve()
    expect(f.settingsWrites.at(-1)?.desktop?.taskSidebar?.taskOrder).toEqual({})
    expect(f.index.index.sidebar.taskOrder.value).toEqual({})
  })

  it('keeps the shared result after closing the originating pane', async () => {
    const f = fixture()
    const creating = f.owner.createSpace(input)
    f.paneScope.stop()
    f.creation.resolve(space())
    expect(await creating).toBe(true)
    expect(f.index.index.spaces.value.map(space => space.id)).toEqual(['created'])
    expect(f.draftId.value).toBe('global-draft')
  })
})
