import path from 'node:path'
import { expect, test } from '../fixtures/electron.mjs'

const sidebar = '.desktop-task-sidebar'

async function waitReady(page) {
  await expect.poll(() => page.evaluate(async () => (await window.lexoraDesktop?.localChat.runtime.getStatus())?.status), { timeout: 60000 }).toBe('ready')
  await expect(page.locator(sidebar)).toBeVisible()
  await page.waitForTimeout(600)
}

async function rowBox(page, key) {
  const box = await page.locator(`${sidebar} [data-row-key="${key}"]`).boundingBox()
  if (!box)
    throw new Error(`Row is not visible: ${key}`)
  return box
}

const rowPoint = (box, ratio = 0.5) => ({ x: box.x + Math.min(90, box.width / 2), y: box.y + box.height * ratio })

async function sidebarOrder(page) {
  return page.evaluate(() => ({
    pinned: [...document.querySelectorAll('.desktop-task-sidebar__pinned [data-row-key]')].map(el => el.dataset.rowKey).filter(key => key && !key.startsWith('section') && !key.startsWith('more')),
    spaces: [...document.querySelectorAll('.desktop-task-sidebar__spaces [data-row-key]')].map(el => el.dataset.rowKey).filter(key => key && !key.startsWith('section') && !key.startsWith('more')),
    tasks: [...document.querySelectorAll('.desktop-task-sidebar__tasks [data-row-key]')].map(el => el.dataset.rowKey).filter(key => key && !key.startsWith('section') && !key.startsWith('more')),
  }))
}

async function dragHold(page, from, to, { steps = 18, holdMs = 400 } = {}) {
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  for (let step = 1; step <= steps; step++) {
    await page.mouse.move(from.x + (to.x - from.x) * step / steps, from.y + (to.y - from.y) * step / steps)
    await page.waitForTimeout(12)
  }
  await page.waitForTimeout(holdMs)
}

async function dragRelease(page, from, to, options) {
  await dragHold(page, from, to, options)
  await page.mouse.up()
  await page.waitForTimeout(600)
}

async function seedConversations(app, instance, spaceIds) {
  const tasks = [
    ['a1', spaceIds[0]], ['a2', spaceIds[0]], ['a3', spaceIds[0]], ['a4', spaceIds[0]],
    ['b1', spaceIds[1]], ['b2', spaceIds[1]],
    ['g1', null], ['g2', null], ['g3', null],
  ]
  await app.evaluate(({ app }, { databasePath, tasks }) => {
    if (app.getName() !== 'Lexora Buddy Test')
      throw new Error('Row drag verification requires an isolated test profile')
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    const db = new DatabaseSync(databasePath)
    try {
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; BEGIN IMMEDIATE')
      const insertTask = db.prepare('INSERT INTO conversations (id, title, space_id, active_branch_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      const insertBranch = db.prepare('INSERT INTO conversation_branches (id, conversation_id, created_at) VALUES (?, ?, ?)')
      for (const [index, [id, spaceId]] of tasks.entries()) {
        const timestamp = new Date(Date.UTC(2025, 0, 1) - index * 3_600_000).toISOString()
        insertTask.run(id, `任务 ${id}`, spaceId, `branch-${id}`, timestamp, timestamp)
        insertBranch.run(`branch-${id}`, id, timestamp)
      }
      db.exec('COMMIT')
    }
    finally { db.close() }
  }, { databasePath: path.join(instance.home, 'buddy/buddy.sqlite3'), tasks })
}

test('sidebar rows sort from anywhere in a row, keep their order after reload and only tear off outside the sidebar', async ({ buddy }) => {
  test.setTimeout(180_000)
  const instance = await buddy.createInstance('task-row-drag')
  const { app, page, diagnostics } = await instance.launch()
  await waitReady(page)
  const browserWindow = await app.browserWindow(page)
  await browserWindow.evaluate(window => window.setSize(1280, 860))
  const [spaceA, spaceB] = await page.evaluate(async () => {
    const api = window.lexoraDesktop.localChat
    const first = await api.spaces.create({ name: '拖拽验收甲', memoryScope: 'space_only', primaryDirectory: null })
    const second = await api.spaces.create({ name: '拖拽验收乙', memoryScope: 'space_only', primaryDirectory: null })
    return [first.id, second.id]
  })
  await seedConversations(app, instance, [spaceA, spaceB])
  await page.evaluate(() => window.lexoraDesktop.settings.update({ desktop: {
    taskSidebarPinnedItems: [],
    taskSidebar: { collapsed: false, collapsedSections: [], collapsedSpaces: [], spaceOrder: [], taskOrder: {} },
  } }))
  await page.reload()
  await waitReady(page)

  // The space pin action lives in the more menu instead of a resident row button.
  await expect(page.locator('.desktop-task-space-row__pin')).toHaveCount(0)
  await page.locator(`[data-row-key="space:${spaceA}"] .desktop-task-space-row__name`).click({ button: 'right' })
  const menu = page.locator('.n-dropdown-menu:visible')
  await expect(menu.getByText('置顶', { exact: true })).toHaveCount(1)
  await page.mouse.click(900, 600)
  await expect(menu).toHaveCount(0)

  const spaceOrderKeys = (order) => order.spaces.filter(key => key.startsWith('space:'))
  const spaceTaskKeys = (order) => order.spaces.filter(key => key.startsWith('conversation:a'))

  // Dropping on a row's lower half inserts after it; the drop line, ghost card and hint are all visible while dragging.
  const a3 = await rowBox(page, 'conversation:a3')
  const a1 = await rowBox(page, 'conversation:a1')
  await dragHold(page, rowPoint(a3), rowPoint(a1, 0.7))
  await expect(page.locator('.desktop-task-row.is-drop-after')).toHaveCount(1)
  await expect(page.locator('.desktop-task-row.is-drop-after')).toHaveAttribute('data-task-id', 'a1')
  await expect(page.locator('.workbench__drag-ghost')).toHaveText('任务 a3')
  await expect(page.locator('.desktop-task-sidebar__drag-hint')).toContainText('拖出侧栏成为独立窗口')
  const ghostStyle = await page.locator('.workbench__drag-ghost').evaluate((element) => {
    const box = element.getBoundingClientRect()
    const overlay = element.parentElement.getBoundingClientRect()
    return { ratio: box.width / overlay.width, opacity: getComputedStyle(element).opacity }
  })
  expect(ghostStyle.opacity).toBe('0.72')
  expect(ghostStyle.ratio).toBeCloseTo(0.6, 1)
  const dropLine = await page.locator('.desktop-task-row.is-drop-after').evaluate((element) => {
    const style = getComputedStyle(element, '::after')
    return { name: style.animationName, iteration: style.animationIterationCount, duration: style.animationDuration }
  })
  expect(dropLine.name).not.toBe('none')
  expect(dropLine.iteration).toBe('infinite')
  expect(dropLine.duration).toBe('1s')
  await page.mouse.up()
  await page.waitForTimeout(600)
  await expect(page.locator('.desktop-task-sidebar__drag-hint')).toHaveCount(0)
  let order = await sidebarOrder(page)
  expect(spaceTaskKeys(order)).toEqual(['conversation:a1', 'conversation:a3', 'conversation:a2', 'conversation:a4'])

  // Reload keeps the manual order.
  await page.reload()
  await waitReady(page)
  order = await sidebarOrder(page)
  expect(spaceTaskKeys(order)).toEqual(['conversation:a1', 'conversation:a3', 'conversation:a2', 'conversation:a4'])

  // Dropping on a row's upper half inserts before it.
  const a4 = await rowBox(page, 'conversation:a4')
  const a1Again = await rowBox(page, 'conversation:a1')
  await dragRelease(page, rowPoint(a4), rowPoint(a1Again, 0.25))
  order = await sidebarOrder(page)
  expect(spaceTaskKeys(order)).toEqual(['conversation:a4', 'conversation:a1', 'conversation:a3', 'conversation:a2'])

  // Space rows sort the same way and persist.
  const spaceKeysBefore = spaceOrderKeys(order)
  const firstSpace = await rowBox(page, spaceKeysBefore[0])
  const secondSpace = await rowBox(page, spaceKeysBefore[1])
  await dragRelease(page, rowPoint(secondSpace), rowPoint(firstSpace, 0.3))
  order = await sidebarOrder(page)
  expect(spaceOrderKeys(order)).toEqual([spaceKeysBefore[1], spaceKeysBefore[0]])
  await page.reload()
  await waitReady(page)
  order = await sidebarOrder(page)
  expect(spaceOrderKeys(order)).toEqual([spaceKeysBefore[1], spaceKeysBefore[0]])

  // Global tasks sort and cross-scope drops do nothing.
  const g3 = await rowBox(page, 'conversation:g3')
  const g2 = await rowBox(page, 'conversation:g2')
  await dragRelease(page, rowPoint(g3), rowPoint(g2, 0.3))
  order = await sidebarOrder(page)
  expect(order.tasks.slice(-3)).toEqual(['conversation:g1', 'conversation:g3', 'conversation:g2'])
  const beforeCross = order
  const a3Again = await rowBox(page, 'conversation:a3')
  const g1 = await rowBox(page, 'conversation:g1')
  await dragHold(page, rowPoint(a3Again), rowPoint(g1))
  await expect(page.locator('.is-drop-before, .is-drop-after')).toHaveCount(0)
  await page.mouse.up()
  await page.waitForTimeout(500)
  expect(await sidebarOrder(page)).toEqual(beforeCross)

  // Esc cancels an active drag without changing the order.
  const a2 = await rowBox(page, 'conversation:a2')
  const a3Target = await rowBox(page, 'conversation:a3')
  await dragHold(page, rowPoint(a2), rowPoint(a3Target, 0.3), { holdMs: 200 })
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)
  await page.mouse.up()
  await page.waitForTimeout(500)
  expect(await sidebarOrder(page)).toEqual(beforeCross)
  await expect(page.locator('.desktop-task-sidebar__drag-hint')).toHaveCount(0)

  // Crossing the sidebar's side border starts the floating window gesture instead of sorting.
  const a2Again = await rowBox(page, 'conversation:a2')
  const leftOfSidebar = { x: 60, y: rowPoint(a2Again).y }
  await dragHold(page, rowPoint(a2Again), leftOfSidebar, { steps: 24, holdMs: 450 })
  await expect(page.locator('[data-content-pointer-drag]')).toHaveCount(1)
  await expect(page.locator('.is-drop-before, .is-drop-after')).toHaveCount(0)
  await page.mouse.up()
  await page.waitForTimeout(800)
  expect(await sidebarOrder(page)).toEqual(beforeCross)

  // Returning from the tear-off preview into the sidebar shows only the title-row ghost and sorts on a same-group row.
  const sourceA2 = await rowBox(page, 'conversation:a2')
  const outPoint = { x: 60, y: rowPoint(sourceA2).y }
  await dragHold(page, rowPoint(sourceA2), outPoint, { steps: 24, holdMs: 450 })
  await expect(page.locator('[data-content-pointer-drag]')).toHaveCount(1)
  const returnTarget = await rowBox(page, 'conversation:a1')
  const returnPoint = rowPoint(returnTarget, 0.25)
  for (let step = 1; step <= 16; step++) {
    await page.mouse.move(outPoint.x + (returnPoint.x - outPoint.x) * step / 16, outPoint.y + (returnPoint.y - outPoint.y) * step / 16)
    await page.waitForTimeout(12)
  }
  await page.waitForTimeout(450)
  await expect(page.locator('.desktop-task-row.is-drop-before')).toHaveCount(1)
  await expect(page.locator('.desktop-task-row.is-drop-before')).toHaveAttribute('data-task-id', 'a1')
  await expect(page.locator('.workbench__drag-ghost')).toHaveText('任务 a2')
  await expect(page.locator('[data-content-tab-ghost]')).toHaveCount(0)
  await expect(page.locator('[data-content-pointer-drag]')).toHaveCount(0)
  await page.mouse.up()
  await page.waitForTimeout(600)
  order = await sidebarOrder(page)
  expect(spaceTaskKeys(order)).toEqual(['conversation:a4', 'conversation:a2', 'conversation:a1', 'conversation:a3'])

  // Pinned rows keep sorting through the same gesture.
  await page.evaluate(spaceId => window.lexoraDesktop.settings.update({ desktop: {
    taskSidebarPinnedItems: [{ kind: 'space', id: spaceId }, { kind: 'conversation', id: 'g1' }],
  } }), spaceB)
  await page.reload()
  await waitReady(page)
  const pinnedG1 = await rowBox(page, 'conversation:g1')
  const pinnedSpace = await rowBox(page, `space:${spaceB}`)
  await dragRelease(page, rowPoint(pinnedG1), rowPoint(pinnedSpace, 0.3))
  order = await sidebarOrder(page)
  expect(order.pinned.slice(0, 2)).toEqual(['conversation:g1', `space:${spaceB}`])
  expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})