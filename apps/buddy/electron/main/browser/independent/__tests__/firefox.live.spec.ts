import type { ChildProcess, SpawnOptions } from 'node:child_process'
import type { ServerResponse } from 'node:http'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync } from 'node:fs'
import { mkdir, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { isAbsolute, join } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { expect, it, vi } from 'vitest'
import { BrowserHost } from '../../BrowserHost'
import { createIndependentBackend } from '../createIndependentBackend'

// Only the native chooser and location of the dedicated test build are substituted. Boot with
// the production profile, flags and BiDi endpoint; X11 input stands in for the user, not the driver.
const fixture = vi.hoisted(() => ({
  prompt: vi.fn<(options: { message: string, detail: string }) => Promise<{ response: number }>>(),
  child: undefined as ChildProcess | undefined,
  profile: '',
}))
vi.mock('electron', () => ({ app: { getLocale: () => 'en' }, dialog: { showMessageBox: fixture.prompt } }))
vi.mock('node:fs/promises', async (load) => {
  const original = await load<typeof import('node:fs/promises')>()
  return {
    ...original,
    access: (path: string, mode: number) => original.access(path === '/usr/bin/firefox' ? process.env.LEXORA_TEST_FIREFOX! : path, mode),
  }
})
vi.mock('node:child_process', async (load) => {
  const original = await load<typeof import('node:child_process')>()
  return {
    ...original,
    spawn(path: string, args: string[], options: SpawnOptions) {
      if (!process.env.LEXORA_TEST_FIREFOX || path !== '/usr/bin/firefox' || fixture.child || !args.includes('-profile') || !args.includes('-no-remote'))
        throw new Error('Only the isolated test build may run')
      fixture.profile = args[args.indexOf('-profile') + 1]
      for (const key of ['HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME'])
        expect(options.env?.[key]).toBe(fixture.profile)
      expect(options.env?.XDG_RUNTIME_DIR).toBe(process.env.TMPDIR)
      expect(options.env?.DISPLAY).toBe(process.env.DISPLAY)
      expect(args.at(-1)).toBe('about:blank')
      appendFileSync(join(fixture.profile, 'user.js'), `
        user_pref("network.proxy.type", 1);
        user_pref("network.proxy.http", "127.0.0.1");
        user_pref("network.proxy.http_port", 1);
        user_pref("network.proxy.ssl", "127.0.0.1");
        user_pref("network.proxy.ssl_port", 1);
        user_pref("network.proxy.no_proxies_on", "127.0.0.1");
        user_pref("network.connectivity-service.enabled", false);
        user_pref("network.captive-portal-service.enabled", false);
        user_pref("network.dns.disablePrefetch", true);
        user_pref("network.prefetch-next", false);
      `)
      fixture.child = original.spawn(process.env.LEXORA_TEST_FIREFOX, args, options)
      return fixture.child
    },
  }
})

const run = promisify(execFile)
const root = process.env.LEXORA_FIREFOX_XVFB_ROOT
const binary = process.env.LEXORA_TEST_FIREFOX

it.skipIf(!root || !binary).each(['revoke', 'disconnect'])('uses the production Firefox BiDi path in an isolated runtime (%s)', async (end) => {
  if (!root || !binary || !isAbsolute(root) || !isAbsolute(binary) || !/^:\d+$/.test(process.env.DISPLAY ?? '') || !process.env.XAUTHORITY?.includes('xvfb-run.') || process.env.WAYLAND_DISPLAY)
    throw new Error('Expected a dedicated xvfb-run display, fresh output directory and isolated Firefox executable')
  fixture.prompt.mockReset()
  const temporary = join(root, `temporary-${end}`)
  await mkdir(temporary, { mode: 0o700 })
  vi.stubEnv('TMPDIR', temporary)
  vi.stubEnv('DBUS_SESSION_BUS_ADDRESS', '')
  vi.stubEnv('XDG_RUNTIME_DIR', temporary)
  let loads = 0
  let ready = 0
  let keystrokes = 0
  let childKeys = 0
  let framed = false
  let stream: ServerResponse | undefined
  const server = createServer((request, response) => {
    if (request.url === '/stream') {
      stream = response
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
      response.write(': connected\n\n')
      return
    }
    if (request.url === '/ready')
      ready++
    if (request.url === '/key')
      keystrokes++
    if (request.url === '/frame-key')
      childKeys++
    if (request.url === '/framed' || request.url === '/cleared')
      framed = request.url === '/framed'
    if (request.url === '/child') {
      response.setHeader('Content-Type', 'text/html; charset=utf-8')
      response.end(`<input id="field"><script>onload=()=>{document.querySelector('input').focus();fetch('/framed')};onkeydown=()=>fetch('/frame-key')</script>`)
      return
    }
    if (!request.url?.startsWith('/original')) {
      response.writeHead(204).end()
      return
    }
    loads++
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    response.end(`<title>Original fixture</title><main><h1>Firefox document</h1>
      <p>Visible phrase</p><label>Secret <input type="password" value="private-password"></label>
      <textarea>private-textarea</textarea><div contenteditable>private-editor</div><p hidden>private-hidden</p>
      <a href="/destination?token=private-link">Example link</a><table><tr><td>Data cell</td></tr></table></main>
      <script>
        onkeydown = () => fetch('/key');
        onload = () => {
          const source = new EventSource('/stream');
          source.onopen = () => fetch('/ready');
          source.onmessage = ({data}) => {
            if (data === 'reload') location.reload();
            if (data === 'frame') {
              const frame = document.createElement('iframe');
              frame.src = '/child';
              document.body.append(frame);
            }
            if (data === 'clear') { document.querySelector('iframe').remove(); fetch('/cleared') }
          }
        }
      </script>`)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('Expected loopback site')
  const url = `http://127.0.0.1:${address.port}/original?token=private-url`
  const host = new BrowserHost({ backends: { firefox: createIndependentBackend } })
  const { runtime } = host
  const owner = { runId: randomUUID(), buddyId: 'fixture', turn: { generation: 1, branchId: 'main' } }
  const scope = { conversationId: randomUUID(), owner }
  const authorize = vi.fn(async (actual: string) => {
    if (actual !== url)
      throw new Error('Expected only the controlled site')
  })
  const request = { authorize, signal: AbortSignal.timeout(40_000) }
  const x11 = async (...args: string[]) => (await run('/usr/bin/xdotool', args, { timeout: 3_000 })).stdout.trim()
  async function focus() {
    const pid = String(fixture.child!.pid)
    const window = await vi.waitFor(async () => {
      const found = await x11('search', '--all', '--onlyvisible', '--pid', pid, '--name', 'Firefox')
      if (!/^\d+$/.test(found))
        throw new Error('Expected exactly one test Firefox window')
      return found
    }, { timeout: 5_000 })
    await x11('windowfocus', '--sync', window)
    expect(await x11('getwindowfocus', 'getwindowpid')).toBe(pid)
  }
  async function open() {
    const previous = ready
    await focus()
    await x11('key', '--clearmodifiers', 'ctrl+l')
    await x11('type', '--delay', '1', url)
    await x11('key', 'Return')
    await vi.waitFor(() => expect(ready).toBeGreaterThan(previous), { timeout: 5_000 })
  }
  async function reload() {
    const previous = ready
    stream!.write('data: reload\n\n')
    await vi.waitFor(() => expect(ready).toBeGreaterThan(previous), { timeout: 5_000 })
  }
  let changeDuringConsent = false
  fixture.prompt.mockImplementation(async ({ message, detail }) => {
    if (message.startsWith('Open the page') && !loads)
      await open()
    if (message.startsWith('Allow this task') && changeDuringConsent)
      await reload()
    expect(detail).not.toContain('private-')
    return { response: 1 }
  })
  const select = async () => {
    const [ref] = await runtime.discoverForUser('firefox', scope.conversationId)
    expect(ref).toMatchObject({ title: 'Original fixture', origin: new URL(url).origin })
    const { tabId, referenceId, browser: { source, instanceId, generation } } = ref
    expect(runtime.isReferenceCurrent(referenceId, scope.conversationId)).toBe(true)
    expect(runtime.isReferenceCurrent(referenceId, 'another-task')).toBe(false)
    return { ...scope, tabId, referenceId, browser: { source, instanceId, generation } }
  }
  const attach = async () => {
    const selection = await select()
    const [tab] = await runtime.workspace({ ...selection, action: 'discover' })
    if (!('target' in tab))
      throw new Error('Expected a user tab')
    expect(JSON.stringify(tab)).not.toContain('private-')
    const { target, tabId } = tab
    const claimed = await runtime.workspace({ ...scope, action: 'claim', tabId, target, referenceId: selection.referenceId }, authorize, request.signal)
    expect(claimed).toMatchObject([{ tabId, canControl: true, userTab: true, browser: { source: 'firefox' } }])
    expect(runtime.isReferenceCurrent(selection.referenceId, scope.conversationId)).toBe(false)
    return { sessionId: target.sessionId, pageId: target.pageId, owner: { ...owner, tabId } }
  }
  async function expectReleased() {
    await vi.waitFor(() => expect(runtime.externalUsage.count).toBe(0), { timeout: 5_000 })
    expect(await runtime.workspace({ ...scope, action: 'list' })).toEqual([])
  }
  try {
    await runtime.workspace({ ...scope, action: 'begin', allowUserTabs: true }, authorize)
    const params = await attach()
    expect(authorize).toHaveBeenCalledOnce()
    if (end === 'revoke') {
      const prompts = fixture.prompt.mock.calls.length
      await runtime.revokeSource('firefox')
      expect(runtime.externalUsage).toEqual({ count: 0, retiring: false })
      await expect(runtime.workspace({ ...scope, action: 'discover', browser: { source: 'firefox' } })).rejects.toMatchObject({ code: 'BROWSER_TARGET_UNAUTHORIZED' })
      expect(fixture.prompt).toHaveBeenCalledTimes(prompts)
      await expectReleased()
      await expect(async () => runtime.read(params, request)).rejects.toThrow()
      await focus()
      await x11('key', 'x')
      await vi.waitFor(() => expect(keystrokes).toBeGreaterThan(0))
      expect(loads).toBe(1)
      await runtime.workspace({ ...scope, action: 'finish' })
      return
    }
    await expect(runtime.read(params, { authorize: () => Promise.reject(new Error('denied')) })).rejects.toMatchObject({ code: 'BROWSER_NAVIGATION_BLOCKED' })
    const observation = await runtime.observe(params, request)
    expect(observation.elements).toContainEqual(expect.objectContaining({ name: 'Firefox document', role: 'heading' }))
    const content = await runtime.read(params, request)
    const links = await runtime.read({ ...params, mode: 'links' }, request)
    const tables = await runtime.read({ ...params, mode: 'tables' }, request)
    expect(content.items).toContainEqual({ kind: 'text', text: 'Visible phrase' })
    expect(links.items).toContainEqual(expect.objectContaining({ text: 'Example link', urlRedacted: true }))
    expect(tables.items).toContainEqual(expect.objectContaining({ cells: ['Data cell'] }))
    expect(JSON.stringify({ observation, content, links, tables })).not.toContain('private-')
    await expect(runtime.validateAction({ ...params, documentRevision: observation.documentRevision, observationId: observation.observationId, action: { kind: 'navigate', url } })).rejects.toMatchObject({ code: 'BROWSER_CAPABILITY_UNAVAILABLE' })
    const lease = await runtime.acquireControl(params)
    const waited = await runtime.act({ ...lease, documentRevision: observation.documentRevision, observationId: observation.observationId, action: { kind: 'wait', condition: 'text-visible', text: 'Visible phrase', timeoutMs: 1_000 } }, request)
    expect(waited.receipt.evidence).toEqual(['wait-satisfied'])
    await runtime.releaseControl(lease)
    await expect(runtime.close(params)).rejects.toMatchObject({ code: 'BROWSER_CONTROL_REQUIRED' })
    await runtime.workspace({ ...scope, action: 'show', tabId: params.owner.tabId })
    await runtime.workspace({ ...scope, action: 'release', tabId: params.owner.tabId })
    await expectReleased()
    const pending = await select()
    expect(loads).toBe(1)
    const calls = fixture.prompt.mock.calls.length
    await focus()
    await x11('key', 'x')
    await vi.waitFor(() => expect(keystrokes).toBeGreaterThan(0))
    await vi.waitFor(() => expect(runtime.isReferenceCurrent(pending.referenceId, scope.conversationId)).toBe(false))
    await expect(runtime.workspace({ ...pending, action: 'discover' })).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
    expect(fixture.prompt).toHaveBeenCalledTimes(calls)
    changeDuringConsent = true
    await expect(select()).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
    changeDuringConsent = false
    const controlled = await attach()
    await focus()
    await x11('key', 'z')
    await expectReleased()
    await expect(async () => runtime.read(controlled, request)).rejects.toThrow()
    const second = await attach()
    await reload()
    await expectReleased()
    await expect(async () => runtime.observe(second, request)).rejects.toThrow()
    expect(loads).toBe(3)
    const third = await attach()
    stream!.write('data: frame\n\n')
    await vi.waitFor(() => expect(framed).toBe(true))
    await expectReleased()
    await focus()
    await x11('key', 'y')
    await vi.waitFor(() => expect(childKeys).toBeGreaterThan(0))
    await expect(async () => runtime.read(third, request)).rejects.toThrow()
    await expect(select()).rejects.toMatchObject({ code: 'BROWSER_CAPABILITY_UNAVAILABLE' })
    stream!.write('data: clear\n\n')
    await vi.waitFor(() => expect(framed).toBe(false))
    const fourth = await attach()
    await runtime.cancelExecution(scope.conversationId, fourth.owner)
    await expectReleased()
    const fifth = await attach()
    fixture.child!.kill('SIGTERM')
    await expectReleased()
    await expect(async () => runtime.read(fifth, request)).rejects.toThrow()
    await runtime.workspace({ ...scope, action: 'finish' })
  }
  finally {
    host.dispose()
    await host.whenIdle()
    server.closeAllConnections()
    server.close()
    const child = fixture.child
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'close')
      child.kill('SIGTERM')
      await exited
    }
    vi.unstubAllEnvs()
    if (fixture.profile)
      await vi.waitFor(async () => expect(await stat(fixture.profile).catch(() => null)).toBeNull(), { timeout: 5_000 })
    fixture.child = undefined
    fixture.profile = ''
    await rm(temporary, { recursive: true, force: true })
  }
}, 55_000)
