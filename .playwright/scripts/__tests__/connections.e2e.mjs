import { Buffer } from 'node:buffer'
import { createHash, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { request } from 'node:https'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import process from 'node:process'
import { connect } from 'node:tls'
import { expect, test, useSyntheticCredentialStorage } from '../fixtures/electron.mjs'

const { WebSocket } = createRequire(new URL('../../../apps/buddy/package.json', import.meta.url))('ws')

test('mobile connections can pair and revoke devices without manual addressing', async ({ buddy }, testInfo) => {
  const instance = await buddy.createInstance('connections-settings')
  const desktop = await instance.launch({ storageAuthority: 'sqlite' })
  await useSyntheticCredentialStorage(desktop)
  const { page } = desktop
  const reservation = createServer().listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const port = reservation.address().port
  await new Promise(resolve => reservation.close(resolve))
  await page.evaluate(port => window.lexoraDesktop.localChat.privateNetwork.configure({ enabled: false, port }), port)
  const status = () => page.evaluate(() => window.lexoraDesktop.localChat.privateNetwork.status({}))

  await desktop.app.evaluate(({ shell }) => {
    globalThis.mobileReleaseUrls = []
    shell.openExternal = async (url) => {
      const { origin, pathname, searchParams } = new URL(url)
      if (pathname === '/v1/auth/authorize') {
        globalThis.cloudAuthorization = { origin, client: searchParams.get('client_id'), method: searchParams.get('code_challenge_method') }
        return
      }
      globalThis.mobileReleaseUrls.push(url)
    }
  })
  await page.locator('.desktop-app-sidebar__profile').click()
  await page.locator('.desktop-account-menu').getByRole('button', { name: '个人资料' }).click()
  await page.getByRole('button', { name: '登录 Lexora Cloud' }).click()
  await expect.poll(() => desktop.app.evaluate(() => globalThis.cloudAuthorization)).toEqual({
    origin: 'https://cloud.uselexora.app',
    client: 'desktop',
    method: 'S256',
  })
  await expect.poll(status).toMatchObject({ enabled: false, channels: { relay: false }, cloudAuthorization: 'pending', cloudAccount: null })
  const navigation = page.locator('#desktop-app-sidebar nav')
  const connections = navigation.getByRole('button', { name: '连接', exact: true })
  await connections.click()
  const settings = page.getByTestId('private-network-settings')
  const toggle = settings.getByRole('switch', { name: '允许连接到本机' })
  const map = settings.getByTestId('connection-map')
  const indicator = connections.getByTestId('incoming-indicator')
  const details = settings.getByTestId('connection-details')
  const device = map.locator('[data-connection-kind="mobile"]')
  const computer = map.locator('[data-connection-kind="local"]')
  await expect(toggle).not.toBeChecked()
  await expect(indicator).toHaveCount(0)
  await expect(computer).toBeVisible()
  await expect(device).toHaveCount(0)
  await computer.click()
  await details.getByTestId('cloud-cancel-login').click()
  await expect(details.getByRole('button', { name: '登录 Lexora Cloud' })).toBeEnabled()
  await expect.poll(status).toMatchObject({ enabled: false, cloudAuthorization: null, cloudAccount: null })
  await page.keyboard.press('Escape')
  await map.getByRole('button', { name: /共享运行时/ }).click()
  await expect(details.locator('[data-runtime-target]')).toHaveCount(2)
  await page.keyboard.press('Escape')
  await expect(details).toBeHidden()
  await settings.getByTestId('pair-mobile-device').click()
  await page.getByRole('button', { name: '取消', exact: true }).click()
  await expect(toggle).not.toBeChecked()
  await expect.poll(status).toMatchObject({ enabled: false })

  const { version } = await page.evaluate(() => window.lexoraDesktop.app.getInfo())
  const releaseUrl = `https://github.com/useLexora/Lexora/releases/tag/v${version}`
  const releaseUrls = () => desktop.app.evaluate(() => globalThis.mobileReleaseUrls)
  await settings.getByTestId('pair-mobile-device').click()
  await page.getByRole('button', { name: '允许并配对' }).click()
  await expect(indicator).toBeVisible()
  await expect.poll(status).toMatchObject({ state: 'listening', bindAddress: null, port })
  await settings.getByRole('button', { name: '前往下载移动端', exact: true }).click()
  await expect.poll(releaseUrls).toEqual([releaseUrl])
  const pairingCode = page.getByTestId('device-pairing-code')
  const code = pairingCode.locator('canvas')
  const pin = pairingCode.getByTestId('device-pairing-pin')
  const fingerprint = pairingCode.getByTestId('device-pairing-fingerprint')
  await expect(code).toBeVisible()
  await expect(pin).toHaveText(/^\d{8}$/)
  await expect(fingerprint).toHaveText((await status()).spkiPin.slice(7, 19))
  const renderedCode = () => code.evaluate(async (canvas) => {
    const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height)
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)))
  })
  const firstCode = await renderedCode()
  await settings.getByRole('button', { name: '登录 Lexora Cloud' }).click()
  await expect.poll(status).toMatchObject({ cloudAuthorization: 'pending', cloudAccount: null, relay: null })
  await settings.getByTestId('cloud-cancel-login').click()
  await expect.poll(status).toMatchObject({ cloudAuthorization: null, cloudAccount: null, relay: null })
  await expect.poll(renderedCode).toEqual(firstCode)
  await expect(code).toBeVisible()
  await pairingCode.getByRole('button', { name: '重新生成配对码' }).click()
  await expect.poll(renderedCode).not.toEqual(firstCode)
  await testInfo.attach('connections-pairing', { body: await page.screenshot({ animations: 'disabled', mask: [code, pin, fingerprint] }), contentType: 'image/png' })
  await page.keyboard.press('Escape')
  await expect(pairingCode).toBeHidden()
  await expect(toggle).toBeChecked()

  const qr = await page.evaluate(() => window.lexoraDesktop.localChat.privateNetwork.issuePairing({}))
  const { serviceId, profileId, issuerInstanceId, ticketId, ticketSecret } = qr
  const context = { serviceId, profileId, issuerInstanceId, ticketId, ticketSecret }
  const { call, openRpc } = await pairedTransport(qr)
  const prepared = await call('/v1/pairing/prepare', { ...context, deviceName: '测试手机' })
  const credentials = await call('/v1/pairing/redeem', { ...context, attemptId: prepared.attemptId, recoverySecret: prepared.recoverySecret })
  const bearer = `${credentials.credentialId}.${credentials.credentialSecret}`
  await call('/v1/pairing/confirm', {}, bearer)
  const tailscaleAddress = process.env.LEXORA_TEST_TAILSCALE_IPV4
  if (tailscaleAddress) {
    const endpoints = [qr.endpoint, qr.alternateEndpoint]
    expect(qr.version).toBe(2)
    expect(endpoints).toContain(`https://${tailscaleAddress}:${port}`)
    const { call: alternateCall } = await pairedTransport({ ...qr, endpoint: qr.alternateEndpoint })
    expect(await alternateCall('/v1/device/endpoints', undefined, bearer)).toEqual({ endpoints })
  }

  const route = device.getByTestId('device-route')
  await expect(device).toHaveAccessibleName(/测试手机.*已授权.*未连接.*平台未上报/, { timeout: 15000 })
  await expect(route).toHaveCount(0)
  await call('/v1/device/profile', { platform: 'android', manufacturer: 'Xiaomi', model: '23127PN0CC', osVersion: '15', appVersion: '0.1.0-beta.1' }, bearer)
  const rpc = await openRpc(bearer)
  try {
    const channel = (await status()).endpoints.tailscale === qr.endpoint ? 'Tailscale' : 'Wi-Fi / 局域网'
    await expect(route).toHaveText(channel, { timeout: 15000 })
    await expect(device).toHaveAccessibleName(/Xiaomi 23127PN0CC.*Android 15/)
    await expect(device).toHaveAccessibleName(new RegExp(credentials.deviceId.slice(-6)))
    await device.click()
    await expect(details).toContainText(channel)
    await testInfo.attach('connections-live-device', { body: await page.screenshot({ animations: 'disabled' }), contentType: 'image/png' })
  }
  finally { rpc.close() }
  await expect(details).toContainText('未连接', { timeout: 15000 })
  await expect(route).toHaveCount(0)
  await page.keyboard.press('Escape')
  const pairedNode = await device.evaluateHandle(node => node)
  await settings.getByTestId('pair-mobile-device').click()
  await expect(code).toBeVisible()
  await expect(device).toBeHidden()
  await expect(pairingCode.getByRole('button', { name: '重新生成配对码' })).toBeEnabled()
  await settings.getByRole('button', { name: '结束配对' }).click()
  await expect(device).toHaveAccessibleName(/已授权/)
  expect(await device.evaluate((node, previous) => node === previous, pairedNode), 'ending pairing should reuse the device node').toBe(true)
  await pairedNode.dispose()
  await toggle.click()
  await expect(indicator).toHaveCount(0)
  await expect(device).toHaveAccessibleName(/已授权.*已暂停连接/)
  await expect.poll(status).toMatchObject({ state: 'disabled', endpoint: null })
  await page.keyboard.press('Control+k')
  const search = settings.getByRole('textbox', { name: '在图中查找' })
  await expect(search).toBeFocused()
  await search.fill('xiaomi')
  await search.press('Enter')
  await expect(details).toBeVisible()
  await expect(details).toContainText('0.1.0-beta.1')
  await expect(details).toContainText(credentials.deviceId)
  await testInfo.attach('connections-device-details', {
    body: await page.screenshot({ animations: 'disabled' }),
    contentType: 'image/png',
  })
  await page.keyboard.press('Escape')
  await expect(details).toBeHidden()
  await device.click()
  await details.getByRole('button', { name: '解除配对' }).click()
  await page.getByRole('button', { name: '解除配对', exact: true }).last().click()
  await expect(details).toBeHidden()
  await expect(device).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => window.lexoraDesktop.localChat.privateNetwork.devices({}))).toMatchObject([{ deviceId: credentials.deviceId, state: 'revoked' }])
  await expect(toggle).not.toBeChecked()
  await expect.poll(status).toMatchObject({ enabled: false, state: 'disabled', endpoint: null })

  await page.evaluate(() => window.lexoraDesktop.settings.update({ desktop: { language: 'en-US' } }))
  await computer.click()
  await expect(details.getByRole('button', { name: 'Sign in to Lexora Cloud' })).toBeEnabled()
  await details.getByRole('button', { name: 'Download mobile app', exact: true }).click()
  await expect.poll(releaseUrls).toEqual([releaseUrl, releaseUrl])
  expect(desktop.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('the connection map labels each active mobile route and identifies only its own relay node', async ({ buddy }, testInfo) => {
  const instance = await buddy.createInstance('mobile-routes')
  const desktop = await instance.launch({ storageAuthority: 'sqlite' })
  const { page } = desktop
  const status = await page.evaluate(() => window.lexoraDesktop.localChat.privateNetwork.status({}))
  await desktop.app.evaluate(({ ipcMain }, current) => {
    const routes = [[{ channel: 'lan' }], [{ channel: 'tailscale' }], [{ channel: 'relay', node: 'eu-west-1.relay.uselexora.app' }]]
    for (const [method, handler] of Object.entries({
      status: () => ({ ...current, enabled: true, state: 'listening', channels: { lan: true, tailscale: true, relay: true }, relay: { state: 'online', tunnels: 1 } }),
      devices: () => routes.map((paths, i) => ({ deviceId: `mobile-${i}`, state: 'active', name: `Phone ${i + 1}`, routes: paths })),
    })) {
      const channel = `lexora:buddy:private-network:${method}`
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, handler)
    }
  }, status)
  await page.locator('#desktop-app-sidebar nav').getByRole('button', { name: '连接', exact: true }).click()
  const map = page.getByTestId('connection-map')
  const details = page.getByTestId('connection-details')
  const phone = i => map.getByRole('button', { name: new RegExp(`Phone ${i}`) })
  await expect(phone(1).getByTestId('device-route')).toHaveText('Wi-Fi / 局域网')
  await expect(phone(2).getByTestId('device-route')).toHaveText('Tailscale')
  const relayRoute = phone(3).getByTestId('device-route')
  await expect(relayRoute).toContainText('官方中继')
  await expect(relayRoute.getByText('eu-west-1')).toBeVisible()
  await page.screenshot({ animations: 'disabled', path: testInfo.outputPath('mobile-routes.png') })
  await relayRoute.click()
  await expect(details).toContainText('官方中继')
  await expect(details).toContainText('eu-west-1.relay.uselexora.app')
  await phone(2).click()
  await expect(details).toContainText('Tailscale')
  await expect(details).not.toContainText('中继节点')
  await page.keyboard.press('Escape')
  await page.evaluate(() => window.lexoraDesktop.themes.request({ action: 'preference', preference: { id: 'lexora.themes.classic-dark' } }))
  await expect(page.locator('html')).toHaveAttribute('data-buddy-theme', 'dark')
  await desktop.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(window => window.getTitle().includes('Lexora')).setSize(980, 640))
  await page.evaluate(() => window.lexoraDesktop.settings.update({ desktop: { language: 'en-US' } }))
  await expect(relayRoute).toContainText('Official relay')
  await expect(relayRoute.getByText('eu-west-1')).toBeVisible()
  await page.screenshot({ animations: 'disabled', path: testInfo.outputPath('mobile-routes-narrow.png') })
  await phone(3).click()
  await expect(details).toContainText('Relay node')
  await expect(details).toContainText('eu-west-1.relay.uselexora.app')
  expect(desktop.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('one Cloud sign-in gives the profile and relay controls the same account without enabling either switch', async ({ buddy }, testInfo) => {
  const instance = await buddy.createInstance('cloud-account')
  const desktop = await instance.launch({ storageAuthority: 'sqlite' })
  const { page } = desktop
  const status = () => page.evaluate(() => window.lexoraDesktop.localChat.privateNetwork.status({}))
  await desktop.app.evaluate(({ ipcMain }, current) => {
    const ok = { ok: true }
    globalThis.finishCloudSignIn = () => {
      current.cloudAuthorization = null
      current.cloudAccount = { login: 'cloud-fixture', expiresAt: new Date(Date.now() + 60_000).toISOString() }
    }
    for (const [method, handler] of Object.entries({
      status: () => current,
      refreshCloudAccount: () => ok,
      cloudLogin: () => {
        current.cloudAuthorization = 'pending'
        return ok
      },
      cloudLogout: () => {
        current.cloudAccount = null
        current.channels.relay = false
        return { confirmed: false }
      },
      configure: (_, patch) => Object.assign(current, patch),
    })) {
      const channel = `lexora:buddy:private-network:${method}`
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, handler)
    }
  }, await status())
  const openProfile = async () => {
    await page.locator('.desktop-app-sidebar__profile').click()
    await page.locator('.desktop-account-menu').getByRole('button', { name: '个人资料' }).click()
  }
  const local = { userName: 'Taylor', deviceName: 'Workstation' }
  await page.evaluate(profile => window.lexoraDesktop.settings.update({ desktop: { profile } }), local)
  await openProfile()
  await page.getByRole('button', { name: '登录 Lexora Cloud' }).click()
  await expect(page.getByTestId('cloud-cancel-login')).toBeVisible()
  await desktop.app.evaluate(() => globalThis.finishCloudSignIn())
  const signOut = page.getByTestId('cloud-sign-out')
  await expect(signOut).toBeEnabled()
  await expect(page.getByText('cloud-fixture', { exact: true })).toBeVisible()
  await testInfo.attach('cloud-profile', { body: await page.screenshot({ animations: 'disabled' }), contentType: 'image/png' })
  await page.locator('#desktop-app-sidebar nav').getByRole('button', { name: '连接', exact: true }).click()
  await page.locator('[data-connection-kind="local"]').click()
  const relay = page.getByTestId('connection-channel-relay')
  const incoming = page.getByRole('switch', { name: '允许连接到本机' })
  await expect(page.getByTestId('connection-details')).toContainText('cloud-fixture')
  await expect(page.getByTestId('cloud-sign-in')).toHaveCount(0)
  await expect(incoming).not.toBeChecked()
  await expect(relay).not.toBeChecked()
  await relay.click()
  await expect(relay).toBeChecked()
  await expect(incoming).not.toBeChecked()
  await page.keyboard.press('Escape')
  await openProfile()
  await signOut.click()
  await page.getByRole('button', { name: '取消', exact: true }).click()
  await expect.poll(status).toMatchObject({ cloudAccount: { login: 'cloud-fixture' }, channels: { relay: true } })
  await signOut.click()
  await page.getByRole('button', { name: '退出登录', exact: true }).last().click()
  await expect(page.getByTestId('cloud-sign-in')).toBeEnabled()
  await expect(page.getByText(/本机已退出，云端撤销未确认/)).toBeVisible()
  await expect.poll(status).toMatchObject({ enabled: false, cloudAccount: null, channels: { relay: false } })
  expect(await page.evaluate(async () => (await window.lexoraDesktop.settings.get()).desktop.profile)).toMatchObject(local)
  expect(desktop.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

async function expectBesideDetails(node, details) {
  await expect(node).toBeInViewport({ ratio: 0.999 })
  await expect.poll(async () => {
    const [box, panel] = await Promise.all([node.boundingBox(), details.boundingBox()])
    return panel.x - box.x - box.width
  }, { message: 'the selected node must stay clear of the details panel' }).toBeGreaterThanOrEqual(0)
}

test('connection map shows every SSH host and keeps outgoing actions usable with incoming access off', async ({ buddy }, testInfo) => {
  const instance = await buddy.createInstance('connection-map')
  const desktop = await instance.launch({ storageAuthority: 'sqlite' })
  const { page } = desktop
  function installHosts({ ipcMain }) {
    const hosts = ['studio-dev', 'build-02', 'test-linux', 'edge-node', 'data-box'].map((alias, i) => ({
      alias,
      binding: String(i).repeat(64),
      configModifiedAt: 1000,
      address: `dev@host-${i}.example.test`,
      enabled: i !== 1,
      available: true,
      target: 'linux-x64',
    }))
    for (const [method, handler] of Object.entries({
      'list-hosts': () => hosts,
      'candidates': () => ['workstation', 'studio', 'compute-3'].map(alias => ({ alias, address: `dev@${alias}.example.test` })),
      'test': (_, alias) => hosts.some(host => host.alias === alias && host.enabled) ? null : 'disabled',
    })) {
      const channel = `lexora:app:ssh:${method}`
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, handler)
    }
    const devices = 'lexora:buddy:private-network:devices'
    ipcMain.removeHandler(devices)
    ipcMain.handle(devices, () => ['Pixel 9', 'Pixel Tablet'].map((name, i) => ({ deviceId: `test-device-${i}`, state: 'active', name, routes: [] })))
  }
  await desktop.app.evaluate(installHosts)
  const nav = page.locator('#desktop-app-sidebar nav')
  const map = page.getByTestId('connection-map')
  const details = page.getByTestId('connection-details')
  async function openMap() {
    const [frame] = await Promise.all([
      page.waitForFunction(() => {
        const counts = {}
        for (const node of document.querySelectorAll('[data-testid="connection-map"] [data-connection-kind]')) {
          if (!node.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
            continue
          const kind = node.dataset.connectionKind
          counts[kind] = (counts[kind] ?? 0) + 1
        }
        return Object.keys(counts).length && counts
      }, null, { polling: 'raf' }),
      nav.getByRole('button', { name: '连接', exact: true }).click(),
    ])
    expect(await frame.jsonValue(), 'first visible map frame').toMatchObject({ local: 1, runtime: 1, mobile: 2, ssh: 5 })
    await frame.dispose()
  }
  async function expectFloatingDetails(canvas) {
    await expect.poll(async () => {
      const panel = await details.boundingBox()
      return {
        canvas: await map.boundingBox(),
        top: panel.y - canvas.y,
        bottom: canvas.y + canvas.height - panel.y - panel.height,
        right: canvas.x + canvas.width - panel.x - panel.width,
      }
    }).toEqual({ canvas, top: expect.closeTo(16, 0), bottom: expect.closeTo(16, 0), right: expect.closeTo(16, 0) })
    await map.getByRole('button', { name: /^(恢复自动布局|Restore automatic layout)$/ }).click({ trial: true })
    await page.mouse.move(canvas.x + 12, canvas.y + 12)
  }
  await openMap()
  const incoming = page.getByRole('switch', { name: '允许连接到本机' })
  const hosts = map.locator('[data-connection-kind="ssh"]')
  const device = map.getByRole('button', { name: /Pixel 9/ })
  const runtime = map.locator('[data-connection-kind="runtime"]')
  await expect(incoming).not.toBeChecked()
  await expect(hosts).toHaveCount(5)
  await expect(hosts.first()).toHaveAccessibleName(/studio-dev/)
  await expect(hosts.last()).toHaveAccessibleName(/data-box/)
  await expect(device).toBeVisible()
  const screenshot = name => page.screenshot({ animations: 'disabled', path: testInfo.outputPath(`${name}.png`) })
  await expect(runtime.getByTestId('runtime-missing')).toBeVisible()
  await expect(runtime).toHaveAccessibleName(/共享运行时.*尚未缓存/)
  await screenshot('map-light')
  await runtime.hover()
  await expect(page.getByText('可按需下载或导入')).toBeVisible()
  await screenshot('runtime-hint')
  const canvas = await map.boundingBox()
  const start = await device.boundingBox()
  await device.click()
  await expect(details).toContainText('Pixel 9')
  await expectFloatingDetails(canvas)
  await expect(page.getByText('可按需下载或导入')).toBeHidden()
  expect(await device.boundingBox(), 'an unobstructed device should not move').toEqual(start)
  await screenshot('mobile-details-light')
  await page.keyboard.press('Escape')
  const rightmost = await hosts.last().boundingBox()
  await hosts.last().click()
  await expect(details).toContainText('data-box')
  await expectFloatingDetails(canvas)
  expect(rightmost.x + rightmost.width).toBeGreaterThan((await details.boundingBox()).x)
  await expectBesideDetails(hosts.last(), details)
  const revealed = await hosts.last().boundingBox()
  expect(revealed.width).toBeCloseTo(rightmost.width, 0)
  expect(revealed.height).toBeCloseTo(rightmost.height, 0)
  await page.keyboard.press('Escape')
  await expect.poll(async () => (await hosts.last().boundingBox()).x).toBeCloseTo(rightmost.x, 0)
  const search = page.getByRole('textbox', { name: '在图中查找' })
  await search.fill('host-4.example')
  await search.press('Enter')
  await expect(details).toContainText('data-box')
  await details.getByRole('button', { name: '测试连接' }).click()
  await expect(details).toContainText('连接成功')
  const testedAt = details.getByRole('status').locator('time')
  await expect(testedAt).toBeVisible()
  const completed = await testedAt.getAttribute('datetime')
  await expect(incoming).not.toBeChecked()
  await page.keyboard.press('Escape')
  await expect.poll(async () => (await device.boundingBox()).x).toBeCloseTo(start.x, 0)
  const x = start.x + start.width / 2
  const y = start.y + start.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 65, y + 32, { steps: 5 })
  await page.mouse.up()
  await expect.poll(async () => (await device.boundingBox()).x - start.x).toBeGreaterThan(55)
  await expect(details).toBeHidden()
  await map.getByRole('button', { name: '放大' }).click()
  await expect(map.getByText('110%')).toBeVisible()
  const moved = await device.boundingBox()
  await nav.getByRole('button', { name: '伙伴', exact: true }).click()
  await expect(map).toHaveCount(0)
  await openMap()
  await expect(hosts.last()).toHaveAccessibleName(/data-box.*上次测试成功/)
  await expect(map.getByText('110%')).toBeVisible()
  await expect.poll(() => device.boundingBox()).toMatchObject({ x: expect.closeTo(moved.x, 0), y: expect.closeTo(moved.y, 0) })
  await map.getByRole('button', { name: '恢复自动布局' }).click()
  await expect.poll(async () => (await device.boundingBox()).x).toBeCloseTo(start.x, 0)
  await hosts.last().click()
  await expect(details).toContainText('上次测试')
  await expect(details).toContainText('连接成功')
  await expect(testedAt).toHaveAttribute('datetime', completed)
  await screenshot('ssh-last-test')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: /添加 SSH 主机/ }).click()
  const manual = page.getByRole('tab', { name: '手动添加' })
  await expect(manual).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByPlaceholder('22', { exact: true })).toHaveValue('22')
  await expect(page.getByRole('switch', { name: '在本机保存密码' })).toBeChecked()
  await screenshot('ssh-manual')
  await page.getByRole('button', { name: '下一步', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('请填写 1–36 个字符')
  await page.getByRole('tab', { name: '从 OpenSSH 导入' }).click()
  const group = page.getByRole('radiogroup', { name: '从 OpenSSH 导入' })
  await expect(group.getByRole('radio')).toHaveCount(3)
  await group.getByText('studio', { exact: true }).click()
  const submit = page.getByRole('button', { name: '导入', exact: true })
  await expect(submit).toBeEnabled()
  const filter = page.getByRole('textbox', { name: '搜索主机别名或地址' })
  await filter.focus()
  await screenshot('ssh-import')
  await filter.fill('compute')
  await expect(group.getByRole('radio')).toHaveCount(1)
  await expect(submit).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(manual).toBeHidden()
  await page.evaluate(() => window.lexoraDesktop.themes.request({ action: 'preference', preference: { id: 'lexora.themes.classic-dark' } }))
  await expect(page.locator('html')).toHaveAttribute('data-buddy-theme', 'dark')
  await screenshot('map-dark')
  await desktop.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(window => window.getTitle().includes('Lexora')).setSize(980, 640))
  await page.evaluate(() => window.lexoraDesktop.settings.update({ desktop: { language: 'en-US' } }))
  await expect(page.getByRole('switch', { name: 'Allow incoming connections' })).toBeInViewport({ ratio: 1 })
  await expect(page.getByRole('button', { name: /Add SSH host/ })).toBeInViewport({ ratio: 1 })
  await expect(hosts).toHaveCount(5)
  await expect.poll(() => map.evaluate((element) => {
    const frame = element.getBoundingClientRect()
    return Array.from(element.querySelectorAll('[data-connection-kind="ssh"]')).filter((host) => {
      const rect = host.getBoundingClientRect()
      return rect.width && rect.height && rect.left >= frame.left && rect.top >= frame.top && rect.right <= frame.right && rect.bottom <= frame.bottom
    }).length
  })).toBe(5)
  await expect(runtime).toHaveAccessibleName(/Shared runtime.*No Linux runtime cached/)
  await expect(runtime.getByTestId('runtime-missing')).toBeVisible()
  await screenshot('map-dark-narrow')
  const narrowCanvas = await map.boundingBox()
  await runtime.click()
  await expect(details.locator('[data-runtime-target]')).toHaveCount(2)
  await expectFloatingDetails(narrowCanvas)
  await expectBesideDetails(runtime, details)
  await expectBesideDetails(runtime.getByText('Shared runtime', { exact: true }), details)
  await screenshot('runtime-dark-narrow')
  expect(desktop.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])

  await instance.stop()
  const reopened = await instance.launch({ storageAuthority: 'sqlite' })
  await reopened.app.evaluate(installHosts)
  await reopened.page.locator('#desktop-app-sidebar nav').getByRole('button', { name: 'Connections', exact: true }).click()
  const restored = reopened.page.getByTestId('connection-map').getByRole('button', { name: /data-box.*Last test passed/ })
  await restored.click()
  await expect(reopened.page.getByTestId('connection-details').getByRole('status').locator('time')).toHaveAttribute('datetime', completed)
})

async function openRuntimeMap(buddy, compatible) {
  const instance = await buddy.createInstance(compatible ? 'connection-runtime-compatible' : 'connection-runtime-update')
  const { app, page } = await instance.launch({ storageAuthority: 'sqlite' })
  await app.evaluate(({ ipcMain }, compatible) => {
    const inspect = 'lexora:app:workspace-runtime:inspect'
    const manage = 'lexora:app:workspace-runtime:manage'
    let updated = false
    ipcMain.removeHandler(inspect)
    ipcMain.removeHandler(manage)
    ipcMain.handle(inspect, () => ({
      version: '1.2.3',
      entries: [
        { target: 'linux-x64', status: updated ? 'verified' : 'missing', verification: 'bundled', bytes: updated ? 1024 : 0, archiveDigest: updated ? 'a'.repeat(64) : undefined },
        { target: 'linux-arm64', status: 'missing', verification: 'bundled', bytes: 0 },
      ],
      previous: [
        { target: 'linux-x64', version: '1.2.2', bytes: 2048, archiveDigest: 'b'.repeat(64) },
        ...compatible ? [{ target: 'linux-x64', version: '1.2.1', bytes: 1024, archiveDigest: 'c'.repeat(64), verified: true }] : [],
      ],
    }))
    ipcMain.handle(manage, (_, action) => {
      updated = action.type === 'download' && action.target === 'linux-x64'
      return updated ? { status: 'done' } : { status: 'failed', reason: 'cache' }
    })
  }, compatible)
  await page.locator('#desktop-app-sidebar nav').getByRole('button', { name: '连接', exact: true }).click()
  const runtime = page.getByTestId('connection-map').locator('[data-connection-kind="runtime"]')
  return { page, runtime }
}

test('runtime panel distinguishes an upgrade from a first download and keeps cache actions secondary', async ({ buddy }, testInfo) => {
  const { page, runtime } = await openRuntimeMap(buddy, false)
  await expect(runtime).toHaveAccessibleName(/需要更新/)
  await runtime.click()
  const details = page.getByTestId('connection-details')
  await expect(details).toContainText('v1.2.2 → v1.2.3')
  await expect(details.getByRole('button', { name: '下载', exact: true })).toHaveCount(1)
  await page.screenshot({ animations: 'disabled', path: testInfo.outputPath('runtime-update.png') })
  await details.getByRole('button', { name: '更新本机运行包' }).click()
  await expect(runtime).toHaveAccessibleName(/运行包已缓存/)
  await details.getByRole('button', { name: 'Linux x64 更多操作' }).click()
  await expect(page.getByText('重新校验', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await details.getByRole('button', { name: /本机缓存/ }).click()
  await expect(page.getByText('Linux x64 · v1.2.2')).toBeVisible()
})

test('runtime panel keeps a verified cached package ready and makes the local update optional', async ({ buddy }, testInfo) => {
  const { page, runtime } = await openRuntimeMap(buddy, true)
  await expect(runtime).toHaveAccessibleName(/运行包已缓存/)
  await expect(runtime).toHaveClass(/\bactive\b/)
  await runtime.click()
  const details = page.getByTestId('connection-details')
  const x64 = details.locator('[data-runtime-target="linux-x64"]')
  await expect(x64.getByRole('status')).toHaveText('已就绪')
  await expect(x64).toContainText('v1.2.1 · 可选更新 v1.2.3')
  await expect(details.locator('[data-runtime-target="linux-arm64"]')).toContainText('使用时按需下载')
  await expect(details).toContainText('更新本机运行包不会更改目标环境')
  await page.screenshot({ animations: 'disabled', path: testInfo.outputPath('runtime-compatible.png') })
  await x64.getByRole('button', { name: '更新本机运行包' }).click()
  await expect(x64.getByRole('button', { name: '更新本机运行包' })).toHaveCount(0)
  await expect(x64.getByRole('status')).toHaveText('已就绪')
  await expect(x64).toContainText('v1.2.3')
})

test('connection map distinguishes an unreadable cache from a missing or partially cached runtime', async ({ buddy }) => {
  const instance = await buddy.createInstance('connection-runtime-status')
  const desktop = await instance.launch({ storageAuthority: 'sqlite' })
  await desktop.app.evaluate(({ ipcMain }) => {
    const inspect = 'lexora:app:workspace-runtime:inspect'
    let first = true
    ipcMain.removeHandler(inspect)
    ipcMain.handle(inspect, () => {
      const status = first ? 'unavailable' : 'verified'
      first = false
      return {
        version: '1.2.3',
        entries: [
          { target: 'linux-x64', status, verification: 'release', bytes: status === 'verified' ? 128 : 0 },
          { target: 'linux-arm64', status: 'missing', verification: 'release', bytes: 0 },
        ],
      }
    })
  })
  const { page } = desktop
  await page.locator('#desktop-app-sidebar nav').getByRole('button', { name: '连接', exact: true }).click()
  const runtime = page.getByTestId('connection-map').getByRole('button', { name: /共享运行时/ })
  await expect(runtime).toHaveAccessibleName(/无法读取本机缓存/)
  await expect(runtime.getByTestId('runtime-missing')).toHaveCount(0)
  await runtime.click()
  const details = page.getByTestId('connection-details')
  await details.getByRole('button', { name: '重试' }).click()
  await expect(details.locator('[data-runtime-target="linux-x64"]')).toContainText('已就绪')
  await expect(details.locator('[data-runtime-target="linux-arm64"]')).toContainText('使用时按需下载')
  await expect(runtime).toHaveAccessibleName(/运行包已缓存/)
  await expect(runtime.getByTestId('runtime-missing')).toHaveCount(0)
})

test('connection map keeps dragging separate from selection, fitting and resetting', async ({ buddy }, testInfo) => {
  const { page, runtime } = await openRuntimeMap(buddy, true)
  const map = page.getByTestId('connection-map')
  const local = map.locator('[data-connection-kind="local"]')
  const details = page.getByTestId('connection-details')
  await expect(runtime).toBeVisible()
  await page.screenshot({ animations: 'disabled', path: testInfo.outputPath('map-default.png') })
  const start = await local.boundingBox()
  const x = start.x + start.width / 2
  const y = start.y + start.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x - 63, y + 42, { steps: 6 })
  await expect.poll(async () => (await local.boundingBox()).x).toBeLessThan(start.x - 55)
  await page.screenshot({ animations: 'disabled', path: testInfo.outputPath('map-drag.png') })
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect.poll(async () => (await local.boundingBox()).x).toBeCloseTo(start.x, 0)
  await page.keyboard.down('Alt')
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 20, y + 10, { steps: 5 })
  await page.mouse.up()
  await page.keyboard.up('Alt')
  expect(Math.abs((await local.boundingBox()).x - start.x - 20)).toBeLessThanOrEqual(1)
  await expect(details).toBeHidden()
  await map.getByRole('button', { name: '放大' }).click()
  await map.getByRole('button', { name: '适应画布' }).click()
  await expect(map.getByText('100%')).toBeVisible()
  await expect(local).toBeInViewport({ ratio: 0.999 })
  await expect(runtime).toBeInViewport({ ratio: 0.999 })
  const cdp = await page.context().newCDPSession(page)
  try {
    const touch = (type, span) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: span ? [{ x: x - span, y }, { x: x + span, y }] : [] })
    await touch('touchStart', 45)
    await touch('touchMove', 68)
    await touch('touchEnd', 0)
    await expect(map.getByRole('button', { name: '恢复 100% 缩放' })).toHaveText('151%')
    await expect(details).toBeHidden()
  }
  finally {
    await cdp.detach()
  }
  await map.getByRole('button', { name: '恢复自动布局' }).click()
  await expect.poll(async () => (await local.boundingBox()).x).toBeCloseTo(start.x, 0)
  await local.press('Enter')
  await expect(details).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(details).toBeHidden()
})

test('connection map scrolls to search results on both sides without hiding devices', async ({ buddy }, testInfo) => {
  const instance = await buddy.createInstance('connection-map-scroll')
  const desktop = await instance.launch({ storageAuthority: 'sqlite' })
  const { page } = desktop
  await desktop.app.evaluate(({ ipcMain }) => {
    const devices = 'lexora:buddy:private-network:devices'
    const hosts = 'lexora:app:ssh:list-hosts'
    ipcMain.removeHandler(devices)
    ipcMain.handle(devices, () => Array.from({ length: 12 }, (_, i) => ({ deviceId: `test-${i}`, state: 'active', name: `Phone ${i + 1}`, routes: [] })))
    ipcMain.removeHandler(hosts)
    ipcMain.handle(hosts, () => Array.from({ length: 20 }, (_, i) => ({ alias: `build-${i + 1}`, binding: String(i).padStart(64, '0'), enabled: true, available: true, target: 'linux-x64' })))
  })
  await page.locator('#desktop-app-sidebar nav').getByRole('button', { name: '连接', exact: true }).click()
  const map = page.getByTestId('connection-map')
  const phones = map.locator('[data-connection-kind="mobile"]')
  const hosts = map.locator('[data-connection-kind="ssh"]')
  const search = page.getByRole('textbox', { name: '在图中查找' })
  await expect(phones).toHaveCount(12)
  await expect(hosts).toHaveCount(20)
  await expect(phones.first()).toBeInViewport({ ratio: 1 })
  await expect(hosts.last()).not.toBeInViewport()
  await map.hover({ position: { x: 50, y: 100 } })
  await page.mouse.wheel(0, 360)
  await expect(hosts.first()).not.toBeInViewport()
  await expect(map.locator('[data-connection-kind="runtime"]')).toBeInViewport({ ratio: 1 })
  await search.fill('build-20')
  await expect(hosts.last()).toBeInViewport({ ratio: 1 })
  await expect(phones.last()).toBeInViewport({ ratio: 1 })
  await expect(map.locator('[data-connection-kind="local"]')).toBeInViewport({ ratio: 1 })
  await search.press('Escape')
  await page.screenshot({ animations: 'disabled', path: testInfo.outputPath('map-scrolled.png') })
  await map.getByRole('button', { name: '放大' }).click()
  await search.fill('Phone 1')
  await expect(phones.first()).toBeInViewport({ ratio: 0.999 })
  await search.press('ArrowUp')
  await expect(phones.last()).toBeInViewport({ ratio: 0.999 })
  await search.press('Enter')
  await expect(page.getByTestId('connection-details')).toContainText('Phone 12')
  await page.keyboard.press('Escape')
  await map.getByRole('button', { name: '恢复自动布局' }).click()
  await expect(hosts.first()).toBeInViewport({ ratio: 1 })
  await map.getByRole('button', { name: '适应画布' }).click()
  await expect(hosts.first()).toBeInViewport({ ratio: 0.999 })
  await expect(hosts.last()).toBeInViewport({ ratio: 0.999 })
  await expect(phones).toHaveCount(12)
  await expect(hosts).toHaveCount(20)
  expect(desktop.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('connection map context menu opens standalone terminal and task windows without adding detail buttons', async ({ buddy }, testInfo) => {
  const instance = await buddy.createInstance('connection-node-actions')
  const desktop = await instance.launch({ storageAuthority: 'sqlite' })
  const { app, page } = desktop
  await app.evaluate(({ ipcMain }) => {
    const hosts = 'lexora:app:ssh:list-hosts'
    const devices = 'lexora:buddy:private-network:devices'
    ipcMain.removeHandler(hosts)
    ipcMain.handle(hosts, () => [
      { alias: 'build-box', binding: 'a'.repeat(64), address: 'dev@build.example.test:22', enabled: true, available: true, target: 'linux-x64' },
      { alias: 'paused-box', binding: 'b'.repeat(64), address: 'dev@paused.example.test:22', enabled: false, available: true, target: 'linux-x64' },
    ])
    ipcMain.removeHandler(devices)
    ipcMain.handle(devices, () => [{ deviceId: 'phone-1', state: 'active', name: 'Pixel 9', routes: [] }])
  })
  const nav = page.locator('#desktop-app-sidebar nav')
  await nav.getByRole('button', { name: '连接', exact: true }).click()
  const map = page.getByTestId('connection-map')
  const details = page.getByTestId('connection-details')
  const local = map.locator('[data-connection-kind="local"]')
  const runtime = map.locator('[data-connection-kind="runtime"]')
  const phone = map.locator('[data-connection-kind="mobile"]')
  const activeSsh = map.getByRole('button', { name: /build-box/ })
  const disabledSsh = map.getByRole('button', { name: /paused-box/ })
  await expect(activeSsh).toBeVisible()

  await local.click()
  await expect(details).toBeVisible()
  await expect(details.getByRole('button', { name: '新建终端' })).toHaveCount(0)
  await expect(details.getByRole('button', { name: '新建任务' })).toHaveCount(0)
  await activeSsh.press('Enter')
  await expect(details).toContainText('build-box')
  await expectBesideDetails(activeSsh, details)
  await expect(details.getByRole('button', { name: '新建终端' })).toHaveCount(0)
  await expect(details.getByRole('button', { name: '新建任务' })).toHaveCount(0)
  await page.keyboard.press('Escape')

  await runtime.click({ button: 'right' })
  await expect(page.locator('.n-dropdown-menu')).toHaveCount(0)
  await phone.click({ button: 'right' })
  await expect(page.locator('.n-dropdown-menu')).toHaveCount(0)

  const menu = page.locator('.n-dropdown-menu')
  async function dismissInPlace(dismiss) {
    await expect(menu).toHaveCSS('opacity', '1')
    const motion = await menu.evaluateHandle((element) => {
      const start = element.getBoundingClientRect()
      const result = { maxDistance: 0 }
      function sample() {
        const rect = element.getBoundingClientRect()
        if (!rect.width || !rect.height)
          return
        if (Number(getComputedStyle(element).opacity) > 0)
          result.maxDistance = Math.max(result.maxDistance, Math.hypot(rect.x - start.x, rect.y - start.y))
        requestAnimationFrame(sample)
      }
      requestAnimationFrame(sample)
      return result
    })
    await dismiss()
    await expect(menu).toHaveCount(0)
    expect((await motion.jsonValue()).maxDistance).toBeLessThan(2)
    await motion.dispose()
  }

  await disabledSsh.click({ button: 'right' })
  await expect(menu).toBeVisible()
  await expect(menu.locator('.n-dropdown-option-body--disabled')).toHaveCount(2)
  await dismissInPlace(() => page.keyboard.press('Escape'))

  await activeSsh.click({ button: 'right' })
  await expect(menu).toBeVisible()
  await page.screenshot({ animations: 'disabled', path: testInfo.outputPath('connection-context-menu-light.png') })
  await menu.getByText('新建任务', { exact: true }).click()
  const spaceDialog = page.locator('.desktop-space-dialog')
  await expect(spaceDialog).toBeVisible()
  await expect(spaceDialog.locator('.desktop-space-dialog__ssh')).toContainText('build-box')
  await page.keyboard.press('Escape')
  await expect(spaceDialog).toHaveCount(0)

  const terminalWindowPromise = app.waitForEvent('window')
  await local.click({ button: 'right' })
  await dismissInPlace(() => menu.getByText('新建终端', { exact: true }).click())
  const terminalWindow = await terminalWindowPromise
  await expect(terminalWindow.locator('[data-content-window="terminal"]')).toBeVisible()
  await expect(terminalWindow.getByTestId('device-terminal-title')).toBeVisible()
  await expect(terminalWindow.getByTestId('terminal-surface')).toHaveAttribute('data-state', 'ready', { timeout: 15000 })
  await terminalWindow.screenshot({ animations: 'disabled', path: testInfo.outputPath('device-terminal-window.png') })

  await nav.getByRole('button', { name: '伙伴', exact: true }).click()
  await expect(terminalWindow.getByTestId('terminal-surface')).toHaveAttribute('data-state', 'ready')
  await terminalWindow.getByTestId('content-window-close').click()
  await expect(terminalWindow.getByText('结束终端会话？')).toBeVisible()
  await terminalWindow.getByRole('button', { name: '取消', exact: true }).click()
  await expect(terminalWindow.getByTestId('terminal-surface')).toBeVisible()
  const terminalClosed = terminalWindow.waitForEvent('close')
  await terminalWindow.getByTestId('content-window-close').click()
  await terminalWindow.getByRole('button', { name: '结束会话', exact: true }).click()
  await terminalClosed

  await nav.getByRole('button', { name: '连接', exact: true }).click()
  const taskWindowPromise = app.waitForEvent('window')
  await local.click({ button: 'right' })
  await dismissInPlace(() => menu.getByText('新建任务', { exact: true }).click())
  const taskWindow = await taskWindowPromise
  await expect(taskWindow.locator('[data-content-window="task"]')).toBeVisible()
  await expect(page.getByTestId('connection-map')).toBeVisible()
  const taskClosed = taskWindow.waitForEvent('close')
  await taskWindow.getByTestId('content-window-close').click()
  await taskClosed

  await page.evaluate(() => window.lexoraDesktop.themes.request({ action: 'preference', preference: { id: 'lexora.themes.classic-dark' } }))
  await expect(page.locator('html')).toHaveAttribute('data-buddy-theme', 'dark')
  await activeSsh.click({ button: 'right' })
  await expect(menu).toBeVisible()
  await page.screenshot({ animations: 'disabled', path: testInfo.outputPath('connection-context-menu-dark.png') })
  expect(desktop.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

async function pairedTransport(qr) {
  const url = new URL(qr.endpoint)
  const socket = connect({ host: url.hostname, port: Number(url.port), rejectUnauthorized: false })
  await once(socket, 'secureConnect')
  const peer = socket.getPeerCertificate()
  socket.destroy()
  const certificate = new X509Certificate(peer.raw)
  const pin = `sha256/${createHash('sha256').update(certificate.publicKey.export({ type: 'spki', format: 'der' })).digest('base64')}`
  expect(pin).toBe(qr.spkiPin)

  async function openRpc(bearer) {
    const rpc = new WebSocket(`${qr.endpoint.replace('https:', 'wss:')}/v1/rpc`, { ca: certificate.toString(), headers: { Authorization: `Bearer ${bearer}` } })
    await once(rpc, 'open')
    return rpc
  }
  async function call(path, body, bearer) {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const headers = bearer ? { Authorization: `Bearer ${bearer}` } : {}
    if (payload !== undefined)
      Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
    const req = request(`${qr.endpoint}${path}`, { method: payload === undefined ? 'GET' : 'POST', ca: certificate.toString(), headers })
    const received = once(req, 'response')
    req.end(payload)
    const [response] = await received
    const chunks = []
    for await (const chunk of response)
      chunks.push(chunk)
    if (response.statusCode === 204)
      return
    if (response.statusCode !== 200)
      throw new Error(`${path}: HTTP ${response.statusCode}`)
    return JSON.parse(Buffer.concat(chunks).toString())
  }
  return { call, openRpc }
}
