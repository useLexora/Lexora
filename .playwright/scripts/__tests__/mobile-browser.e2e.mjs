import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import { createServer } from 'node:net'
import path from 'node:path'
import process from 'node:process'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { certificateFixture, withBrowserAgent } from '../fixtures/browser-agent.mjs'
import { expect, test } from '../fixtures/electron.mjs'
import { prepareMobileDesktopProfile } from '../fixtures/mobile-desktop.mjs'
import { selectComposerPermission } from '../fixtures/model-controls.mjs'

const execute = promisify(execFile)
const serial = process.env.LEXORA_TEST_ANDROID_SERIAL
const appPackage = 'app.uselexora.mobile.dev'
const origin = 'http://browser.example.test'
const loginUrl = `${origin}/mobile-login`
const fields = ['pending', 'account', 'password', 'code', 'member', 'pass']

function get(request, response) {
  if (request.url !== loginUrl)
    return response.writeHead(404).end()
  response.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }).end(`<!doctype html><title>Mobile sign in</title><link rel="icon" href="data:,">
    <form method="post" action="/submit"><input id="pending" type="password" name="password" aria-label="Pending password"><button>Continue</button></form>
    <form method="post" action="/submit"><input id="account" name="username" autocomplete="username" aria-label="Account"><input id="password" name="password" type="password" autocomplete="current-password" aria-label="Password"></form>
    <form method="post" action="/submit"><input id="code" name="code" autocomplete="one-time-code" maxlength="8" aria-label="Code"></form>
    <form method="post" action="/submit"><input id="member" name="username" autocomplete="username" aria-label="Member"><input id="pass" name="password" type="password" autocomplete="current-password" aria-label="Member password"><button>Sign in</button></form>
    <form><textarea aria-label="City"></textarea><textarea aria-label="District"></textarea></form>
    <script>
      window.submissions = 0
      document.addEventListener('input', ({ target }) => { target.dataset.edits = Number(target.dataset.edits || 0) + 1 })
      document.addEventListener('submit', event => {
        event.preventDefault()
        window.submissions++
        fetch(event.target.action, { method: 'POST', body: new URLSearchParams(new FormData(event.target)) })
      })
    </script>`)
}

function control(snapshot, name) {
  const item = snapshot.elements?.find(element => element.name === name)
  expect(item, `Missing browser control: ${name}`).toBeDefined()
  return item
}

test('Android reviews the certificate and fills a pending background browser password without a command, then privately authenticates once', async ({ buddy }, testInfo) => {
  test.skip(!serial, 'Requires an isolated Android emulator with the debug and instrumentation APKs installed')
  expect(serial).toMatch(/^emulator-\d+$/)
  test.setTimeout(180000)
  const instance = await buddy.createInstance('mobile-browser')
  await prepareMobileDesktopProfile(instance.home, testInfo.outputPath('profile-preparation'))
  const launch = { storageAuthority: 'sqlite', serviceMode: process.env.LEXORA_TEST_MOBILE_SERVICE_MODE ?? 'utility' }
  const adb = (...args) => execute(process.env.ADB ?? 'adb', ['-s', serial, ...args], { timeout: 140000, maxBuffer: 8 * 1024 * 1024 })
  const token = randomUUID()
  const value = id => id === 'code' ? `0${token.replace(/\D/g, '').padEnd(7, '0').slice(0, 7)}` : `mobile-${id}-${token}`
  const secrets = ['background', ...fields].map(value)
  const submitted = []
  async function post(request, response) {
    const chunks = []
    for await (const chunk of request)
      chunks.push(chunk)
    const params = new URLSearchParams(Buffer.concat(chunks).toString())
    const valid = request.url === `${origin}/submit` && params.size === 2 && params.get('username') === value('member') && params.get('password') === value('pass')
    submitted.push(valid)
    response.writeHead(valid ? 204 : 403).end()
  }
  await withBrowserAgent(instance, { launch, get, post, timeout: 90000 }, async ({ app, page, send, call, current, finish }) => {
    const configuration = testInfo.outputPath('pairing.json')
    const remoteConfig = `/data/local/tmp/lexora-browser-${token}.json`
    const stageFile = `files/browser-${token}.stage`
    const database = path.join(instance.home, 'buddy/buddy.sqlite3')
    const listener = createServer().listen(0, '127.0.0.1')
    await once(listener, 'listening')
    const port = listener.address().port
    await new Promise(resolve => listener.close(resolve))
    const site = await certificateFixture()
    const configure = enabled => page.evaluate(({ enabled, port }) => window.lexoraDesktop.localChat.privateNetwork.configure(enabled ? { enabled, bindAddress: '127.0.0.1', port } : { enabled }), { enabled, port })
    let instrument
    async function phone() {
      await expect(page.locator('.desktop-approval-card').filter({ hasText: site.fingerprint })).toBeVisible({ timeout: 30000 })
      const db = new DatabaseSync(database, { readOnly: true })
      let conversationId
      try {
        conversationId = db.prepare('SELECT conversation_id FROM runs JOIN approvals ON runs.id = approvals.run_id WHERE approvals.status = ?').get('pending').conversation_id
      }
      finally { db.close() }
      const pairing = await page.evaluate(() => window.lexoraDesktop.localChat.privateNetwork.issuePairing({}))
      await fs.writeFile(configuration, JSON.stringify({ pairing, conversationId, fingerprint: site.fingerprint, origin: new URL(site.url).origin, loginOrigin: origin }), { mode: 0o600 })
      await adb('push', configuration, remoteConfig)
      await fs.rm(configuration)
      instrument = adb('shell', 'am', 'instrument', '-w', '-r', '-e', 'class', 'app.uselexora.mobile.DesktopBrowserInstrumentedTest', '-e', 'desktopBrowserToken', token, `${appPackage}.test/androidx.test.runner.AndroidJUnitRunner`)
      const result = await instrument.catch(error => ({ stdout: error.stdout ?? '', stderr: error.stderr ?? '', failed: true }))
      const output = `${result.stdout}\n${result.stderr}`
      const safe = secrets.reduce((text, secret) => text.replaceAll(secret, '[redacted]'), output)
      await fs.writeFile(testInfo.outputPath('android-instrumentation.txt'), safe)
      expect(safe === output, 'Private input in Android diagnostics').toBe(true)
      expect(result.failed, safe).not.toBe(true)
      expect(safe).toMatch(/OK \(1 test\)/)
      expect(safe).not.toMatch(/INSTRUMENTATION_STATUS_CODE: -[234]|FAILURES/)
    }
    async function invoke(method, params) {
      const result = await call(method, params)
      const payload = JSON.stringify(await current())
      expect(secrets.some(secret => payload.includes(secret)), `Private input in model request after ${method}`).toBe(false)
      return result
    }
    async function checkPage(url, filled, submissions = 0) {
      const actual = await app.evaluate(async ({ webContents }, { url, token }) => {
        const guest = webContents.getAllWebContents().find(contents => contents.getURL() === url)
        const { inputs, submissions } = await guest.executeJavaScript(`({
          inputs: Array.from(document.querySelectorAll('input'), input => [input.id || 'background', input.value, Number(input.dataset.edits || 0)]),
          submissions: window.submissions || 0
        })`)
        return {
          submissions,
          fields: inputs.map(([id, text, edits]) => {
            const expected = id === 'code' ? `0${token.replace(/\D/g, '').padEnd(7, '0').slice(0, 7)}` : `mobile-${id}-${token}`
            return [id, !text ? 'empty' : text === expected ? 'matched' : 'unexpected', edits]
          }),
        }
      }, { url, token })
      const ids = url === site.url ? ['background'] : fields
      expect(actual).toEqual({
        submissions,
        fields: ids.map(id => [id, filled.includes(id) ? 'matched' : 'empty', id !== 'background' && filled.includes(id) ? 1 : 0]),
      })
      expect(submitted).toEqual(submissions ? [true] : [])
    }
    async function interrupt() {
      const waitStage = stage => expect.poll(async () => {
        const result = await adb('shell', 'run-as', appPackage, 'cat', stageFile).catch(() => null)
        return result?.stdout.trim()
      }, { timeout: 30000, message: `Waiting for Android ${stage}` }).toBe(stage)
      await waitStage('editing')
      await checkPage(loginUrl, [])
      await configure(false)
      try {
        await waitStage('offline')
        await checkPage(loginUrl, [])
      }
      finally { await configure(true) }
    }
    async function agent() {
      const opened = await invoke('open', { kind: 'url', url: site.url, background: true })
      expect(opened).toMatchObject({ url: site.url, title: 'Certificate fixture' })
      const filled = await invoke('act', { tabId: opened.tabId, action: { kind: 'fillPassword', ref: control(opened, 'Login password').ref } })
      expect(filled.actionKind).toBe('fillPassword')
      expect(control(filled.observation, 'Login password').valueState).toBe('redacted')
      await checkPage(site.url, ['background'])
      expect((await invoke('task_tabs', { action: 'list' })).tabs).toContainEqual(expect.objectContaining({ tabId: opened.tabId, visible: false }))

      const login = await invoke('open', { kind: 'url', url: loginUrl, background: true })
      const { tabId } = login
      const authenticate = action => invoke('act', { tabId, action: { kind: 'authenticate', ...action } })
      await test.step('Disconnect while editing, reopen the same request, cancel and reject a late response', async () => {
        const [cancelled] = await Promise.all([
          authenticate({ ref: control(login, 'Pending password').ref, submitRef: control(login, 'Continue').ref }),
          interrupt(),
        ])
        expect(cancelled).toMatchObject({ code: 'BROWSER_PASSWORD_CANCELLED', recovery: null })
        await checkPage(loginUrl, [])
      })
      const snapshot = await invoke('snapshot', { tabId })
      const pair = await authenticate({ usernameRef: control(snapshot, 'Account').ref, ref: control(snapshot, 'Password').ref })
      expect(pair.receipt).toMatchObject({ effect: 'confirmed', evidence: expect.arrayContaining(['value-matched']) })
      await checkPage(loginUrl, ['account', 'password'])
      const code = control(pair.observation, 'Code')
      expect(code).toMatchObject({ inputMode: 'otp', actions: ['authenticate'] })
      const otp = await authenticate({ ref: code.ref })
      expect(otp.receipt).toMatchObject({ effect: 'confirmed', evidence: expect.arrayContaining(['value-matched']) })
      await checkPage(loginUrl, ['account', 'password', 'code'])
      const result = await authenticate({
        usernameRef: control(otp.observation, 'Member').ref,
        ref: control(otp.observation, 'Member password').ref,
        submitRef: control(otp.observation, 'Sign in').ref,
      })
      expect(result.receipt).toMatchObject({ effect: 'confirmed', evidence: expect.arrayContaining(['submitted']) })
      await expect.poll(() => submitted.length).toBe(1)
      expect((await invoke('task_tabs', { action: 'list' })).tabs).toContainEqual(expect.objectContaining({ tabId, visible: false }))
      await checkPage(loginUrl, ['account', 'password', 'code', 'member', 'pass'], 1)
      await finish(1)

      await test.step('Review a batch on Android and approve only this draft edit', async () => {
        await selectComposerPermission(page, '人工审批')
        await send('在刚才的登录页填写城市和区的草稿，先让我在手机核对字段，不提交。')
        const approveNetwork = async () => {
          const access = page.locator('.desktop-approval-card').filter({ hasText: '访问网站' })
          await expect(access).toContainText('browser.example.test · 80')
          await expect(access).not.toContainText('本轮全部允许')
          await access.getByRole('button', { name: '选择授权范围' }).click()
          const menu = page.locator('.n-dropdown-menu:visible')
          await expect(menu).toContainText('本轮有效')
          await expect(menu.getByText('本轮全部允许', { exact: true })).toBeVisible()
          await expect(menu).toContainText('适用于各工具')
          await expect(menu).toContainText('只读限制、明确拒绝和目标校验')
          await menu.screenshot({ path: testInfo.outputPath('network-approval-scopes.png') })
          await menu.getByText('本轮允许此目标的同类操作', { exact: true }).click()
        }
        const [draft] = await Promise.all([invoke('snapshot', { tabId }), approveNetwork()])
        const actions = [['City', 'Draft city'], ['District', 'Draft district']].map(([name, text]) => ({ kind: 'fill', ref: control(draft, name).ref, text }))
        const reviewed = await invoke('act', { tabId, action: { kind: 'batch', actions } })
        expect(reviewed.receipt?.effect).toBe('confirmed')
        const edits = await app.evaluate(({ webContents }, url) => webContents.getAllWebContents().find(contents => contents.getURL() === url).executeJavaScript('Array.from(document.querySelectorAll(\'textarea\'), e => [e.value, Number(e.dataset.edits)])'), loginUrl)
        expect(edits).toEqual([['Draft city', 1], ['Draft district', 1]])
      })
    }
    try {
      await configure(true)
      await adb('reverse', `tcp:${port}`, `tcp:${port}`)
      await send('后台打开测试登录页，等待我用手机处理证书、密码和验证码，仅在我明确同意时提交一次。')
      await Promise.all([agent(), phone()])
      await checkPage(loginUrl, ['account', 'password', 'code', 'member', 'pass'], 1)
      await finish(2)
      await expect(page.getByTestId('browser-password-request')).toHaveCount(0)
      const db = new DatabaseSync(database, { readOnly: true })
      try {
        const approvals = db.prepare('SELECT id, status FROM approvals WHERE kind = ? ORDER BY rowid').all('browser')
        expect(approvals.map(item => item.status)).toEqual(['approved', 'approved', 'denied', 'approved', 'approved', 'approved', 'approved'])
        const commands = db.prepare(`SELECT method, json_extract(target_json, '$.approvalId') AS id FROM command_receipts WHERE method = 'approvals.resolve' OR method LIKE 'browser.%' ORDER BY rowid`).all()
        const network = db.prepare('SELECT id, status FROM approvals WHERE kind = ?').all('network')
        expect(network.map(item => item.status)).toEqual(['approved'])
        const decision = db.prepare('SELECT resolution FROM approval_decisions WHERE approval_id = ?')
        expect(decision.get(network[0].id).resolution).toBe('approved_for_source')
        expect(decision.get(approvals.at(-1).id).resolution).toBe('approved')
        expect(commands.filter(item => item.method !== 'approvals.resolve' || item.id !== network[0].id)).toEqual([approvals[0], approvals[2], approvals[6]].map(({ id }) => ({ method: 'approvals.resolve', id })))
      }
      finally { db.close() }
      for (const file of [database, `${database}-wal`]) {
        const bytes = await fs.readFile(file).catch((error) => {
          if (file !== database && error.code === 'ENOENT')
            return null
          throw error
        })
        expect(secrets.some(secret => bytes?.includes(secret)), 'Private input persisted in Desktop SQLite').toBe(false)
      }
    }
    finally {
      site.close()
      if (instrument) {
        await adb('shell', 'am', 'force-stop', appPackage)
        await instrument.catch(() => {})
        await adb('shell', 'run-as', appPackage, 'rm', '-f', stageFile)
      }
      await fs.rm(configuration, { force: true })
      await adb('shell', 'rm', '-f', remoteConfig)
      await adb('reverse', '--remove', `tcp:${port}`)
      await configure(false)
    }
  })
})
