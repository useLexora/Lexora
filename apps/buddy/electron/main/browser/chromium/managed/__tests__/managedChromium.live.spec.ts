import type { ChildProcess } from 'node:child_process'
import type { BrowserBackendContext } from '../../../runtime/BrowserBackend'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import process from 'node:process'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { launchManagedChromium } from '../launchManagedChromium'

// No display server, real browser profile, proxy or CDP port. Capture only the
// process created by this test so its exit can be asserted after revocation.
const owned = vi.hoisted(() => ({ child: undefined as ChildProcess | undefined }))
vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => process.cwd() } }))
vi.mock('node:child_process', async (load) => {
  const original = await load<typeof import('node:child_process')>()
  return {
    ...original,
    spawn(...args: Parameters<typeof original.spawn>) {
      const child = original.spawn(...args)
      if (child.spawnargs.includes('--remote-debugging-pipe'))
        owned.child = child
      return child
    },
  }
})

async function firstChild(pid: number) {
  const children = await readFile(`/proc/${pid}/task/${pid}/children`, 'utf8')
  const first = Number(children.trim().split(' ')[0])
  expect(first).toBeGreaterThan(0)
  return first
}

async function listen(server: ReturnType<typeof createServer>) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('Expected private loopback fixtures')
  return `http://127.0.0.1:${address.port}`
}

it.skipIf(process.platform !== 'linux' || process.env.LEXORA_TEST_MANAGED_CHROMIUM !== '1')('drives an isolated real Chromium page and cuts off every route on revocation', async () => {
  const blocked = createServer((_request, response) => response.end('unreachable'))
  const connected = vi.fn()
  blocked.on('connection', connected)
  const blockedSite = await listen(blocked)
  const served: string[] = []
  const stopped = vi.fn()
  const server = createServer((request, response) => {
    served.push(request.url!)
    switch (request.url) {
      case '/start': return response.writeHead(302, { location: '/page' }).end()
      case '/cross': return response.writeHead(302, { location: `${blockedSite}/redirect` }).end()
      case '/external': return response.writeHead(302, { location: 'https://denied.example/next' }).end()
      case '/file': return response.writeHead(200, { 'Content-Disposition': 'attachment; filename=test.txt' }).end('private')
      case '/delayed': return response.end('approved')
      case '/slow': return response.once('close', stopped)
      case '/page': return response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': 'img-src \'none\'' }).end(`<!doctype html>
        <link rel="icon" href="data:,"><title>Fixture</title><img src="/csp-check">
        <input id="field" style="position:fixed;left:10px;top:10px;width:140px;height:30px">
        <button id="go" style="position:fixed;left:10px;top:65px;width:140px;height:30px">Run</button>
        <script>
        const results = {};
        field.oninput = event => results.input = event.isTrusted && field.value;
        go.onclick = event => {
          results.click = event.isTrusted;
          results.popup = !!window.open('${blockedSite}/popup');
          const worker = new Worker(URL.createObjectURL(new Blob([
            "fetch('${blockedSite}/worker', {mode:'no-cors'}).then(() => postMessage('sent'), () => postMessage('denied'))"
          ], {type:'text/javascript'})));
          worker.onmessage = e => results.worker = e.data;
          const ws = new WebSocket('${blockedSite.replace('http:', 'ws:')}/socket');
          ws.onerror = () => results.socket = 'denied';
          setTimeout(async () => {
            results.delayed = await (await fetch('/delayed')).text();
            for (const url of ['/denied', '/cross', '/external', '/file', '/upload']) {
              results[url] = await fetch(url, url === '/upload' ? { method:'POST', body:'data' } : {})
                .then(() => 'sent', () => 'denied');
            }
            fetch('/slow').catch(() => {});
          }, 45);
        };
        </script>`)
      default: return response.writeHead(404).end()
    }
  })
  const turn = new AbortController()
  const origin = await listen(server)
  const approvals: string[] = []
  const context: BrowserBackendContext = {
    sessionId: 'temporary',
    pageId: 'temporary-page',
    signal: turn.signal,
    assertCurrent: () => turn.signal.throwIfAborted(),
    onDispatch: vi.fn(),
    revoke: vi.fn(),
    authorize: async (url, operation, signal, options) => {
      signal?.throwIfAborted()
      const target = new URL(url)
      approvals.push(`${options?.subresource ? 'sub' : 'main'}:${url}`)
      if (operation !== 'access' || target.origin !== origin || target.pathname === '/denied')
        throw new Error('denied')
    },
  }
  try {
    const browser = await launchManagedChromium(context, (url, init) => {
      if (new URL(url).origin !== origin)
        throw new Error('Fixture permits its own origin only')
      return fetch(url, { ...init, redirect: 'manual', credentials: 'omit' })
    })
    const socket = browser.connection
    socket.onEvent = browser.onEvent
    await socket.command('Browser.setDownloadBehavior', { behavior: 'deny' })
    const targets = await socket.command('Target.getTargets', { filter: [{ type: 'page' }] })
    const { targetInfos } = z.object({ targetInfos: z.array(z.object({ targetId: z.string(), url: z.literal('about:blank') })).length(1) }).parse(targets)
    const { sessionId } = z.object({ sessionId: z.string() }).parse(await socket.command('Target.attachToTarget', { targetId: targetInfos[0].targetId, flatten: true }))
    const command = (name: string, params?: Record<string, unknown>) => socket.command(name, params, sessionId)
    await command('Page.enable')
    await command('Page.setInterceptFileChooserDialog', { enabled: true, cancel: true })
    const { frameTree } = z.object({ frameTree: z.object({ frame: z.object({ id: z.string() }) }) }).parse(await command('Page.getFrameTree'))
    await browser.enable(sessionId, frameTree.frame.id)
    const navigation = await command('Page.navigate', { url: `${origin}/start` })
    expect(navigation).not.toHaveProperty('errorText')
    const evaluate = (expression: string) => command('Runtime.evaluate', { expression, returnByValue: true })
    await vi.waitFor(async () => expect(await evaluate('document.title')).toMatchObject({ result: { value: 'Fixture' } }))
    async function click(y: number) {
      for (const type of ['mousePressed', 'mouseReleased'])
        await command('Input.dispatchMouseEvent', { type, x: 35, y, button: 'left', clickCount: 1 })
    }
    await click(24)
    await command('Input.insertText', { text: 'real input' })
    await click(80)
    await vi.waitFor(async () => {
      expect(await evaluate('results')).toMatchObject({ result: { value: {
        'input': 'real input',
        'click': true,
        'popup': expect.any(Boolean),
        'worker': 'denied',
        'socket': 'denied',
        'delayed': 'approved',
        '/denied': 'denied',
        '/cross': 'denied',
        '/external': 'denied',
        '/file': 'denied',
        '/upload': 'denied',
      } } })
      expect(served).toContain('/slow')
    }, { timeout: 6000 })
    expect(approvals).toEqual(expect.arrayContaining([
      `main:${origin}/start`,
      `main:${origin}/page`,
      `sub:${origin}/delayed`,
      `sub:${origin}/denied`,
      'sub:https://denied.example/next',
    ]))
    expect(served).not.toContain('/denied')
    expect(served).not.toContain('/upload')
    expect(served).not.toContain('/csp-check')
    expect(owned.child?.pid).toBeGreaterThan(0)
    const supervisorPid = await firstChild(owned.child!.pid!)
    const browserPid = await firstChild(supervisorPid)
    expect(await readFile(`/proc/${browserPid}/comm`, 'utf8')).toMatch(/^chrom(?:e|ium)/)
    turn.abort()
    await Promise.all([browser.dispose(), browser.dispose()])
    expect(socket.closed.aborted).toBe(true)
    expect(owned.child!.exitCode !== null || owned.child!.signalCode !== null).toBe(true)
    await vi.waitFor(async () => {
      await expect(readFile(`/proc/${browserPid}/status`)).rejects.toMatchObject({ code: 'ENOENT' })
      // A test runner with a subreaper may keep namespace init's exit status
      // until the suite ends. It must not be a running process.
      const status = await readFile(`/proc/${supervisorPid}/status`, 'utf8').catch((error: NodeJS.ErrnoException) => error.code)
      if (status !== 'ENOENT')
        expect(status).toMatch(/^State:\s+Z\b/m)
    })
    await vi.waitFor(() => expect(stopped).toHaveBeenCalledOnce())
    expect(connected).not.toHaveBeenCalled()
  }
  finally {
    turn.abort()
    for (const current of [server, blocked]) {
      current.closeAllConnections()
      current.close()
    }
  }
}, 35_000)
