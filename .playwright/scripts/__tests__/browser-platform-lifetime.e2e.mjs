import { createServer } from 'node:http'
import process from 'node:process'
import { isolatedMouse, nativeClose } from '../fixtures/context-content-windows.mjs'
import { expect, test } from '../fixtures/electron.mjs'

test('platform browser survives workbench destruction, rejects stale presentation and reattaches the same interactive page', async ({ buddy }) => {
  const server = createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    response.end('<!doctype html><title>Background browser fixture</title><style>body{margin:0;background:rgb(210,30,40);font:20px sans-serif}input{margin:20px;height:40px}button{height:40px}</style><input id="text" value="preserved"><button onclick="window.clicks=(window.clicks||0)+1">Count</button><div id="ticks"></div><script>window.ticks=0;setInterval(()=>document.querySelector("#ticks").textContent=String(++window.ticks),20)</script>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const url = `http://127.0.0.1:${server.address().port}/`
    const instance = await buddy.createInstance('browser-background')
    const { app, page } = await instance.launch()
    const state = await page.evaluate(async (url) => {
      const state = await window.lexoraDesktop.browser.ensureSession(null, 'lifetime-test')
      return window.lexoraDesktop.browser.navigate(state.sessionId, url)
    }, url)
    const pageId = await app.evaluate(({ webContents }, url) => webContents.getAllWebContents().find(contents => contents.getURL() === url)?.id, url)
    expect(typeof pageId).toBe('number')
    const bounds = { x: 40, y: 100, width: 620, height: 300 }
    const oldToken = await page.evaluate(() => window.lexoraDesktop.browser.acquirePresentation())
    const presentation = { presentationId: oldToken, sessionId: state.sessionId, pageId: state.pageId, visible: true, bounds, clip: bounds }
    await page.evaluate(input => window.lexoraDesktop.browser.present(input), presentation)
    const initial = await app.evaluate(async ({ webContents }, id) => {
      const contents = webContents.fromId(id)
      contents.focus()
      await contents.executeJavaScript('document.querySelector("#text").focus()')
      contents.insertText(' retained')
      return { text: await contents.executeJavaScript('document.querySelector("#text").value'), ticks: await contents.executeJavaScript('window.ticks'), zoom: contents.getZoomFactor(), size: (await contents.capturePage()).getSize() }
    }, pageId)
    expect(initial.text).toContain('retained')
    expect(initial.size.width).toBeGreaterThan(0)
    await page.evaluate(async sessionId => window.lexoraDesktop.browser.setZoomFactor(sessionId, 1.25), state.sessionId)
    await page.evaluate(input => window.lexoraDesktop.browser.present(input), { ...presentation, visible: false })
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().startsWith('lexora-app:'))
      if (!window)
        throw new Error('Workbench is missing')
      setImmediate(() => window.destroy())
    })
    await expect.poll(() => app.evaluate(async ({ webContents }, id) => (await webContents.fromId(id)?.debugger.sendCommand('Runtime.evaluate', { expression: 'window.ticks', returnByValue: true }))?.result?.value, pageId)).toBeGreaterThan(initial.ticks + 2)
    const offline = await app.evaluate(async ({ webContents }, id) => {
      const contents = webContents.fromId(id)
      await contents.debugger.sendCommand('Runtime.evaluate', { expression: 'document.querySelector("button").click()' })
      const snapshot = await contents.capturePage(undefined, { stayHidden: true })
      return { clicks: await contents.executeJavaScript('window.clicks'), text: await contents.executeJavaScript('document.querySelector("#text").value'), screenshotBytes: snapshot.toPNG().length }
    }, pageId)
    expect(offline).toMatchObject({ clicks: 1, text: initial.text })
    expect(offline.screenshotBytes).toBeGreaterThan(100)
    const newWindow = app.waitForEvent('window')
    await app.evaluate(({ app }) => app.emit('activate'))
    const reopened = await newWindow
    await expect(reopened.locator('.desktop-workbench-area__tasks .tiptap:visible').first()).toBeVisible()
    const stale = await reopened.evaluate(async (input) => {
      try {
        await window.lexoraDesktop.browser.present(input)
        return false
      }
      catch { return true }
    }, presentation)
    expect(stale).toBe(true)
    const guests = await reopened.evaluate(() => window.lexoraDesktop.browser.listGuests())
    expect(guests).toContainEqual(expect.objectContaining({ sessionId: state.sessionId, pageId: state.pageId }))
    const nextToken = await reopened.evaluate(() => window.lexoraDesktop.browser.acquirePresentation())
    await reopened.evaluate(input => window.lexoraDesktop.browser.present(input), { ...presentation, presentationId: nextToken })
    const resumed = await app.evaluate(async ({ webContents }, id) => {
      const contents = webContents.fromId(id)
      const button = await contents.executeJavaScript('(()=>{const r=document.querySelector("button").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()')
      const point = { x: Math.round(button.x * contents.getZoomFactor()), y: Math.round(button.y * contents.getZoomFactor()) }
      contents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point })
      contents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point })
      return { id: contents.id, zoom: contents.getZoomFactor(), text: await contents.executeJavaScript('document.querySelector("#text").value') }
    }, pageId)
    expect(resumed).toEqual({ id: pageId, zoom: 1.25, text: initial.text })
    await expect.poll(() => app.evaluate(({ webContents }, id) => webContents.fromId(id).executeJavaScript('window.clicks'), pageId)).toBe(2)
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter(window => window.webContents.getURL().startsWith('lexora-app:')).length)).toBe(1)
  }
  finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

async function nativePageId(app, url) {
  let id
  await expect.poll(async () => {
    id = await app.evaluate(({ webContents }, url) => webContents.getAllWebContents().find(contents => contents.getURL() === url)?.id, url)
    return id
  }).toBeGreaterThan(0)
  return id
}

function visibleOwners(app, contentsId) {
  return app.evaluate(({ BaseWindow }, id) => {
    const contains = view => view.webContents?.id === id || view.children.some(contains)
    return BaseWindow.getAllWindows().filter(win => win.isVisible() && contains(win.contentView)).map(win => win.id)
  }, contentsId)
}

async function detachedOwner(app, contentsId, mainId) {
  let id
  await expect.poll(async () => {
    const owners = await visibleOwners(app, contentsId)
    id = owners.length === 1 && owners[0] !== mainId ? owners[0] : null
    return id
  }).toBeGreaterThan(0)
  return id
}

function moveSession(page, { sessionId, pageId }, destination) {
  return page.evaluate(input => window.lexoraDesktop.browser.movePresentation(input), { sessionId, pageId, destination })
}

function readDocument(app, id) {
  return app.evaluate(({ webContents }, id) => webContents.fromId(id).executeJavaScript(`({
    documentId: document.body.dataset.documentId,
    draft: document.querySelector('input').value,
    note: document.querySelector('output').textContent,
    state: history.state, length: history.length, url: location.href,
  })`), id)
}

async function windowInput(app, id, text, save = false) {
  await app.evaluate(async ({ webContents }, { id, text, save }) => {
    const contents = webContents.fromId(id)
    contents.focus()
    await contents.executeJavaScript(`{
      const input = document.querySelector('input'); input.focus(); input.setSelectionRange(input.value.length, input.value.length)
    }`)
    await contents.insertText(text)
    if (save) {
      const button = await contents.executeJavaScript(`(() => {
        const r = document.querySelector('button').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
      })()`)
      const point = { x: Math.round(button.x * contents.getZoomFactor()), y: Math.round(button.y * contents.getZoomFactor()) }
      contents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point })
      contents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point })
    }
  }, { id, text, save })
}

async function openWorkbenchPage(app, page, url) {
  await expect(page.locator('.desktop-workbench-area__tasks .tiptap:visible').first()).toBeVisible()
  await page.keyboard.press('Control+Shift+P')
  const command = page.getByPlaceholder('输入命令名称')
  await command.fill('浏览器')
  await command.press('Enter')
  const address = page.getByTestId('browser-address')
  await address.fill(url)
  await address.press('Enter')
  const id = await nativePageId(app, url)
  const [guest] = await page.evaluate(() => window.lexoraDesktop.browser.listGuests())
  return { id, guest }
}

async function returnThroughMenu(app, page, guest, id) {
  if (process.platform !== 'linux') {
    await moveSession(page, guest, 'main')
    return
  }
  const input = await isolatedMouse(app)
  await app.evaluate(({ webContents }, id) => new Promise((resolve) => {
    const contents = webContents.fromId(id)
    contents.once('context-menu', () => resolve())
    contents.sendInputEvent({ type: 'mouseDown', x: 35, y: 35, button: 'right', clickCount: 1 })
    contents.sendInputEvent({ type: 'mouseUp', x: 35, y: 35, button: 'right', clickCount: 1 })
  }), id)
  await input('key', 'End', 'Return')
}

test.describe('native browser windows', () => {
  let server
  let origin
  test.beforeAll(async () => {
    server = createServer((_request, response) => {
      response.setHeader('Content-Type', 'text/html; charset=utf-8')
      response.end(`<!doctype html><meta charset="utf-8"><title>Native browser fixture</title>
        <label>Draft <input></label><button>Record</button><output></output>
        <script>
          document.body.dataset.documentId = crypto.randomUUID();
          history.replaceState({ stage: 'editing' }, '');
          document.querySelector('button').onclick = () => {
            const draft = document.querySelector('input').value;
            document.querySelector('output').textContent = 'Saved: ' + draft;
            history.pushState({ stage: 'saved', draft }, '', '#saved');
          };
        </script>`)
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${server.address().port}`
  })
  test.afterAll(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })

  test('returns a live page from the compatible single-page window with its form, DOM and history', async ({ buddy }) => {
    const instance = await buddy.createInstance('browser-round-trip')
    const { app, page } = await instance.launch()
    const mainId = await (await app.browserWindow(page)).evaluate(win => win.id)
    const url = `${origin}/draft`
    const { id, guest } = await openWorkbenchPage(app, page, url)
    await expect.poll(() => visibleOwners(app, id)).toEqual([mainId])
    await windowInput(app, id, 'Main draft', true)
    await expect.poll(() => readDocument(app, id)).toMatchObject({
      documentId: expect.any(String),
      draft: 'Main draft',
      note: 'Saved: Main draft',
      state: { stage: 'saved', draft: 'Main draft' },
      url: `${url}#saved`,
    })
    const initial = await readDocument(app, id)

    await moveSession(page, guest, 'window')
    await expect(page.getByTestId('browser-detached-anchor')).toBeVisible()
    const windowId = await detachedOwner(app, id, mainId)
    expect(await readDocument(app, id)).toEqual(initial)
    await expect.poll(() => page.evaluate(() => window.lexoraDesktop.browser.listDetachedSessions())).toEqual([guest.sessionId])
    await windowInput(app, id, ' from window')
    const edited = { ...initial, draft: 'Main draft from window' }
    await expect.poll(() => readDocument(app, id)).toEqual(edited)

    await returnThroughMenu(app, page, guest, id)
    await expect(page.getByTestId('browser-detached-anchor')).toHaveCount(0)
    await expect.poll(() => visibleOwners(app, id)).toEqual([mainId])
    await expect.poll(() => app.evaluate(({ BaseWindow }, id) => Boolean(BaseWindow.fromId(id)?.isVisible()), windowId)).toBe(false)
    await expect.poll(() => page.evaluate(() => window.lexoraDesktop.browser.listDetachedSessions())).toEqual([])
    expect(await page.evaluate(() => window.lexoraDesktop.browser.listGuests())).toContainEqual(expect.objectContaining({ sessionId: guest.sessionId, pageId: guest.pageId }))
    expect(await readDocument(app, id)).toEqual(edited)
    const document = { documentId: initial.documentId, draft: edited.draft, note: edited.note }
    await page.evaluate(sessionId => window.lexoraDesktop.browser.goBack(sessionId), guest.sessionId)
    await expect.poll(() => readDocument(app, id)).toMatchObject({ ...document, url, state: { stage: 'editing' } })
    await page.evaluate(sessionId => window.lexoraDesktop.browser.goForward(sessionId), guest.sessionId)
    await expect.poll(() => readDocument(app, id)).toMatchObject({ ...document, url: edited.url, state: edited.state })
  })

  test('native close removes the exact page and its workbench tab without reopening or touching another window', async ({ buddy }) => {
    const instance = await buddy.createInstance('browser-window-close')
    const { app, page } = await instance.launch()
    const mainId = await (await app.browserWindow(page)).evaluate(win => win.id)
    const { id, guest } = await openWorkbenchPage(app, page, `${origin}/close`)
    const tabs = page.locator('[data-resource-tab]')
    await expect(tabs).toHaveCount(1)
    const tabId = await tabs.getAttribute('data-resource-tab')
    const savedTabs = () => page.evaluate(async () => (await window.lexoraDesktop.workbench.read())?.layout.auxiliary.context?.tabs.map(tab => tab.id) ?? [])
    await expect.poll(savedTabs).toContain(tabId)
    const survivorUrl = `${origin}/survivor`
    const survivor = await page.evaluate(async (url) => {
      const browser = window.lexoraDesktop.browser
      const { sessionId } = await browser.ensureSession(null, 'survivor')
      return browser.navigate(sessionId, url)
    }, survivorUrl)
    const survivorId = await nativePageId(app, survivorUrl)
    await moveSession(page, survivor, 'window')
    const survivorWindow = await detachedOwner(app, survivorId, mainId)
    await windowInput(app, survivorId, 'keep this draft')
    await moveSession(page, guest, 'window')
    await expect(page.getByTestId('browser-detached-anchor')).toBeVisible()
    const windowId = await detachedOwner(app, id, mainId)
    const native = await app.evaluateHandle(({ BaseWindow }, id) => BaseWindow.fromId(id), windowId)
    await nativeClose(native)
    await expect(page.getByTestId('browser-detached-anchor')).toHaveCount(0)
    await expect(page.locator(`[data-resource-tab="${tabId}"]`)).toHaveCount(0)
    await expect.poll(savedTabs).not.toContain(tabId)
    await expect.poll(() => app.evaluate(({ BaseWindow, webContents }, { id, windowId }) => !BaseWindow.fromId(windowId) && !webContents.fromId(id), { id, windowId })).toBe(true)
    await expect.poll(() => page.evaluate(async () => (await window.lexoraDesktop.browser.listGuests()).map(guest => guest.sessionId))).toEqual([survivor.sessionId])
    expect(await visibleOwners(app, survivorId)).toEqual([survivorWindow])
    expect(await readDocument(app, survivorId)).toMatchObject({ draft: 'keep this draft', url: survivorUrl })
  })
})
