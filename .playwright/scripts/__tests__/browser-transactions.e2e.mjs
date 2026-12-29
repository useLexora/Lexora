import { Buffer } from 'node:buffer'
import { readFile } from 'node:fs/promises'
import { withBrowserAgent } from '../fixtures/browser-agent.mjs'
import { expect, test } from '../fixtures/electron.mjs'

const origin = 'http://browser.example.test'
function control(snapshot, name) {
  const item = snapshot.elements?.find(element => element.name === name)
  expect(item, JSON.stringify(snapshot).slice(0, 900)).toBeDefined()
  return item
}

async function privately({ page, call, current }, tabId, action, password, username) {
  const request = page.getByTestId('browser-password-request')
  const [result] = await Promise.all([
    call('act', { tabId, action }),
    (async () => {
      await expect(request).toContainText(origin)
      await expect(request.getByTestId('browser-password-reuse')).toBeHidden()
      const button = request.getByTestId('browser-password-submit')
      if (action.submitRef) {
        await expect(button).toHaveText('填入并提交')
        const mode = action.usernameRef ? 'login' : 'verification'
        await request.screenshot({ path: test.info().outputPath(`private-${mode}.png`) })
      }
      if (username)
        await request.getByTestId('browser-password-username').fill(username)
      const input = request.getByTestId('browser-password-input')
      await expect(input).toHaveAttribute('type', 'password')
      await input.fill(password)
      if (action.submitRef) {
        await input.press('Enter')
        await expect(button).toBeFocused()
        await expect(request).toBeVisible()
      }
      await button.click()
      await expect(request).toBeHidden()
    })(),
  ])
  const transcript = JSON.stringify(await current())
  for (const secret of [username, password].filter(Boolean))
    expect(transcript.includes(secret)).toBe(false)
  return result
}

test('background private login verifies delayed input, requests OTP separately and does not report site success from submit alone', async ({ buddy }) => {
  const instance = await buddy.createInstance('browser-private-auth')
  const get = (_, response) => response.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>Sign in</title>
    <form id="login" method="post"><input aria-label="Account" autocomplete="username"><input aria-label="Password" type="password" autocomplete="current-password">
    <button disabled>Sign in</button></form>
    <form hidden id="verify" method="post"><input aria-label="Code" autocomplete="one-time-code" maxlength="6"><button>Verify</button></form>
    <output></output>
    <script>
      const form = document.querySelector('#login'), otp = document.querySelector('#verify')
      let pasted = false
      document.addEventListener('paste', () => pasted = true)
      form.elements[1].onkeyup = () => { form.elements[2].disabled = !(form.elements[0].value && form.elements[1].value) }
      form.onsubmit = event => {
        event.preventDefault()
        if (pasted || !form.elements[1].value) return
        console.warn(form.elements[0].value, form.elements[1].value)
        form.hidden = true
        otp.hidden = false
      }
      otp.onsubmit = event => {
        event.preventDefault()
        if (otp.elements[0].value.length === 6) {
          otp.hidden = true
          document.querySelector('output').textContent = 'Session active'
        }
      }
    </script>`)
  await withBrowserAgent(instance, { get, launch: { storageAuthority: 'sqlite' } }, async (agent) => {
    const { call, send, current, finish } = agent
    await send('在后台使用私密登录表单提交，等我提供验证码并验证登录结果。')
    const snapshot = await call('open', { kind: 'url', url: `${origin}/login` })
    const { tabId } = snapshot
    const login = await privately(agent, tabId, {
      kind: 'authenticate',
      usernameRef: control(snapshot, 'Account').ref,
      ref: control(snapshot, 'Password').ref,
      submitRef: control(snapshot, 'Sign in').ref,
    }, 'synthetic-credential-17', 'synthetic-member-34')
    expect(login.receipt, JSON.stringify(login).slice(0, 500)).toMatchObject({ effect: 'confirmed', evidence: expect.arrayContaining(['submitted']) })
    const code = control(login.observation, 'Code')
    expect(code).toMatchObject({ inputMode: 'otp', actions: ['authenticate'] })
    const verified = await privately(agent, tabId, {
      kind: 'authenticate',
      ref: code.ref,
      submitRef: control(login.observation, 'Verify').ref,
    }, '970462')
    expect(verified.receipt).toMatchObject({ effect: 'confirmed', evidence: expect.arrayContaining(['submitted']) })
    expect(JSON.stringify(await call('read', { tabId }))).toContain('Session active')
    await call('read', { mode: 'console', tabId })
    expect(JSON.stringify(await current())).not.toMatch(/synthetic-(?:credential-17|member-34)/)
    expect(await call('snapshot', { tabId, mode: 'screenshot', fullPage: true })).toBe('sensitive-input')
    await finish(1)
  })
})

test('full access requires an account choice, reuses it only with consent and asks again next turn', async ({ buddy }) => {
  const instance = await buddy.createInstance('browser-saved-login')
  await withBrowserAgent(instance, { launch: { storageAuthority: 'sqlite' } }, async ({ app, page, call, send, current, finish }) => {
    const site = 'https://login.example.test'
    const url = `${site}/login`
    await app.evaluate(({ session }, url) => {
      const forms = [1, 2, 3, 4].map(n => `<form method="post"><input autocomplete="username" aria-label="Account ${n}"><input type="password" autocomplete="current-password" aria-label="Password ${n}"></form>`)
      session.fromPartition('persist:buddy-browser-default-v1').protocol.handle('https', request =>
        request.url === url && request.method === 'GET'
          ? new Response(`<!doctype html><title>Saved login</title><link rel="icon" href="data:,">${forms.join('')}`, { headers: { 'content-type': 'text/html' } })
          : Response.error())
    }, url)
    const saved = await page.evaluate(async (site) => {
      const vault = window.lexoraDesktop.browser.passwords
      for (const [origin, username] of [[site, 'fixture-member'], [`${site}:8443`, 'other-member']]) {
        const result = await vault.change({ action: 'save', origin, username, password: 'synthetic-login-only' })
        if (result !== 'ok')
          throw new Error(result)
      }
      return vault.list(site)
    }, site)
    expect(saved).toHaveLength(1)
    const authorized = () => page.evaluate(async () => (await window.lexoraDesktop.browser.passwords.settings()).authorized ?? [])
    await send('在这个网站依次填写三组测试登录框，不提交。')
    const { tabId } = await call('open', { kind: 'url', url, background: true })
    const request = page.getByTestId('browser-password-request')
    const choose = async (choice) => {
      const account = request.getByRole('button', { name: /填入.*fixture-member/ })
      await expect(account).toHaveText('填入')
      await expect(request.getByTestId('browser-password-input')).toHaveCount(0)
      await expect(request.getByTestId('browser-password-submit')).toHaveCount(0)
      const reuse = request.getByTestId('browser-password-reuse')
      await expect(reuse).not.toBeChecked()
      if (choice === 'once') {
        await request.getByRole('button', { name: '使用其他账号' }).click()
        await expect(account).toHaveCount(0)
        await expect(reuse).toHaveCount(0)
        await expect(request.getByTestId('browser-password-username')).toBeFocused()
        await expect(request.getByTestId('browser-password-input')).toHaveAttribute('type', 'password')
        await expect(request.getByTestId('browser-password-save')).not.toBeChecked()
        await request.getByRole('button', { name: '返回账号列表' }).click()
        await expect(account).toBeVisible()
      }
      if (choice === 'reuse') {
        await reuse.click()
        await expect(request).toContainText('仅限此标签页的同一网站')
        await request.screenshot({ path: test.info().outputPath('saved-login-consent.png') })
      }
      await (choice === 'cancel' ? request.getByTestId('browser-password-cancel') : account).click()
      await expect(request).toBeHidden()
    }
    const fill = async (n, choice) => {
      const snapshot = await call('snapshot', { tabId })
      const action = { kind: 'authenticate', usernameRef: control(snapshot, `Account ${n}`).ref, ref: control(snapshot, `Password ${n}`).ref }
      const [result] = await Promise.all([call('act', { tabId, action }), choice && choose(choice)])
      expect(JSON.stringify(await current())).not.toMatch(/fixture-member|other-member|synthetic-login-only/)
      if (choice === 'cancel')
        expect(result.code).toBe('BROWSER_PASSWORD_CANCELLED')
      else
        expect(result.receipt).toMatchObject({ effect: 'confirmed', evidence: expect.arrayContaining(['value-matched']) })
    }
    await fill(1, 'once')
    expect(await authorized()).toEqual([])
    await fill(2, 'reuse')
    expect(await authorized()).toEqual([saved[0].id])
    await fill(3)
    await finish(1)
    await expect.poll(authorized).toEqual([])
    await send('在同一标签页的第四组登录框重新选择账号。')
    await call('task_tabs', { action: 'list' })
    await fill(4, 'cancel')
    const fields = await app.evaluate(({ webContents }, url) => {
      const guest = webContents.getAllWebContents().find(contents => contents.getURL() === url)
      return guest.executeJavaScript('Array.from(document.forms, form => Array.from(form.elements, input => Boolean(input.value)))')
    }, url)
    expect(fields).toEqual([[true, true], [true, true], [true, true], [false, false]])
    await finish(2)
  })
})

test('private submit follows a real form redirect once and observes the destination', async ({ buddy }) => {
  const instance = await buddy.createInstance('browser-login-redirect')
  let submissions = 0
  const get = (request, response) => response.writeHead(200, { 'content-type': 'text/html' }).end(request.url.endsWith('/account')
    ? '<title>Account</title><h1>Account ready</h1>'
    : '<form method="post" action="/submit"><input type="password" name="password" aria-label="Password"><button>Continue</button></form>')
  async function post(request, response) {
    submissions++
    const chunks = []
    for await (const chunk of request)
      chunks.push(chunk)
    if (new URLSearchParams(Buffer.concat(chunks).toString()).get('password') !== 'redirect-fixture-only')
      return response.writeHead(403).end()
    response.writeHead(303, { location: '/account' }).end()
  }
  await withBrowserAgent(instance, { get, post }, async (agent) => {
    const { call, send, finish } = agent
    await send('在测试页面填写密码并提交一次，检查跳转后的账户页面。')
    const snapshot = await call('open', { kind: 'url', url: `${origin}/login` })
    const { tabId } = snapshot
    const result = await privately(agent, tabId, {
      kind: 'authenticate',
      ref: control(snapshot, 'Password').ref,
      submitRef: control(snapshot, 'Continue').ref,
    }, 'redirect-fixture-only')
    expect(result.receipt?.evidence, JSON.stringify(result).slice(0, 500)).toContain('navigation')
    expect(result.observation.url).toBe(`${origin}/account`)
    expect(JSON.stringify(await call('read', { tabId }))).toContain('Account ready')
    expect(submissions).toBe(1)
    await finish(1)
  })
})

test('manual keyboard input between slow keystrokes stops the agent before the next edit', async ({ buddy }) => {
  const instance = await buddy.createInstance('browser-input-handoff')
  const get = (_, response) => response.writeHead(200, { 'content-type': 'text/html' }).end('<input aria-label="Draft">')
  await withBrowserAgent(instance, { get }, async ({ app, page, call, send, finish }) => {
    const url = `${origin}/handoff`
    await send('逐字填写草稿，我接管后停止输入。')
    const snapshot = await call('open', { kind: 'url', url, background: false })
    const { tabId } = snapshot
    const text = 'draft-edit-must-not-finish'
    await expect(page.getByTestId('browser-take-control')).toBeVisible()
    const manual = app.evaluate(async ({ webContents }, url) => {
      const guest = webContents.getAllWebContents().find(tab => tab.getURL() === url)
      await guest.executeJavaScript(`new Promise(resolve => document.querySelector('input').addEventListener('input', () => resolve(true), { once: true }))`)
      await new Promise(resolve => setTimeout(resolve, 10))
      for (const type of ['keyDown', 'keyUp'])
        guest.sendInputEvent({ type, keyCode: 'Escape' })
      return guest.executeJavaScript('document.querySelector("input").value')
    }, url)
    const [result, partial] = await Promise.all([call('act', { tabId, action: { kind: 'type', slowly: true, ref: control(snapshot, 'Draft').ref, text } }), manual])
    expect(result.receipt, JSON.stringify(result).slice(0, 500)).toMatchObject({ effect: 'unknown' })
    expect(partial.length).toBeGreaterThan(0)
    expect(partial.length).toBeLessThan(text.length)
    await expect(page.getByTestId('browser-return-control')).toBeVisible()
    expect((await call('task_tabs', { action: 'list' })).tabs).toContainEqual(expect.objectContaining({ tabId, reason: 'user_controlled', canControl: false }))
    expect(await app.evaluate(({ webContents }, url) => webContents.getAllWebContents().find(tab => tab.getURL() === url).executeJavaScript('document.querySelector("input").value'), url)).toBe(partial)
    await finish(1)
  })
})

test('private input detects asynchronous rollback and maxlength rejection without retry', async ({ buddy }) => {
  const instance = await buddy.createInstance('browser-private-rollback')
  const get = (_, response) => response.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html>
    <input type="password" aria-label="Login" oninput="window.changes++;setTimeout(()=>this.value='',60)">
    <input type="password" aria-label="Short" maxlength="3" oninput="window.changes++"><script>window.changes=0</script>`)
  await withBrowserAgent(instance, { get }, async (agent) => {
    const { app, call, send, finish } = agent
    const url = `${origin}/rollback`
    await send('只测试后台密码输入，不提交，不重复输入。')
    const { tabId } = await call('open', { kind: 'url', url })
    for (const name of ['Login', 'Short']) {
      const item = control(await call('snapshot', { tabId }), name)
      const result = await privately(agent, tabId, { kind: 'fillPassword', ref: item.ref }, 'synthetic-only-17')
      expect(result.receipt, JSON.stringify(result).slice(0, 600)).toMatchObject({ effect: 'no-effect', evidence: expect.arrayContaining(['value-mismatch']) })
    }
    expect(await app.evaluate(({ webContents }, url) => webContents.getAllWebContents().find(tab => tab.getURL() === url).executeJavaScript('window.changes'), url)).toBe(1)
    await finish(1)
  })
})

test('only same-origin frame credentials are eligible and form diagnostics omit protected contents', async ({ buddy }) => {
  const instance = await buddy.createInstance('browser-auth-frame')
  function get(request, response) {
    const path = new URL(request.url, origin).pathname
    const frame = path === '/inside' || path === '/outside'
    response.writeHead(200, { 'content-type': 'text/html' }).end(frame
      ? `<!doctype html><form method="post"><input type="password" aria-label="${path.slice(1)}" oninput="parent.postMessage('filled', '*')"></form>`
      : `<!doctype html><title>Frames</title><form><input type="email" required><input type="password" required value="protected-sample"></form>
        <iframe src="/inside" width="400" height="120"></iframe><iframe src="http://other.example.test/outside"></iframe>
        <output></output><script>addEventListener('message', e => { if (e.origin === location.origin) document.querySelector('output').textContent = 'Frame updated' })</script>`)
  }
  await withBrowserAgent(instance, { get }, async (agent) => {
    const { call, send, finish } = agent
    await send('只在同源子页面填写密码，不提交，并检查表单状态。')
    const { tabId } = await call('open', { kind: 'url', url: `${origin}/frames`, until: { condition: 'page-ready', timeoutMs: 5000 } })
    const form = await call('read', { tabId, mode: 'form', selector: 'form' })
    expect(form.items, JSON.stringify(form).slice(0, 500)).toEqual([
      expect.objectContaining({ type: 'email', valid: false, issues: ['valueMissing'] }),
      expect.objectContaining({ type: 'password', protected: true }),
    ])
    expect(form.items[1]).not.toHaveProperty('valid')
    expect(JSON.stringify(form)).not.toContain('protected-sample')
    const snapshot = await call('snapshot', { tabId })
    const inside = control(snapshot, 'inside')
    expect(inside.actions).toEqual(['fillPassword'])
    for (const external of snapshot.elements.filter(element => element.name === 'outside'))
      expect(external.actions).toEqual([])
    const result = await privately(agent, tabId, { kind: 'fillPassword', ref: inside.ref }, 'synthetic-frame-pw')
    expect(result.receipt).toMatchObject({ effect: 'confirmed', evidence: expect.arrayContaining(['value-matched']) })
    expect(JSON.stringify(await call('read', { tabId }))).toContain('Frame updated')
    await finish(1)
  })
})

test('a pending page dialog has a single response and network waits exclude prior responses', async ({ buddy }) => {
  const instance = await buddy.createInstance('browser-page-dialog')
  const get = (request, response) => {
    if (request.url.endsWith('/observed'))
      return response.writeHead(204, { 'cache-control': 'no-store' }).end()
    response.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>Dialog</title>
      <button onclick="document.querySelector('output').textContent = confirm('Continue export?') ? 'Accepted' : 'Declined'">Confirm export</button>
      <button onclick="alert('Export finished')">Alert</button>
      <button onclick="setTimeout(()=>fetch('/observed'),1800)">Request</button><output></output>`)
  }
  await withBrowserAgent(instance, { get }, async ({ app, call, send, finish }) => {
    // Prevent Playwright from dismissing the guest dialog before the browser tool can answer it.
    const hold = () => {}
    app.context().on('dialog', hold)
    await send('同意测试导出对话框，关闭完成提示并等待测试请求。')
    const { tabId } = await call('open', { kind: 'url', url: `${origin}/dialog`, background: false })
    const act = action => call('act', { tabId, action })
    const click = async name => act({ kind: 'click', ref: control(await call('snapshot', { tabId }), name).ref })
    const trigger = await click('Confirm export')
    expect(trigger.observation?.dialog, JSON.stringify(trigger).slice(0, 700)).toMatchObject({ type: 'confirm', message: 'Continue export?' })
    const { dialogId } = trigger.observation.dialog
    expect(trigger.observation.elements).toEqual([])
    expect(trigger.receipt.evidence).toContain('dialog')
    const held = await call('snapshot', { tabId })
    expect(held.dialog, JSON.stringify(held).slice(0, 600)).toEqual(trigger.observation.dialog)
    expect((await act({ kind: 'dialog', dialogId, accept: true })).receipt).toMatchObject({ effect: 'confirmed', evidence: ['dialog'] })
    expect(JSON.stringify(await call('read', { tabId }))).toContain('Accepted')
    const alert = await click('Alert')
    expect(alert.observation.dialog.type).toBe('alert')
    expect(alert.observation.dialog.dialogId).not.toBe(dialogId)
    expect(await act({ kind: 'dialog', dialogId, accept: false })).toMatchObject({
      code: 'BROWSER_TARGET_STALE',
      recovery: 'read_again',
      receipt: { effect: 'not-dispatched' },
    })
    const pending = await call('snapshot', { tabId })
    expect(pending.dialog.dialogId).toBe(alert.observation.dialog.dialogId)
    expect((await act({ kind: 'dialog', dialogId: pending.dialog.dialogId, accept: false })).receipt.effect).toBe('confirmed')
    app.context().off('dialog', hold)
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter(win => win.isVisible()).every(win => win.isEnabled()))).toBe(true)
    await click('Request')
    const wait = timeoutMs => act({ kind: 'wait', condition: 'network-response', pattern: '/observed', timeoutMs })
    expect((await wait(5000)).receipt).toMatchObject({ effect: 'confirmed', evidence: ['wait-satisfied'] })
    expect((await wait(300)).receipt).toMatchObject({ effect: 'no-effect', evidence: ['wait-timeout'] })
    await finish(1)
  })
})

test('authorized browser downloads and uploads preserve actual bytes, including binary RPC and blob downloads', async ({ buddy }) => {
  const instance = await buddy.createInstance('browser-transfers')
  const data = Buffer.alloc(1_100_003, 97)
  const uploads = []
  function get(request, response) {
    if (request.url.endsWith('/report'))
      return response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename=fixture.bin' }).end(data)
    response.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>Transfers</title>
      <a href="/report">Download attachment</a>
      <a href="/report" download="file.bin">Download attribute</a>
      <a id="local" download="export.txt">Blob export</a>
      <input type="file" aria-label="Attach file"><output></output>
      <script>
        document.querySelector('#local').href = URL.createObjectURL(new Blob(['from page']))
        document.querySelector('input').onchange = async event => {
          const [file] = event.target.files
          const response = await fetch('/submit', { method: 'POST', body: file })
          document.querySelector('output').textContent = response.ok ? 'Received' : 'Failed'
        }
      </script>`)
  }
  async function post(request, response) {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    uploads.push(Buffer.concat(chunks))
    response.writeHead(200).end('ok')
  }
  await withBrowserAgent(instance, { get, post, timeout: 30_000 }, async ({ call, send, current, finish }) => {
    await send('下载三个测试附件，将其中一个二进制文件传回同一网站。')
    const { tabId } = await call('open', { kind: 'url', url: `${origin}/files` })
    const transfer = async (name, action) => {
      const { ref } = control(await call('snapshot', { tabId }), name)
      return call('act', { tabId, action: { ...action, ref } })
    }
    const paths = []
    for (const name of ['Download attachment', 'Download attribute', 'Blob export']) {
      const result = await transfer(name, { kind: 'download' })
      const expected = name === 'Blob export' ? Buffer.from('from page') : data
      expect(result, name).toMatchObject({ receipt: { effect: 'confirmed' }, outcome: { kind: 'downloaded', bytes: expected.length } })
      expect((await readFile(result.outcome.path)).equals(expected)).toBe(true)
      paths.push(result.outcome.path)
    }
    expect(new Set(paths).size).toBe(3)
    const uploaded = await transfer('Attach file', { kind: 'upload', paths: [paths[0]] })
    expect(uploaded).toMatchObject({ receipt: { effect: 'confirmed', evidence: ['files-selected'] }, outcome: { kind: 'uploaded' } })
    await expect.poll(() => uploads.length).toBe(1)
    expect(uploads[0].equals(data)).toBe(true)
    expect(JSON.stringify(await current()).includes('YWFh'.repeat(100))).toBe(false)
    await finish(1)
  })
})
