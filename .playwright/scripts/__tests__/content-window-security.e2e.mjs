import process from 'node:process'
import { isolatedMouse } from '../fixtures/context-content-windows.mjs'
import { expect, test } from '../fixtures/electron.mjs'

test('workbench owns a same-origin blank document without giving the child a desktop bridge or navigation', async ({ buddy }) => {
  const instance = await buddy.createInstance('workbench-content-window')
  const { app, page } = await instance.launch()
  expect(await page.evaluate(() => window.open('about:blank', 'ordinary') === null)).toBe(true)
  const created = await page.evaluate(async () => {
    const api = window.lexoraDesktop.contentWindows
    const name = await api.reserve('context')
    const child = window.open('about:blank', name)
    if (!child)
      throw new Error('Missing DOM window')
    child.name = ''
    child.opener = null
    child.document.title = 'Workbench content window fixture'
    child.document.body.textContent = 'Rendered by workbench'
    const off = api.onCloseRequested((target) => {
      if (target === name)
        void api.release(name)
    })
    child.addEventListener('pagehide', () => {
      off()
      document.body.dataset.reclaimed = 'yes'
    }, { once: true })
    return {
      name,
      url: child.document.URL,
      sameOrigin: child.origin === window.origin,
      text: child.document.body.textContent,
      node: typeof child.require,
      desktop: typeof child.lexoraDesktop,
      deniedReplay: window.open('about:blank', name) === null,
      deniedChild: child.open('about:blank', 'descendant') === null,
    }
  })
  expect(created).toMatchObject({ url: 'about:blank', sameOrigin: true, text: 'Rendered by workbench', node: 'undefined', desktop: 'undefined', deniedReplay: true, deniedChild: true })
  const findChild = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(win => win.webContents.getURL() === 'about:blank' && win.webContents.getTitle() === 'Workbench content window fixture')?.id)
  await expect.poll(findChild).toEqual(expect.any(Number))
  const childId = await findChild()
  await expect.poll(() => app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)?.isVisible(), childId)).toBe(true)
  const native = await app.evaluate(async ({ BrowserWindow }, id) => {
    const child = BrowserWindow.fromId(id)
    const cancelled = new Promise(resolve => child.webContents.once('will-frame-navigate', event => resolve(event.defaultPrevented)))
    await child.webContents.executeJavaScript('location.href = "lexora-app://renderer/index.html"; void 0')
    return { modal: child.isModal(), resize: child.isResizable(), cancelled: await cancelled }
  }, childId)
  expect(native).toEqual({ modal: false, resize: true, cancelled: true })
  await page.evaluate(name => window.lexoraDesktop.contentWindows.focus(name), created.name)
  expect(await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).webContents.getURL(), childId)).toBe('about:blank')
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).close(), childId)
  await expect(page.locator('body')).toHaveAttribute('data-reclaimed', 'yes')
  expect(await page.evaluate(name => window.lexoraDesktop.contentWindows.focus(name).then(() => true, () => false), created.name)).toBe(false)
  const pending = await page.evaluate(() => window.lexoraDesktop.contentWindows.reserve('task'))
  await page.reload()
  expect(await page.evaluate(name => window.open('about:blank', name) === null, pending)).toBe(true)
})

test('X11 task preview lets input reach the focused workbench', async ({ buddy }) => {
  test.skip(process.platform !== 'linux', 'Requires isolated Xvfb and XTest')
  const instance = await buddy.createInstance('task-preview-input')
  const { app, page } = await instance.launch()
  const mouse = await isolatedMouse(app)
  const main = await app.browserWindow(page)
  await main.evaluate(win => win.focus())
  await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true)

  const [preview] = await Promise.all([
    app.waitForEvent('window'),
    page.evaluate(async () => {
      const api = window.lexoraDesktop.contentWindows
      const { hosts, ticket, previewName } = await api.beginDragPreview({ width: 400, height: 300, grabX: 50, grabY: 2 }, 'task')
      const { contentBounds } = hosts.find(host => host.name === 'main')
      window.open('about:blank', previewName)
      await api.updateDragPreview(ticket, { x: contentBounds.x + 240, y: contentBounds.y + 160 })
    }),
  ])
  const native = await app.browserWindow(preview)
  await expect.poll(() => native.evaluate(win => win.isVisible())).toBe(true)
  const { x, y, width, height } = await native.evaluate(win => win.getBounds())
  await page.evaluate(() => {
    document.addEventListener('pointerdown', (event) => {
      document.body.dataset.previewPointer = String(event.isTrusted)
    }, { capture: true, once: true })
  })
  await mouse('mousemove', x + Math.floor(width / 2), y + Math.floor(height / 2), 'click', '1')
  await expect(page.locator('body')).toHaveAttribute('data-preview-pointer', 'true')
  expect(await main.evaluate(win => win.isFocused())).toBe(true)
  await mouse('key', 'Escape')
  await expect.poll(() => preview.isClosed()).toBe(true)
})
