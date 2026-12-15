import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { popupDocument } from '../fixtures/context-content-windows.mjs'
import { expect, test, useSyntheticCredentialStorage } from '../fixtures/electron.mjs'
import { selectComposerPermission } from '../fixtures/model-controls.mjs'

test('browser follows explicit tabs across turns, preserves the viewport and respects handoff', async ({ buddy }) => {
  let count = 0
  const hits = []
  const calls = []
  const server = createServer(async (request, response) => {
    if (request.method === 'GET') {
      const pathname = new URL(request.url, 'http://browser.example.test').pathname
      hits.push(pathname)
      response.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>Draft ${pathname}</title><link rel="icon" href="data:,">
        <style>body{margin:0;padding:100px 20px;min-height:2000px;background:#d1e9ff}input,button{font:20px sans-serif}</style>
        <div id="feedback" style="position:absolute;left:16px;top:284px;width:168px;height:72px;background:#286484"></div>
        <input aria-label="Draft"><button onclick="this.textContent='Done'">Confirm</button><label ondblclick="this.textContent+='!'">Rename draft</label>`)
      return
    }
    const chunks = []
    for await (const chunk of request)
      chunks.push(chunk)
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const entry = { payload, next: Promise.withResolvers() }
    calls.push(entry)
    const { tool, args } = await entry.next.promise
    count++
    const common = { id: `browser-${count}`, model: 'browser-fixture', object: 'chat.completion.chunk', created: 1 }
    const delta = tool
      ? { role: 'assistant', tool_calls: [{ index: 0, id: `browser-call-${count}`, type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }] }
      : { role: 'assistant', content: 'Browser fixture completed.' }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`)
    response.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 32, completion_tokens: 8, total_tokens: 40 } })}\n\n`)
    response.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const instance = await buddy.createInstance('browser-workspace')
  try {
    const desktop = await instance.launch()
    await useSyntheticCredentialStorage(desktop)
    await desktop.page.evaluate(async (baseUrl) => {
      const providers = window.lexoraDesktop.localChat.providers
      await providers.upsertCustom({ id: 'browser-fixture', displayName: 'Browser fixture', api: 'openai-completions', baseUrl, enabled: true, models: [{ id: 'browser-fixture', name: 'Browser fixture', input: ['text', 'image'], reasoning: false, contextWindow: 128000, maxTokens: 1024 }] })
      const stop = providers.onAuthChallenge((challenge) => {
        if (challenge.providerId === 'browser-fixture' && challenge.type === 'secret')
          void providers.respondToAuth(challenge.challengeId, 'offline-fixture-key')
      })
      try {
        await providers.login('browser-fixture', 'api_key')
      }
      finally {
        stop()
      }
      await providers.setDefaultModel({ providerId: 'browser-fixture', modelId: 'browser-fixture', reasoning: null })
    }, `http://127.0.0.1:${server.address().port}/v1`)
    await desktop.page.evaluate(server => window.lexoraDesktop.settings.update({ proxy: { mode: 'custom', server }, runtime: { codemode: 'off' } }), `http://127.0.0.1:${server.address().port}`)
    await desktop.page.reload()
    const send = async (text) => {
      await desktop.page.locator('.desktop-chat-composer__prosemirror:visible').fill(text)
      await desktop.page.getByRole('button', { name: '发送消息', exact: true }).click()
    }
    const completed = () => {
      const db = new DatabaseSync(path.join(instance.home, 'buddy/buddy.sqlite3'), { readOnly: true })
      try {
        return db.prepare('SELECT COUNT(*) AS count FROM runs WHERE status=\'completed\'').get().count
      }
      finally {
        db.close()
      }
    }
    const { app, page } = desktop
    await page.getByTestId('composer-permission-mode').click()
    await page.getByRole('menuitemradio', { name: /完全访问/ }).click()
    await page.getByRole('checkbox').check()
    await page.getByRole('button', { name: '允许完全访问', exact: true }).click()
    async function current() {
      await expect.poll(() => calls.length).toBe(1)
      return calls[0].payload
    }
    async function call(name, args) {
      const tool = `lexora_browser_${name}`
      const available = payload => payload.tools.some(item => item.function?.name === tool)
      if (!available(await current())) {
        calls.shift().next.resolve({ tool: 'lexora_tool_search', args: { query: tool } })
        expect(available(await current())).toBe(true)
      }
      calls.shift().next.resolve({ tool, args })
      const payload = await current()
      if (name === 'snapshot' && args.mode === 'screenshot') {
        const content = payload.messages.at(-1).content
        expect(Array.isArray(content)).toBe(true)
        return content.find(item => item.type === 'image_url')?.image_url.url.split(',')[1]
      }
      const last = payload.messages.at(-1)
      const result = typeof last.content === 'string' ? last.content : last.content[0].text
      return JSON.parse(result.split('\n')[0])
    }
    async function finish(turn) {
      calls.shift().next.resolve({})
      await expect.poll(completed).toBe(turn)
    }
    const url = 'http://browser.example.test/first'
    const guest = expression => app.evaluate(({ webContents }, { url, expression }) => webContents.getAllWebContents().find(page => page.getURL() === url).executeJavaScript(expression), { url, expression })
    const viewport = () => guest('[innerWidth,innerHeight]')
    const bar = page.getByTestId('browser-agent-control')
    await send('Open the first browser tab in the context panel and enter a draft.')
    const first = await call('open', { kind: 'url', url, background: false })
    expect(first.tabId, JSON.stringify(first).slice(0, 180)).toMatch(/^t[0-9a-f]{12}$/)
    await expect(bar).toBeVisible()
    const surface = page.getByTestId('browser-guest-surface').last()
    expect((await surface.boundingBox()).y).toBe((await bar.boundingBox()).y)
    const original = await viewport()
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
      await page.getByTestId('browser-return-control').click()
      await expect.poll(() => guest('devicePixelRatio')).toBeCloseTo(initialScale * factor)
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
    await popup.getByText('截图', { exact: true }).click()
    await expect(menu).toBeHidden()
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
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden()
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
    await finish(1)
    await expect(bar).toBeHidden()
    expect(await viewport()).toEqual(original)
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
    expect(manual).toEqual({ tabId: expect.stringMatching(/^t[0-9a-f]{12}$/), canControl: false, canClaim: true, reason: 'user_tab', visible: true, workState: 'idle', status: 'ready', title: 'Draft /personal', url: 'http://browser.example.test/personal' })
    for (const action of ['show', 'close'])
      expect(await call('task_tabs', { action, tabId: manual.tabId })).toMatchObject({ code: 'BROWSER_CONTROL_REQUIRED', recovery: 'list_tabs' })
    expect(await call('read', { tabId: manual.tabId })).toMatchObject({ code: 'BROWSER_CONTROL_REQUIRED', recovery: 'list_tabs' })
    expect((await call('task_tabs', { action: 'list' })).tabs).toContainEqual(manual)
    const second = await call('open', { kind: 'url', url: 'http://browser.example.test/second' })
    expect(second.tabId).not.toBe(first.tabId)
    expect((await call('snapshot', {})).code).toBe('BROWSER_TAB_REQUIRED')
    await page.getByTestId('context-panel-toggle').click()
    await expect(bar).toBeHidden()
    expect((await call('task_tabs', { action: 'show', tabId: first.tabId })).tabId).toBe(first.tabId)
    const resumed = await call('snapshot', { tabId: first.tabId })
    expect(resumed.pageId).toBe(first.pageId)
    expect(await guest('document.querySelector("input").value')).toBe('pending draft')
    expect(hits.filter(hit => hit === '/first')).toHaveLength(1)
    await page.getByTestId('browser-take-control').click()
    await expect(page.getByTestId('browser-return-control')).toBeVisible()
    const paused = await call('task_tabs', { action: 'list' })
    expect(paused.tabs.find(tab => tab.tabId === first.tabId)).toEqual({ tabId: first.tabId, visible: true, workState: 'user_controlled', canControl: false, reason: 'user_controlled' })
    expect((await call('read', { tabId: first.tabId })).code).toBe('BROWSER_HUMAN_INPUT_REQUIRED')
    await page.getByTestId('browser-return-control').click()
    expect((await call('snapshot', { tabId: first.tabId })).pageId).toBe(first.pageId)
    expect((await call('task_tabs', { action: 'close', tabId: second.tabId })).action).toBe('close')
    expect((await call('read', { tabId: second.tabId })).code).toBe('BROWSER_TAB_GONE')
    const claimed = await call('task_tabs', { action: 'claim', tabId: manual.tabId })
    expect(claimed).toMatchObject({ tabId: manual.tabId, canControl: true, userTab: true, visible: false })
    expect((await call('task_tabs', { action: 'close', tabId: manual.tabId })).code).toBe('BROWSER_CONTROL_REQUIRED')
    expect((await call('snapshot', { tabId: manual.tabId })).elements).toContainEqual(expect.objectContaining({ name: 'Draft' }))
    expect((await call('task_tabs', { action: 'show', tabId: manual.tabId })).tabId).toBe(manual.tabId)
    await expect(address).toHaveValue(manual.url)
    await page.getByTestId('browser-take-control').click()
    expect((await call('read', { tabId: manual.tabId })).code).toBe('BROWSER_HUMAN_INPUT_REQUIRED')
    await page.getByTestId('browser-return-control').click()
    await finish(2)
    await expect(bar).toBeHidden()
    expect(await viewport()).toEqual(original)

    let turn = 2
    for (const mode of ['人工审批', '智能审批', '本机只读']) {
      await selectComposerPermission(page, mode)
      await send('Use my existing draft tab.')
      expect((await call('task_tabs', { action: 'list' })).tabs).toContainEqual(manual)
      const approve = async () => {
        if (mode === '智能审批')
          return
        const card = page.locator('.desktop-approval-card:visible')
        await expect(card).toContainText('接管用户打开的页签')
        await expect(card).toContainText('Draft /personal')
        if (mode === '本机只读') {
          await app.evaluate(({ webContents }, url) => webContents.getAllWebContents().find(page => page.getURL() === url).executeJavaScript('history.pushState(null, "", "?draft=other")'), manual.url)
          await expect(address).toHaveValue(`${manual.url}?draft=other`)
        }
        await card.getByRole('button', { name: '允许一次', exact: true }).click()
      }
      const [result] = await Promise.all([call('task_tabs', { action: 'claim', tabId: manual.tabId }), approve()])
      if (mode === '本机只读') {
        expect(result).toMatchObject({ code: 'BROWSER_TARGET_STALE', recovery: 'list_tabs' })
        await expect(bar).toBeHidden()
      }
      else {
        expect(result).toMatchObject({ tabId: manual.tabId, canControl: true })
      }
      await finish(++turn)
    }
    expect(hits.filter(hit => hit === '/personal')).toHaveLength(1)
    expect(desktop.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
  }
  finally {
    for (const entry of calls)
      entry.next.resolve({})
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})
