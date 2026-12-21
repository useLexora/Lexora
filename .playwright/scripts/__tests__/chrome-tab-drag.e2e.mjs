import process from 'node:process'
import { detachedTaskWindow, expectOriginalWindowDrag, held, place, screenPoint, sweep, taskHosts, windows } from '../fixtures/chrome-tab-drag.mjs'
import { isolatedMouse, panel, prepareTasks, screenCenter } from '../fixtures/context-content-windows.mjs'
import { expect, test } from '../fixtures/electron.mjs'

test.skip(process.platform !== 'linux', 'Needs the worker-owned Xvfb and XTest')

const historyRow = (page, id) => page.locator(`[data-task-id="${id}"] .desktop-task-sidebar__task`)
const taskView = (page, id) => page.locator(`.workbench__view[data-resource-id="${id}"]`)
const taskEditor = view => view.locator('.desktop-chat-composer__prosemirror:visible')

test('history ignores an invalid release, opens on desktop release, and the original task window moves and docks without a stand-in', async ({ buddy }) => {
  const { app, page } = await prepareTasks(buddy, 'history-desktop-dock')
  const mouse = await isolatedMouse(app)
  const main = { child: page, native: await app.browserWindow(page) }
  await place(main, { x: 20, y: 20, width: 1020, height: 650 })
  await page.getByTestId('context-panel-toggle').click()
  await expect(panel(page)).toBeHidden()
  await main.native.evaluate(win => win.webContents.setZoomFactor(1.25))
  await expect.poll(() => page.evaluate(() => window.devicePixelRatio)).toBe(1.25)
  const baseline = await windows(app)
  const source = await screenCenter(main, historyRow(page, 'context-b'))
  const invalid = await screenCenter(main, historyRow(page, 'context-a'))
  const desktop = { x: 1240, y: 440 }
  const before = taskView(page, 'context-a')
  const moved = taskView(page, 'context-b')
  const expectUnmoved = async () => {
    expect(await taskHosts(app)).toEqual([])
    await expect(before).toBeVisible()
    await expect(moved).toHaveCount(0)
  }
  await held(mouse, source, async () => {
    await sweep(mouse, source, desktop)
    await expectUnmoved()
    await sweep(mouse, desktop, invalid)
  })
  await expect.poll(() => windows(app)).toEqual(baseline)
  await expectUnmoved()
  await held(mouse, source, async () => {
    await sweep(mouse, source, desktop)
    await expectUnmoved()
  })
  const child = await detachedTaskWindow(app)
  const floating = { child, native: await app.browserWindow(child) }
  const detached = taskView(child, 'context-b')
  const viewId = await detached.getAttribute('data-view-id')
  const logicalId = await child.locator('[data-content-window="task"]').getAttribute('data-content-window-id')
  const draft = '保留尚未发送的复核备注。'
  await taskEditor(detached).fill(draft)
  await place(floating, { x: 60, y: 675, width: 650, height: 250 })
  const original = await floating.native.evaluate(win => ({ id: win.id, contents: win.webContents.id, bounds: win.getBounds() }))
  const beforeReturn = await windows(app)
  const from = await screenCenter(floating, detached.locator('.workbench-pane-title'))
  const outside = { x: 1240, y: 820 }
  const pane = page.locator('.workbench-pane').filter({ has: before })
  const dock = await screenPoint(main, pane, 0.93, 0.5)
  await held(mouse, from, async () => {
    await sweep(mouse, from, outside)
    await expect.poll(() => floating.native.evaluate(win => win.getBounds().x)).toBeGreaterThan(original.bounds.x + 100)
    expect(await floating.native.evaluate(win => ({ id: win.id, contents: win.webContents.id, visible: win.isVisible() }))).toEqual({ id: original.id, contents: original.contents, visible: true })
    await expectOriginalWindowDrag(app, beforeReturn, [page, child])
    await expect(taskEditor(detached)).toHaveText(draft)
  })
  await expect.poll(() => floating.native.evaluate(win => win.getBounds().x)).toBeGreaterThan(original.bounds.x + 100)
  expect(await taskHosts(app)).toEqual([original.id])
  const released = await floating.native.evaluate(win => win.getNormalBounds())
  await expect.poll(() => page.evaluate(async id => (await window.lexoraDesktop.workbench.read())?.layout.auxiliary.windowBounds?.[id], logicalId)).toMatchObject(released)
  const resume = await screenCenter(floating, detached.locator('.workbench-pane-title'))
  await held(mouse, resume, async () => {
    await sweep(mouse, resume, dock)
    await expect(pane.locator('[data-drop-position="right"]')).toBeVisible()
    await expectOriginalWindowDrag(app, beforeReturn, [page, child])
    await expect(moved).toHaveCount(0)
  })
  await expect.poll(() => child.isClosed()).toBe(true)
  await expect(moved).toHaveAttribute('data-view-id', viewId)
  await expect(taskEditor(moved)).toHaveText(draft)
  await expect(page.locator('.workbench-pane')).toHaveCount(2)
  expect((await moved.boundingBox()).x).toBeGreaterThan((await before.boundingBox()).x)
  await expect.poll(() => windows(app)).toEqual(baseline)
})

async function detachTask(app, page, view, bounds) {
  await view.getByTestId('pane-layout-menu').click()
  const [child] = await Promise.all([
    app.waitForEvent('window'),
    page.locator('.n-dropdown-menu:visible').getByText('移至独立窗口', { exact: true }).click(),
  ])
  const host = { child, native: await app.browserWindow(child) }
  await expect(taskEditor(child)).toBeEditable()
  await place(host, bounds)
  return host
}

const targetBounds = { x: 992, y: 36, width: 500, height: 770 }

test('a history task dropped on the right of a detached task restores both drafts in that window after restart', async ({ buddy }) => {
  const { app, page, instance } = await prepareTasks(buddy, 'detached-panel-right', { storageAuthority: 'sqlite' })
  const main = { native: await app.browserWindow(page) }
  const mouse = await isolatedMouse(app)
  await place(main, { x: 10, y: 12, width: 980, height: 700 })
  const host = await detachTask(app, page, taskView(page, 'context-a'), targetBounds)
  const a = taskView(host.child, 'context-a')
  const b = taskView(host.child, 'context-b')
  const originalView = await a.getAttribute('data-view-id')
  const targetId = await host.native.evaluate(win => win.id)
  const start = await screenCenter(main, historyRow(page, 'context-b'))
  const end = await screenPoint(host, a, 0.92, 0.5)
  await held(mouse, start, async () => {
    await sweep(mouse, start, end)
    await expect(host.child.locator('[data-drop-position="right"]')).toBeVisible()
    await expect(a).toBeVisible()
    await expect(b).toHaveCount(0)
    expect(await taskHosts(app)).toEqual([targetId])
  })
  await expect(taskEditor(b)).toBeEditable()
  expect(await taskHosts(app)).toEqual([targetId])
  await expect(taskView(page, 'context-b')).toHaveCount(0)
  await expect(taskView(page, 'context-a')).toHaveCount(0)
  await expect(a).toHaveAttribute('data-view-id', originalView)
  await expect(taskEditor(a)).toBeEditable()
  const first = await a.boundingBox()
  const second = await b.boundingBox()
  expect(first.x + first.width).toBeLessThanOrEqual(second.x + 2)
  const logicalId = await host.child.locator('[data-content-window="task"]').getAttribute('data-content-window-id')
  const incomingView = await b.getAttribute('data-view-id')
  await taskEditor(a).fill('Unsent on the left.')
  await taskEditor(b).fill('Unsent on the right.')
  const splitId = await host.child.locator('[data-split-id]').getAttribute('data-split-id')
  await expect.poll(() => page.evaluate(async id => (await window.lexoraDesktop.workbench.read())?.layout.auxiliary.windowPartitions?.windows[id]?.root, logicalId)).toBe(splitId)
  await instance.stop()
  const restored = await instance.launch({ storageAuthority: 'sqlite' })
  const next = await detachedTaskWindow(restored.app)
  await expect(next.locator('[data-content-window="task"]')).toHaveAttribute('data-content-window-id', logicalId)
  const left = taskView(next, 'context-a')
  const right = taskView(next, 'context-b')
  await expect(left).toHaveAttribute('data-view-id', originalView)
  await expect(right).toHaveAttribute('data-view-id', incomingView)
  await expect(taskEditor(left)).toHaveText('Unsent on the left.')
  await expect(taskEditor(right)).toHaveText('Unsent on the right.')
  expect((await left.boundingBox()).x).toBeLessThan((await right.boundingBox()).x)
  await expect(taskView(restored.page, 'context-a')).toHaveCount(0)
  await expect(taskView(restored.page, 'context-b')).toHaveCount(0)
})

test('a center drop between two task windows can be cancelled without losing either the original owner or the unsent target draft', async ({ buddy }) => {
  const { app, page } = await prepareTasks(buddy, 'detached-center-draft-veto')
  const main = { native: await app.browserWindow(page) }
  const mouse = await isolatedMouse(app)
  await place(main, { x: 10, y: 12, width: 980, height: 660 })
  const a = taskView(page, 'context-a')
  const id = await a.getAttribute('data-view-id')
  const source = await detachTask(app, page, a, { x: 30, y: 685, width: 630, height: 250 })
  await page.locator('.desktop-task-sidebar').getByRole('button', { name: '新任务', exact: true }).click()
  const draft = page.locator('.workbench__view:visible').filter({ has: taskEditor(page) })
  const text = 'Keep this unsent draft when replacement is cancelled.'
  await taskEditor(draft).fill(text)
  const draftId = await draft.getAttribute('data-resource-id')
  const target = await detachTask(app, page, draft, targetBounds)
  const incoming = taskView(source.child, 'context-a')
  const protectedView = taskView(target.child, draftId)
  const originalHosts = await taskHosts(app)
  const beforeDrag = await windows(app)
  const start = await screenCenter(source, incoming.locator('.workbench-pane-title'))
  const end = await screenPoint(target, protectedView, 0.5, 0.5)
  await held(mouse, start, async () => {
    await sweep(mouse, start, end)
    await expectOriginalWindowDrag(app, beforeDrag, [source.child, target.child, page])
    await expect(incoming).toHaveAttribute('data-view-id', id)
    await expect(taskEditor(protectedView)).toHaveText(text)
  })
  await expect(target.child.getByText('当前任务尚未发送', { exact: true })).toBeVisible()
  await target.child.getByRole('button', { name: '取消', exact: true }).click()
  await expect(target.child.getByText('当前任务尚未发送', { exact: true })).toBeHidden()
  expect(await taskHosts(app)).toEqual(originalHosts)
  await expect(taskEditor(incoming)).toBeEditable()
  await expect(taskEditor(protectedView)).toHaveText(text)
  await expect(taskView(target.child, 'context-a')).toHaveCount(0)
  await expect(taskView(page, draftId)).toHaveCount(0)
})

test('pinned history rows reorder without opening, and still detach on desktop release without changing the saved order', async ({ buddy }) => {
  const { app, page } = await prepareTasks(buddy, 'pinned-history-drag')
  const mouse = await isolatedMouse(app)
  const main = { native: await app.browserWindow(page) }
  await place(main, { x: 10, y: 12, width: 980, height: 700 })
  const ids = ['context-a', 'context-b']
  await page.evaluate(ids => window.lexoraDesktop.settings.update({ desktop: { taskSidebarPinnedItems: ids.map(id => ({ id, kind: 'conversation' })) } }), ids)
  const pinned = page.locator('.desktop-task-sidebar__pinned [data-task-id]')
  const order = () => pinned.evaluateAll(rows => rows.map(row => row.dataset.taskId))
  await expect.poll(order).toEqual(ids)
  const before = await windows(app)
  const start = await screenCenter(main, historyRow(page, ids[1]))
  const slot = page.locator('[data-history-pin]').filter({ has: historyRow(page, ids[0]) })
  const end = await screenPoint(main, slot, 0.5, 0.07)
  await held(mouse, start, async () => {
    await sweep(mouse, start, end)
    await expect(slot).toHaveAttribute('data-content-insert', 'before')
  })
  const expected = [ids[1], ids[0]]
  await expect.poll(order).toEqual(expected)
  await expect.poll(() => page.evaluate(async () => (await window.lexoraDesktop.settings.get()).desktop.taskSidebarPinnedItems.map(item => item.id))).toEqual(expected)
  await expect(taskView(page, ids[0])).toBeVisible()
  await expect(taskView(page, ids[1])).toHaveCount(0)
  expect(await windows(app)).toEqual(before)
  const again = await screenCenter(main, historyRow(page, ids[1]))
  await held(mouse, again, async () => {
    await sweep(mouse, again, { x: 1320, y: 520 })
    expect(await taskHosts(app)).toEqual([])
  })
  const child = await detachedTaskWindow(app)
  await expect(taskEditor(taskView(child, ids[1]))).toBeEditable()
  await expect.poll(order).toEqual(expected)
})
