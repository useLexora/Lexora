import process from 'node:process'
import { held, place, sweep, withoutDragPlacement } from '../fixtures/chrome-tab-drag.mjs'
import { add, browser, chooseClosingAction, detach, draftServer, isolatedMouse, members, menu, nativeClose, owners, panel, persisted, popupDocument, prepareTasks, readGuest, row, rows, screenCenter, selectTask, tab } from '../fixtures/context-content-windows.mjs'
import { expect, test } from '../fixtures/electron.mjs'

test('two context windows keep different live pages across task changes; merging A into B and returning preserves the native guest', async ({ buddy }) => {
  await using server = await draftServer()
  const origin = `http://127.0.0.1:${server.address().port}`
  const desktop = await prepareTasks(buddy, 'context-group-browser')
  const { app, page } = desktop
  const main = await (await app.browserWindow(page)).evaluate(win => win.id)
  const a = await browser(app, page, `${origin}/a`, 'unsaved A')
  const mainTab = row(page, a.id)
  await mainTab.hover()
  await expect(mainTab.getByRole('button')).toHaveAccessibleName(/^关闭/)
  const first = await detach(desktop, page, a.id)
  const childTab = row(first.child, a.id)
  await childTab.hover()
  await expect(childTab.getByRole('button')).toHaveAccessibleName(/^关闭/)
  const changes = await add(page, '变更')
  await menu(page, changes, `context-tab-to-${first.group}`)
  await tab(first.child, a.id).click()
  await expect.poll(() => members(first.child)).toEqual([a.id, changes])
  await expect.poll(() => owners(app, [a.wc])).toEqual([[first.windowId]])

  await selectTask(page, 'context-b')
  await expect(rows(page)).toHaveCount(0)
  const b = await browser(app, page, `${origin}/b`, 'unsaved B')
  const second = await detach(desktop, page, b.id)
  expect(second.group).not.toBe(first.group)
  const changesB = await add(page, '变更')
  await menu(page, changesB, `context-tab-to-${second.group}`)
  await tab(second.child, b.id).click()
  const pair = [a.wc, b.wc]
  for (const task of ['context-a', 'context-b']) {
    await selectTask(page, task)
    await expect(rows(page)).toHaveCount(0)
    await expect.poll(() => members(first.child)).toEqual([a.id, changes])
    await expect.poll(() => members(second.child)).toEqual([b.id, changesB])
    await expect.poll(() => owners(app, pair)).toEqual([[first.windowId], [second.windowId]])
  }
  const merge = `context-group-to-${second.group}`
  await panel(first.child).getByTestId('context-panel-more').click()
  await expect((await popupDocument(first.child, `[data-testid="${merge}"]`)).getByTestId(merge)).toBeVisible()
  await expect(page.getByTestId(merge)).toHaveCount(0)
  await expect.poll(() => owners(app, pair)).toEqual([[first.windowId], [second.windowId]])
  await chooseClosingAction(first.child, merge)
  await expect.poll(() => members(second.child)).toEqual([b.id, changesB, a.id, changes])
  await expect.poll(() => owners(app, pair)).toEqual([[second.windowId], []])
  expect(await readGuest(app, a.wc)).toEqual(a.original)
  expect(await readGuest(app, b.wc)).toEqual(b.original)

  await menu(second.child, changesB, 'context-tab-main')
  await expect.poll(() => members(page)).toEqual([changesB])
  await expect.poll(() => members(second.child)).toEqual([b.id, a.id, changes])
  await panel(second.child).getByTestId('context-panel-more').click()
  await chooseClosingAction(second.child, 'context-group-main')
  await expect.poll(() => members(page)).toEqual([b.id, changesB])
  await tab(page, b.id).click()
  await expect.poll(() => owners(app, pair)).toEqual([[], [main]])
  await selectTask(page, 'context-a')
  await expect.poll(() => members(page)).toEqual([a.id, changes])
  await expect.poll(() => owners(app, pair)).toEqual([[main], []])
  const detached = await detach(desktop, page, a.id)
  await expect.poll(() => owners(app, [a.wc])).toEqual([[detached.windowId]])
  await detached.child.getByTestId('browser-more').click()
  const more = (await popupDocument(detached.child)).locator('.n-dropdown-menu:visible')
  await expect(more).toBeVisible()
  await detached.child.keyboard.press('Escape')
  await expect(more).toBeHidden()
  await tab(detached.child, a.id).click({ button: 'right' })
  const moveBack = (await popupDocument(detached.child)).getByTestId('context-tab-main')
  await expect(moveBack).toBeVisible()
  await detached.child.keyboard.press('Escape')
  await expect(moveBack).toBeHidden()
  await expect.poll(() => owners(app, [a.wc])).toEqual([[detached.windowId]])
  await nativeClose(detached.native)
  await expect.poll(() => detached.child.isClosed()).toBe(true)
  await expect.poll(() => members(page)).toEqual([changes])
  await expect.poll(() => app.evaluate(({ webContents }, id) => !!webContents.fromId(id), a.wc)).toBe(false)
  expect(await readGuest(app, b.wc)).toEqual(b.original)
})

test('task split submenu crosses the browser without hiding or resizing the live page', async ({ buddy }) => {
  test.skip(process.platform !== 'linux', 'Uses input on the worker-owned Xvfb display')
  await using server = await draftServer()
  const { app, page } = await prepareTasks(buddy, 'task-menu-over-browser')
  const live = await browser(app, page, `http://127.0.0.1:${server.address().port}/task-menu`, 'unsaved')
  const native = await app.browserWindow(page)
  const mouse = await isolatedMouse(app)
  const move = async (element) => {
    const { x, y } = await screenCenter({ native }, element)
    await mouse('mousemove', x, y)
  }
  const visibleBounds = () => native.evaluate((win, id) => {
    const clip = win.contentView.children.find(node => node.children.some(view => view.webContents?.id === id))
    return clip?.getVisible() ? clip.getBounds() : null
  }, live.wc)
  await expect.poll(visibleBounds).not.toBeNull()
  const initial = await visibleBounds()
  await move(page.getByTestId('pane-layout-menu'))
  await mouse('click', 1)
  const layer = await popupDocument(page, '.workbench-pane-menu')
  expect(layer).not.toBe(page)
  await expect(layer.locator('.workbench-pane-menu')).toHaveCSS('opacity', '1')
  await move(layer.getByText('分屏', { exact: true }))
  const down = layer.getByText('向下分屏', { exact: true })
  await expect(layer.locator('.n-dropdown-menu').filter({ has: down }).last()).toHaveCSS('opacity', '1')
  await move(down)
  const target = await down.boundingBox()
  expect(target.x).toBeGreaterThan(initial.x)
  expect(target.y).toBeGreaterThan(initial.y)
  expect(await visibleBounds()).toEqual(initial)
  await expect(page.getByTestId('browser-guest-surface').locator('img')).toHaveCount(0)
  expect(await readGuest(app, live.wc)).toEqual(live.original)
  await mouse('click', 1)
  await expect(page.getByTestId('pane-layout-menu')).toHaveCount(2)
})

test('browser menus keep the live view attached and route keyboard, zoom and transparent clicks to the correct window', async ({ buddy }) => {
  test.skip(process.platform !== 'linux', 'Uses input on the worker-owned Xvfb display')
  await using server = await draftServer()
  const desktop = await prepareTasks(buddy, 'browser-overlay')
  const { app, page } = desktop
  const mouse = await isolatedMouse(app)
  const live = await browser(app, page, `http://127.0.0.1:${server.address().port}/overlay`, 'unchanged')
  const guest = expression => app.evaluate(({ webContents }, { wc, expression }) => webContents.fromId(wc).executeJavaScript(expression), { wc: live.wc, expression })
  await guest(`window.clicks = 0; window.frames = 0; window.onclick = () => ++clicks;
    requestAnimationFrame(function tick() {
      document.body.style.background = ++frames % 2 ? '#336699' : '#446699';
      requestAnimationFrame(tick)
    })`)
  async function check(owner, native) {
    const windowId = await native.evaluate(win => win.id)
    const click = async (element) => {
      const { x, y } = await screenCenter({ native }, element)
      await mouse('mousemove', x, y, 'click', 1)
    }
    const more = owner.getByTestId('browser-more')
    await expect(more).toBeEnabled()
    await click(more)
    const layer = await popupDocument(owner, '.browser-zoom')
    expect(layer).not.toBe(owner)
    expect(await layer.evaluate(() => typeof window.lexoraDesktop)).toBe('undefined')
    const menu = layer.locator('.n-dropdown-menu')
    await expect(menu).toHaveCSS('opacity', '1')
    const frame = await guest('frames')
    await expect.poll(() => guest('frames')).toBeGreaterThan(frame + 5)
    expect(await owners(app, [live.wc])).toEqual([[windowId]])
    const reset = layer.locator('.browser-zoom__value')
    await click(layer.locator('.browser-zoom button').last())
    await expect(reset).toHaveText('110%')
    await click(reset)
    await expect(reset).toHaveText('100%')
    await mouse('key', 'Escape')
    await expect(menu).toBeHidden()
    await expect(more).toBeFocused()
    await mouse('key', 'Return')
    await expect(menu).toHaveCSS('opacity', '1')
    await mouse('key', 'Down')
    await expect(menu.locator('.n-dropdown-option-body--pending')).toHaveCount(1)
    const rect = await menu.boundingBox()
    const { bounds, zoom } = await native.evaluate(win => ({ bounds: win.getContentBounds(), zoom: win.webContents.getZoomFactor() }))
    const before = await guest('clicks')
    await mouse('mousemove', Math.round(bounds.x + (rect.x - 5) * zoom), Math.round(bounds.y + (rect.y + 100) * zoom), 'click', 1)
    await expect(menu).toBeHidden()
    await expect.poll(() => guest('clicks')).toBe(before + 1)
    expect(await guest('document.hasFocus()')).toBe(true)
    expect(await readGuest(app, live.wc)).toEqual(live.original)
  }
  await check(page, await app.browserWindow(page))
  const group = await detach(desktop, page, live.id)
  await group.native.evaluate((win) => {
    win.setBounds({ x: 200, y: 40, width: 850, height: 740 })
    win.webContents.setZoomFactor(1.25)
  })
  await expect.poll(() => group.child.evaluate(() => innerWidth)).toBe(680)
  await check(group.child, group.native)
})

test('XTest drags a live browser from one existing native context window onto another', async ({ buddy }) => {
  test.skip(process.platform !== 'linux', 'Uses input on the worker-owned Xvfb display')
  await using server = await draftServer()
  const origin = `http://127.0.0.1:${server.address().port}`
  const desktop = await prepareTasks(buddy, 'context-cross-window-drag')
  const { app, page } = desktop
  const mouse = await isolatedMouse(app)
  expect(await app.evaluate(({ screen }) => screen.getPrimaryDisplay().scaleFactor)).toBe(1)
  const a = await browser(app, page, `${origin}/source`, 'source draft')
  const keep = await add(page, '变更')
  await tab(page, a.id).click()
  const main = { native: await app.browserWindow(page) }
  await place(main, { x: 14, y: 12, width: 1100, height: 700 })
  // A pending resize event cancels native tab drags even after innerWidth changes.
  await expect.poll(() => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve(innerWidth))))).toBe(1100)
  const mainId = await main.native.evaluate(win => win.id)
  const startTab = await screenCenter(main, tab(page, a.id))
  const outside = { x: 1280, y: 820 }
  await held(mouse, startTab, async () => {
    await sweep(mouse, startTab, outside)
    await expect.poll(() => owners(app, [a.wc])).not.toEqual([[mainId]])
    await mouse('key', 'Escape')
  })
  await expect.poll(() => owners(app, [a.wc])).toEqual([[mainId]])
  await expect.poll(() => members(page)).toEqual([a.id, keep])
  const source = await detach(desktop, page, a.id, () => held(mouse, startTab, () => sweep(mouse, startTab, outside)))
  await menu(page, keep, `context-tab-to-${source.group}`)
  await tab(source.child, a.id).click()
  const b = await browser(app, page, `${origin}/destination`, 'destination draft')
  const destination = await detach(desktop, page, b.id)
  expect(source.windowId).not.toBe(destination.windowId)
  await expect.poll(() => owners(app, [a.wc, b.wc])).toEqual([[source.windowId], [destination.windowId]])
  await (await app.browserWindow(page)).evaluate(win => win.hide())
  for (const [group, x] of [[destination, 790], [source, 30]]) {
    await group.native.evaluate((win, x) => {
      win.setBounds({ x, y: 70, width: 620, height: 660 })
      win.moveTop()
      win.focus()
    }, x)
  }
  const start = await screenCenter(source, tab(source.child, a.id))
  const target = row(destination.child, b.id)
  const center = await screenCenter(destination, target)
  const end = { x: center.x + Math.round((await target.boundingBox()).width / 4), y: center.y }
  await held(mouse, start, async () => {
    await sweep(mouse, start, end)
    await expect(target).toHaveAttribute('data-content-insert', 'after')
    await expect.poll(() => members(destination.child)).toEqual([b.id])
  })
  await expect.poll(() => members(source.child)).toEqual([keep])
  await expect.poll(() => members(destination.child)).toEqual([b.id, a.id])
  await expect.poll(async () => Object.fromEntries((await persisted(page)).map(({ id, tabs, active }) => [id, { tabs, active }]))).toEqual({
    [source.group]: { tabs: [keep], active: keep },
    [destination.group]: { tabs: [b.id, a.id], active: a.id },
  })
  await expect.poll(() => owners(app, [a.wc, b.wc])).toEqual([[destination.windowId], []])
  expect(await readGuest(app, a.wc)).toEqual(a.original)
  expect(await readGuest(app, b.wc)).toEqual(b.original)
})

async function enter(page, command) {
  const surface = panel(page).getByTestId('terminal-surface')
  await expect(surface).toHaveAttribute('data-state', 'ready')
  await surface.locator('textarea').focus()
  await page.keyboard.insertText(command)
  await page.keyboard.press('Enter')
}

test('terminal restart replaces an exited or unavailable session in place without replaying input', async ({ buddy }, testInfo) => {
  const { page, instance } = await prepareTasks(buddy, 'terminal-restart')
  const original = await add(page, '终端')
  const surface = panel(page).getByTestId('terminal-surface')
  const snapshot = (page, id) => page.evaluate(id => window.lexoraDesktop.terminal.snapshot(id), id.slice('terminal:'.length))
  await enter(page, 'echo previous-output')
  await enter(page, 'exit 0')
  await expect(surface).toHaveAttribute('data-state', 'exited')
  await expect(surface.getByTestId('terminal-status')).toHaveText('会话已结束 · 退出码 0')
  await expect(surface.getByTestId('terminal-viewport')).toContainText('previous-output')
  await panel(page).screenshot({ path: testInfo.outputPath('01-terminal-exited.png') })

  async function restart(page, previous) {
    const terminal = panel(page).getByTestId('terminal-surface')
    await terminal.getByRole('button', { name: '重启终端' }).click()
    await expect(terminal).toHaveAttribute('data-state', 'ready')
    await expect(terminal.locator('textarea')).toBeFocused()
    const tabs = await members(page)
    expect(tabs).toHaveLength(1)
    const [current] = tabs
    expect(current).not.toBe(previous)
    await expect.poll(() => snapshot(page, previous)).toBeNull()
    await enter(page, 'echo new-session')
    await expect.poll(async () => (await snapshot(page, current)).data).toContain('new-session')
    expect((await snapshot(page, current)).data).not.toContain('previous-output')
    return current
  }
  const current = await restart(page, original)
  await expect.poll(() => page.evaluate(async () => (await window.lexoraDesktop.workbench.read())?.layout.auxiliary.context?.tabs.map(tab => tab.id))).toEqual([current])
  await instance.stop()
  const { page: restored } = await instance.launch()
  await selectTask(restored, 'context-a')
  const missing = panel(restored).getByTestId('terminal-surface')
  await expect(missing).toHaveAttribute('data-state', 'unavailable')
  await expect(missing.getByTestId('terminal-status')).toHaveText('终端会话已结束')
  await expect(missing.getByTestId('terminal-viewport')).toBeHidden()
  await panel(restored).screenshot({ path: testInfo.outputPath('02-terminal-unavailable.png') })
  await restored.evaluate(() => window.lexoraDesktop.themes.request({ action: 'preference', preference: { id: 'lexora.themes.classic-dark' } }))
  await expect(restored.locator('html')).toHaveAttribute('data-buddy-theme-id', 'lexora.themes.classic-dark')
  await expect(missing).toHaveAttribute('data-state', 'unavailable')
  await panel(restored).screenshot({ path: testInfo.outputPath('03-terminal-unavailable-dark.png') })
  await restart(restored, current)
  await enter(restored, 'exit 1')
  await expect(missing.getByTestId('terminal-status')).toHaveText('会话已结束 · 退出码 1')
  await panel(restored).screenshot({ path: testInfo.outputPath('04-terminal-exited-dark.png') })
})

test('a terminal moved by explicit drop survives native-close cancellation and ends only after retry and confirmation', async ({ buddy }) => {
  const desktop = await prepareTasks(buddy, 'context-terminal-drag')
  const { page } = desktop
  await withoutDragPlacement(desktop)
  await selectTask(page, 'context-a')
  const id = await add(page, '终端')
  expect(id).toMatch(/^terminal:/)
  const session = id.slice('terminal:'.length)
  const screen = () => page.evaluate(async id => (await window.lexoraDesktop.terminal.snapshot(id))?.data, session)
  const windows = process.platform === 'win32'
  if (!windows)
    await enter(page, 'sh')
  await enter(page, windows ? '$mark=34281; echo ($mark+521)' : 'mark=34281; echo $((mark+521))')
  await expect.poll(screen).toContain('34802')
  const body = tab(page, id)
  const zone = page.locator('[data-content-drop="new"]')
  const moved = await detach(desktop, page, id, async () => {
    const box = await body.boundingBox()
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x, y + 20, { steps: 8 })
    await expect(zone).toBeVisible()
    const target = await zone.boundingBox()
    const drop = { x: target.x + target.width / 2, y: target.y + target.height / 2 }
    await page.mouse.move(drop.x, drop.y, { steps: 15 })
    await page.mouse.move(drop.x + 1, drop.y)
    await expect(zone).toHaveAttribute('data-content-drop-active', '')
    await page.mouse.up()
  })
  await enter(moved.child, windows ? 'echo ($mark+719)' : 'echo $((mark+719))')
  await expect.poll(screen).toContain('35000')
  const changes = await add(page, '变更')
  await menu(page, changes, `context-tab-to-${moved.group}`)
  await tab(moved.child, id).click()
  const order = await members(moved.child)
  const dialog = moved.child.getByRole('dialog').filter({ hasText: '结束终端会话？' })
  await nativeClose(moved.native)
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await expect(dialog).toBeHidden()
  expect(await members(moved.child)).toEqual(order)
  expect(await members(page)).toEqual([])
  await enter(moved.child, windows ? 'echo ($mark+720)' : 'echo $((mark+720))')
  await expect.poll(screen).toContain('35001')
  await nativeClose(moved.native)
  await dialog.getByRole('button', { name: '结束会话', exact: true }).click()
  await expect.poll(() => moved.child.isClosed()).toBe(true)
  await expect.poll(() => page.evaluate(id => window.lexoraDesktop.terminal.snapshot(id), session)).toBeNull()
  expect(await members(page)).toEqual([])
})

test('relaunch restores both detached group identities, their ordered tabs and active selections without recreating a main owner', async ({ buddy }) => {
  const desktop = await prepareTasks(buddy, 'context-group-restore')
  const { page, instance } = desktop
  const changes = await add(page, '变更')
  const a = await detach(desktop, page, changes)
  const browserA = await add(page, '浏览器')
  await menu(page, browserA, `context-tab-to-${a.group}`)
  await tab(a.child, changes).click()
  await selectTask(page, 'context-b')
  const changesB = await add(page, '变更')
  const b = await detach(desktop, page, changesB)
  const groups = [{ id: a.group, tabs: [changes, browserA], active: changes }, { id: b.group, tabs: [changesB], active: changesB }]
  await expect.poll(() => persisted(page)).toEqual(groups)
  await instance.stop()
  const restarted = await instance.launch()
  for (const expected of groups) {
    let child
    await expect.poll(async () => {
      for (const win of restarted.app.windows()) {
        if (await win.locator(`section[data-context-group="${expected.id}"]`).count()) {
          child = win
          return true
        }
      }
      return false
    }).toBe(true)
    await expect.poll(() => members(child)).toEqual(expected.tabs)
    await expect(tab(child, expected.active)).toHaveAttribute('aria-selected', 'true')
  }
  for (const task of ['context-a', 'context-b']) {
    await selectTask(restarted.page, task)
    await expect(rows(restarted.page)).toHaveCount(0)
  }
  await expect.poll(() => persisted(restarted.page)).toEqual(groups)
})
