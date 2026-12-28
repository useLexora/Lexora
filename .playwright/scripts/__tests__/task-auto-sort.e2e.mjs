import fs from 'node:fs/promises'
import path from 'node:path'
import { expect, test } from '../fixtures/electron.mjs'

async function waitReady(page) {
  await expect.poll(() => page.evaluate(async () => (await window.lexoraDesktop?.localChat.runtime.getStatus())?.status), { timeout: 60000 }).toBe('ready')
  await expect(page.locator('.desktop-task-sidebar')).toBeVisible()
  await page.waitForTimeout(600)
}

async function sidebarTaskIds(page) {
  return page.evaluate(() => [...document.querySelectorAll('.desktop-task-sidebar__tasks [data-row-key]')]
    .map(element => element.dataset.rowKey)
    .filter(key => key?.startsWith('conversation:') && !key.includes('draft:')))
}

async function openGeneralSettings(page) {
  await page.locator('.desktop-app-sidebar').getByRole('button', { name: '设置', exact: true }).click()
  await page.locator('.desktop-settings-sidebar').getByRole('link', { name: '常规', exact: true }).click()
  await expect(page).toHaveURL(/#\/settings\/general$/)
}

async function backToTasks(page) {
  await page.locator('.desktop-app-sidebar').getByRole('button', { name: '任务', exact: true }).click()
  await expect(page.locator('.desktop-task-sidebar')).toBeVisible()
  await page.waitForTimeout(500)
}

async function insertConversation(app, home, id, createdAt, updatedAt = createdAt) {
  await app.evaluate(({ app }, { databasePath, id, createdAt, updatedAt }) => {
    if (app.getName() !== 'Lexora Buddy Test')
      throw new Error('Auto-sort verification requires an isolated test profile')
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    const db = new DatabaseSync(databasePath)
    try {
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; BEGIN IMMEDIATE')
      db.prepare('INSERT INTO conversations (id, title, space_id, active_branch_id, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?)').run(id, `任务 ${id}`, `branch-${id}`, createdAt, updatedAt)
      db.prepare('INSERT INTO conversation_branches (id, conversation_id, created_at) VALUES (?, ?, ?)').run(`branch-${id}`, id, createdAt)
      db.exec('COMMIT')
    }
    finally { db.close() }
  }, { databasePath: path.join(home, 'buddy/buddy.sqlite3'), id, createdAt, updatedAt })
}

test('task time auto sorting is on by default, freezes order when turned off and restores time order when turned back on', async ({ buddy }) => {
  test.setTimeout(180_000)
  const instance = await buddy.createInstance('task-auto-sort')
  const { app, page, diagnostics } = await instance.launch()
  await waitReady(page)
  const browserWindow = await app.browserWindow(page)
  await browserWindow.evaluate(window => window.setSize(1280, 860))
  await insertConversation(app, instance.home, 'g-old', '2025-01-01T00:00:00.000Z')
  await insertConversation(app, instance.home, 'g-mid', '2025-01-02T00:00:00.000Z')
  await insertConversation(app, instance.home, 'g-new', '2025-01-03T00:00:00.000Z')
  await page.evaluate(() => window.lexoraDesktop.settings.update({ desktop: {
    taskSidebarPinnedItems: [],
    taskSidebar: { collapsed: false, collapsedSections: [], collapsedSpaces: [], spaceOrder: [], taskOrder: {}, autoSortByActivity: true },
  } }))
  await page.reload()
  await waitReady(page)
  expect(await sidebarTaskIds(page)).toEqual(['conversation:g-new', 'conversation:g-mid', 'conversation:g-old'])

  await openGeneralSettings(page)
  const setting = page.getByTestId('task-auto-sort-setting')
  const toggle = setting.getByRole('switch')
  await expect(setting).toContainText('按照任务时间自动排序')
  const rules = setting.getByTestId('task-auto-sort-rules')
  await expect(rules).toContainText('完整排序规则')
  await rules.locator('summary').click()
  await expect(rules.locator('li')).toHaveCount(5)
  await expect(rules).toContainText('开启状态下拖拽任意任务')
  await expect(toggle).toBeChecked()
  await toggle.click()
  await expect(toggle).not.toBeChecked()
  const configPath = path.join(instance.home, 'config.toml')
  await expect.poll(async () => (await fs.readFile(configPath, 'utf8')).includes('auto_sort_by_activity = false')).toBe(true)
  await expect.poll(async () => {
    const text = await fs.readFile(configPath, 'utf8')
    return ['g-new', 'g-mid', 'g-old'].every(id => text.includes(`"${id}"`))
  }).toBe(true)

  await backToTasks(page)
  expect(await sidebarTaskIds(page)).toEqual(['conversation:g-new', 'conversation:g-mid', 'conversation:g-old'])
  await page.reload()
  await waitReady(page)
  expect(await sidebarTaskIds(page)).toEqual(['conversation:g-new', 'conversation:g-mid', 'conversation:g-old'])

  await insertConversation(app, instance.home, 'g-added', '2025-01-04T00:00:00.000Z')
  await insertConversation(app, instance.home, 'g-active', '2025-01-05T00:00:00.000Z', '2025-01-06T00:00:00.000Z')
  await page.reload()
  await waitReady(page)
  // With time sorting off, unranked tasks append in creation order regardless of newer activity.
  expect(await sidebarTaskIds(page)).toEqual(['conversation:g-new', 'conversation:g-mid', 'conversation:g-old', 'conversation:g-added', 'conversation:g-active'])

  await openGeneralSettings(page)
  await toggle.click()
  await expect(toggle).toBeChecked()
  await expect.poll(async () => (await fs.readFile(configPath, 'utf8')).includes('auto_sort_by_activity = true')).toBe(true)
  await backToTasks(page)
  // Back in automatic mode the whole list follows conversation activity again and manual snapshots are cleared.
  await expect.poll(() => sidebarTaskIds(page)).toEqual(['conversation:g-active', 'conversation:g-added', 'conversation:g-new', 'conversation:g-mid', 'conversation:g-old'])
  await expect.poll(async () => !(await fs.readFile(configPath, 'utf8')).includes('"g-new"')).toBe(true)
  expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})