import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import process from 'node:process'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, test } from './electron.mjs'

export const panel = page => page.locator('section[data-context-group]')
export const rows = page => panel(page).locator('[data-resource-tab]')
export const row = (page, id) => panel(page).locator(`[data-resource-tab="${id}"]`)
export const tab = (page, id) => row(page, id).getByRole('tab')
export const members = page => rows(page).evaluateAll(nodes => nodes.map(node => node.dataset.resourceTab))
export const persisted = page => page.evaluate(async () => (await window.lexoraDesktop.workbench.read())?.layout.auxiliary.context?.groups ?? [])

export async function prepareTasks(buddy, label, launchOptions) {
  const instance = await buddy.createInstance(label)
  const desktop = await instance.launch(launchOptions)
  await test.step('Fixture only: two existing task histories and task-scoped main panel', async () => {
    const db = new DatabaseSync(path.join(instance.home, 'buddy/buddy.sqlite3'))
    try {
      db.exec('BEGIN')
      const now = new Date().toISOString()
      for (const id of ['context-a', 'context-b']) {
        db.prepare('INSERT INTO conversations (id, title, active_branch_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, id, `branch-${id}`, now, now)
        db.prepare('INSERT INTO conversation_branches (id, conversation_id, created_at) VALUES (?, ?, ?)').run(`branch-${id}`, id, now)
        db.prepare('INSERT INTO messages (id, conversation_id, branch_id, role, content_json, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(`message-${id}`, id, `branch-${id}`, 'user', JSON.stringify({ text: `History: ${id}` }), now)
      }
      db.exec('COMMIT')
    }
    finally { db.close() }
    await desktop.page.evaluate(() => window.lexoraDesktop.settings.update({ desktop: { contextPanelMode: 'task' } }))
    await desktop.page.reload()
  })
  await selectTask(desktop.page, 'context-a')
  return { ...desktop, instance }
}

export async function selectTask(page, id) {
  const task = page.locator(`[data-task-id="${id}"]`)
  await task.locator('.desktop-task-sidebar__task').click()
  await expect(task).toHaveClass(/is-active/)
  const toggle = page.getByTestId('context-panel-toggle')
  if (await toggle.getAttribute('aria-expanded') === 'false')
    await toggle.click()
  await expect(panel(page)).toBeVisible()
}

export async function popupDocument(page, selector = '.n-dropdown-menu') {
  const owner = await page.evaluate(() => document.querySelector('[data-browser-context-window]')?.dataset.browserContextWindow ?? 'main')
  let target
  await expect.poll(async () => {
    for (const candidate of page.context().pages()) {
      if (candidate !== page && candidate.url() !== 'about:blank')
        continue
      const scope = candidate === page ? candidate : candidate.locator(`[data-content-overlay-owner="${owner}"]`)
      if (await scope.locator(selector).first().isVisible().catch(() => false)) {
        target = candidate
        return true
      }
    }
    return false
  }).toBe(true)
  return target
}

export async function add(page, name) {
  const before = await members(page)
  if (before.length) {
    await panel(page).getByTestId('context-add-tab').click()
    const popup = await popupDocument(page, '.desktop-task-context-panel__menu')
    await popup.getByRole('menuitem', { name, exact: true }).click()
  }
  else {
    await panel(page).getByRole('button', { name, exact: true }).click()
  }
  await expect(rows(page)).toHaveCount(before.length + 1)
  const id = (await members(page)).find(id => !before.includes(id))
  expect(id).toBeTruthy()
  return id
}

export async function chooseClosingAction(page, action) {
  const choice = (await popupDocument(page, `[data-testid="${action}"]`)).getByTestId(action)
  await expect(choice).toBeVisible()
  try {
    await choice.click({ noWaitAfter: true })
  }
  catch (error) {
    if (!page.isClosed())
      throw error
  }
  await expect.poll(() => page.isClosed()).toBe(true)
}

export async function menu(page, id, action, { closesWindow = false } = {}) {
  await tab(page, id).click({ button: 'right' })
  if (closesWindow)
    await chooseClosingAction(page, action)
  else
    await (await popupDocument(page, `[data-testid="${action}"]`)).getByTestId(action).click()
}

export async function detach({ app }, page, id, action = () => menu(page, id, 'context-tab-new-window')) {
  const [child] = await Promise.all([app.waitForEvent('window'), action()])
  await expect(tab(child, id)).toBeVisible()
  const group = await panel(child).getAttribute('data-context-group')
  expect(group).not.toBe('main')
  await expect(row(page, id)).toHaveCount(0)
  const native = await app.browserWindow(child)
  expect(await native.evaluate(win => win.isVisible() && !win.isModal())).toBe(true)
  expect(await child.evaluate(() => typeof window.lexoraDesktop)).toBe('undefined')
  return { child, group, native, windowId: await native.evaluate(win => win.id) }
}

export async function nativeClose(native) {
  if (process.platform !== 'linux') {
    await native.evaluate(win => win.close())
    return
  }
  const { display, xid } = await native.evaluate(win => ({ display: process.env.DISPLAY, xid: win.getNativeWindowHandle().readUInt32LE() }))
  await promisify(execFile)('python3', [fileURLToPath(new URL('./x11-window-close.py', import.meta.url)), display, String(xid)])
}

export function owners(app, ids) {
  return app.evaluate(({ BaseWindow }, ids) => {
    const has = (node, id) => node.webContents?.id === id || node.children.some(child => has(child, id))
    return ids.map(id => BaseWindow.getAllWindows().filter(win => win.isVisible() && has(win.contentView, id)).map(win => win.id))
  }, ids)
}

export async function browser(app, page, url, draft) {
  const id = await add(page, '浏览器')
  const address = panel(page).getByTestId('browser-address')
  await address.fill(url)
  await address.press('Enter')
  let wc
  await expect.poll(async () => {
    wc = await app.evaluate(({ webContents }, url) => webContents.getAllWebContents().find(w => w.getURL() === url)?.id, url)
    return wc
  }).toBeGreaterThan(0)
  await app.evaluate(async ({ webContents }, { wc, draft }) => {
    const guest = webContents.fromId(wc)
    await guest.executeJavaScript('document.querySelector("input").focus()')
    await guest.insertText(draft)
  }, { wc, draft })
  await expect.poll(() => readGuest(app, wc)).toMatchObject({ draft, state: { draft }, url: `${url}#draft`, isolated: true, profile: 'test-profile', document: expect.any(String) })
  return { id, wc, original: await readGuest(app, wc) }
}

export function readGuest(app, wc) {
  return app.evaluate(({ webContents }, wc) => webContents.fromId(wc).executeJavaScript(`({
    draft: document.querySelector('input').value, state: history.state, length: history.length,
    url: location.href, document: document.body.dataset.id, profile: sessionStorage.getItem('profile'),
    isolated: typeof window.lexoraDesktop === 'undefined' && window.opener === null
  })`), wc)
}

export async function draftServer() {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><title>Context window fixture</title><input><script>
      document.body.dataset.id = crypto.randomUUID(); sessionStorage.setItem('profile', 'test-profile');
      document.querySelector('input').oninput = e => history.pushState({draft:e.target.value}, '', '#draft');
    </script>`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server
}

export async function isolatedMouse(app) {
  const display = await app.evaluate(() => process.env.DISPLAY)
  const number = /^:(\d+)$/.exec(display)?.[1]
  expect(number).toBeDefined()
  const { stdout } = await promisify(execFile)('python3', ['-c', `
import socket, struct, sys
with socket.socket(socket.AF_UNIX) as sock:
    sock.connect('/tmp/.X11-unix/X' + sys.argv[1])
    print(struct.unpack('3i', sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[0])`, number])
  const status = await readFile(`/proc/${Number(stdout)}/status`, 'utf8')
  expect(status).toMatch(/^Name:\s+Xvfb$/m)
  expect(status).toMatch(new RegExp(`^PPid:\\s+${process.pid}$`, 'm'))
  return (...args) => promisify(execFile)('xdotool', args.map(String), { env: { DISPLAY: display, PATH: process.env.PATH } })
}

export async function screenCenter(group, element) {
  const box = await element.boundingBox()
  expect(box).not.toBeNull()
  const { bounds, zoom } = await group.native.evaluate(win => ({ bounds: win.getContentBounds(), zoom: win.webContents.getZoomFactor() }))
  return { x: Math.round(bounds.x + zoom * (box.x + box.width / 2)), y: Math.round(bounds.y + zoom * (box.y + box.height / 2)) }
}
