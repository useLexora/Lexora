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

const execute = promisify(execFile)
const serial = process.env.LEXORA_TEST_ANDROID_SERIAL

test('Android reviews the certificate and fills a pending background browser password without a command', async ({ buddy }, testInfo) => {
  test.skip(!serial, 'Requires an isolated Android device with the debug and instrumentation APKs installed')
  test.setTimeout(180000)
  const instance = await buddy.createInstance('mobile-browser')
  await prepareMobileDesktopProfile(instance.home, testInfo.outputPath('profile-preparation'))
  const launch = { storageAuthority: 'sqlite', serviceMode: process.env.LEXORA_TEST_MOBILE_SERVICE_MODE ?? 'utility' }
  const adb = (...args) => execute(process.env.ADB ?? 'adb', ['-s', serial, ...args], { timeout: 110000, maxBuffer: 8 * 1024 * 1024 })
  await withBrowserAgent(instance, { launch, timeout: 90000 }, async ({ app, page, send, call, current, finish }) => {
    const token = randomUUID()
    const configuration = testInfo.outputPath('pairing.json')
    const remoteConfig = `/data/local/tmp/lexora-browser-${token}.json`
    const database = path.join(instance.home, 'buddy/buddy.sqlite3')
    const listener = createServer().listen(0, '127.0.0.1')
    await once(listener, 'listening')
    const port = listener.address().port
    await new Promise(resolve => listener.close(resolve))
    const site = await certificateFixture()
    const secret = 'mobile-fixture-only-secret'
    let instrument
    try {
      await page.evaluate(port => window.lexoraDesktop.localChat.privateNetwork.configure({ enabled: true, bindAddress: '127.0.0.1', port }), port)
      await adb('reverse', `tcp:${port}`, `tcp:${port}`)
      await send('后台打开测试登录页，等待我用手机处理证书和密码。')
      async function phone() {
        await expect(page.locator('.desktop-approval-card').filter({ hasText: site.fingerprint })).toBeVisible({ timeout: 30000 })
        const db = new DatabaseSync(database, { readOnly: true })
        let conversationId
        try {
          conversationId = db.prepare('SELECT conversation_id FROM runs JOIN approvals ON runs.id = approvals.run_id WHERE approvals.status = ?').get('pending').conversation_id
        }
        finally { db.close() }
        const pairing = await page.evaluate(() => window.lexoraDesktop.localChat.privateNetwork.issuePairing({}))
        await fs.writeFile(configuration, JSON.stringify({ pairing, conversationId, fingerprint: site.fingerprint, origin: new URL(site.url).origin }), { mode: 0o600 })
        await adb('push', configuration, remoteConfig)
        await fs.rm(configuration)
        instrument = adb('shell', 'am', 'instrument', '-w', '-r', '-e', 'class', 'app.uselexora.mobile.DesktopBrowserInstrumentedTest', '-e', 'desktopBrowserToken', token, 'app.uselexora.mobile.dev.test/androidx.test.runner.AndroidJUnitRunner')
        const { stdout } = await instrument
        await fs.writeFile(testInfo.outputPath('android-instrumentation.txt'), stdout)
        expect(stdout).toMatch(/OK \(1 test\)/)
        expect(stdout).not.toMatch(/INSTRUMENTATION_STATUS_CODE: -[234]|FAILURES/)
      }
      async function agent() {
        const opened = await call('open', { kind: 'url', url: site.url, background: true })
        expect(opened).toMatchObject({ url: site.url, title: 'Certificate fixture' })
        const field = opened.elements.find(element => element.name === 'Login password')
        const filled = await call('act', { tabId: opened.tabId, action: { kind: 'fillPassword', ref: field.ref } })
        expect(filled.actionKind).toBe('fillPassword')
        expect(JSON.stringify(await current()).includes(secret)).toBe(false)
        expect(filled.observation.elements).toContainEqual(expect.objectContaining({ name: 'Login password', valueState: 'redacted' }))
        expect(await app.evaluate(({ webContents }, { url, secret }) => webContents.getAllWebContents().find(page => page.getURL() === url).executeJavaScript(`document.querySelector('input').value === ${JSON.stringify(secret)}`), { url: site.url, secret })).toBe(true)
        expect((await call('task_tabs', { action: 'list' })).tabs).toContainEqual(expect.objectContaining({ tabId: opened.tabId, visible: false }))
        await finish(1)
      }
      await Promise.all([agent(), phone()])
      await expect(page.getByTestId('browser-password-request')).toHaveCount(0)
      for (const file of [database, `${database}-wal`]) {
        const bytes = await fs.readFile(file).catch((error) => {
          if (file !== database && error.code === 'ENOENT')
            return null
          throw error
        })
        expect(bytes?.includes(secret) ?? false).toBe(false)
      }
    }
    finally {
      site.close()
      if (instrument) {
        await adb('shell', 'am', 'force-stop', 'app.uselexora.mobile.dev')
        await instrument.catch(() => {})
      }
      await fs.rm(configuration, { force: true })
      await adb('shell', 'rm', '-f', remoteConfig)
      await adb('reverse', '--remove', `tcp:${port}`)
      await page.evaluate(() => window.lexoraDesktop.localChat.privateNetwork.configure({ enabled: false }))
    }
  })
})
