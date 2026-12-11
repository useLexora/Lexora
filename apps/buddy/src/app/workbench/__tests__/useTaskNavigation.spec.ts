import type { LexoraDesktopApi } from '@buddy-electron/shared/desktopApi'
import type { TaskWorkspaceResource } from '../taskResource'
import type { TaskCapability } from '@/modules/tasks'
import type { SplitDirection } from '@/workbench/common/workbench'
import { deferred } from '@buddy-tests/deferred'
import { afterEach, describe, expect, it } from 'vitest'
import { computed, effectScope, shallowRef } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { panes, resourceKey } from '@/workbench/common/workbench'
import { ContributionRegistry } from '@/workbench/services/ContributionRegistry'
import { WorkbenchController } from '@/workbench/services/WorkbenchController'
import { draftResource, taskResource } from '../taskResource'
import { TaskWorkspacePool } from '../TaskWorkspacePool'
import { useTaskNavigation } from '../useTaskNavigation'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function fixture(initialize?: (id: string | null) => Promise<void>) {
  const registry = new ContributionRegistry()
  registry.register('tasks', scope => scope.view({ id: 'task', renderer: 'task', label: 'Task', locations: ['main'], supports: resource => ['task', 'draft'].includes(resource.scheme), multiple: false }))
  let navigation: ReturnType<typeof useTaskNavigation>
  const commit = { allow: true }
  const controller = new WorkbenchController(registry, (view, _, signal, windowId) => commit.allow ? navigation.prepareClose(view, windowId, signal) : Promise.resolve(false))
  const api = { localChat: {
    conversations: {
      get: async (id: string) => ({ id, activeBranchId: `${id}-main`, spaceId: null, deletedAt: null }),
      listBranches: async (id: string) => [`${id}-main`, `${id}-fork`].map(branchId => ({ id: branchId, conversationId: id })),
    },
  } } as unknown as LexoraDesktopApi
  const created: TaskCapability[] = []
  const disposed = new Set<TaskCapability>()
  const draftText = shallowRef('unsent input')
  const pool = new TaskWorkspacePool({
    conversations: api.localChat.conversations,
    index: { ensureConversation: async () => {}, applyConversation: () => {} },
    createTask: ({ initialTarget }) => {
      const task = {
        initialize: async () => initialize?.(initialTarget.conversationId),
        dispose: () => disposed.add(task),
        workspace: {
          restoration: { state: shallowRef('ready') },
          session: { activeConversationId: shallowRef(initialTarget.conversationId), activeBranchId: shallowRef(initialTarget.branchId) },
          composer: { hasUnsentContent: computed(() => !!draftText.value) },
        },
      } as unknown as TaskCapability
      created.push(task)
      return task
    },
  }, (previous, _task, resource) => {
    for (const view of Object.values(controller.layout.views)) {
      if (resourceKey(view.resource) === resourceKey(previous))
        controller.updateView(view.id, { resource })
    }
  }, async () => {})
  const subscription = controller.onDidChangeLayout(() => pool.retain(controller.renderedViews.map(view => view.resource)))
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/tasks', component: {} }] })
  await router.push('/tasks')
  const errors: unknown[] = []
  const decisions = { replacement: 'cancel' as 'cancel' | 'discard' | 'split', discard: false }
  const scope = effectScope()
  navigation = scope.run(() => useTaskNavigation({
    api,
    controller,
    pool,
    router,
    center: () => controller.layout.activePane,
    focusWindow: (id) => {
      const owner = controller.owner(id)
      if (!owner || controller.windowOfPane(owner.id) === 'main')
        return false
      controller.focus(id)
      return true
    },
    chooseReplacement: async () => decisions.replacement,
    confirmDiscard: async () => decisions.discard,
    onError: error => errors.push(error),
  }))!
  cleanups.push(async () => {
    scope.stop()
    subscription.dispose()
    await controller.dispose()
    registry.dispose()
    pool.dispose()
    expect(errors).toEqual([])
  })
  async function open(resource: TaskWorkspaceResource, direction?: SplitDirection) {
    await navigation.activateTask(resource, resource.id, { direction })
    return controller.context.view!.id
  }
  return { controller, pool, navigation, open, created, disposed, decisions, draftText, errors, commit }
}

describe('task navigation resource identity', () => {
  it('focuses detached history without disturbing the main draft and only moves it on explicit drop', async () => {
    const f = await fixture()
    const source = await f.open(taskResource('task', 'task-fork'))
    const original = f.pool.peek(taskResource('task', 'task-fork'))
    expect(f.controller.detachToWindow('secondary', f.controller.layout.views[source]!.resource, 'Task')).toBe(source)
    const draft = await f.open(draftResource('dirty'))
    const pane = f.controller.owner(draft)!.id
    await f.navigation.activateTask(taskResource('task'), 'Task')
    expect(f.controller.context.view?.id).toBe(source)
    expect(f.controller.windowOfPane(f.controller.owner(source)!.id)).toBe('secondary')
    expect(f.controller.pane(pane)?.view).toBe(draft)
    await f.navigation.activateTask(taskResource('task'), 'Task', { paneId: pane, move: true })
    expect(f.controller.windowOfPane(f.controller.owner(source)!.id)).toBe('secondary')
    expect(f.controller.pane(pane)?.view).toBe(draft)
    expect(f.pool.peek(taskResource('task', 'task-fork'))).toBe(original)
    expect(f.disposed.size).toBe(0)
    f.decisions.discard = true
    await f.navigation.activateTask(taskResource('task'), 'Task', { paneId: pane, move: true })
    expect(f.controller.pane(pane)?.view).toBe(source)
    expect(f.controller.layout.views[draft]).toBeUndefined()
    expect(f.controller.windowRoot('secondary')).toBeNull()
    expect(f.pool.peek(taskResource('task', 'task-fork'))).toBe(original)
  })

  it.each(['left', 'right', 'up', 'down'] as const)('moves an opened history task to the %s edge without replacing its view or workspace', async (direction) => {
    const f = await fixture()
    const resource = taskResource('a', 'a-fork')
    const source = await f.open(resource)
    const original = f.pool.peek(resource)
    f.controller.updateView(source, { state: { readingAnchor: 'message-1' } })
    const oldPane = f.controller.owner(source)!.id
    const other = await f.open(taskResource('b'), 'right')
    const targetPane = f.controller.owner(other)!.id
    f.controller.setAuxiliary('taskBranches', { a: 'a-main' })

    await f.navigation.activateTask(taskResource('a'), 'a', { paneId: targetPane, direction, move: true })

    expect(Object.keys(f.controller.layout.views).sort()).toEqual([source, other].sort())
    expect(f.controller.context.view?.id).toBe(source)
    expect(f.controller.layout.views[source]?.resource).toEqual(resource)
    expect(f.controller.layout.views[source]?.state).toEqual({ readingAnchor: 'message-1' })
    expect(f.controller.pane(oldPane)).toBeNull()
    expect(panes(f.controller.layout.root)).toHaveLength(2)
    expect(f.pool.peek(resource)).toBe(original)
    expect(f.created).toHaveLength(2)
    expect(f.disposed.has(original!)).toBe(false)
  })

  it('moves the original view into the center and closes only the replaced task', async () => {
    const f = await fixture()
    const resource = taskResource('a', 'a-fork')
    const source = await f.open(resource)
    const original = f.pool.peek(resource)
    const replaced = await f.open(taskResource('b'), 'right')
    const replacedTask = f.pool.peek(f.controller.layout.views[replaced]!.resource)!
    const targetPane = f.controller.owner(replaced)!.id

    await f.navigation.activateTask(taskResource('a'), 'a', { paneId: targetPane, move: true })

    expect(Object.keys(f.controller.layout.views)).toEqual([source])
    expect(f.controller.pane(targetPane)?.view).toBe(source)
    expect(panes(f.controller.layout.root)).toHaveLength(1)
    expect(f.pool.peek(resource)).toBe(original)
    expect(f.disposed).toEqual(new Set([replacedTask]))
    expect(f.created).toHaveLength(2)
  })

  it('preserves both panes and the unsent draft when discarding the replacement is cancelled', async () => {
    const f = await fixture()
    const resource = taskResource('a', 'a-fork')
    const source = await f.open(resource)
    const draft = await f.open(draftResource('draft'), 'right')
    const before = structuredClone(f.controller.layout)

    await f.navigation.activateTask(taskResource('a'), 'a', { paneId: f.controller.owner(draft)!.id, move: true })

    expect(f.controller.layout).toEqual(before)
    expect(f.draftText.value).toBe('unsent input')
    expect(f.disposed.size).toBe(0)
    expect(f.created).toHaveLength(2)
    expect(f.controller.layout.views[source]?.resource).toEqual(resource)

    f.decisions.discard = true
    await f.navigation.activateTask(taskResource('a'), 'a', { paneId: f.controller.owner(draft)!.id, move: true })
    expect(Object.keys(f.controller.layout.views)).toEqual([source])
    expect(f.controller.context.view?.id).toBe(source)
    expect(f.pool.peek(resource)).toBe(f.created[0])
  })

  it('uses the active branch for history opening and dragging when several branches are visible', async () => {
    const f = await fixture()
    const main = await f.open(taskResource('a', 'a-main'))
    const fork = await f.open(taskResource('a', 'a-fork'), 'right')
    const other = await f.open(taskResource('b'), 'right')
    const targetPane = f.controller.owner(other)!.id
    f.controller.focus(fork)
    f.controller.setAuxiliary('taskBranches', { a: 'a-main' })

    await f.navigation.activateTask(taskResource('a'), 'a')
    expect(f.controller.context.view?.id).toBe(fork)
    await f.navigation.activateTask(taskResource('a'), 'a', { paneId: targetPane, direction: 'down', move: true })

    expect(f.controller.context.view?.id).toBe(fork)
    expect(f.controller.layout.views[main]?.resource).toEqual(taskResource('a', 'a-main'))
    expect(f.controller.layout.views[fork]?.resource).toEqual(taskResource('a', 'a-fork'))
    expect(Object.keys(f.controller.layout.views)).toHaveLength(3)
    expect(f.created).toHaveLength(3)
  })

  it('keeps explicit branch dragging independent of the active branch and local memory', async () => {
    const f = await fixture()
    const main = await f.open(taskResource('a', 'a-main'))
    const other = await f.open(taskResource('b'), 'right')
    const targetPane = f.controller.owner(other)!.id
    f.controller.setAuxiliary('taskBranches', { a: 'a-main' })
    f.controller.focus(main)

    await f.navigation.activateTask(taskResource('a', 'a-fork'), 'a fork', { paneId: targetPane, direction: 'right', move: true })
    const fork = f.controller.context.view!.id
    expect(fork).not.toBe(main)
    expect(f.controller.layout.views[fork]?.resource).toEqual(taskResource('a', 'a-fork'))
    f.controller.focus(main)
    await f.navigation.activateTask(taskResource('a', 'a-fork'), 'a fork', { paneId: targetPane, direction: 'down', move: true })

    expect(f.controller.context.view?.id).toBe(fork)
    expect(f.controller.layout.views[main]?.resource).toEqual(taskResource('a', 'a-main'))
    expect(f.pool.peek(taskResource('a', 'a-fork'))).not.toBe(f.pool.peek(taskResource('a', 'a-main')))
    expect(Object.keys(f.controller.layout.views)).toHaveLength(3)
    expect(f.created).toHaveLength(3)
  })

  it.each([false, true])('opens a closed task on the locally remembered branch (move: %s)', async (move) => {
    const f = await fixture()
    f.controller.setAuxiliary('taskBranches', { a: 'a-fork' })

    await f.navigation.activateTask(taskResource('a'), 'a', { move })

    expect(f.controller.context.view?.resource).toEqual(taskResource('a', 'a-fork'))
    expect(f.pool.peek(taskResource('a', 'a-fork'))?.workspace.session.activeBranchId.value).toBe('a-fork')
    expect(f.created).toHaveLength(1)
  })

  it.each(['load fails', 'commit veto', 'commit succeeds'] as const)('keeps the detached draft until an unopened history task is ready: %s', async (result) => {
    const started = deferred<void>()
    const loading = deferred<void>()
    const f = await fixture(async (id) => {
      if (id !== 'history')
        return
      started.resolve()
      await loading.promise
    })
    const draft = await f.open(draftResource('unsent'))
    f.controller.detachToWindow('secondary', f.controller.layout.views[draft]!.resource, 'Draft')
    const target = f.controller.owner(draft)!.id
    const before = f.controller.layout
    f.decisions.replacement = 'discard'
    const moving = f.navigation.activateTask(taskResource('history'), 'History', { paneId: target, move: true })
    await started.promise
    expect(f.controller.layout).toBe(before)
    expect(f.draftText.value).toBe('unsent input')
    expect(f.disposed.size).toBe(0)
    if (result === 'load fails') {
      loading.reject(new Error('history unavailable'))
    }
    else {
      f.commit.allow = result === 'commit succeeds'
      loading.resolve()
    }
    const id = await moving
    if (result === 'commit succeeds') {
      expect(id).toBeTruthy()
      expect(f.controller.pane(target)?.view).toBe(id)
      expect(f.controller.layout.views[id!]!.resource).toEqual(taskResource('history', 'history-main'))
      expect(f.pool.peek(taskResource('history', 'history-main'))).toBe(f.created[1])
      expect(f.disposed).toEqual(new Set([f.created[0]]))
    }
    else {
      expect(id).toBeNull()
      expect(f.controller.layout).toBe(before)
      expect(f.pool.peek(draftResource('unsent'))).toBe(f.created[0])
      expect(f.disposed).toEqual(new Set([f.created[1]]))
    }
    expect(f.created).toHaveLength(2)
    if (result === 'load fails')
      expect(f.errors.splice(0)).toEqual([new Error('history unavailable')])
  })

  it('does not lend discard consent to a concurrent close or commit a stale history load over a newer target', async () => {
    const started = deferred<void>()
    const gate = deferred<void>()
    const f = await fixture(async (id) => {
      if (id !== 'slow')
        return
      started.resolve()
      await gate.promise
    })
    const draft = await f.open(draftResource('draft'))
    const paneId = f.controller.owner(draft)!.id
    f.decisions.replacement = 'discard'
    const slow = f.navigation.activateTask(taskResource('slow'), 'Slow', { paneId, move: true })
    await started.promise
    expect((await f.controller.close(draft)).committed).toBe(false)
    const fast = await f.navigation.activateTask(taskResource('fast'), 'Fast', { paneId, move: true })
    gate.resolve()
    expect(await slow).toBeNull()
    expect(f.controller.pane(paneId)?.view).toBe(fast)
    expect(f.pool.peek(taskResource('slow', 'slow-main'))).toBeUndefined()
    expect(f.pool.peek(taskResource('fast', 'fast-main'))).toBe(f.created[2])
  })

  it.each(['cancel', 'split', 'discard'] as const)('honors the %s decision when a history task would replace an unsent draft', async (replacement) => {
    const f = await fixture()
    const draft = await f.open(draftResource('draft'))
    f.controller.setAuxiliary('taskBranches', { a: 'a-fork' })
    f.decisions.replacement = replacement

    await f.navigation.activateTask(taskResource('a'), 'a', { move: true })

    expect(!!f.controller.layout.views[draft]).toBe(replacement !== 'discard')
    expect(Object.keys(f.controller.layout.views)).toHaveLength(replacement === 'split' ? 2 : 1)
    expect(f.controller.context.view?.resource).toEqual(replacement === 'cancel' ? draftResource('draft') : taskResource('a', 'a-fork'))
    expect(f.created).toHaveLength(replacement === 'cancel' ? 1 : 2)
  })
})
