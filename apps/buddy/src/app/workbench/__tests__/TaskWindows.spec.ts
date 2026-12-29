import type { ContentWindow } from '@/platform/desktop/contentWindows'
import type { WorkbenchNode } from '@/workbench/common/workbench'
import { deferred } from '@buddy-tests/deferred'
import { describe, expect, it } from 'vitest'
import { nextTick, shallowRef } from 'vue'
import { panes, recoverableLayout } from '@/workbench/common/workbench'
import { ContributionRegistry } from '@/workbench/services/ContributionRegistry'
import { restoreWorkbenchLayout, WorkbenchController } from '@/workbench/services/WorkbenchController'
import { restoreTaskInputViews } from '../restoreTaskInputViews'
import { draftResource, taskResource } from '../taskResource'
import { TaskWindows } from '../TaskWindows'

function fixture(prepareWindow?: () => Promise<void>, beforeClose: ConstructorParameters<typeof WorkbenchController>[1] = async view => view.resource.scheme !== 'draft') {
  const registry = new ContributionRegistry()
  registry.register('task', scope => scope.view({ id: 'task', renderer: 'task', locations: ['main'], label: 'Task', multiple: false, supports: () => true }))
  const controller = new WorkbenchController(registry, beforeClose)
  let request: ((entry: ContentWindow) => boolean | Promise<boolean> | undefined) | undefined
  const windows = shallowRef<readonly ContentWindow[]>([])
  let closing: ((entry: ContentWindow) => void) | undefined
  const host = {
    windows,
    async open(kind: 'task' | 'context', _title: string, id: string = crypto.randomUUID()) {
      await prepareWindow?.()
      const entry = { kind, id, window: { closed: false } } as ContentWindow
      windows.value = [...windows.value, entry]
      return entry
    },
    focus: () => {},
    setTitle: () => {},
    onCloseRequest(listener: NonNullable<typeof request>) {
      request = listener
      return () => {
        request = undefined
      }
    },
    onClosing(listener: (entry: ContentWindow) => void) {
      closing = listener
      return () => {
        closing = undefined
      }
    },
    close(id: string) {
      const entry = windows.value.find(item => item.id === id)
      if (!entry)
        return
      windows.value = windows.value.filter(item => item !== entry)
    },
  }
  const tasks = new TaskWindows(controller, host, resource => resource, resource => resource.id)
  return { controller, tasks, host, request: (entry: ContentWindow) => request?.(entry), unexpectedClose(entry: ContentWindow) {
    closing?.(entry)
    host.close(entry.id)
  } }
}

function split(node: WorkbenchNode) {
  if (node.kind !== 'split')
    throw new Error('Expected split')
  return node
}

describe('task view window ownership', () => {
  it('distinguishes native creation failure from a draft that can retry loading in its window', async () => {
    let failWindow = true
    const { tasks, controller, host } = fixture(async () => {
      if (failWindow)
        throw new Error('CONTENT_WINDOW_UNAVAILABLE')
    })
    const draft = draftResource('new', 'space')
    const initialize = async () => {
      throw new Error('TASK_RESTORATION_FAILED')
    }
    expect(await tasks.openDraft(draft, initialize)).toBe('windowFailed')
    expect(tasks.resourceView(draft)).toBeNull()
    expect(host.windows.value).toHaveLength(0)

    failWindow = false
    expect(await tasks.openDraft(draft, initialize)).toBe('initializationFailed')
    const id = tasks.resourceView(draft)!
    expect(controller.layout.views[id]?.resource).toEqual(draft)
    expect(tasks.entry(id)).toBe(host.windows.value[0])
    expect(await tasks.openDraft(draft, async () => {})).toBe('opened')
    expect(host.windows.value).toHaveLength(1)
    expect(tasks.resourceView(draft)).toBe(id)
  })

  it('does not report a retryable failure after the draft was closed during initialization', async () => {
    const { tasks, controller, host } = fixture(undefined, async () => true)
    const draft = draftResource('closing')
    const result = await tasks.openDraft(draft, async () => {
      await controller.close(tasks.resourceView(draft)!)
      throw new Error('TASK_UNAVAILABLE')
    })
    await nextTick()
    expect(result).toBe('closed')
    expect(host.windows.value).toHaveLength(0)
  })

  it.each(['left', 'right', 'up', 'down'] as const)('returns to the original %s slot, not the active pane, preserving split ids and ratios', async (direction) => {
    const { controller, tasks } = fixture()
    const sibling = (await controller.open(taskResource('task', 'main'), 'Main'))!
    const elsewhere = (await controller.open(draftResource('other'), 'Other', { direction: 'down' }))!
    controller.resize(controller.layout.root.id, 0.63)
    const id = (await controller.open(taskResource('task', 'fork'), 'Fork', { paneId: controller.owner(sibling)!.id, direction }))!
    controller.resize(split(controller.layout.root).first.id, 0.34)
    const original = controller.layout.root
    await tasks.detachView(id)
    controller.focus(elsewhere)
    expect(tasks.returnView(id)).toBe(true)
    expect(controller.layout.root).toEqual(original)
    expect(controller.context.view?.id).toBe(id)
  })

  it.each(['left', 'right', 'up', 'down'] as const)('moves the last main pane to the %s edge of the selected secondary pane and persists its geometry', async (direction) => {
    const { controller, tasks } = fixture()
    const id = (await controller.open(draftResource('source'), 'Source'))!
    const view = controller.layout.views[id]
    await tasks.detachResource(taskResource('target'))
    const target = tasks.resourceView(taskResource('target'))!
    const windowId = tasks.windowId(target)!
    const targetPane = controller.owner(target)!.id
    await controller.open(draftResource('sibling'), 'Sibling', { paneId: targetPane, direction: 'right' })
    const previous = split(controller.windowRoot(windowId)!)
    expect(await controller.move(id, targetPane, direction)).toBe(id)
    expect(controller.layout.root).toMatchObject({ kind: 'pane', view: null })
    const tree = split(controller.windowRoot(windowId)!)
    expect(tree.second).toBe(previous.second)
    const moved = split(tree.first)
    expect(moved.axis).toBe(['left', 'right'].includes(direction) ? 'horizontal' : 'vertical')
    expect(panes(moved).map(pane => pane.view)).toEqual(['left', 'up'].includes(direction) ? [id, target] : [target, id])
    expect(controller.layout.views[id]).toBe(view)
    controller.resize(moved.id, 0.36)
    const restored = fixture()
    restored.controller.restoreLayout(restoreWorkbenchLayout(JSON.parse(JSON.stringify(recoverableLayout(controller.layout)))))
    await restored.tasks.restore((error) => {
      throw error
    })
    expect(restored.controller.windowRoot(windowId)).toEqual(controller.windowRoot(windowId))
    expect(restored.tasks.viewId(windowId)).toBe(id)
    expect(restored.host.windows.value.map(window => window.id)).toEqual([windowId])
  })

  it('plans a full pane when even a directional drop would only fill the vacant pane', async () => {
    const { controller, tasks } = fixture()
    const id = (await controller.open(draftResource('source'), 'Source'))!
    await tasks.detachView(id)
    const target = controller.layout.root.id
    expect(await controller.move(id, target, 'right')).toBe(id)
    expect(controller.layout.root).toEqual({ kind: 'pane', id: target, view: id })
  })

  it('wraps the surviving sibling subtree without reverting its edits or replacing a new draft', async () => {
    const { controller, tasks } = fixture()
    const id = (await controller.open(taskResource('detached'), 'Detached'))!
    const left = (await controller.open(taskResource('left'), 'Left', { direction: 'right' }))!
    await controller.open(taskResource('right'), 'Right', { direction: 'down' })
    controller.resize(controller.layout.root.id, 0.71)
    const original = split(controller.layout.root)
    await tasks.detachView(id)
    await controller.open(draftResource('new'), 'New', { paneId: controller.owner(left)!.id })
    controller.resize(controller.layout.root.id, 0.38)
    const editedSibling = controller.layout.root
    expect(tasks.returnView(id)).toBe(true)
    expect(controller.layout.root).toEqual({ ...original, second: editedSibling })
  })

  it('rejects a vanished explicit target without ending the drag ownership and honors the chosen pane and direction on return', async () => {
    const { controller, tasks } = fixture()
    const first = (await controller.open(taskResource('task', 'main'), 'Main'))!
    const target = (await controller.open(draftResource('keep'), 'Keep', { direction: 'right' }))!
    const id = (await controller.open(taskResource('task', 'fork'), 'Fork', { paneId: controller.owner(first)!.id, direction: 'left' }))!
    const oldPane = controller.owner(id)!.id
    await tasks.detachView(id)
    const main = split(controller.layout.root)
    expect(await controller.move(id, oldPane, 'down')).toBeNull()
    expect(controller.layout.root).toBe(main)
    expect(tasks.windowId(id)).not.toBeNull()
    expect(await controller.move(id, controller.owner(target)!.id, 'up')).toBe(id)
    const result = split(controller.layout.root)
    expect(result.first).toEqual(main.first)
    expect(result.second).toMatchObject({ axis: 'vertical', first: { view: id }, second: main.second })
    expect(tasks.returnView(id)).toBe(false)
    expect(panes(result).filter(pane => pane.view === id)).toHaveLength(1)
  })

  it.each([true, false])('recovers both independent branches after restart in either return order (earlier first: %s)', async (earlierFirst) => {
    const { controller, tasks } = fixture()
    const main = (await controller.open(taskResource('task', 'main'), 'Main'))!
    const fork = (await controller.open(taskResource('task', 'fork'), 'Fork', { direction: 'up' }))!
    controller.resize(controller.layout.root.id, 0.67)
    const original = controller.layout.root
    await tasks.detachView(fork)
    await tasks.detachView(main)
    const live = controller.layout.root
    const restored = fixture()
    const saved = restoreWorkbenchLayout(JSON.parse(JSON.stringify(recoverableLayout(controller.layout))))
    expect(saved.root).toEqual(live)
    restored.controller.restoreLayout(saved)
    await restored.tasks.restore((error) => {
      throw error
    })
    expect(restored.controller.layout.root).toEqual(live)
    expect(restored.tasks.windowId(fork)).toBe(tasks.windowId(fork))
    expect(restored.tasks.windowId(main)).toBe(tasks.windowId(main))
    for (const id of earlierFirst ? [fork, main] : [main, fork])
      expect(restored.tasks.returnView(id)).toBe(true)
    expect(restored.controller.layout.root).toEqual(original)
    expect(Object.keys(restored.controller.layout.views)).toHaveLength(2)
  })

  it('collapses missing draft panes in their persisted secondary tree without invalidating the remaining active pane', async () => {
    const { controller, tasks } = fixture()
    await tasks.detachResource(taskResource('keep'))
    const keep = tasks.resourceView(taskResource('keep'))!
    const windowId = tasks.windowId(keep)!
    const lost = (await controller.open(draftResource('lost'), 'Lost', { paneId: controller.owner(keep)!.id, direction: 'right' }))!
    await tasks.detachResource(draftResource('orphan'))
    const orphanWindow = tasks.windowId(tasks.resourceView(draftResource('orphan'))!)!
    const saved = restoreWorkbenchLayout(recoverableLayout(controller.layout))
    await restoreTaskInputViews(saved, { find: async () => null })
    expect(saved.windows?.[windowId]).toMatchObject({ root: controller.owner(keep), activePane: controller.owner(keep)!.id })
    expect(saved.windows?.[orphanWindow]).toBeUndefined()
    expect(saved.views[lost]).toBeUndefined()
    expect(saved.root).toEqual(controller.layout.root)
  })

  it('writes all draft owners into the v2 root; partition-aware and root-only readers recover every view exactly once', async () => {
    const { controller, tasks } = fixture()
    const main = (await controller.open(draftResource('main'), 'Main'))!
    await tasks.detachResource(draftResource('one'))
    const one = tasks.resourceView(draftResource('one'))!
    const windowId = tasks.windowId(one)!
    const two = (await controller.open(draftResource('two'), 'Two', { paneId: controller.owner(one)!.id, direction: 'down' }))!
    await tasks.detachResource(draftResource('three'))
    const three = tasks.resourceView(draftResource('three'))!
    controller.resize(controller.windowRoot(windowId)!.id, 0.38)
    const saved = recoverableLayout(controller.layout)
    const disk = JSON.parse(JSON.stringify(saved))
    expect(disk.windows).toBeUndefined()
    const flat = [main, one, two, three].sort()
    expect(panes(saved.root).map(pane => pane.view).sort()).toEqual(flat)
    const rootOnly = restoreWorkbenchLayout({ ...disk, auxiliary: {} })
    expect(Object.keys(rootOnly.views).sort()).toEqual(flat)
    expect(rootOnly.windows).toBeUndefined()
    expect(restoreWorkbenchLayout(disk)).toEqual(controller.layout)
    expect(restoreWorkbenchLayout(controller.layout)).toEqual(controller.layout)
    disk.auxiliary.windowPartitions.windows[windowId].root = disk.auxiliary.windowPartitions.main
    const stale = restoreWorkbenchLayout(disk)
    expect(stale.windows).toBeUndefined()
    expect(stale.root).toEqual(saved.root)
    expect(Object.keys(stale.views).sort()).toEqual(flat)
  })

  it('keeps every detached draft within the root-only reader budget at the workbench view limit', async () => {
    const { controller, tasks } = fixture()
    for (let i = 0; i < 16; ++i) expect(await tasks.detachResource(draftResource(`draft-${i}`))).toBe(true)
    expect(await tasks.detachResource(draftResource('over-limit'))).toBe(false)
    const disk = recoverableLayout(controller.layout)
    const restored = restoreWorkbenchLayout({ ...disk, auxiliary: {} })
    expect(Object.keys(restored.views).sort()).toEqual(Object.keys(controller.layout.views).sort())
    expect(panes(restored.root).filter(pane => pane.view)).toHaveLength(16)
    expect(restoreWorkbenchLayout(disk)).toEqual(controller.layout)
  })

  it('keeps a vacant sibling pane across shutdown while its branch is still detached', async () => {
    const { controller, tasks } = fixture()
    const main = (await controller.open(taskResource('task', 'main'), 'Main'))!
    const fork = (await controller.open(taskResource('task', 'fork'), 'Fork', { direction: 'down' }))!
    controller.resize(controller.layout.root.id, 0.72)
    const original = controller.layout.root
    await tasks.detachView(main)
    await tasks.detachView(fork)
    expect(tasks.returnView(main)).toBe(true)
    const partial = controller.layout.root
    expect(panes(partial).map(pane => pane.view)).toEqual([main, null])
    tasks.dispose()
    const saved = restoreWorkbenchLayout(recoverableLayout(controller.layout))
    expect(saved.root).toEqual(partial)
    const restored = fixture()
    restored.controller.restoreLayout(saved)
    await restored.tasks.restore((error) => {
      throw error
    })
    expect(restored.controller.layout.root).toEqual(partial)
    expect(restored.tasks.returnView(fork)).toBe(true)
    expect(restored.controller.layout.root).toEqual(original)
  })

  it('reopens a legacy window-id snapshot with no slot and returns safely beside an occupied main pane', async () => {
    const { controller, tasks } = fixture()
    const id = (await controller.open(taskResource('legacy'), 'Legacy'))!
    const draft = (await controller.open(draftResource('keep'), 'Keep', { direction: 'right' }))!
    controller.setAuxiliary('taskWindows', { [id]: 'legacy-window' })
    await tasks.restore((error) => {
      throw error
    })
    expect(tasks.windowId(id)).toBe('legacy-window')
    expect(tasks.returnView(id)).toBe(true)
    expect(panes(controller.layout.root).map(pane => pane.view)).toEqual([draft, id])
    expect(controller.layout.auxiliary.taskWindows).toBeUndefined()
  })

  it('leaves the split untouched if native opening is cancelled, and keeps the full fallback tree if reopening fails', async () => {
    const fail = async () => {
      throw new Error('Window unavailable')
    }
    const { controller, tasks } = fixture(fail)
    const id = (await controller.open(taskResource('a'), 'A'))!
    await controller.open(taskResource('b'), 'B', { direction: 'down' })
    controller.resize(controller.layout.root.id, 0.42)
    const original = controller.layout.root
    await expect(tasks.detachView(id)).rejects.toThrow('Window unavailable')
    expect(controller.layout.root).toBe(original)
    expect(controller.layout.auxiliary.taskWindows).toBeUndefined()
    const source = fixture()
    source.controller.restoreLayout(controller.layout)
    await source.tasks.detachView(id)
    controller.restoreLayout(restoreWorkbenchLayout(recoverableLayout(source.controller.layout)))
    const errors: unknown[] = []
    await tasks.restore(error => errors.push(error))
    expect(errors).toHaveLength(1)
    expect(controller.layout.root).toEqual(original)
    expect(controller.layout.auxiliary.taskWindows).toBeUndefined()
  })

  it('closes only the requested adopted branch without replacing the main draft or its sibling branch', async () => {
    const { controller, tasks, host, request } = fixture()
    const id = (await controller.open(draftResource('old'), 'Draft'))!
    await Promise.all([tasks.detachView(id), tasks.detachView(id)])
    expect(host.windows.value).toHaveLength(1)
    const target = tasks.entry(id)!
    expect(controller.windowOfPane(controller.owner(id)!.id)).toBe(target.id)
    expect(controller.pane(controller.layout.activePane)?.view).toBeNull()
    const mainDraft = (await controller.open(draftResource('new'), 'Another draft'))!
    controller.updateView(id, { resource: taskResource('conversation', 'fork'), title: 'Committed' })
    expect(tasks.resourceView(taskResource('conversation', 'fork'))).toBe(id)
    const sibling = (await controller.open(taskResource('conversation', 'main'), 'Main branch', { direction: 'right' }))!
    const root = controller.layout.root
    tasks.focus(id)
    expect(controller.context.view?.id).toBe(id)
    expect(await request(target)).toBe(true)
    expect(host.windows.value).toEqual([target])
    expect(tasks.entry(id)).toBeNull()
    expect(controller.layout.root).toBe(root)
    expect(Object.keys(controller.layout.views).sort()).toEqual([mainDraft, sibling].sort())
    expect(controller.layout.auxiliary.taskWindows).toBeUndefined()
  })

  it('leaves a cancelled draft in its own window, and waits for ordinary close completion before allowing destruction', async () => {
    const cleanup = deferred<void>()
    const committed = deferred<void>()
    let accepted = false
    let promptWindow: string | undefined
    const { controller, tasks, request, host } = fixture(undefined, async (_view, _closing, _signal, windowId) => {
      promptWindow = windowId
      return accepted && { complete: async () => {
        committed.resolve()
        await cleanup.promise
      } }
    })
    const id = (await controller.open(draftResource('draft'), 'Draft'))!
    await tasks.detachView(id)
    const entry = tasks.entry(id)!
    const before = controller.layout
    expect(await request(entry)).toBe(false)
    expect(promptWindow).toBe(entry.id)
    expect(controller.layout).toBe(before)
    expect(tasks.entry(id)).toBe(entry)
    expect(request({ ...entry, kind: 'context' })).toBeUndefined()
    accepted = true
    const closing = request(entry)
    await committed.promise
    expect(controller.layout.views[id]).toBeUndefined()
    expect(host.windows.value).toEqual([entry])
    cleanup.resolve()
    expect(await closing).toBe(true)
    expect(controller.layout.auxiliary.taskWindows).toBeUndefined()
  })

  it('cancels an entire multi-pane native close when one draft refuses, then closes every pane in one commit', async () => {
    let discard = false
    const prompts: string[] = []
    const { controller, tasks, request } = fixture(undefined, async (view, _, _signal, windowId) => {
      prompts.push(windowId!)
      return view.resource.scheme !== 'draft' || discard
    })
    const main = (await controller.open(draftResource('main'), 'Main'))!
    await tasks.detachResource(taskResource('first'))
    const first = tasks.resourceView(taskResource('first'))!
    const shell = tasks.entry(first)!
    const draft = (await controller.open(draftResource('second'), 'Second', { paneId: controller.owner(first)!.id, direction: 'down' }))!
    const previous = controller.layout
    expect(await request(shell)).toBe(false)
    expect(controller.layout).toBe(previous)
    discard = true
    expect(await request(shell)).toBe(true)
    expect(controller.layout.views[first]).toBeUndefined()
    expect(controller.layout.views[draft]).toBeUndefined()
    expect(controller.layout.root).toBe(previous.root)
    expect(controller.layout.views[main]).toBe(previous.views[main])
    expect(controller.windowRoot(shell.id)).toBeNull()
    expect(prompts).toEqual(Array.from({ length: 4 }).fill(shell.id))
  })

  it('reuses an existing multi-pane window from history but detaches just one pane from its own title', async () => {
    const { controller, tasks, host } = fixture()
    const first = taskResource('first')
    await tasks.detachResource(first)
    const id = tasks.resourceView(first)!
    const shell = tasks.windowId(id)!
    const sibling = (await controller.open(draftResource('sibling'), 'Sibling', { paneId: controller.owner(id)!.id, direction: 'down' }))!
    expect(await tasks.detachResource(first)).toBe(true)
    expect(host.windows.value.map(entry => entry.id)).toEqual([shell])
    expect(await tasks.detachView(id)).toBe(true)
    expect(tasks.windowId(id)).not.toBe(shell)
    expect(controller.windowRoot(shell)).toEqual(controller.owner(sibling))
    expect(tasks.windowId(sibling)).toBe(shell)
    expect(await tasks.detachView(id)).toBe(true)
    expect(host.windows.value).toHaveLength(2)
  })

  it('preserves a returned draft when a stale native request is confirmed after the move', async () => {
    const decision = deferred<boolean>()
    const { controller, tasks, request } = fixture(undefined, () => decision.promise)
    const id = (await controller.open(draftResource('draft'), 'Draft'))!
    await tasks.detachView(id)
    const close = request(tasks.entry(id)!)
    expect(tasks.returnView(id)).toBe(true)
    decision.resolve(true)
    expect(await close).toBe(false)
    expect(controller.owner(id)?.view).toBe(id)
  })

  it('recovers a draft to its pane on unexpected shell loss without discarding it', async () => {
    const { controller, tasks, unexpectedClose } = fixture()
    const id = (await controller.open(draftResource('draft'), 'Draft'))!
    const root = controller.layout.root
    await tasks.detachView(id)
    unexpectedClose(tasks.entry(id)!)
    expect(controller.layout.root).toEqual(root)
    expect(controller.layout.auxiliary.taskWindows).toBeUndefined()
  })

  it('opens history without touching the main draft and replaces only the selected secondary target on a center move', async () => {
    const { controller, tasks, host } = fixture()
    const draft = (await controller.open(draftResource('new'), 'Unsent'))!
    const first = taskResource('conversation', 'main')
    const second = taskResource('conversation', 'fork')
    await tasks.detachResource(first)
    const initial = tasks.resourceView(first)!
    const firstWindow = tasks.windowId(initial)!
    await tasks.detachResource(second)
    const fork = tasks.resourceView(second)!
    expect(await controller.move(fork, controller.owner(initial)!.id)).toBe(fork)
    await nextTick()
    expect(host.windows.value.map(entry => entry.id)).toEqual([firstWindow])
    expect(tasks.viewId(firstWindow)).toBe(fork)
    expect(controller.layout.views[initial]).toBeUndefined()
    expect(controller.owner(draft)).not.toBeNull()
    expect(controller.context.view?.id).toBe(fork)
    expect(Object.keys(controller.layout.views)).toHaveLength(2)
  })

  it('retains one owner when a detached unpinned task resolves to a branch that opened during restoration', async () => {
    const { controller, tasks } = fixture()
    const branch = taskResource('task', 'branch')
    const source = (await controller.open(taskResource('task'), 'Opening'))!
    await tasks.detachView(source)
    await controller.open(branch, 'Another opening')
    controller.adoptMainResource(source, branch, 'Resolved')
    expect(Object.keys(controller.layout.views)).toEqual([source])
    expect(tasks.windowId(source)).not.toBeNull()
    expect(controller.layout.views[source]?.resource).toEqual(branch)
  })

  it('does not resurrect a closed view or take its new owner when an older move is still queued', async () => {
    const decision = deferred<boolean>()
    const entered = deferred<void>()
    const { controller, tasks } = fixture(undefined, async () => {
      entered.resolve()
      return decision.promise
    })
    const source = (await controller.open(taskResource('source'), 'Source'))!
    const other = (await controller.open(taskResource('target'), 'Target', { direction: 'right' }))!
    const close = controller.close(source)
    await entered.promise
    const queued = controller.move(source, controller.owner(other)!.id, 'up')
    decision.resolve(true)
    expect((await close).committed).toBe(true)
    expect(await queued).toBeNull()
    expect(controller.layout.root).toEqual(controller.owner(other))
    expect(tasks.resourceView(taskResource('source'))).toBeNull()
  })

  it('does not undo a newer pane drop while the OS is still opening the requested window', async () => {
    const pending = deferred<void>()
    const { controller, tasks, host } = fixture(() => pending.promise)
    const id = (await controller.open(taskResource('task', 'fork'), 'Fork'))!
    const sibling = (await controller.open(taskResource('task', 'main'), 'Main', { direction: 'right' }))!
    const opening = tasks.detachView(id)
    expect(await controller.move(id, controller.owner(sibling)!.id, 'down')).toBe(id)
    const moved = controller.layout.root
    pending.resolve()
    expect(await opening).toBe(false)
    expect(host.windows.value).toHaveLength(0)
    expect(controller.layout.root).toBe(moved)
    expect(controller.layout.auxiliary.taskWindows).toBeUndefined()
  })

  it('does not resurrect a task replaced before the OS finishes creating its window', async () => {
    const opening = deferred<void>()
    const { controller, tasks, host } = fixture(() => opening.promise)
    const id = (await controller.open(taskResource('old', 'main'), 'Old'))!
    const moving = tasks.detachView(id)
    const next = (await controller.open(draftResource('new'), 'New'))!
    opening.resolve()
    expect(await moving).toBe(false)
    expect(host.windows.value).toHaveLength(0)
    expect(Object.keys(controller.layout.views)).toEqual([next])
    expect(controller.context.view?.id).toBe(next)
  })
})
