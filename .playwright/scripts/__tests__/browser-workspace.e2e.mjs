import { readFile } from 'node:fs/promises'
import { certificateFixture, withBrowserAgent } from '../fixtures/browser-agent.mjs'
import { popupDocument } from '../fixtures/context-content-windows.mjs'
import { expect, test } from '../fixtures/electron.mjs'
import { selectComposerPermission } from '../fixtures/model-controls.mjs'

async function verifyAgentCertificate({ page, call }, testInfo) {
  const site = await certificateFixture()
  try {
    const [opened] = await Promise.all([
      call('open', { kind: 'url', url: site.url, background: true }),
      (async () => {
        const card = page.locator('.desktop-approval-card').filter({ hasText: site.fingerprint })
        await expect(card).toContainText(new URL(site.url).origin)
        await expect(card).toContainText('ERR_CERT_AUTHORITY_INVALID')
        await expect(card.locator('.desktop-approval-card__scope-button')).toHaveCount(0)
        await card.screenshot({ path: testInfo.outputPath('browser-certificate-approval.png') })
        await card.getByRole('button', { name: '信任并继续' }).click()
      })(),
    ])
    expect(opened).toMatchObject({ title: 'Certificate fixture', url: site.url })
    const { tabId } = opened
    expect(await call('act', { tabId, action: { kind: 'reload' } })).toMatchObject({ actionKind: 'reload' })
    expect(await call('task_tabs', { action: 'close', tabId })).toMatchObject({ action: 'close' })
  }
  finally { site.close() }
}

async function verifyLoginAndDraft({ app, page, call, current }, testInfo) {
  const url = 'http://browser.example.test/login'
  const background = await call('open', { kind: 'url', url, background: true })
  const backgroundPassword = background.elements.find(element => element.name === 'Account entry')
  const hiddenSecret = 'fixture-only-background'
  const [backgroundFill] = await Promise.all([
    call('act', { tabId: background.tabId, action: { kind: 'fillPassword', ref: backgroundPassword.ref } }),
    (async () => {
      const card = page.locator('.desktop-approval-card').filter({ has: page.getByTestId('browser-password-request') })
      await expect(card).toContainText(new URL(url).origin)
      await expect(card.getByTestId('browser-password-input')).toHaveAttribute('type', 'password')
      await card.screenshot({ path: testInfo.outputPath('browser-background-password.png') })
      await card.getByTestId('browser-password-input').fill(hiddenSecret)
      await card.getByTestId('browser-password-submit').click()
      await expect(card).toBeHidden()
    })(),
  ])
  expect(backgroundFill.actionKind).toBe('fillPassword')
  expect(JSON.stringify(await current())).not.toContain(hiddenSecret)
  expect((await call('task_tabs', { action: 'list' })).tabs).toContainEqual(expect.objectContaining({ tabId: background.tabId, visible: false }))
  expect((await call('task_tabs', { action: 'close', tabId: background.tabId })).action).toBe('close')
  const { tabId } = await call('open', { kind: 'url', url, background: false })
  const snapshot = () => call('snapshot', { tabId })
  const act = action => call('act', { tabId, action })
  const loginPage = expression => app.evaluate(({ webContents }, input) => webContents.getAllWebContents()
    .find(guest => guest.getURL() === input.url)
    .executeJavaScript(input.expression), { url, expression })
  const passwordRequest = page.getByTestId('browser-password-request')
  const passwordField = page.getByTestId('browser-password-input')
  const request = async (respond) => {
    const password = (await snapshot()).elements.find(element => element.name === 'Account entry')
    expect(password).toMatchObject({ actions: ['fillPassword'], inputMode: 'password', valueState: 'empty' })
    const [result] = await Promise.all([
      act({ kind: 'fillPassword', ref: password.ref }),
      (async () => {
        await expect(passwordRequest).toContainText(new URL(url).origin)
        await expect(passwordField).toHaveAttribute('type', 'password')
        await respond()
        await expect(passwordRequest).toBeHidden()
      })(),
    ])
    return result
  }
  const initial = await snapshot()
  const user = initial.elements.find(element => element.name === 'User')
  expect((await act({ kind: 'fill', ref: user.ref, text: 'demo' })).actionKind).toBe('fill')
  expect((await act({ kind: 'press', key: 'End' })).actionKind).toBe('press')
  await page.getByTestId('browser-collapse-control').click()
  const entry = page.getByTestId('browser-expand-control')
  await expect(entry).toBeVisible()
  expect(await request(async () => {
    await expect(entry).toBeHidden()
    await expect(page.getByTestId('browser-collapse-control')).toBeHidden()
    await expect(page.getByTestId('browser-pick-element')).toBeDisabled()
    await page.getByTestId('browser-agent-control').screenshot({ path: testInfo.outputPath('browser-password-request.png') })
    await page.getByTestId('browser-password-cancel').click()
  })).toMatchObject({ code: 'BROWSER_PASSWORD_CANCELLED', recovery: null })
  await expect(entry).toBeVisible()
  await entry.click()
  expect(await loginPage('document.querySelector("#login").value.length')).toBe(0)
  const secret = 'fixture-only-secret'
  expect(await request(async () => {
    await passwordField.fill(secret)
    await loginPage('history.pushState(null, "", "?next")')
  })).toMatchObject({ code: 'BROWSER_TARGET_STALE', recovery: 'read_again' })
  await app.evaluate(({ webContents }, url) => webContents.getAllWebContents().find(guest => guest.getURL() === `${url}?next`).executeJavaScript('history.replaceState(null, "", location.pathname)'), url)
  expect(await loginPage('document.querySelector("#login").value.length')).toBe(0)
  expect(await request(async () => {
    await passwordField.fill(secret)
    await loginPage('document.querySelector("#login").type = "text"')
    await page.getByTestId('browser-password-submit').click()
  })).toMatchObject({ code: 'BROWSER_TARGET_STALE', recovery: 'read_again' })
  expect(await loginPage('document.querySelector("#login").value.length')).toBe(0)
  await loginPage('document.querySelector("#login").type = "password"')
  const filled = await request(async () => {
    await passwordField.fill('initial')
    const eye = passwordRequest.locator('.n-input__eye')
    await eye.click()
    await expect(passwordField).toHaveAttribute('type', 'text')
    await expect(passwordField).toHaveValue('initial')
    await passwordField.fill(secret)
    await eye.click()
    await expect(passwordField).toHaveAttribute('type', 'password')
    await passwordField.press('Enter')
  })
  expect(filled.actionKind, JSON.stringify(filled).slice(0, 160)).toBe('fillPassword')
  expect(filled.observation.elements).toContainEqual(expect.objectContaining({ name: 'Account entry', valueState: 'redacted', actions: [] }))
  expect(JSON.stringify(await current())).not.toContain(secret)
  await loginPage('console.warn(document.querySelector("#login").value)')
  const records = await call('read', { mode: 'console', tabId })
  expect(records.items).toBeDefined()
  expect(JSON.stringify(records)).not.toContain(secret)
  await loginPage('document.querySelector("#login").type = "text"')
  const revealed = await snapshot()
  expect(JSON.stringify(revealed)).not.toContain(secret)
  expect(revealed.elements).toContainEqual(expect.objectContaining({ name: 'Account entry', valueState: 'redacted', actions: [] }))
  expect(await call('snapshot', { tabId, mode: 'screenshot' })).toBe('sensitive-input')
  const login = (await snapshot()).elements.find(element => element.name === 'Sign in')
  expect((await act({ kind: 'click', ref: login.ref })).actionKind).toBe('click')
  await app.evaluate(({ webContents }, url) => webContents.getAllWebContents().find(guest => guest.getURL() === url).sendInputEvent({ type: 'mouseWheel', x: 120, y: 130, deltaX: 0, deltaY: -100, canScroll: true }), url)
  await expect.poll(() => loginPage('scrollY')).toBeGreaterThan(0)
  expect((await call('task_tabs', { action: 'list' })).tabs).toContainEqual(expect.objectContaining({ tabId, canControl: true, workState: 'working' }))
  const add = (await snapshot()).elements.find(element => element.role === 'button' && element.name === '添加')
  const opened = await act({ kind: 'click', ref: add.ref })
  expect(opened.outcome).toEqual({ kind: 'blocked', reason: 'popup-blocked', requiresUser: false })
  const server = opened.observation.elements.find(element => element.name === 'Server')
  const draft = await act({ kind: 'fill', ref: server.ref, text: 'test-node' })
  expect(draft.observation.elements).toContainEqual(expect.objectContaining({ name: 'Server', value: 'test-node' }))
  expect(await loginPage('window.deployed')).toBe(false)
  expect(JSON.stringify(await current())).not.toContain(secret)
  expect((await call('task_tabs', { action: 'close', tabId })).action).toBe('close')
}

test('browser confirms a certificate per tab, including pooled connections, and supports revocation', async ({ buddy }, testInfo) => {
  const instance = await buddy.createInstance('browser-certificate')
  const { page } = await instance.launch({ storageAuthority: 'sqlite' })
  const site = await certificateFixture()
  const address = page.getByTestId('browser-address').filter({ visible: true })
  const trust = page.getByTestId('browser-certificate-trust')
  const security = page.getByTestId('browser-security').filter({ visible: true })
  async function visit() {
    await page.keyboard.press('Control+Shift+P')
    const command = page.getByPlaceholder('输入命令名称')
    await command.fill('浏览器')
    await command.press('Enter')
    await address.fill(site.url)
    await address.press('Enter')
    await expect(trust).toBeVisible()
    await expect(page.getByTestId('browser-load-error')).toContainText(site.fingerprint)
  }
  try {
    await expect(page.locator('.desktop-chat-composer__prosemirror:visible')).toBeVisible()
    await visit()
    await page.getByTestId('browser-load-error').screenshot({ path: testInfo.outputPath('browser-certificate-warning.png') })
    await trust.click()
    await expect(security).toHaveAttribute('aria-description', /临时信任/)
    expect(site.requests).toBe(1)
    await visit()
    expect(site.requests).toBe(1)
    await trust.click()
    await expect(security).toHaveAttribute('aria-description', /临时信任/)
    expect(site.requests).toBe(2)
    await site.rotate()
    await page.getByTestId('browser-reload-stop').filter({ visible: true }).click()
    await expect(trust).toBeVisible()
    await expect(page.getByTestId('browser-load-error')).toContainText(site.fingerprint)
    expect(site.requests).toBe(2)
    await trust.click()
    await expect(security).toHaveAttribute('aria-description', /临时信任/)
    expect(site.requests).toBe(3)
    await security.click()
    const info = await popupDocument(page, '[data-testid="browser-site-info"]')
    await info.getByTestId('browser-certificate-revoke').click()
    await expect(security).toHaveAttribute('aria-description', /信任已失效/)
    await page.keyboard.press('Escape')
    await page.getByTestId('browser-reload-stop').filter({ visible: true }).click()
    await expect(trust).toBeVisible()
    await page.getByTestId('browser-certificate-reject').click()
    expect(site.requests).toBe(3)
    await expect(trust).toBeHidden()
    await expect(page.getByTestId('browser-load-error')).toContainText('ERR_CERT_AUTHORITY_INVALID')
  }
  finally { site.close() }
})

test('desktop can privately answer a background request on the same SQLite approval path as paired devices', async ({ buddy }) => {
  const instance = await buddy.createInstance('browser-sqlite-approval')
  await withBrowserAgent(instance, { launch: { storageAuthority: 'sqlite' } }, async ({ page, call, current, send, finish }) => {
    const site = await certificateFixture()
    try {
      await send('在后台打开测试网站，等我确认网站证书并填写密码。')
      const certificate = page.locator('.desktop-approval-card').filter({ hasText: site.fingerprint })
      const open = () => call('open', { kind: 'url', url: site.url, background: true })
      const [opened] = await Promise.all([open(), certificate.getByRole('button', { name: '信任并继续' }).click()])
      const { ref } = opened.elements.find(element => element.name === 'Login password')
      const secret = 'desktop-synthetic-only'
      const [filled] = await Promise.all([
        call('act', { tabId: opened.tabId, action: { kind: 'fillPassword', ref } }),
        (async () => {
          const password = page.getByTestId('browser-password-request')
          await expect(password).toContainText('临时信任的证书')
          await password.getByTestId('browser-password-input').fill(secret)
          await password.getByTestId('browser-password-submit').click()
        })(),
      ])
      expect(filled.actionKind).toBe('fillPassword')
      expect(JSON.stringify(await current()).includes(secret)).toBe(false)
      const [denied] = await Promise.all([open(), certificate.getByRole('button', { name: '拒绝' }).click()])
      expect(denied.code).toBe('BROWSER_CERTIFICATE_ERROR')
      expect(site.requests).toBe(1)
      await finish(1)
    }
    finally { site.close() }
  })
})

test('temporary pages stay out of the panel; drafts, explicit handoffs and retry keep their own identities', async ({ buddy }) => {
  const hits = []
  const get = (request, response) => {
    const { pathname } = new URL(request.url, 'http://browser.example.test')
    hits.push(pathname)
    response.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>Page ${pathname}</title><input aria-label="Draft">`)
  }
  const instance = await buddy.createInstance('browser-temporary-pages')
  await withBrowserAgent(instance, { get }, async ({ app, page, send, call, finish, diagnostics }) => {
    const open = path => call('open', { kind: 'url', url: `http://browser.example.test/${path}` })
    const guests = () => page.evaluate(async () => (await window.lexoraDesktop.browser.listGuests()).map(guest => guest.sessionId))
    const destroy = url => app.evaluate(({ webContents }, url) => webContents.getAllWebContents().find(w => w.getURL() === url).close(), url)
    const tabs = page.locator('[data-resource-tab]')
    const address = page.getByTestId('browser-address').filter({ visible: true })
    await send('Inspect a page, keep a draft and show the requested result.')
    const discarded = await open('discarded')
    expect(discarded.tabId).toMatch(/^t[0-9a-f]{12}$/)
    await expect(address).toHaveCount(0)
    const shown = await open('shown')
    expect(await call('task_tabs', { action: 'show', tabId: shown.tabId })).toMatchObject({ action: 'show' })
    await expect(address).toHaveValue(shown.url)
    await expect(tabs).toHaveCount(1)
    const research = await open('research')
    const draft = await open('draft')
    const ref = draft.elements.find(element => element.role === 'textbox').ref
    expect(await call('act', { tabId: draft.tabId, action: { kind: 'fill', ref, text: 'unsubmitted' } })).toMatchObject({ actionKind: 'fill' })
    await expect(tabs).toHaveCount(1)
    await expect(address).toHaveValue(shown.url)
    await destroy(discarded.url)
    await expect.poll(guests).not.toContain(discarded.sessionId)
    expect((await call('task_tabs', { action: 'list' })).tabs.map(t => t.tabId)).not.toContain(discarded.tabId)
    await finish(1)
    await expect.poll(guests).not.toContain(research.sessionId)
    await expect(tabs).toHaveCount(1)
    await send('Resume my pending draft without reloading it.')
    expect((await call('task_tabs', { action: 'list' })).tabs.map(t => t.tabId)).toEqual([shown.tabId, draft.tabId])
    expect(await call('snapshot', { tabId: draft.tabId })).toMatchObject({ pageId: draft.pageId })
    expect(await app.evaluate(({ webContents }, url) => webContents.getAllWebContents().find(w => w.getURL() === url).executeJavaScript('document.querySelector("input").value'), draft.url)).toBe('unsubmitted')
    expect(hits.filter(path => path === '/shown')).toHaveLength(1)
    await destroy(shown.url)
    await expect(page.getByTestId('browser-load-error')).toBeVisible()
    await expect(address).toHaveValue(shown.url)
    expect((await call('task_tabs', { action: 'list' })).tabs.find(t => t.tabId === shown.tabId)).toMatchObject({ canControl: false })
    await page.getByTestId('browser-reload-stop').filter({ visible: true }).click()
    await expect.poll(() => hits.filter(path => path === '/shown').length).toBe(2)
    await expect(page.getByTestId('browser-load-error')).toBeHidden()
    await expect(address).toHaveValue(shown.url)
    await finish(2)
    await send('Inspect another page in the background.')
    const cancelled = await open('cancelled')
    expect(await guests()).toContain(cancelled.sessionId)
    await page.getByRole('button', { name: '停止运行', exact: true }).click()
    await expect.poll(guests).toEqual([shown.sessionId, draft.sessionId])
    await expect(tabs).toHaveCount(1)
    await expect(address).toHaveValue(shown.url)
    expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
  })
})

test('browser follows explicit tabs across turns, fits the viewport below page controls and respects handoff', async ({ buddy }, testInfo) => {
  const hits = []
  function get(request, response) {
    const pathname = new URL(request.url, 'http://browser.example.test').pathname
    hits.push(pathname)
    if (pathname === '/login') {
      response.writeHead(200, { 'content-type': 'text/html; charset=UTF-8' }).end(`<!doctype html><title>Login</title>
        <style>body{padding:130px 10px;min-height:2000px}input,button{display:block;font:18px sans-serif;margin:8px}</style>
        <section id="credentials"><input aria-label="User"><input id="login" aria-label="Account entry" type="password">
        <button onclick="if (document.querySelector('#login').value && window.filled) { this.parentElement.remove(); document.querySelector('#add').hidden = false }">Sign in</button></section>
        <div id="add" hidden><input type="password" autocomplete="new-password" aria-label="Other password">
        <button onclick="document.querySelector('#draft').hidden = false; window.open('about:blank')">添加</button></div>
        <div id="draft" hidden><input aria-label="Server"><button onclick="window.deployed = true">部署</button></div>
        <script>window.deployed = false; document.querySelector('#login').oninput = () => { window.filled = true }</script>`)
      return
    }
    if (pathname === '/report') {
      response.writeHead(200, { 'content-disposition': 'attachment; filename="report.txt"' }).end('report')
      return
    }
    if (pathname === '/diagnostic') {
      response.writeHead(418, { 'x-private': 'hidden-header' }).end('hidden-body')
      return
    }
    response.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>Draft ${pathname}</title><link rel="icon" href="data:,">
      <script>console.warn("Fixture loaded", location.pathname)</script>
      <style>body{margin:0;padding:100px 20px;min-height:2000px;background:#d1e9ff}input,button{font:20px sans-serif}a{display:block;width:140px;padding:4px}</style>
      <div id="feedback" data-token="hidden-attribute" style="position:absolute;left:16px;top:284px;width:168px;height:72px;background:#286484;--debug:hidden-css"></div>
      <input aria-label="Draft"><button onclick="this.textContent='Done'">Confirm</button><label ondblclick="this.textContent+='!'">Rename draft</label>
      <a href="/child" target="_blank">Open child</a><a href="/report">Download report</a>`)
  }
  const instance = await buddy.createInstance('browser-workspace')
  await withBrowserAgent(instance, { get }, async ({ app, page, diagnostics: desktopDiagnostics, send, current, call, finish }) => {
    const url = 'http://browser.example.test/first'
    const guest = (expression, targetUrl = url) => app.evaluate(({ webContents }, { url, expression }) => webContents.getAllWebContents().find(page => page.getURL() === url).executeJavaScript(expression), { url: targetUrl, expression })
    const viewport = targetUrl => guest('[innerWidth,innerHeight]', targetUrl)
    const bar = page.getByTestId('browser-agent-control')
    await send('Open the first browser tab in the context panel and enter a draft.')
    const first = await call('open', { kind: 'url', url, background: false })
    expect(first.tabId, JSON.stringify(first).slice(0, 180)).toMatch(/^t[0-9a-f]{12}$/)
    await expect(bar).toBeVisible()
    const surface = page.getByTestId('browser-guest-surface').last()
    const controls = await bar.boundingBox()
    const expanded = await surface.boundingBox()
    expect(controls.height).toBe(32)
    expect(expanded.y).toBe(controls.y + controls.height)
    await expect.poll(async () => (await viewport())[1]).toBe(Math.round(expanded.height))
    const original = await viewport()
    const full = [original[0], original[1] + controls.height]
    await expect(bar).toContainText('Lexora 正在操作')
    await expect(page.getByTestId('browser-pick-element')).toBeDisabled()
    await bar.screenshot({ path: testInfo.outputPath('browser-working.png') })
    await page.getByTestId('browser-collapse-control').press('Enter')
    const entry = page.getByTestId('browser-expand-control')
    await expect(entry).toBeFocused()
    await expect(entry).toHaveText('Lexora')
    await expect(bar).toBeHidden()
    expect((await surface.boundingBox()).y).toBe(controls.y)
    await expect.poll(viewport).toEqual(full)
    await page.locator('.desktop-browser-toolbar').filter({ visible: true }).screenshot({ path: testInfo.outputPath('browser-collapsed.png') })
    await entry.press('Enter')
    await expect(page.getByTestId('browser-take-control')).toBeFocused()
    await expect.poll(viewport).toEqual(original)
    expect(hits.filter(hit => hit === '/first')).toHaveLength(1)
    const diagnostics = mode => call('read', { tabId: first.tabId, mode })
    const logs = await diagnostics('console')
    expect(logs.items).toContainEqual(expect.objectContaining({ kind: 'console', level: 'warning', message: 'Fixture loaded /first' }))
    const target = { sessionId: first.sessionId, pageId: first.pageId }
    await page.evaluate(input => window.lexoraDesktop.browser.setDevToolsOpen(input, true), target)
    await expect.poll(() => app.evaluate(({ webContents }, url) => webContents.getAllWebContents().find(contents => contents.getURL() === url).isDevToolsOpened(), url)).toBe(true)
    await guest('fetch("/diagnostic?value=hidden-query", { headers: { "X-Secret": "hidden-request" } }).then(r => r.text())')
    const network = await diagnostics('network')
    expect(network.items).toContainEqual(expect.objectContaining({ kind: 'network', resourceType: 'mainFrame', url, status: 200 }))
    expect(network.items).toContainEqual(expect.objectContaining({ kind: 'network', method: 'GET', url: 'http://browser.example.test/diagnostic', status: 418, state: 'completed' }))
    expect(JSON.stringify(network)).not.toContain('hidden-')
    const memory = await diagnostics('memory')
    expect(memory.items[0]).toMatchObject({ kind: 'memory', documents: expect.any(Number), jsEventListeners: expect.any(Number) })
    expect(memory.items[0].jsHeapUsedBytes).toBeGreaterThan(0)
    expect(memory.items[0].jsHeapTotalBytes).toBeGreaterThanOrEqual(memory.items[0].jsHeapUsedBytes)
    expect(memory.items[0].nodes).toBeGreaterThan(0)
    const performance = await diagnostics('performance')
    expect(performance.items[0]).toMatchObject({ kind: 'performance', readyState: 'complete', ttfbMs: expect.any(Number), domInteractiveMs: expect.any(Number), loadMs: expect.any(Number) })
    expect(performance.items[0].domInteractiveMs).toBeLessThanOrEqual(performance.items[0].loadMs)
    const resources = await call('read', { tabId: first.tabId, mode: 'resources', filter: '/DIAGNOSTIC' })
    expect(resources.items).toMatchObject([{ kind: 'resources', initiatorType: 'fetch', url: 'http://browser.example.test/diagnostic', durationMs: expect.any(Number), decodedBytes: 11 }])
    expect((await call('read', { tabId: first.tabId, mode: 'resources', filter: 'hidden-query' })).items).toEqual([])
    const layout = await call('read', { tabId: first.tabId, mode: 'dom', selector: '#feedback' })
    expect(layout.items).toMatchObject([{ tag: 'div', kind: 'dom', depth: 0, rect: { x: 16, y: 284, width: 168, height: 72 } }])
    const css = await call('read', { tabId: first.tabId, mode: 'css', selector: '#feedback' })
    expect(css.items).toMatchObject([{ tag: 'div', kind: 'css', computed: { backgroundColor: 'rgb(40, 100, 132)', position: 'absolute', width: '168px' } }])
    expect(JSON.stringify({ resources, performance, layout, css })).not.toContain('hidden-')
    const domPage = await call('read', { tabId: first.tabId, mode: 'dom', maxItems: 1 })
    expect(domPage.items[0]).toMatchObject({ tag: 'body', depth: 0 })
    expect((await call('read', { tabId: first.tabId, cursor: domPage.cursor })).items).toContainEqual(expect.objectContaining({ tag: 'input', depth: 1 }))
    await page.evaluate(input => window.lexoraDesktop.browser.setDevToolsOpen(input, false), target)
    await guest('document.activeElement.blur()')
    expect(await viewport()).toEqual(original)
    const capture = clip => app.evaluate(async ({ webContents }, { url, clip }) => {
      const target = webContents.getAllWebContents().find(page => page.getURL() === url)
      return (await target.capturePage(clip)).toPNG().toString('base64')
    }, { url, clip })
    const initialScale = await guest('devicePixelRatio')
    const zoom = async (factor) => {
      await page.evaluate(async (factor) => {
        const [guest] = await window.lexoraDesktop.browser.listGuests()
        await window.lexoraDesktop.browser.setZoomFactor(guest.sessionId, factor)
      }, factor)
      await expect.poll(() => guest('devicePixelRatio')).toBeCloseTo(initialScale * factor)
      await expect(page.getByTestId('browser-take-control')).toBeVisible()
      await expect(page.getByTestId('browser-return-control')).toBeHidden()
    }
    await zoom(1.25)
    expect((await call('snapshot', {})).pageId).toBe(first.pageId)
    const base = await capture()
    const region = await capture({ x: 20, y: 355, width: 210, height: 90 })
    const atCursor = () => capture({ x: 100, y: 394, width: 26, height: 30 })
    const background = await atCursor()
    const nodes = await guest('document.documentElement.outerHTML')
    await call('act', { action: { kind: 'clickAt', x: 80, y: 315 } })
    await expect.poll(async () => (await atCursor()) !== background).toBe(true)
    expect(await guest('document.documentElement.outerHTML')).toBe(nodes)
    await page.getByTestId('browser-more').click()
    const popup = await popupDocument(page)
    expect(popup).not.toBe(page)
    const menu = popup.locator('.n-dropdown-menu')
    for (const selector of [undefined, '#feedback', undefined]) {
      const png = await call('snapshot', { mode: 'screenshot', selector })
      expect(png === (selector ? region : base)).toBe(true)
      await expect(menu).toBeVisible()
    }
    const file = test.info().outputPath('cursor.png')
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath })
    }, file)
    await call('act', { action: { kind: 'clickAt', x: 80, y: 315 } })
    await expect.poll(async () => (await atCursor()) !== background).toBe(true)
    await popup.getByText('截图', { exact: true }).hover()
    await popup.getByText('保存为文件…', { exact: true }).click()
    await expect(popup.locator('.n-dropdown-menu:visible')).toHaveCount(0)
    await expect.poll(() => readFile(file).then(bytes => bytes.toString('base64') === base, () => false)).toBe(true)
    await page.getByTestId('browser-take-control').click()
    await expect(page.getByTestId('browser-return-control')).toBeVisible()
    await expect.poll(async () => (await capture()) === base).toBe(true)
    await page.evaluate(async () => {
      const [guest] = await window.lexoraDesktop.browser.listGuests()
      window.picking = window.lexoraDesktop.browser.pickElement(guest.sessionId, crypto.randomUUID())
    })
    await app.evaluate(({ webContents }, url) => {
      const target = webContents.getAllWebContents().find(page => page.getURL() === url)
      for (const type of ['mouseMove', 'mouseDown', 'mouseUp'])
        target.sendInputEvent({ type, x: 100, y: 394, button: 'left', clickCount: 1 })
    }, url)
    const selected = await page.evaluate(() => window.picking)
    expect(selected).toMatchObject({ status: 'selected', element: { attributes: { id: 'feedback' } } })
    const { source, text: quote, element } = selected
    expect(await page.evaluate(input => window.lexoraDesktop.browser.locateElement(input), { source, text: quote, element })).toBe(true)
    await page.getByTestId('browser-return-control').click()
    await page.getByTestId('browser-more').click()
    await expect(menu).toBeVisible()
    for (const selector of ['#feedback', undefined]) {
      expect((await capture()) === base).toBe(false)
      const png = await call('snapshot', { mode: 'screenshot', selector })
      expect(png === (selector ? region : base)).toBe(true)
    }
    await popup.getByText('截图', { exact: true }).hover()
    await popup.getByText('复制到剪贴板', { exact: true }).click()
    await expect(popup.locator('.n-dropdown-menu:visible')).toHaveCount(0)
    await expect.poll(() => app.evaluate(async ({ clipboard }) => {
      const item = (await clipboard.read()).find(entry => entry.types.includes('image/png'))
      return item && (await item.getType('image/png')).size > 0
    })).toBe(true)
    await zoom(1)
    const input = (await call('snapshot', {})).elements.find(element => element.role === 'textbox')
    const filled = await call('act', { action: { kind: 'fill', ref: input.ref, text: 'pending draft' } })
    expect(filled.tabId, JSON.stringify(filled).slice(0, 180)).toBe(first.tabId)
    await expect(bar).toBeVisible()
    expect(await guest('document.elementFromPoint(120,110).tagName')).toBe('INPUT')
    expect(await guest('document.documentElement.outerHTML')).toBe(nodes)
    const text = (await call('snapshot', {})).elements.find(element => element.name === 'Rename draft' && element.role === 'text')
    expect(text).toBeDefined()
    const edited = await call('act', { action: { kind: 'dblclick', ref: text.ref } })
    expect(edited.tabId, JSON.stringify(edited).slice(0, 250)).toBe(first.tabId)
    expect(await guest('document.querySelector("label").textContent')).toBe('Rename draft!')
    const point = await guest('(() => { const r = document.querySelector("label").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()')
    await call('act', { action: { kind: 'clickAt', clickCount: 2, ...point } })
    expect(await guest('document.querySelector("label").textContent')).toBe('Rename draft!!')
    const clickLink = async (name) => {
      const snapshot = await call('snapshot', { tabId: first.tabId })
      const link = snapshot.elements.find(element => element.role === 'link' && element.name === name)
      return call('act', { tabId: first.tabId, action: { kind: 'click', ref: link.ref } })
    }
    const opened = await clickLink('Open child')
    expect(opened).toMatchObject({ tabId: first.tabId, outcome: { kind: 'opened-tab', tabId: expect.stringMatching(/^t[0-9a-f]{12}$/) } })
    const child = opened.outcome.tabId
    await expect.poll(() => hits.includes('/child')).toBe(true)
    expect((await call('snapshot', { tabId: child })).url).toBe('http://browser.example.test/child')
    expect((await call('task_tabs', { action: 'list' })).tabs).toContainEqual(expect.objectContaining({ tabId: child, visible: false, canControl: true }))
    expect((await call('task_tabs', { action: 'close', tabId: child })).action).toBe('close')
    expect(await clickLink('Download report')).toMatchObject({ tabId: first.tabId, outcome: { kind: 'blocked', reason: 'download-blocked', requiresUser: true } })
    expect(await page.evaluate(id => window.lexoraDesktop.browser.listDownloads(id), first.sessionId)).toEqual([])
    expect(await guest('document.querySelector("input").value')).toBe('pending draft')
    await verifyLoginAndDraft({ app, page, call, current }, testInfo)
    await verifyAgentCertificate({ page, call }, testInfo)
    expect((await call('task_tabs', { action: 'show', tabId: first.tabId })).tabId).toBe(first.tabId)
    await finish(1)
    await expect(bar).toBeHidden()
    await expect.poll(viewport).toEqual(full)
    await send('Continue on the same browser page. Open a second page in the background, then close it.')
    const list = await call('task_tabs', { action: 'list' })
    expect(list.tabs.map(tab => tab.tabId)).toEqual([first.tabId])
    expect(list.tabs[0].canControl).toBe(true)
    await page.keyboard.press('Control+Shift+P')
    const command = page.getByPlaceholder('输入命令名称')
    await command.fill('浏览器')
    await command.press('Enter')
    const address = page.getByTestId('browser-address').filter({ visible: true })
    await address.fill('http://browser.example.test/personal')
    await address.press('Enter')
    await expect.poll(() => hits.includes('/personal')).toBe(true)
    const mixed = await call('task_tabs', { action: 'list' })
    expect(mixed.tabs).toHaveLength(2)
    const manual = mixed.tabs.find(tab => !tab.canControl)
    expect(manual).toEqual({ tabId: expect.stringMatching(/^t[0-9a-f]{12}$/), canControl: false, canClaim: true, original: true, visible: true, workState: 'idle', status: 'ready', title: 'Draft /personal', url: 'http://browser.example.test/personal' })
    for (const action of ['show', 'close'])
      expect(await call('task_tabs', { action, tabId: manual.tabId })).toMatchObject({ code: 'BROWSER_CONTROL_REQUIRED', recovery: 'list_tabs' })
    expect(await call('read', { tabId: manual.tabId })).toMatchObject({ code: 'BROWSER_CONTROL_REQUIRED', recovery: 'list_tabs' })
    for (const mode of ['console', 'dom', 'resources'])
      expect(await call('read', { tabId: manual.tabId, mode })).toMatchObject({ code: 'BROWSER_CONTROL_REQUIRED', recovery: 'list_tabs' })
    expect((await call('task_tabs', { action: 'list' })).tabs).toContainEqual(manual)
    const second = await call('open', { kind: 'url', url: 'http://browser.example.test/second' })
    expect(second.tabId).not.toBe(first.tabId)
    expect((await call('snapshot', {})).code).toBe('BROWSER_TAB_REQUIRED')
    expect((await call('read', { tabId: second.tabId, mode: 'console', filter: 'fixture loaded' })).items).toMatchObject([{ message: 'Fixture loaded /second' }])
    await page.getByTestId('context-panel-toggle').click()
    await expect(bar).toBeHidden()
    expect((await call('task_tabs', { action: 'show', tabId: first.tabId })).tabId).toBe(first.tabId)
    const resumed = await call('snapshot', { tabId: first.tabId })
    for (const mode of ['network', 'resources'])
      expect(await call('read', { tabId: first.tabId, mode, filter: '/diagnostic' })).toMatchObject({ items: [] })
    expect(resumed.pageId).toBe(first.pageId)
    expect(await guest('document.querySelector("input").value')).toBe('pending draft')
    expect(hits.filter(hit => hit === '/first')).toHaveLength(1)
    await page.getByTestId('browser-take-control').click()
    await expect(page.getByTestId('browser-return-control')).toBeVisible()
    await expect(page.getByTestId('browser-pick-element')).toBeEnabled()
    await expect(bar).toContainText('手动模式')
    await bar.screenshot({ path: testInfo.outputPath('browser-manual.png') })
    await page.getByTestId('browser-collapse-control').click()
    await expect(entry).toHaveText('手动模式')
    const paused = await call('task_tabs', { action: 'list' })
    expect(paused.tabs.find(tab => tab.tabId === first.tabId)).toEqual({ tabId: first.tabId, visible: true, workState: 'user_controlled', canControl: false, reason: 'user_controlled' })
    expect(await call('read', { tabId: first.tabId })).toMatchObject({ code: 'BROWSER_USER_CONTROLLED', recovery: 'wait_for_handback' })
    expect((await diagnostics('network')).code).toBe('BROWSER_USER_CONTROLLED')
    await entry.click()
    await page.getByTestId('browser-return-control').click()
    await expect(bar).toHaveText('已允许 Lexora 再次操作此页')
    await bar.screenshot({ path: testInfo.outputPath('browser-allowed.png') })
    await expect(bar).toBeHidden()
    await expect.poll(viewport).toEqual(full)
    expect((await call('snapshot', { tabId: first.tabId })).pageId).toBe(first.pageId)
    expect((await call('task_tabs', { action: 'close', tabId: second.tabId })).action).toBe('close')
    expect((await call('read', { tabId: second.tabId })).code).toBe('BROWSER_TAB_GONE')
    const claimed = await call('task_tabs', { action: 'claim', tabId: manual.tabId })
    expect(claimed).toMatchObject({ tabId: manual.tabId, original: true, browser: { source: 'builtin' }, observation: { title: manual.title, url: manual.url } })
    const { pageId, sessionId } = claimed.observation
    const controlled = { tabId: manual.tabId, canControl: true, userTab: true }
    expect((await call('task_tabs', { action: 'list' })).tabs).toContainEqual(expect.objectContaining({ ...controlled, visible: false }))
    expect(await call('read', { tabId: manual.tabId, mode: 'console', filter: 'fixture loaded' })).toMatchObject({ items: [] })
    expect((await call('task_tabs', { action: 'close', tabId: manual.tabId })).code).toBe('BROWSER_CAPABILITY_UNAVAILABLE')
    const personal = await call('snapshot', { tabId: manual.tabId })
    expect(personal).toMatchObject({ pageId, sessionId })
    expect(personal.elements).toContainEqual(expect.objectContaining({ name: 'Draft' }))
    expect((await call('task_tabs', { action: 'show', tabId: manual.tabId })).tabId).toBe(manual.tabId)
    await expect(address).toHaveValue(manual.url)
    await page.getByTestId('browser-take-control').click()
    expect((await call('read', { tabId: manual.tabId })).code).toBe('BROWSER_USER_CONTROLLED')
    await page.getByTestId('browser-return-control').click()
    await finish(2)
    await expect(bar).toBeHidden()
    await expect.poll(() => viewport(manual.url)).toEqual(full)

    let turn = 2
    for (const mode of ['人工审批', '智能审批', '本机只读']) {
      await selectComposerPermission(page, mode)
      await send('Use my existing draft tab.')
      expect((await call('task_tabs', { action: 'list' })).tabs).toContainEqual(manual)
      const approve = async () => {
        const card = page.locator('.desktop-approval-card:visible')
        const once = card.getByRole('button', { name: '允许一次', exact: true })
        if (mode !== '智能审批') {
          await expect(card).toContainText('接管用户打开的页签')
          await expect(card).toContainText('Draft /personal')
          if (mode === '本机只读') {
            await app.evaluate(({ webContents }, url) => webContents.getAllWebContents().find(page => page.getURL() === url).executeJavaScript('history.pushState(null, "", "?draft=other")'), manual.url)
            await expect(address).toHaveValue(`${manual.url}?draft=other`)
          }
          await once.click()
        }
        // A successful claim now includes the initial observation, with a separate website permission.
        if (mode !== '本机只读') {
          await expect(card).toContainText('访问网站')
          await expect(card).toContainText('browser.example.test · 80')
          await once.click()
        }
      }
      const [result] = await Promise.all([call('task_tabs', { action: 'claim', tabId: manual.tabId }), approve()])
      if (mode === '本机只读') {
        expect(result).toMatchObject({ code: 'BROWSER_TARGET_STALE', recovery: 'list_tabs' })
        await expect(bar).toBeHidden()
      }
      else {
        expect(result).toMatchObject({ tabId: manual.tabId, original: true, observation: { pageId, sessionId } })
        expect((await call('task_tabs', { action: 'list' })).tabs).toContainEqual(expect.objectContaining(controlled))
      }
      await finish(++turn)
    }
    expect(hits.filter(hit => hit === '/personal')).toHaveLength(1)
    expect(desktopDiagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
  })
})
