import process from 'node:process'
import { detachedTaskWindow, held, place, sweep, windows, withoutDragPlacement } from '../fixtures/chrome-tab-drag.mjs'
import { isolatedMouse, screenCenter } from '../fixtures/context-content-windows.mjs'
import { expect, test } from '../fixtures/electron.mjs'

const editor = page => page.locator('.desktop-chat-composer__prosemirror:visible')

test('a task stays editable while main is in the tray and reopens with its logical identity and native bounds', async ({ buddy }) => {
  const instance = await buddy.createInstance('task-window-restore')
  const { app, page } = await instance.launch()
  await editor(page).fill('Before move')
  await page.getByTestId('pane-layout-menu').click()
  const [child] = await Promise.all([app.waitForEvent('window'), page.locator('.n-dropdown-menu:visible').getByText('移至独立窗口', { exact: true }).click()])
  await expect(editor(child)).toHaveText('Before move')
  const logicalId = await child.locator('[data-content-window="task"]').getAttribute('data-content-window-id')
  const viewId = await child.locator('.workbench__view:visible').getAttribute('data-view-id')
  const native = await app.browserWindow(child)
  const bounds = await native.evaluate((win) => {
    win.setBounds({ x: 68, y: 54, width: 734, height: 592 })
    return win.getNormalBounds()
  })
  const main = await app.browserWindow(page)
  await main.evaluate(win => win.close())
  await expect.poll(() => main.evaluate(win => win.isVisible())).toBe(false)
  expect(await native.evaluate(win => win.isVisible())).toBe(true)
  await editor(child).fill('Saved while main was in the tray')
  await native.evaluate(win => win.close())
  await expect(child.getByText('当前任务尚未发送', { exact: true })).toBeVisible()
  expect(await main.evaluate(win => win.isVisible())).toBe(false)
  await child.keyboard.press('Escape')
  await expect(child.getByText('当前任务尚未发送', { exact: true })).toHaveCount(0)
  await expect(editor(child)).toHaveText('Saved while main was in the tray')
  await expect.poll(() => page.evaluate(async id => (await window.lexoraDesktop.workbench.read())?.layout.auxiliary.windowBounds?.[id], logicalId)).toMatchObject({ width: bounds.width, height: bounds.height })
  await instance.stop()

  const restored = await instance.launch()
  const findChild = () => restored.app.windows().find(win => win.url() === 'about:blank')
  await expect.poll(() => !!findChild()).toBe(true)
  const next = findChild()
  await expect(next.locator('[data-content-window="task"]')).toHaveAttribute('data-content-window-id', logicalId)
  await expect(next.locator('.workbench__view:visible')).toHaveAttribute('data-view-id', viewId)
  await expect(editor(next)).toHaveText('Saved while main was in the tray')
  const restoredNative = await restored.app.browserWindow(next)
  expect(await restoredNative.evaluate(win => win.getNormalBounds())).toEqual(bounds)
  await next.keyboard.press('ControlOrMeta+w')
  await next.getByRole('button', { name: '放弃内容', exact: true }).click()
  await expect.poll(() => next.isClosed()).toBe(true)
  await expect(restored.page.locator(`.workbench__view[data-view-id="${viewId}"]`)).toHaveCount(0)
  await expect.poll(() => restored.page.evaluate(async id => !!(await window.lexoraDesktop.workbench.read())?.layout.views[id], viewId)).toBe(false)
})

const taskView = (page, id) => page.locator(`.workbench__view[data-view-id="${id}"]`)
const title = view => view.locator('[data-content-tab-strip="task"] .workbench-pane-title')
const savedRoot = page => page.evaluate(async () => (await window.lexoraDesktop.workbench.read())?.layout.root)

async function titleTextPoint(host, view) {
  const label = title(view)
  const center = await screenCenter(host, label)
  const dx = await label.evaluate((el) => {
    const range = el.ownerDocument.createRange()
    range.selectNodeContents(el)
    const text = range.getBoundingClientRect()
    const box = el.getBoundingClientRect()
    return (Math.max(box.left, text.left) + Math.min(box.right, text.right) - box.left - box.right) / 2
  })
  const zoom = await host.native.evaluate(win => win.webContents.getZoomFactor())
  return { x: Math.round(center.x + dx * zoom), y: center.y }
}

function paneOrder(page) {
  return page.locator('.workbench-pane').evaluateAll(nodes => nodes.map((node) => {
    const view = node.querySelector('.workbench__view')
    const rect = node.getBoundingClientRect()
    return { pane: node.dataset.paneId, view: view?.dataset.viewId, draft: view?.dataset.resourceId, left: rect.left, width: rect.width }
  }).sort((a, b) => a.left - b.left))
}

test('XTest tears the task title body out on release and the return menu restores the same draft to its original asymmetric split beside the edited neighbour', async ({ buddy }) => {
  test.skip(process.platform !== 'linux', 'Needs the worker-owned Xvfb and XTest')
  const instance = await buddy.createInstance('task-title-split-return')
  const { app, page } = await instance.launch()
  const main = { native: await app.browserWindow(page) }
  const mouse = await isolatedMouse(app)
  await place(main, { x: 14, y: 12, width: 1210, height: 650 })
  const leftDraft = 'Left task before the tear.'
  const rightDraft = 'Right task before the tear.'
  const changedLeft = 'Left task edited in its own window.'
  const changedRight = 'Right task edited after the left task was detached.'
  await editor(page).fill(leftDraft)
  await page.getByTestId('pane-layout-menu').click()
  await page.locator('.n-dropdown-menu:visible').getByText('分屏', { exact: true }).hover()
  await page.locator('.n-dropdown-menu:visible').getByText('向右分屏', { exact: true }).click()
  await expect(editor(page)).toHaveCount(2)
  const separator = page.locator('[data-split-id] > [role="separator"]')
  for (let i = 0; i < 4; i++) await separator.press('ArrowLeft')
  await expect(separator).toHaveAttribute('aria-valuenow', '38')
  const [left, right] = await paneOrder(page)
  expect(left.width).toBeLessThan(right.width * 0.8)
  expect(left.view).not.toBe(right.view)
  expect(left.draft).not.toBe(right.draft)
  const source = taskView(page, left.view)
  const neighbour = taskView(page, right.view)
  await expect(editor(source)).toHaveText(leftDraft)
  await editor(neighbour).fill(rightDraft)
  await expect.poll(() => savedRoot(page)).toMatchObject({ kind: 'split', first: { id: left.pane, view: left.view }, second: { id: right.pane, view: right.view }, ratio: expect.closeTo(0.38, 4) })
  const original = await savedRoot(page)
  const initial = await windows(app)
  const screen = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().workArea)
  const desktop = { x: screen.x + screen.width - 50, y: screen.y + screen.height - 60 }
  const start = await titleTextPoint(main, source)
  await held(mouse, start, async () => {
    await sweep(mouse, start, desktop)
    expect(await paneOrder(page)).toEqual([left, right])
  })
  const child = await detachedTaskWindow(app)
  const detached = taskView(child, left.view)
  await expect(detached).toHaveAttribute('data-resource-id', left.draft)
  await expect(editor(detached)).toHaveText(leftDraft)
  await expect(source).toHaveCount(0)
  await expect(page.locator('.workbench-pane')).toHaveCount(1)
  await expect(editor(neighbour)).toHaveText(rightDraft)
  await editor(neighbour).fill(changedRight)
  const floating = { native: await app.browserWindow(child) }
  await place(floating, { x: 600, y: 700, width: 700, height: 240 })
  await editor(detached).fill(changedLeft)
  await detached.getByTestId('pane-layout-menu').click()
  await child.locator('.n-dropdown-menu:visible').getByText('移回主窗口', { exact: true }).click().catch((error) => {
    if (!child.isClosed())
      throw error
  })
  await expect.poll(() => child.isClosed()).toBe(true)
  await expect(editor(source)).toHaveText(changedLeft)
  await expect(editor(neighbour)).toHaveText(changedRight)
  await expect.poll(() => paneOrder(page)).toEqual([left, right])
  await expect.poll(() => savedRoot(page)).toEqual(original)
  await expect.poll(() => windows(app)).toEqual(initial)
})

test('without screen placement (Wayland path), main task title is natively draggable and detached task drops back into a live left split', async ({ buddy }) => {
  test.skip(process.platform !== 'linux', 'Needs the worker-owned Xvfb and XTest')
  const instance = await buddy.createInstance('task-wayland-split-return')
  const { app, page } = await instance.launch()
  await withoutDragPlacement({ app, page })
  const main = { native: await app.browserWindow(page) }
  const mouse = await isolatedMouse(app)
  await place(main, { x: 14, y: 12, width: 1120, height: 640 })
  await editor(page).fill('Main pane draft stays intact.')
  await page.getByTestId('pane-layout-menu').click()
  await page.locator('.n-dropdown-menu:visible').getByText('分屏', { exact: true }).hover()
  await page.locator('.n-dropdown-menu:visible').getByText('向右分屏', { exact: true }).click()
  await expect(editor(page)).toHaveCount(2)
  const [firstPane, secondPane] = await paneOrder(page)
  const secondView = taskView(page, secondPane.view)
  await editor(secondView).fill('Detached draft returns to left split.')
  await expect(secondView.locator('.workbench-pane-title')).toHaveAttribute('draggable', 'true')
  const trigger = secondView.getByTestId('pane-layout-menu')
  await trigger.click()
  const popup = await trigger.getAttribute('data-content-popup')
  const [child] = await Promise.all([app.waitForEvent('window'), page.locator(`.n-dropdown-menu[data-content-popup="${popup}"]`).getByText('移至独立窗口', { exact: true }).click()])
  const floating = { native: await app.browserWindow(child) }
  await place(floating, { x: 400, y: 660, width: 680, height: 260 })
  const detached = taskView(child, secondPane.view)
  await expect(detached.locator('.workbench-pane-title')).toHaveAttribute('draggable', 'true')
  const from = await titleTextPoint(floating, detached)
  const firstRect = await page.locator(`[data-pane-id="${firstPane.pane}"]`).boundingBox()
  const mainContent = await main.native.evaluate(win => win.getContentBounds())
  const leftEdge = { x: Math.round(mainContent.x + firstRect.x + 24), y: Math.round(mainContent.y + firstRect.y + firstRect.height / 2) }
  await held(mouse, from, async () => {
    await sweep(mouse, from, leftEdge)
    await expect(page.locator(`[data-pane-id="${firstPane.pane}"] [data-drop-position="left"]`)).toBeVisible()
  })
  await expect.poll(() => child.isClosed()).toBe(true)
  const finalOrder = await paneOrder(page)
  expect(finalOrder.map(p => p.view)).toEqual([secondPane.view, firstPane.view])
  await expect(editor(taskView(page, secondPane.view))).toHaveText('Detached draft returns to left split.')
  await expect(editor(taskView(page, firstPane.view))).toHaveText('Main pane draft stays intact.')
})
