import type { ContentWindowPlacement } from '@buddy-electron/shared/contentWindowPlacement'
import type { ContextWindowOpenOptions, PrepareContextMove } from '../useContextPanelWindows'
import { describe, expect, it, vi } from 'vitest'
import { nextTick, shallowRef } from 'vue'
import { useContextPanelWindows } from '../useContextPanelWindows'
import { useTaskContextPanel } from '../useTaskContextPanel'
import { contextPanelFixture } from './contextPanelFixture'

function fixture(open: (id: string, placement?: ContentWindowPlacement, options?: ContextWindowOpenOptions) => Promise<void> = async () => {}, hooks: { prepareMove?: PrepareContextMove, movableViews?: boolean } = {}) {
  const task = shallowRef<string | null>('first')
  const branch = shallowRef<string | null>('branch-a')
  const f = contextPanelFixture({ activeConversationId: task, activeBranchId: branch })
  const focused: string[] = []
  let canOpenInGroup: (tab: Parameters<typeof useContextPanelWindows>[0]['allTabs']['value'][number], groupId: string) => boolean = () => true
  const panel = f.scope.run(() => {
    const context = useTaskContextPanel({
      ...f.options,
      focusContextGroup: id => focused.push(id),
      canOpenInGroup: (tab, groupId) => canOpenInGroup(tab, groupId),
    })
    const windows = useContextPanelWindows(context, async () => false, f.options.onError, hooks.prepareMove)
    canOpenInGroup = windows.canOpenInGroup
    return { ...context, ...windows }
  })!
  const windows = new Set<string>()
  let onClosing: ((id: string) => void) | undefined
  let onCloseRequest: ((id: string) => Promise<boolean>) | undefined
  function loseHost(id: string) {
    onClosing?.(id)
    windows.delete(id)
  }
  async function requestClose(id: string) {
    const ok = await onCloseRequest?.(id)
    if (ok)
      windows.delete(id)
    return !!ok
  }
  panel.connectGroupWindows({
    open: async (id, placement, options) => {
      await open(id, placement, options)
      windows.add(id)
    },
    has: id => windows.has(id),
    close: (id) => { windows.delete(id) },
    onCloseRequest: (callback) => {
      onCloseRequest = callback
      return () => {
        onCloseRequest = undefined
      }
    },
    focus: (id) => { focused.push(id) },
    onClosing: (callback) => {
      onClosing = callback
      return () => {
        onClosing = undefined
      }
    },
    canPresent: () => true,
    canMove: tab => tab.kind !== 'view' || !!hooks.movableViews,
  })
  const ids = (group = 'main') => panel.groupTabs(group).map(tab => tab.id)
  return { task, branch, panel, windows, focused, loseHost, requestClose, ids }
}

const browser = (id: string, scope = 'task:first', pinned = false) => ({ kind: 'browser', id, conversationId: null, browserKey: id, scope, pinned })

it.each(['return', 'unexpected host loss'])('detaches only the visible group; %s restores its selection, pinned and hidden slots', async (action) => {
  const f = fixture()
  f.panel.restoreSnapshot({ tabs: [browser('a'), browser('hidden', 'task:second'), browser('b'), browser('pin', undefined, true)] })
  f.panel.selectTab('a')
  await f.panel.openPanel()
  const original = f.panel.allTabs.value
  expect(await f.panel.transferGroup('main', 'new')).toBe(true)
  const group = f.panel.groupOf('a')
  expect(f.windows).toEqual(new Set([group]))
  expect(f.ids(group)).toEqual(['pin', 'a', 'b'])
  expect(f.panel.groupActiveTab(group)?.id).toBe('a')
  expect(f.panel.allTabs.value).toBe(original)
  expect(f.ids()).toEqual([])
  await vi.waitFor(() => expect(f.panel.isOpen.value).toBe(false))
  f.panel.selectTab('b')
  if (action === 'return')
    expect(await f.panel.transferGroup(group, 'origin')).toBe(true)
  else
    f.loseHost(group)
  await vi.waitFor(() => expect(f.panel.isOpen.value).toBe(true))
  expect(f.ids()).toEqual(['pin', 'a', 'b'])
  expect(f.panel.activeTab.value?.id).toBe('b')
  expect(f.panel.allTabs.value).toBe(original)
  expect(f.windows.size).toBe(0)
  f.task.value = 'second'
  expect(f.ids()).toEqual(['hidden'])
})

it.each([false, true])('respects a subsequent manual close even if the group changes windows: %s', async (moveAgain) => {
  const f = fixture()
  f.panel.restoreSnapshot({ tabs: [browser('a'), browser('b')] })
  f.panel.selectTab('a')
  await f.panel.openPanel()
  await f.panel.transferGroup('main', 'new')
  await vi.waitFor(() => expect(f.panel.isOpen.value).toBe(false))
  await f.panel.openPanel()
  await f.panel.closePanel()
  if (moveAgain) {
    const first = f.panel.groupOf('a')
    expect(await f.panel.transferGroup(first, 'new')).toBe(true)
    await vi.waitFor(() => expect(f.windows.has(first)).toBe(false))
  }
  f.loseHost(f.panel.groupOf('a'))
  await nextTick()
  expect(f.ids()).toEqual(['a', 'b'])
  expect(f.panel.activeTab.value?.id).toBe('a')
  expect(f.panel.isOpen.value).toBe(false)
})

it('rejects both edges and the empty strip of a different task, but permits a return without an explicit slot', async () => {
  const f = fixture()
  f.panel.restoreSnapshot({ tabs: [browser('a'), browser('b', 'task:second')] })
  await f.panel.transferTab('a', 'new')
  const source = f.panel.groupOf('a')
  f.task.value = 'second'
  for (const before of ['b', null]) {
    expect(f.panel.canInsertTab('a', 'main', before)).toBe(false)
    expect(await f.panel.transferTab('a', 'main', before)).toBe(false)
  }
  f.panel.closeTab('b')
  expect(f.panel.canInsertTab('a', 'main', null)).toBe(false)
  expect(await f.panel.transferTab('a', 'main', null)).toBe(false)
  expect(f.windows.has(source)).toBe(true)
  expect(f.ids(source)).toEqual(['a'])
  f.task.value = 'first'
  expect(f.panel.canInsertTab('a', 'main', null)).toBe(true)
  f.task.value = 'second'
  expect(await f.panel.transferTab('a', 'main')).toBe(true)
  expect(f.ids()).toEqual([])
  f.task.value = 'first'
  expect(f.ids()).toEqual(['a'])
})

it('does not select an unselected agent browser just because the group moves', async () => {
  const f = fixture()
  f.panel.registerAgentBrowser({ conversationId: 'first', runId: 'run' })
  expect(f.panel.activeTab.value).toBeNull()
  const id = f.ids()[0]!
  await f.panel.transferGroup('main', 'new')
  const group = f.panel.groupOf(id)
  expect(group).not.toBe('main')
  expect(f.panel.groupActiveTab(group)).toBeNull()
  await f.panel.transferGroup(group, 'origin')
  expect(f.panel.activeTab.value).toBeNull()
})

it('cancels an entire in-flight group move if its members change and opens at most one native window', async () => {
  const gate = Promise.withResolvers<void>()
  const f = fixture(() => gate.promise)
  f.panel.addBrowser()
  const id = f.panel.activeTab.value!.id
  const moving = f.panel.transferGroup('main', 'new')
  expect(await f.panel.transferGroup('main', 'new')).toBe(false)
  f.panel.openChanges()
  const active = f.panel.activeTab.value!
  gate.resolve()
  expect(await moving).toBe(false)
  expect(f.ids()).toEqual([id, active.id])
  expect(f.panel.activeTab.value).toBe(active)
  expect(f.windows.size).toBe(0)
})

it('keeps hidden and pinned slots while a tab is away, without undoing later main-bar sorting', async () => {
  const f = fixture()
  f.panel.restoreSnapshot({ tabs: [browser('a'), browser('hidden', 'task:second'), browser('b'), browser('pin', undefined, true), browser('c')] })
  f.panel.openChanges()
  const changes = f.panel.activeTab.value!.id
  await f.panel.transferTab('b', 'new')
  const child = f.panel.groupOf('b')
  f.panel.moveTab(changes, 'a')
  expect(f.ids()).toEqual(['pin', changes, 'a', 'c'])
  f.task.value = 'second'
  f.loseHost(child)
  expect(f.ids()).toEqual(['hidden'])
  f.task.value = 'first'
  expect(f.ids()).toEqual(['pin', changes, 'a', 'b', 'c'])
  expect(f.panel.allTabs.value.map(tab => tab.id)).toEqual([changes, 'hidden', 'a', 'pin', 'b', 'c'])
})

it('distinguishes an explicit before / end drop from returning to the saved pinned slot', async () => {
  const initial = { x: 80, y: 110, width: 680, height: 540 }
  const placements: (ContentWindowPlacement | undefined)[] = []
  const f = fixture(async (_, placement) => {
    placements.push(placement)
  })
  f.panel.restoreSnapshot({ tabs: [...['p', 'q', 'r'].map(id => browser(id, undefined, true)), browser('s')] })
  await f.panel.transferTab('q', 'new', undefined, initial)
  expect(placements).toEqual([initial])
  expect(await f.panel.transferTab('q', 'main', 's')).toBe(false)
  expect(await f.panel.transferTab('q', 'main')).toBe(true)
  expect(f.ids()).toEqual(['p', 'q', 'r', 's'])
  await f.panel.transferTab('q', 'new')
  await f.panel.transferTab('q', 'main', 'p')
  expect(f.ids()).toEqual(['q', 'p', 'r', 's'])
  await f.panel.transferTab('q', 'new')
  await f.panel.transferTab('q', 'main', null)
  expect(f.ids()).toEqual(['p', 'r', 'q', 's'])
  await f.panel.transferTab('q', 'new')
  f.loseHost(f.panel.groupOf('q'))
  expect(f.ids()).toEqual(['p', 'r', 'q', 's'])
})

it('restores nested slots across restart and returns mixed origins individually, unless main is requested', async () => {
  const f = fixture()
  f.panel.restoreSnapshot({ tabs: ['a', 'b', 'c', 'd', 'e'].map(id => browser(id)) })
  await f.panel.transferTab('a', 'new')
  const parent = f.panel.groupOf('a')
  for (const id of ['b', 'c', 'd']) await f.panel.transferTab(id, parent)
  await f.panel.transferTab('b', 'new')
  const child = f.panel.groupOf('b')
  await f.panel.transferTab('e', child)
  f.panel.moveTab('d', 'a')
  const restored = fixture()
  restored.panel.restoreSnapshot(JSON.parse(JSON.stringify(f.panel.snapshot())))
  await vi.waitFor(() => expect(restored.windows).toEqual(new Set([parent, child])))
  expect(restored.ids(parent)).toEqual(['d', 'a', 'c'])
  restored.loseHost(child)
  expect(restored.ids(parent)).toEqual(['d', 'a', 'b', 'c'])
  expect(restored.ids()).toEqual(['e'])
  await restored.panel.transferTab('b', 'new')
  expect(await restored.panel.transferGroup(restored.panel.groupOf('b'), 'origin')).toBe(true)
  expect(restored.ids(parent)).toEqual(['d', 'a', 'b', 'c'])
  await restored.panel.transferTab('b', 'new')
  expect(await restored.panel.transferTab('b', 'main')).toBe(true)
  expect(restored.ids()).toEqual(['b', 'e'])
  restored.loseHost(parent)
  expect(restored.ids()).toEqual(['a', 'b', 'c', 'd', 'e'])
})

it('keeps legacy snapshots without return slots and does not reopen missing origins', async () => {
  const f = fixture()
  f.panel.restoreSnapshot({ tabs: ['a', 'b', 'c'].map(id => browser(id)), groups: [{ id: 'before-upgrade', tabs: ['b'], active: 'b' }] })
  await vi.waitFor(() => expect(f.windows.has('before-upgrade')).toBe(true))
  await f.panel.transferTab('b', 'new')
  const last = f.panel.groupOf('b')
  await nextTick()
  expect(f.windows).toEqual(new Set([last]))
  f.loseHost(last)
  expect(f.ids()).toEqual(['a', 'b', 'c'])
  expect(f.panel.groupIds.value).toEqual([])
})

it('groups material across task scopes without changing ownership; merge and unexpected host loss only change placement', async () => {
  const f = fixture()
  f.panel.openChanges()
  const first = f.panel.activeTab.value!
  await f.panel.transferTab(first.id, 'new')
  const a = f.panel.groupOf(first.id)
  expect(f.panel.tabs.value).toEqual([])
  f.task.value = 'second'
  f.panel.addBrowser()
  const second = f.panel.activeTab.value!
  await f.panel.transferTab(second.id, 'new')
  const b = f.panel.groupOf(second.id)
  f.panel.openChanges()
  const third = f.panel.activeTab.value!
  await f.panel.transferTab(third.id, b, second.id)
  expect(f.panel.groupTabs(b)).toEqual([third, second])
  f.panel.selectTab(second.id)
  f.panel.moveTab(second.id, third.id)
  expect(f.panel.groupTabs(b)).toEqual([second, third])
  expect(f.panel.groupActiveTab(b)).toEqual(second)
  f.panel.focusGroup(b)
  expect(f.panel.focusedTab.value).toEqual(second)
  expect(f.panel.groupActiveTab(a)).toEqual(first)
  expect(f.windows).toEqual(new Set([a, b]))
  await f.panel.transferGroup(b, a)
  await nextTick()
  expect(f.windows).toEqual(new Set([a]))
  expect(f.panel.groupTabs(a)).toEqual([first, second, third])
  expect(f.panel.groupActiveTab(a)).toEqual(second)
  f.loseHost(a)
  expect(f.panel.tabs.value).toEqual([second, third])
  expect(f.panel.activeTab.value).toEqual(second)
  f.task.value = 'first'
  expect(f.panel.tabs.value).toEqual([first])
  expect(f.panel.allTabs.value).toEqual([first, second, third])
})

it('keeps a detached changes overview on its original branch when the main task changes branches', async () => {
  const f = fixture()
  f.panel.openChanges()
  const id = f.panel.activeTab.value!.id
  await f.panel.transferTab(id, 'new')
  f.branch.value = 'branch-b'
  await nextTick()
  expect(f.panel.groupActiveTab(f.panel.groupOf(id))).toMatchObject({ id, branchId: 'branch-a' })
  f.panel.openChanges()
  expect(f.panel.activeTab.value).toMatchObject({ branchId: 'branch-b', scope: 'task:first' })
  expect(f.panel.activeTab.value?.id).not.toBe(id)
})

it('restores groups using their logical ids and falls back to original scopes on failed window creation', async () => {
  const f = fixture()
  f.panel.openChanges()
  const tab = f.panel.activeTab.value!
  await f.panel.transferTab(tab.id, 'new')
  const id = f.panel.groupOf(tab.id)
  const snapshot = JSON.parse(JSON.stringify(f.panel.snapshot()))
  const restored = fixture()
  restored.panel.restoreSnapshot(snapshot)
  await vi.waitFor(() => expect(restored.windows).toEqual(new Set([id])))
  expect(restored.panel.groupActiveTab(id)).toEqual(tab)
  const unavailable = fixture(async () => {
    throw new Error('window unavailable')
  })
  unavailable.panel.restoreSnapshot(snapshot)
  await vi.waitFor(() => expect(unavailable.panel.tabs.value).toEqual([tab]))
  expect(unavailable.panel.groupIds.value).toEqual([])
})

it('cancels an in-flight transfer if its source scope changes; unsupported resources stay put', async () => {
  const opening = Promise.withResolvers<void>()
  const f = fixture(() => opening.promise)
  f.panel.addBrowser()
  const tab = f.panel.activeTab.value!
  const transfer = f.panel.transferTab(tab.id, 'new')
  f.task.value = 'other'
  opening.resolve()
  expect(await transfer).toBe(false)
  expect(f.windows.size).toBe(0)
  f.task.value = 'first'
  expect(f.panel.tabs.value).toEqual([tab])
  f.panel.openView('extension', 'Editing', undefined, true)
  expect(await f.panel.transferGroup('main', 'new')).toBe(false)
  expect(f.panel.activeTab.value?.kind).toBe('view')
  expect(f.panel.groupIds.value).toEqual([])
})

it('admits a new view independently of whether a live view can transfer', async () => {
  const f = fixture()
  await f.panel.transferGroup('main', 'new')
  const group = f.panel.groupIds.value[0]!
  f.panel.openView('plugin', 'Editor', undefined, false, group)
  expect(f.ids(group)).toEqual(['plugin'])
  expect(f.panel.canTransferTab('plugin')).toBe(false)
  expect(f.panel.isOpen.value).toBe(false)
})

it('opens an empty standalone context window from an empty main panel, collapses main, skips snapshot persistence, and closes cleanly', async () => {
  const f = fixture()
  await f.panel.openPanel()
  expect(f.panel.isOpen.value).toBe(true)
  expect(await f.panel.transferGroup('main', 'new')).toBe(true)
  const emptyId = f.panel.groupIds.value[0]!
  expect(emptyId).toBeTruthy()
  expect(f.windows).toEqual(new Set([emptyId]))
  expect(f.ids(emptyId)).toEqual([])
  expect(f.panel.snapshot().groups).toBeUndefined()
  await vi.waitFor(() => expect(f.panel.isOpen.value).toBe(false))

  // Accepting a tab promotes the empty window to tab-backed; losing its last tab closes the shell.
  f.panel.restoreSnapshot({ tabs: [browser('a')] })
  expect(await f.panel.transferTab('a', emptyId, null)).toBe(true)
  expect(f.ids(emptyId)).toEqual(['a'])
  expect(f.panel.snapshot().groups).toEqual([{ id: emptyId, tabs: ['a'], active: 'a' }])
  expect(await f.panel.transferTab('a', 'main')).toBe(true)
  await nextTick()
  expect(f.panel.groupIds.value).toEqual([])
  expect(f.windows.size).toBe(0)

  // Explicit close request and unexpected host loss both clean up empty groups without revealing an empty main panel.
  f.panel.closeTab('a')
  expect(await f.panel.transferGroup('main', 'new')).toBe(true)
  const second = f.panel.groupIds.value[0]!
  expect(f.ids(second)).toEqual([])
  expect(await f.requestClose(second)).toBe(true)
  expect(f.panel.groupIds.value).toEqual([])
  expect(f.windows.size).toBe(0)

  await f.panel.closePanel()
  expect(await f.panel.transferGroup('main', 'new')).toBe(true)
  const third = f.panel.groupIds.value[0]!
  f.loseHost(third)
  await nextTick()
  expect(f.panel.groupIds.value).toEqual([])
  expect(f.panel.isOpen.value).toBe(false)
})

it('cancels an in-flight empty detach if a tab arrives in the main panel before the window opens', async () => {
  const gate = Promise.withResolvers<void>()
  const f = fixture(() => gate.promise)
  const detaching = f.panel.transferGroup('main', 'new')
  f.panel.addBrowser()
  gate.resolve()
  expect(await detaching).toBe(false)
  expect(f.panel.groupIds.value).toEqual([])
  expect(f.windows.size).toBe(0)
})

describe('confirming a cross-document move of views', () => {
  const view = (f: ReturnType<typeof fixture>, id: string) => f.panel.openView(id, id)

  it('confirms a single view before it leaves and again before it returns, but never an ordinary tab', async () => {
    const calls: string[][] = []
    const f = fixture(undefined, { movableViews: true, prepareMove: async (ids) => {
      calls.push([...ids])
      return { validate: () => true }
    } })
    view(f, 'v')
    f.panel.restoreSnapshot({ tabs: [browser('b')] })
    expect(await f.panel.transferTab('b', 'new')).toBe(true)
    expect(calls).toEqual([])
    expect(await f.panel.transferTab('v', 'new')).toBe(true)
    expect(calls).toEqual([['v']])
    expect(f.panel.groupOf('v')).not.toBe('main')
    expect(await f.panel.transferTab('v', 'main')).toBe(true)
    expect(calls).toEqual([['v'], ['v']])
    expect(f.panel.groupOf('v')).toBe('main')
  })

  it('confirms only the views of a whole group, for a detach and for a return to origin', async () => {
    const calls: string[][] = []
    const f = fixture(undefined, { movableViews: true, prepareMove: async (ids) => {
      calls.push([...ids])
      return { validate: () => true }
    } })
    f.panel.restoreSnapshot({ tabs: [browser('b')] })
    view(f, 'v')
    expect(await f.panel.transferGroup('main', 'new')).toBe(true)
    const group = f.panel.groupOf('v')
    expect(calls).toEqual([['v']])
    expect(await f.panel.transferGroup(group, 'origin')).toBe(true)
    expect(calls).toEqual([['v'], ['v']])
    expect(f.ids().sort()).toEqual(['b', 'v'])
  })

  it.each([
    ['refused', async () => false as const],
    ['failed', async () => { throw new Error('closing') }],
  ])('keeps the view where it was when the confirmation is %s, without leaving a window behind', async (_name, prepareMove) => {
    const f = fixture(undefined, { movableViews: true, prepareMove })
    view(f, 'v')
    expect(await f.panel.transferTab('v', 'new')).toBe(false)
    expect(f.panel.groupOf('v')).toBe('main')
    expect(f.windows.size).toBe(0)
    expect(await f.panel.transferGroup('main', 'new')).toBe(false)
    expect(f.panel.groupIds.value).toEqual([])
    expect(f.windows.size).toBe(0)
  })

  it('cancels the move when the confirmed plan is no longer valid at commit time', async () => {
    let valid = true
    const gate = Promise.withResolvers<void>()
    const slow = fixture(() => gate.promise, { movableViews: true, prepareMove: async () => ({ validate: () => valid }) })
    view(slow, 'v')
    const moving = slow.panel.transferTab('v', 'new')
    valid = false
    gate.resolve()
    expect(await moving).toBe(false)
    expect(slow.panel.groupOf('v')).toBe('main')
    expect(slow.windows.size).toBe(0)
  })

  it('runs one confirmation for a view that is already being moved', async () => {
    const gate = Promise.withResolvers<{ validate: () => boolean }>()
    let calls = 0
    const f = fixture(undefined, { movableViews: true, prepareMove: () => {
      calls += 1
      return gate.promise
    } })
    view(f, 'v')
    const first = f.panel.transferTab('v', 'new')
    expect(await f.panel.transferTab('v', 'new')).toBe(false)
    gate.resolve({ validate: () => true })
    expect(await first).toBe(true)
    expect(calls).toBe(1)
  })
})

it('detaches a tab live with inactive open options, returns the new group id without stealing focus, and cleans up on failure', async () => {
  const placement = { x: 120, y: 160, width: 720, height: 560 }
  const opens: Array<{ id: string, placement?: ContentWindowPlacement, options?: ContextWindowOpenOptions }> = []
  const f = fixture(async (id, nextPlacement, options) => {
    opens.push({ id, placement: nextPlacement, options })
  })
  f.panel.restoreSnapshot({ tabs: [browser('a')] })
  f.focused.length = 0
  const groupId = await f.panel.detachTabLive('a', placement)
  expect(groupId).toBeTruthy()
  expect(f.panel.groupOf('a')).toBe(groupId)
  expect(opens).toEqual([{ id: groupId!, placement, options: { inactive: true } }])
  expect(f.focused).toEqual([])

  f.panel.openView('extension', 'Extension')
  expect(await f.panel.detachTabLive('extension', placement)).toBeNull()
})
