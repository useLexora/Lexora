import { Buffer } from 'node:buffer'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import process from 'node:process'
import { isolatedMouse, nativeClose, popupDocument } from '../fixtures/context-content-windows.mjs'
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

async function openAddressBar(page) {
  await expect(page.locator('.desktop-workbench-area__tasks .tiptap:visible').first()).toBeVisible()
  await page.keyboard.press('Control+Shift+P')
  const command = page.getByPlaceholder('输入命令名称')
  await command.fill('浏览器')
  await command.press('Enter')
  const address = page.getByTestId('browser-address')
  await expect(address).toBeEnabled()
  return address
}

async function openWorkbenchPage(app, page, url) {
  const address = await openAddressBar(page)
  await address.fill(url)
  await address.press('Enter')
  const id = await nativePageId(app, url)
  const [guest] = await page.evaluate(() => window.lexoraDesktop.browser.listGuests())
  return { id, guest }
}

test('address bar follows the submitted URL and redirect before response and keeps newer edits during slow loads', async ({ buddy }, testInfo) => {
  const arrivals = {}
  const requests = new Map()
  const server = createServer((request, response) => {
    arrivals[request.url] = Date.now()
    requests.set(request.url, response)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const origin = `http://127.0.0.1:${server.address().port}`
    const instance = await buddy.createInstance('browser-address')
    const { page, app } = await instance.launch()
    const address = await openAddressBar(page)
    const loading = page.getByTestId('browser-loading-bar')
    await address.fill(`${origin.slice(7)}/start`)
    await address.evaluate((input) => {
      window.addressHistory = []
      input.form.addEventListener('submit', () => {
        window.submittedAt = Date.now()
        function sample() {
          const history = window.addressHistory
          const busy = document.querySelector('[data-testid="browser-loading-bar"]').role === 'progressbar'
          if (input.value !== history.at(-1)?.value || busy !== history.at(-1)?.busy)
            history.push({ ms: Date.now() - window.submittedAt, value: input.value, busy })
          if (history.length < 20 && Date.now() - window.submittedAt < 10000 && (busy || !history.some(entry => entry.busy)))
            requestAnimationFrame(sample)
        }
        requestAnimationFrame(sample)
      }, { once: true })
    })
    await address.press('Enter')
    await expect.poll(() => requests.has('/start')).toBe(true)
    await expect(loading).toHaveAttribute('role', 'progressbar')
    await expect(address).toHaveValue(`${origin}/start`)
    await expect(page.getByTestId('browser-security').locator('..')).toHaveAttribute('data-security-kind', 'pending')
    requests.get('/start').writeHead(302, { location: '/landing' }).end()
    await expect.poll(() => requests.has('/landing')).toBe(true)
    await expect(address).toHaveValue(`${origin}/landing`)
    requests.get('/landing').writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Ready</title><link rel="icon" href="data:,"><h1>Ready</h1><img src="/tail">')
    await expect.poll(() => requests.has('/tail')).toBe(true)
    const id = await nativePageId(app, `${origin}/landing`)
    await expect.poll(() => app.evaluate(async ({ webContents }, id) => (await webContents.fromId(id).debugger.sendCommand('Runtime.evaluate', { expression: 'document.readyState' })).result.value, id)).toBe('interactive')
    await expect(loading).toHaveAttribute('role', 'progressbar')
    await expect(address).toHaveValue(`${origin}/landing`)
    await address.fill('next.example')
    requests.get('/tail').writeHead(204).end()
    await expect(loading).not.toHaveAttribute('role', 'progressbar')
    await expect(address).toHaveValue('next.example')
    const { history, start } = await page.evaluate(() => ({ history: window.addressHistory, start: window.submittedAt }))
    const timing = { history, requestsMs: Object.fromEntries(Object.entries(arrivals).map(([key, time]) => [key, time - start])) }
    await testInfo.attach('address-feedback', { body: JSON.stringify(timing), contentType: 'application/json' })

    await address.fill(`${origin}/pending`)
    await address.press('Enter')
    await expect.poll(() => requests.has('/pending')).toBe(true)
    await expect(address).toHaveValue(`${origin}/pending`)
    await page.getByTestId('browser-reload-stop').click()
    await expect(address).toHaveValue(`${origin}/landing`)
    await expect(loading).not.toHaveAttribute('role', 'progressbar')

    await page.evaluate(async (url) => {
      const browser = window.lexoraDesktop.browser
      const [{ sessionId }] = await browser.listGuests()
      void browser.navigate(sessionId, url).then(({ status, url }) => {
        window.openedDocument = { status, url }
      })
    }, `${origin}/programmatic`)
    await expect.poll(() => requests.has('/programmatic')).toBe(true)
    await expect(address).toHaveValue(`${origin}/programmatic`)
    requests.get('/programmatic').writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><link rel="icon" href="data:,"><img src="/delayed">')
    await expect.poll(() => requests.has('/delayed')).toBe(true)
    await expect.poll(() => page.evaluate(() => window.openedDocument)).toEqual({ status: 'loading', url: `${origin}/programmatic` })
    requests.get('/delayed').writeHead(204).end()
    await expect(loading).not.toHaveAttribute('role', 'progressbar')
  }
  finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

test.describe('browser page actions', () => {
  let server
  let origin
  const icon = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAFAAAAAwCAIAAAAJh2qgAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAVklEQVR4nO3PgQnAIADAMAVv9GTPkn2xQZdc0M579viT9XXA2wzXGa4zXGe4znCd4TrDdYbrDNcZrjNcZ7jOcJ3hOsN1husM1xmuM1xnuM5wneE6w3UP69UC2Ffb+dkAAAAASUVORK5CYII=', 'base64')
  const pages = {
    '/links': `<link rel="icon" type="image/png" href="/icon.png">
      <a id="foreground" href="/foreground" target="_blank">New tab</a>
      <a id="background" href="/background">Background</a>
      <a id="modified" href="/modified">Modified</a>
      <form method="post" target="_blank" action="/submit">
        <input type="hidden" name="message" value="hello">
        <button id="submit">Submit</button>
      </form>
      <script>
        window.attempt = { active: navigator.userActivation.isActive, blocked: window.open('/unsolicited') === null }
      </script>`,
    '/foreground': '<h1>Foreground</h1>',
    '/background': '<h1>Background</h1>',
    '/modified': '<h1>Modified</h1>',
    '/login': `<button id="authorize">Authorize</button><output></output>
      <script>
        let popup
        document.querySelector('button').onclick = event => {
          if (event.isTrusted && navigator.userActivation.isActive)
            popup = window.open('/oauth/callback', 'oauth', 'popup,width=460,height=520')
        }
        window.addEventListener('message', event => {
          if (popup && event.source === popup && event.origin === location.origin) {
            document.querySelector('output').value = event.data
            popup.close()
          }
        })
      </script>`,
    '/oauth/callback': `<script>window.opener.postMessage('authorized', location.origin)</script>`,
    '/downloads': `<a id="attachment" href="/report">Attachment</a>
      <a id="blob" download="generated.txt">Blob</a>
      <a id="slow" href="/slow">Slow download</a>
      <a id="redirect" href="/redirect" target="_blank">Redirect</a>
      <script>
        document.getElementById('blob').href = URL.createObjectURL(new Blob(['generated locally'], { type: 'text/plain' }))
      </script>`,
  }
  test.beforeAll(async () => {
    server = createServer(async (request, response) => {
      if (request.url === '/submit') {
        const chunks = []
        for await (const chunk of request)
          chunks.push(chunk)
        const submitted = request.method === 'POST' && Buffer.concat(chunks).toString() === 'message=hello'
        return response.writeHead(200, { 'content-type': 'text/html' }).end(submitted ? '<title>Submitted</title>' : '<title>Unexpected request</title>')
      }
      if (request.url === '/slow') {
        response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="slow.txt"', 'content-length': '4096' })
        response.write(Buffer.alloc(2048))
        return
      }
      if (request.url === '/redirect')
        return response.writeHead(302, { location: '/report' }).end()
      if (request.url === '/icon.png')
        return response.writeHead(200, { 'content-type': 'image/png' }).end(icon)
      if (request.url === '/direct')
        return response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="direct.txt"' }).end('direct')
      if (request.url === '/report')
        return response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="report.txt"' }).end('downloaded report')
      const body = pages[request.url]
      if (!body)
        return response.writeHead(404).end()
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><title>${request.url}</title><style>a,button{display:block;width:160px;padding:12px}</style>${body}`)
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${server.address().port}`
  })
  test.afterAll(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })

  async function openSource(buddy, path) {
    const instance = await buddy.createInstance(`browser-${path}`)
    const { app, page } = await instance.launch()
    const url = `${origin}/${path}`
    const { id, guest } = await openWorkbenchPage(app, page, url)
    const tabs = page.getByTestId('task-context-panel').getByRole('tab')
    const address = page.getByTestId('browser-address').filter({ visible: true })
    const read = expression => app.evaluate(({ webContents }, { id, expression }) => webContents.fromId(id).executeJavaScript(expression), { id, expression })
    const sourceUrl = () => app.evaluate(({ webContents }, id) => webContents.fromId(id)?.getURL(), id)
    const click = (target, button = 'left', modifiers = []) => app.evaluate(async ({ webContents }, { id, target, button, modifiers }) => {
      const contents = webContents.fromId(id)
      const center = await contents.executeJavaScript(`(() => {
        const rect = document.getElementById(${JSON.stringify(target)}).getBoundingClientRect()
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
      })()`)
      const point = { x: Math.round(center.x * contents.getZoomFactor()), y: Math.round(center.y * contents.getZoomFactor()) }
      contents.focus()
      contents.sendInputEvent({ type: 'mouseMove', ...point })
      contents.sendInputEvent({ type: 'mouseDown', button, modifiers, clickCount: 1, ...point })
      contents.sendInputEvent({ type: 'mouseUp', button, modifiers, clickCount: 1, ...point })
    }, { id, target, button, modifiers })
    const mainId = await (await app.browserWindow(page)).evaluate(win => win.id)
    await expect.poll(() => visibleOwners(app, id)).toEqual([mainId])
    await expect.poll(() => read('document.readyState')).toBe('complete')
    await expect(tabs).toHaveCount(1)
    await expect(address).toHaveValue(url)
    return { app, page, id, guest, url, tabs, address, read, sourceUrl, click }
  }

  test('shows the favicon, blocks unsolicited popups and inserts foreground and background tabs beside the source', async ({ buddy }) => {
    const { app, page, url, tabs, address, read, sourceUrl, click } = await openSource(buddy, 'links')
    expect(await read('window.attempt')).toEqual({ active: false, blocked: true })
    const favicon = tabs.first().locator('img')
    await expect(favicon).toBeVisible()
    await expect(favicon).toHaveAttribute('src', /^data:image\/png;base64,/)
    await expect.poll(() => favicon.evaluate(image => image.complete && image.naturalWidth > 0)).toBe(true)
    expect(await page.evaluate(() => window.lexoraDesktop.browser.listGuests())).toHaveLength(1)
    const source = await tabs.first().getAttribute('id')
    await click('background', 'middle')
    await nativePageId(app, `${origin}/background`)
    await expect(tabs).toHaveCount(2)
    await expect(tabs.first()).toHaveId(source)
    await expect(tabs.first()).toHaveAttribute('aria-selected', 'true')
    await expect(address).toHaveValue(url)
    await expect.poll(() => read('document.hasFocus()')).toBe(true)
    const background = await tabs.last().getAttribute('id')

    await click('foreground')
    await nativePageId(app, `${origin}/foreground`)
    await expect(tabs).toHaveCount(3)
    await expect(tabs.first()).toHaveId(source)
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true')
    await expect(tabs.last()).toHaveId(background)
    await expect(address).toHaveValue(`${origin}/foreground`)
    expect(await sourceUrl()).toBe(url)
    await tabs.last().click()
    await expect(address).toHaveValue(`${origin}/background`)
  })

  test('keeps modified clicks in the background and preserves POST when opening a form in a tab', async ({ buddy }) => {
    const { app, tabs, url, address, click, sourceUrl } = await openSource(buddy, 'links')
    await click('modified', 'left', [process.platform === 'darwin' ? 'meta' : 'control'])
    await nativePageId(app, `${origin}/modified`)
    await expect(tabs).toHaveCount(2)
    await expect(tabs.first()).toHaveAttribute('aria-selected', 'true')
    await expect(address).toHaveValue(url)
    await click('submit')
    await expect(tabs.nth(1)).toHaveText('Submitted')
    await expect(address).toHaveValue(`${origin}/submit`)
    expect(await sourceUrl()).toBe(url)
  })

  test('delivers an OAuth popup callback to its opener after a trusted click', async ({ buddy }) => {
    const { url, tabs, address, read, sourceUrl, click } = await openSource(buddy, 'login')
    await click('authorize')
    await expect.poll(() => read('document.querySelector("output").value')).toBe('authorized')
    await expect(tabs).toHaveCount(1)
    expect(await sourceUrl()).toBe(url)
    await expect(address).toHaveValue(url)
  })

  test('returns a redirected file-only child to the original tab', async ({ buddy }, testInfo) => {
    const { app, page, id, guest, url, tabs, address, click } = await openSource(buddy, 'downloads')
    const path = testInfo.outputPath('redirected.txt')
    const unsubscribe = await app.evaluateHandle(({ webContents }, { id, path, origin }) => {
      const session = webContents.fromId(id).session
      const save = (event, item, owner) => {
        if (!event.defaultPrevented && owner?.session === session && item.getURLChain().includes(`${origin}/redirect`))
          item.setSavePath(path)
      }
      session.on('will-download', save)
      return () => {
        session.off('will-download', save)
      }
    }, { id, path, origin })
    try {
      await click('redirect')
      await expect.poll(() => page.evaluate(id => window.lexoraDesktop.browser.listDownloads(id), guest.sessionId)).toMatchObject([{ status: 'completed' }])
      expect(await readFile(path, 'utf8')).toBe('downloaded report')
      await expect(tabs).toHaveCount(1)
      await expect(address).toHaveValue(url)
    }
    finally {
      await unsubscribe.evaluate(stop => stop())
      await unsubscribe.dispose()
    }
  })

  test('saves to the selected directory, keeps files when clearing history and retries from a human action', async ({ buddy }, testInfo) => {
    const { page, app, click, guest, sourceUrl, url } = await openSource(buddy, 'downloads')
    const folder = testInfo.outputPath('downloads')
    const original = testInfo.outputPath('downloads', 'report.txt')
    const saved = testInfo.outputPath('downloads', 'report (1).txt')
    await mkdir(folder)
    await writeFile(original, 'existing')
    await app.evaluate(({ clipboard, shell }) => {
      clipboard.writeText = (text) => {
        globalThis.downloadCopy = text
      }
      shell.openPath = async (path) => {
        globalThis.downloadOpened = path
        return ''
      }
    })
    await page.evaluate(directory => window.lexoraDesktop.settings.update({ browser: { downloadDirectory: directory, askDownloadLocation: false } }), folder)
    const records = () => page.evaluate(id => window.lexoraDesktop.browser.listDownloads(id), guest.sessionId)
    await click('attachment')
    await expect.poll(records).toMatchObject([{ filename: 'report (1).txt', status: 'completed', hasLink: true }])
    expect(await readFile(original, 'utf8')).toBe('existing')
    expect(await readFile(saved, 'utf8')).toBe('downloaded report')
    await click('slow')
    await page.getByTestId('browser-downloads').click()
    const popup = await popupDocument(page, '[data-testid="browser-downloads-panel"]')
    const panel = popup.getByTestId('browser-downloads-panel')
    await panel.getByTestId('browser-download-pause').click()
    await expect(panel.locator('[data-download-status="paused"]')).toContainText('slow.txt')
    await panel.getByTestId('browser-download-resume').click()
    await expect(panel.getByTestId('browser-download-pause')).toBeVisible()
    const completed = panel.locator('[data-download-status="completed"]')
    await completed.getByRole('button', { name: /report \(1\).txt/ }).click()
    await expect.poll(() => app.evaluate(() => globalThis.downloadOpened)).toBe(saved)
    await completed.getByTestId('browser-download-more').click()
    await popup.getByRole('menuitem', { name: '复制下载链接' }).click()
    await expect.poll(() => app.evaluate(() => globalThis.downloadCopy)).toBe(`${origin}/report`)
    await completed.getByTestId('browser-download-more').click()
    await popup.getByRole('menuitem', { name: '复制文件路径' }).click()
    await expect.poll(() => app.evaluate(() => globalThis.downloadCopy)).toBe(saved)
    await completed.getByTestId('browser-download-more').click()
    const remove = popup.getByRole('menuitem', { name: '移除记录' })
    await expect(remove).toBeVisible()
    await panel.getByTestId('browser-downloads-more').click()
    await expect(remove).toBeHidden()
    await popup.getByRole('menuitem', { name: '清除已结束的记录' }).click()
    await expect.poll(records).toMatchObject([{ filename: 'slow.txt', status: 'progressing' }])
    expect(await readFile(saved, 'utf8')).toBe('downloaded report')
    await panel.getByTestId('browser-download-cancel').click()
    await panel.getByTestId('browser-download-retry').click()
    await expect.poll(records).toMatchObject([{ filename: 'slow.txt', status: 'progressing' }, { status: 'cancelled' }])
    await panel.getByTestId('browser-download-cancel').click()
    await expect(panel.locator('[data-download-status="cancelled"]')).toHaveCount(2)
    expect(await sourceUrl()).toBe(url)
    await panel.getByTestId('browser-downloads-more').click()
    await popup.getByRole('menuitem', { name: '下载设置' }).click()
    const settings = page.getByTestId('browser-download-settings')
    await expect(settings).toContainText(folder)
    await settings.getByRole('button', { name: '打开', exact: true }).click()
    await expect.poll(() => app.evaluate(() => globalThis.downloadOpened)).toBe(folder)
    await settings.getByRole('switch', { name: '每次下载前询问保存位置' }).click()
    await settings.getByRole('switch', { name: '下载完成时显示通知' }).click()
    await settings.getByRole('button', { name: '恢复默认位置' }).click()
    await expect.poll(() => page.evaluate(async () => (await window.lexoraDesktop.settings.get()).browser)).toMatchObject({ downloadDirectory: '', askDownloadLocation: true, notifyDownloadComplete: false })
    await app.evaluate(({ dialog }, selected) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selected] })
    }, folder)
    await settings.getByRole('button', { name: '更改', exact: true }).click()
    await expect(settings).toContainText(folder)
  })

  test('completes attachment and Blob downloads without navigating the source', async ({ buddy }, testInfo) => {
    const { app, page, id, guest, url, address, sourceUrl, click } = await openSource(buddy, 'downloads')
    const attachment = testInfo.outputPath('report.txt')
    const blob = testInfo.outputPath('generated.txt')
    const files = { 'report.txt': attachment, 'generated.txt': blob, 'slow.txt': testInfo.outputPath('slow.txt'), 'direct.txt': testInfo.outputPath('direct.txt') }
    const unsubscribe = await app.evaluateHandle(({ webContents }, { id, files }) => {
      const session = webContents.fromId(id).session
      const save = (event, item, owner) => {
        if (event.defaultPrevented || owner?.id !== id)
          return
        const filename = item.getFilename()
        if (Object.hasOwn(files, filename))
          item.setSavePath(files[filename])
      }
      session.on('will-download', save)
      return () => {
        session.off('will-download', save)
      }
    }, { id, files })
    try {
      const downloads = () => page.evaluate(sessionId => window.lexoraDesktop.browser.listDownloads(sessionId), guest.sessionId)
      for (const [target, filename, file, content] of [
        ['attachment', 'report.txt', attachment, 'downloaded report'],
        ['blob', 'generated.txt', blob, 'generated locally'],
      ]) {
        await click(target)
        await expect.poll(downloads).toContainEqual(expect.objectContaining({ filename, status: 'completed' }))
        expect(await readFile(file, 'utf8')).toBe(content)
        expect(await sourceUrl()).toBe(url)
        await expect(address).toHaveValue(url)
      }
      expect(await downloads()).toMatchObject([{ filename: 'generated.txt', hasLink: false }, { filename: 'report.txt', hasLink: true }])
      await click('slow')
      await expect.poll(downloads).toContainEqual(expect.objectContaining({ filename: 'slow.txt', status: 'progressing' }))
      await page.getByTestId('browser-downloads').click()
      const popup = await popupDocument(page, '[data-testid="browser-downloads-panel"]')
      expect(popup).not.toBe(page)
      const panel = popup.getByTestId('browser-downloads-panel')
      await expect(panel.getByTestId('browser-download-reveal')).toHaveCount(2)
      await expect(panel.getByRole('progressbar')).toBeVisible()
      await panel.screenshot({ path: testInfo.outputPath('browser-downloads.png') })
      await panel.getByTestId('browser-download-cancel').click()
      await expect(panel.locator('[data-download-status="cancelled"]')).toContainText('slow.txt')
      await expect(page.getByTestId('browser-downloads')).toBeHidden()
      await expect(address).toHaveValue(url)
      await page.keyboard.press('Escape')
      await expect(panel).toBeHidden()
      await page.getByTestId('browser-more').click()
      await popup.getByRole('menuitem', { name: '下载', exact: true }).click()
      await expect(panel.getByTestId('browser-download-reveal')).toHaveCount(2)
      await expect(panel.locator('[data-download-status="cancelled"]')).toContainText('slow.txt')
      await page.keyboard.press('Escape')
      await expect(panel).toBeHidden()
      const restored = await page.evaluate(({ sessionId, target }) => window.lexoraDesktop.browser.navigate(sessionId, target), { sessionId: guest.sessionId, target: `${origin}/direct` })
      expect(restored).toMatchObject({ status: 'ready', error: null, url })
      await expect.poll(downloads).toContainEqual(expect.objectContaining({ filename: 'direct.txt', status: 'completed' }))
      expect(await readFile(files['direct.txt'], 'utf8')).toBe('direct')
      await expect(address).toHaveValue(url)
      expect(await sourceUrl()).toBe(url)
    }
    finally {
      await unsubscribe.evaluate(stop => stop())
      await unsubscribe.dispose()
    }
  })
})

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

  test('page developer tools follow the target guest, including native close and stale page rejection', async ({ buddy }) => {
    const instance = await buddy.createInstance('browser-devtools')
    const { app, page } = await instance.launch()
    const { id, guest } = await openWorkbenchPage(app, page, `${origin}/debug`)
    const { sessionId, pageId } = guest
    const current = await readDocument(app, id)
    const open = () => app.evaluate(({ webContents }, id) => webContents.fromId(id)?.isDevToolsOpened(), id)
    async function toggle(checked) {
      await page.getByTestId('browser-more').click()
      const popup = await popupDocument(page)
      const item = popup.getByRole('menuitemcheckbox', { name: '开发者工具', exact: true, checked })
      await expect(item).toBeVisible()
      await popup.locator('.n-dropdown-menu').screenshot({ path: test.info().outputPath(checked ? 'browser-menu-active.png' : 'browser-menu.png') })
      await item.click()
      await expect(popup.locator('.n-dropdown-menu')).toBeHidden()
    }
    await expect(page.evaluate(async sessionId => window.lexoraDesktop.browser.setDevToolsOpen({ sessionId, pageId: crypto.randomUUID() }, true), sessionId)).rejects.toThrow()
    expect(await open()).toBe(false)
    await toggle(false)
    await expect.poll(open).toBe(true)
    await expect.poll(() => app.evaluate(({ webContents }, id) => webContents.fromId(id).devToolsWebContents?.getURL(), id)).toMatch(/^devtools:/)
    expect(await (await app.browserWindow(page)).evaluate(window => window.webContents.isDevToolsOpened())).toBe(false)
    expect(await app.evaluate(({ webContents }, id) => webContents.fromId(id).debugger.isAttached(), id)).toBe(true)
    await test.info().attach('page-devtools', { contentType: 'image/png', body: Buffer.from(await app.evaluate(async ({ webContents }, id) => (await webContents.fromId(id).devToolsWebContents.capturePage()).toPNG().toString('base64'), id), 'base64') })
    await toggle(true)
    await expect.poll(open).toBe(false)
    await page.evaluate(input => window.lexoraDesktop.browser.setDevToolsOpen(input, true), { sessionId, pageId })
    await expect.poll(open).toBe(true)
    await app.evaluate(({ webContents }, id) => webContents.fromId(id).closeDevTools(), id)
    await expect.poll(open).toBe(false)
    await toggle(false)
    await expect.poll(open).toBe(true)
    expect((await readDocument(app, id)).documentId).toBe(current.documentId)
    await page.evaluate(sessionId => window.lexoraDesktop.browser.close(sessionId), sessionId)
    await expect.poll(() => app.evaluate(({ webContents }, id) => !!webContents.fromId(id), id)).toBe(false)
  })

  test('detached toolbar serves address details, local find and return without workspace privileges', async ({ buddy }, testInfo) => {
    const instance = await buddy.createInstance('detached-actions')
    const { app, page } = await instance.launch()
    const mainId = await (await app.browserWindow(page)).evaluate(win => win.id)
    const url = `${origin}/tools`
    const { id, guest } = await openWorkbenchPage(app, page, url)
    await moveSession(page, guest, 'window')
    const detached = await detachedOwner(app, id, mainId)
    const shell = () => app.evaluate(({ BrowserWindow }, winId) => {
      const win = BrowserWindow.fromId(winId)
      return win && decodeURIComponent(win.webContents.getURL())
    }, detached)
    await expect.poll(shell).toContain('about:blank?address')
    await app.evaluate(({ dialog, webContents }, id) => {
      dialog.showMessageBox = async (_, options) => {
        globalThis.testAddress = options.detail
        return { response: 1 }
      }
      const page = webContents.fromId(id)
      page.on('found-in-page', (_, result) => {
        if (result.finalUpdate)
          globalThis.browserMatches = result.matches
      })
      page.focus()
    }, id)
    const shortcut = keyCode => app.evaluate(({ webContents }, { id, keyCode }) => {
      const guest = webContents.fromId(id)
      for (const type of ['keyDown', 'keyUp'])
        guest.sendInputEvent({ type, keyCode, modifiers: [process.platform === 'darwin' ? 'meta' : 'control'] })
    }, { id, keyCode })
    await shortcut('L')
    await expect.poll(() => app.evaluate(() => globalThis.testAddress)).toBe(url)
    await shortcut('F')
    await expect.poll(shell).toContain('name="q"')
    await expect.poll(() => app.evaluate(({ BrowserWindow }, id) => {
      const shell = BrowserWindow.fromId(id).webContents
      return shell.isFocused() && !shell.isLoading()
    }, detached)).toBe(true)
    await app.evaluate(async ({ BrowserWindow }, id) => {
      const contents = BrowserWindow.fromId(id).webContents
      await contents.insertText('Draft')
    }, detached)
    await app.evaluate(({ BrowserWindow }, id) => {
      const contents = BrowserWindow.fromId(id).webContents
      for (const type of ['keyDown', 'char', 'keyUp'])
        contents.sendInputEvent({ type, keyCode: 'Enter' })
    }, detached)
    await expect.poll(() => app.evaluate(() => globalThis.browserMatches)).toBe(1)
    await writeFile(testInfo.outputPath('find.png'), Buffer.from(await app.evaluate(async ({ BrowserWindow }, id) => {
      const win = BrowserWindow.fromId(id)
      return (await win.webContents.capturePage({ x: 0, y: 0, width: win.getContentBounds().width, height: 44 })).toPNG()
    }, detached)))
    await app.evaluate(({ BrowserWindow }, id) => {
      const contents = BrowserWindow.fromId(id).webContents
      for (const type of ['keyDown', 'keyUp'])
        contents.sendInputEvent({ type, keyCode: 'Escape' })
    }, detached)
    await expect.poll(shell).toContain('about:blank?return')
    await app.evaluate(({ BrowserWindow }, id) => {
      const win = BrowserWindow.fromId(id)
      for (const type of ['mouseDown', 'mouseUp'])
        win.webContents.sendInputEvent({ type, x: win.getContentBounds().width - 35, y: 22, button: 'left', clickCount: 1 })
    }, detached)
    await expect.poll(() => visibleOwners(app, id)).toEqual([mainId])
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
