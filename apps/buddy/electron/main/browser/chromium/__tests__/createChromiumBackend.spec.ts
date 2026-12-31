import type { BrowserBackendContext } from '../../runtime/BrowserBackend'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { isAbsolute, join } from 'node:path'
import process from 'node:process'
import { expect, it, vi } from 'vitest'
import { BrowserHostError } from '../../BrowserHostError'
import { BrowserExecution } from '../../runtime/BrowserExecution'
import { BrowserTargetRouter } from '../../runtime/BrowserTargetRouter'
import { BrowserTaskBindings } from '../../runtime/BrowserTaskBindings'
import { ChromiumConnection } from '../ChromiumConnection'
import { chooseExistingPage } from '../chromiumConsent'
import { createChromiumBackend } from '../createChromiumBackend'

const dialogs = vi.hoisted(() => ({
  showMessageBox: vi.fn<({ detail }: { detail: string }) => Promise<{ response: number }>>(),
  showOpenDialog: vi.fn<() => Promise<{ canceled: boolean, filePaths: string[] }>>(),
}))
vi.mock('electron', () => ({ app: { getLocale: () => 'en' }, dialog: dialogs }))

function caller(): BrowserBackendContext {
  return {
    sessionId: randomUUID(),
    pageId: randomUUID(),
    signal: new AbortController().signal,
    authorize: async () => {},
    onDispatch: vi.fn(),
    assertCurrent: vi.fn(),
    revoke: vi.fn(),
  }
}

it('does not discover browsers automatically, accept model endpoints, or fall back after rejection', async () => {
  const backend = createChromiumBackend()
  const { signal } = new AbortController()
  expect(dialogs.showMessageBox).not.toHaveBeenCalled()
  await expect(backend.list(signal, { instanceId: 'ws://127.0.0.1:9222' })).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
  dialogs.showMessageBox.mockResolvedValueOnce({ response: 0 })
  await expect(backend.list(signal)).rejects.toMatchObject({ code: 'BROWSER_TARGET_UNAUTHORIZED' })
  expect(dialogs.showOpenDialog).not.toHaveBeenCalled()
  dialogs.showMessageBox.mockResolvedValueOnce({ response: 4 })
  dialogs.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['ws://127.0.0.1:9222/devtools/browser/abc'] })
  await expect(backend.list(signal)).rejects.toMatchObject({ code: 'BROWSER_SOURCE_UNAVAILABLE' })
  await backend.dispose()
})

it('never guesses between personal tabs with indistinguishable redacted labels', async () => {
  const targets = ['a', 'b'].map(targetId => ({
    targetId,
    type: 'page',
    title: 'Invoice',
    attached: false,
    url: `https://fixture.invalid/order?token=${targetId}`,
  }))
  dialogs.showMessageBox.mockResolvedValueOnce({ response: 1 })
  await expect(chooseExistingPage(targets, new AbortController().signal)).rejects.toMatchObject({ code: 'BROWSER_TARGET_AMBIGUOUS' })
  expect(dialogs.showMessageBox.mock.lastCall![0].detail).not.toContain('token=')
})

// Opt in only under a dedicated Xvfb display, with a per-run, empty artifact directory.
const root = process.env.LEXORA_CHROMIUM_XVFB_ROOT

it.skipIf(!root)('reads only a locally selected live Chromium document and releases it on takeover, navigation and closure', async () => {
  if (!root || !isAbsolute(root) || !/^:\d+$/.test(process.env.DISPLAY ?? ''))
    throw new Error('Expected an isolated Xvfb run')
  const profile = join(root, 'fresh-profile')
  await mkdir(profile, { mode: 0o700 })
  const path = join(profile, 'DevToolsActivePort')
  let loads = 0
  let childUrl = ''
  let childInputs = 0
  const server = createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    if (request.url === '/child')
      return response.end(`<body><script>addEventListener('pointerdown', () => fetch('/child-input'))</script>Child frame</body>`)
    if (request.url === '/child-input') {
      childInputs++
      return response.end()
    }
    if (request.url === '/original')
      loads++
    response.end(`<title>${request.url === '/original' ? 'Shared fixture' : 'Private fixture'}</title>
      <main><h1>Existing content</h1><label>Draft<input value="retained"></label></main>
      <div style="margin-top:3000px" id="offscreen">Bottom</div>
      <script>window.scrollEvents = 0; addEventListener('scroll', () => scrollEvents++)</script>
      ${childUrl ? `<iframe style="position:fixed;left:300px;top:20px;width:200px;height:120px" src="${childUrl}"></iframe>` : ''}`)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('Expected loopback listener')
  const origin = `http://127.0.0.1:${address.port}`
  const browser = spawn(process.env.LEXORA_CHROMIUM_TEST_BRAND === 'chrome' ? '/usr/bin/google-chrome-stable' : '/usr/bin/chromium', [
    `--user-data-dir=${profile}`,
    '--ozone-platform=x11',
    '--remote-debugging-port=0',
    '--disable-background-networking',
    '--disable-sync',
    '--no-first-run',
    '--disable-default-apps',
    '--disable-extensions',
    '--no-default-browser-check',
    '--password-store=basic',
    '--disable-gpu',
    '--site-per-process',
    '--host-resolver-rules=MAP localhost 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    `${origin}/original`,
  ], {
    stdio: 'ignore',
    env: { DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY, HOME: profile, PATH: process.env.PATH, LANG: 'C' },
  })
  const exited = once(browser, 'exit')
  const backend = createChromiumBackend()
  const signal = AbortSignal.timeout(25_000)
  let control: ChromiumConnection | undefined
  try {
    await vi.waitFor(async () => expect((await stat(path)).size).toBeGreaterThan(0), { timeout: 8_000 })
    const refused = join(root, 'DevToolsActivePort')
    let upgrades = 0
    server.on('upgrade', (_, socket) => {
      upgrades++
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n')
    })
    await writeFile(refused, `${address.port}\n/devtools/browser/${randomUUID()}`, { flag: 'wx', mode: 0o600 })
    try {
      await expect(ChromiumConnection.connect(refused, signal)).rejects.toMatchObject({ code: 'BROWSER_TARGET_UNAUTHORIZED' })
      expect(upgrades).toBe(1)
    }
    finally {
      await rm(refused)
    }
    const remote = control = await ChromiumConnection.connect(path, signal)
    const tabs = async () => {
      const { targetInfos } = await remote.command('Target.getTargets', { filter: [{ type: 'page' }] }) as { targetInfos: { title: string, targetId: string, attached: boolean }[] }
      return targetInfos
    }
    const original = async () => (await tabs()).find(tab => tab.title === 'Shared fixture')
    await vi.waitFor(async () => expect(await original()).toBeDefined(), { timeout: 5_000 })
    const targetId = (await original())!.targetId
    const { browserContextId } = await remote.command('Target.createBrowserContext') as { browserContextId: string }
    await remote.command('Target.createTarget', { browserContextId, url: `${origin}/private`, background: true })
    await vi.waitFor(async () => expect((await tabs()).some(tab => tab.title === 'Private fixture')).toBe(true))
    dialogs.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [path] })
    const choose = () => dialogs.showMessageBox.mockResolvedValueOnce({ response: 4 }).mockResolvedValueOnce({ response: 1 })
    const select = async () => {
      await vi.waitFor(async () => expect((await original())?.attached).toBe(false))
      choose().mockResolvedValueOnce({ response: 1 })
      const selected = await backend.list(signal)
      expect(dialogs.showMessageBox.mock.calls.at(-2)![0].detail).not.toContain('Private fixture')
      expect(dialogs.showMessageBox.mock.lastCall![0].detail).toContain('Shared fixture')
      expect(selected).toHaveLength(1)
      expect(selected[0]).toMatchObject({ tabId: targetId, title: 'Shared fixture', url: `${origin}/original`, capabilities: { actions: [] } })
      return selected[0]!
    }
    const turns = new BrowserTaskBindings()
    const task = { conversationId: 'fixture', owner: { buddyId: 'agent', runId: 'run', turn: { branchId: 'branch', generation: 1 } } }
    const router = new BrowserTargetRouter({ chromium: createChromiumBackend }, turns, new BrowserExecution(), () => true)
    try {
      const refuse = () => Promise.reject(new BrowserHostError('BROWSER_PERMISSION_DENIED', 'denied'))
      turns.begin({ ...task, action: 'begin', allowUserTabs: true }, refuse)
      choose().mockResolvedValueOnce({ response: 1 })
      const [candidate] = await router.discover({ ...task, action: 'discover', browser: { source: 'chromium' } })
      if (!candidate || !('target' in candidate))
        throw new Error('No candidate')
      expect(JSON.stringify(candidate)).not.toContain(targetId)
      await expect(router.claim({ ...task, action: 'claim', target: candidate.target, tabId: candidate.tabId }, refuse, signal)).rejects.toMatchObject({ code: 'BROWSER_NAVIGATION_BLOCKED' })
    }
    finally {
      await router.dispose()
      turns.clear()
    }
    const denied = await select()
    await backend.discard!(denied)
    const first = await select()
    expect(first.generation).toBeGreaterThan(denied.generation)
    expect(first.instanceId).not.toBe(denied.instanceId)
    await expect(backend.attach(denied, caller())).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
    const context = caller()
    const page = await backend.attach(first, context)
    const input = { sessionId: context.sessionId, pageId: context.pageId }
    const content = await page.read!({ ...input, mode: 'text' }, context)
    expect(content.items).toContainEqual(expect.objectContaining({ text: 'Existing content' }))
    const snapshot = await page.observe(input, context)
    expect(snapshot.elements.some(element => element.value === 'retained')).toBe(true)
    expect(snapshot.elements.every(element => !element.actions.length)).toBe(true)
    const screenshot = await page.observe({ ...input, mode: 'screenshot' }, context)
    const { observationId, documentRevision } = screenshot
    const image = page.readScreenshot!({ ...input, observationId, documentRevision, screenshotId: screenshot.screenshot!.screenshotId }, context)
    expect([...image.bytes.slice(0, 4)]).toEqual([137, 80, 78, 71])
    await expect(page.observe({ ...input, mode: 'screenshot', selector: '#offscreen' }, context)).rejects.toMatchObject({ code: 'BROWSER_CAPABILITY_UNAVAILABLE' })
    await expect(page.observe({ ...input, mode: 'screenshot', fullPage: true }, context)).rejects.toMatchObject({ code: 'BROWSER_CAPABILITY_UNAVAILABLE' })
    const attachFixture = async () => (await remote.command('Target.attachToTarget', { targetId, flatten: true }) as { sessionId: string }).sessionId
    const check = await attachFixture()
    const scroll = await remote.command('Runtime.evaluate', { expression: '[scrollY, scrollEvents]', returnByValue: true }, check)
    expect(scroll).toMatchObject({ result: { value: [0, 0] } })
    await remote.command('Target.detachFromTarget', { sessionId: check })
    expect(loads).toBe(1)
    await page.detach()
    expect((await original())?.targetId).toEqual(targetId)
    expect(() => page.state()).toThrow()
    await vi.waitFor(async () => expect((await original())?.attached).toBe(false))
    choose().mockImplementationOnce(async () => {
      const sessionId = await attachFixture()
      await remote.command('Page.reload', {}, sessionId)
      await vi.waitFor(() => expect(loads).toBe(2))
      await remote.command('Target.detachFromTarget', { sessionId })
      return { response: 1 }
    })
    await expect(backend.list(signal)).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
    const reclaim = async () => {
      const target = await select()
      const owner = caller()
      const active = await backend.attach(target, owner)
      return { active, owner, sessionId: await attachFixture() }
    }
    const takeover = await reclaim()
    await remote.command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' }, takeover.sessionId)
    await vi.waitFor(() => expect(takeover.owner.revoke).toHaveBeenCalledWith('user_controlled'))
    expect(() => takeover.active.state()).toThrow()
    await remote.command('Target.detachFromTarget', { sessionId: takeover.sessionId })
    const changed = await reclaim()
    childUrl = `http://localhost:${address.port}/child`
    await remote.command('Page.reload', {}, changed.sessionId)
    await vi.waitFor(() => expect(changed.owner.revoke).toHaveBeenCalledWith('revoked'))
    expect(() => changed.active.state()).toThrow()
    await remote.command('Target.detachFromTarget', { sessionId: changed.sessionId })
    await vi.waitFor(async () => {
      const frames = await remote.command('Target.getTargets', { filter: [{ type: 'iframe' }] })
      expect(frames).toMatchObject({ targetInfos: [expect.objectContaining({ url: childUrl })] })
    })
    const childClick = async (sessionId: string) => {
      for (const type of ['mousePressed', 'mouseReleased'])
        await remote.command('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, x: 325, y: 48 }, sessionId)
      await remote.command('Target.detachFromTarget', { sessionId })
    }
    const pending = await select()
    expect(backend.isCurrent!(pending)).toBe(true)
    await childClick(await attachFixture())
    await vi.waitFor(() => expect(childInputs).toBe(1))
    await vi.waitFor(() => expect(backend.isCurrent!(pending)).toBe(false))
    await expect(backend.attach(pending, caller())).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
    const reading = await reclaim()
    await reading.active.read!({ pageId: reading.owner.pageId, sessionId: reading.owner.sessionId }, reading.owner)
    await childClick(reading.sessionId)
    await vi.waitFor(() => expect(childInputs).toBe(2))
    await vi.waitFor(() => expect(reading.owner.revoke).toHaveBeenCalledWith('user_controlled'))
    const closed = await reclaim()
    await remote.command('Target.closeTarget', { targetId })
    await vi.waitFor(() => expect(closed.owner.revoke).toHaveBeenCalledWith('closed'))
    expect(() => closed.active.state()).toThrow()
  }
  finally {
    await backend.dispose()
    control?.close()
    browser.kill('SIGTERM')
    await exited
    server.close()
    await rm(profile, { recursive: true, force: true, maxRetries: 3 })
  }
}, 30_000)
