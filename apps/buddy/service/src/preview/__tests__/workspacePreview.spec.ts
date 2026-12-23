import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { IncomingMessage, RequestOptions, Server } from 'node:http'
import type { BuddyExecutionProfile } from '../../../../shared/permissions/executionProfile'
import type { LinuxWorkspace } from '../../../../shared/spaces/linuxWorkspace'
import type { BuddyExtensionRunContext } from '../../agent/extensions/BuddyExtensionRunContext'
import type { LinuxSessionWorkspace } from '../../spaces/LinuxSessionWorkspace'
import { createHash } from 'node:crypto'
import { copyFile, link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { createConnection } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { buffer } from 'node:stream/consumers'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import bootstrap from '../../../../platform/linuxWorkspace/workspace-runtime.sh?raw'
import * as runtime from '../../../../platform/linuxWorkspace/workspaceRuntime'
import * as supervisor from '../../../../platform/process/supervisedShellProcess'
import { PermissionEngine } from '../../permissions/PermissionEngine'
import { BuddyServiceError } from '../../rpc/runtimeRequest'
import { createWorkspacePreviewCapability } from '../workspacePreviewCapability'

const localTransport = vi.hoisted(() => (_host: unknown, script: string, args: string[]) => {
  if (args[0] !== 'shell')
    throw new Error('Unexpected transport')
  return { binary: '/bin/sh', args: ['-c', script, 'test-preview', ...args], env: { HOME: args[4] } }
})
vi.mock('../../../../platform/ssh/sshTransport', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../platform/ssh/sshTransport')>(),
  sshCommand: localTransport,
}))
vi.mock('../../../../platform/wsl/wslTransport', () => ({ wslCommand: localTransport, listWslDistributions: vi.fn() }))

const name = 'lexora_workspace_preview'
const release = { target: process.arch === 'arm64' ? 'linux-arm64' : 'linux-x64', version: '1.0.0', sha256: '1'.repeat(64) } as const
const sha = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const serve = { action: 'serve', directory: 'dist' }

async function installFixture(home: string) {
  const root = join(home, '.local/share/lexora/workspace-runtime/versions', release.sha256)
  await mkdir(join(root, 'search-tools'), { recursive: true })
  const control = 'lexora-buddy-process-control'
  await copyFile(process.env.LEXORA_BUDDY_PROCESS_CONTROL!, join(root, control))
  await writeFile(join(root, 'target'), release.target)
  await writeFile(join(root, 'version'), release.version)
  const stub = '#!/bin/sh\nexit 1\n'
  const helpers = ['lexora-buddy-file-reader', 'lexora-buddy-terminal', 'search-tools/rg', 'search-tools/fd']
  for (const file of helpers)
    await writeFile(join(root, file), stub, { mode: 0o700 })
  const manifest = `${sha(await readFile(join(root, control)))}  ${control}\n${helpers.map(file => `${sha(stub)}  ${file}\n`).join('')}`
  await writeFile(join(root, 'files.sha256'), manifest)
  await writeFile(join(root, '.manifest.sha256'), `${sha(manifest)}  files.sha256\n`)
}

async function fixture(kind: 'SSH' | 'WSL' = 'SSH') {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'lexora-preview-')))
  const cwd = join(home, '项目 space')
  const dist = join(cwd, 'dist')
  const connection = new AbortController()
  const turn = new AbortController()
  const session = new AbortController()
  const run: BuddyExtensionRunContext = {
    runId: 'run',
    signal: turn.signal,
    onRelease: new Set(),
    flushProjectedEvents: async () => {},
    onToolExecutionAuthorized: async () => {},
  }
  const state = { run, profile: 'workspace_write' as BuddyExecutionProfile }
  const { uid, username: user } = userInfo()
  const account = { home, user, uid }
  const workspace: LinuxWorkspace = kind === 'SSH'
    ? { ...account, alias: 'preview-test', identity: '2'.repeat(64) }
    : { ...account, distributionName: 'PreviewTest', distributionId: '139fbadf-5394-4c44-ab33-4bd60977cdab' }
  const target = {
    bootstrap,
    workspace,
    signal: connection.signal,
    runtime: 'alias' in workspace
      ? { ssh: workspace, uid, release }
      : { distribution: { id: workspace.distributionId, name: workspace.distributionName }, uid, release },
    authorizeDispatch: async () => {},
  }
  const binding = { spaceId: 'space', primaryDirectoryBinding: { id: 'main', revision: 1 }, additionalDirectoryBindings: [] }
  const sessionWorkspace = { binding, environment: { ...workspace, cwd }, shellTarget: async () => target }
  const capability = createWorkspacePreviewCapability({
    workspace: sessionWorkspace as unknown as LinuxSessionWorkspace,
    getRunContext: () => state.run,
    getProfile: () => state.profile,
    signal: session.signal,
  })
  const supervisors = vi.spyOn(runtime, 'spawnLinuxShellSupervisor')
  onTestFinished(async () => {
    try {
      await capability.dispose?.()
      expect(run.onRelease?.size).toBe(0)
      for (const child of supervisors.mock.results) {
        if (child.type === 'return')
          expect(child.value.exitCode ?? child.value.signalCode).not.toBeNull()
      }
    }
    finally {
      supervisors.mockRestore()
      await rm(home, { recursive: true, force: true })
    }
  })
  await mkdir(dist, { recursive: true })
  await writeFile(join(dist, 'index.html'), '<h1>目标</h1>')
  if (process.platform === 'linux')
    await installFixture(home)
  const tools: ToolDefinition[] = []
  await capability.extension.factory({ registerTool: (tool: ToolDefinition) => tools.push(tool) } as never)
  const tool = tools[0]!
  const execute = (input: Record<string, unknown>, signal?: AbortSignal) => tool.execute('call', input, signal, undefined, {} as never)
  const start = async (input: Record<string, unknown> = serve, signal?: AbortSignal) => {
    const result = await execute(input, signal)
    const { url } = result.details as { url: string }
    expect(url).toMatch(/^http:\/\/127(?:\.\d+){3}:\d+\/[a-f0-9]{48}\/$/)
    return url
  }
  const classify = (input: Record<string, unknown>) => capability.classify({ type: 'tool_call', toolName: name, toolCallId: 'call', input }, run.signal)
  return { cwd, dist, start, state, target, capability, execute, classify, run, turn, connection, session, sessionWorkspace }
}

function loseServiceReleaseReceipt() {
  const supervise = supervisor.runSupervisedShellProcess
  const settled = Promise.withResolvers<void>()
  const spy = vi.spyOn(supervisor, 'runSupervisedShellProcess').mockImplementationOnce(async (input, options) => {
    try {
      return await supervise(input, {
        ...options,
        onSettlement: record => options.onSettlement(record.settlement === 'released' ? { ...record, settlement: 'unknown' } : record),
      })
    }
    finally {
      settled.resolve()
    }
  })
  onTestFinished(() => {
    spy.mockRestore()
  })
  return settled.promise
}

async function listen(server: Server, port = 0) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('Missing address')
  return address.port
}

async function fetch(url: string | URL, options: Pick<RequestOptions, 'method' | 'headers'> = {}) {
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    request(url, { ...options, agent: false }, resolve).on('error', reject).end()
  })
  const body = await buffer(response)
  return { status: response.statusCode, headers: response.headers, body }
}

function sendRaw(url: string, headers: string) {
  return new Promise<string>((resolve, reject) => {
    const address = new URL(url)
    const socket = createConnection({ host: address.hostname, port: Number(address.port) })
    socket.on('error', reject)
    socket.on('connect', () => socket.write(`GET ${address.pathname} HTTP/1.1\r\n${headers}\r\nConnection: close\r\n\r\n`))
    socket.on('data', chunk => resolve(chunk.toString()))
  })
}

describe('workspace preview approval', () => {
  it.each(['SSH', 'WSL'] as const)('binds %s to one explicit scope and honors the current profile', async (kind) => {
    const f = await fixture(kind)
    const input = { action: 'open', port: 5173 }
    const approval = await f.classify(input)
    if (!approval || 'blocked' in approval)
      throw new Error('Missing classification')
    expect(approval).toMatchObject({ access: 'interaction', forceAsk: true, requireApproval: true })
    expect(approval.approval?.summary).toContain(kind)
    expect(approval.approval?.summary).toContain('127.0.0.1:5173')
    expect(approval.approval?.reuse?.source).toBeUndefined()
    const alternative = await f.classify({ ...input, port: 5174 })
    expect(alternative).not.toMatchObject({ approval: { reuse: approval.approval?.reuse } })
    const engine = new PermissionEngine({ platform: 'linux' })
    const request = { ...approval, arguments: input, cwd: f.cwd, grants: [], owner: { kind: 'space', id: 'space' }, approvalAvailable: true, approvalPolicy: 'policy', toolName: name, profile: 'workspace_write' } as const
    await expect(engine.decide(request)).resolves.toMatchObject({ type: 'ask' })
    await expect(engine.decide({ ...request, profile: 'full_access' })).resolves.toMatchObject({ type: 'allow' })
    await expect(engine.decide({ ...request, approvalAvailable: false })).resolves.toMatchObject({ type: 'deny' })
    f.state.profile = 'read_only'
    expect(await f.classify(input)).toMatchObject({ blocked: true })
    await expect(f.execute(input)).rejects.toThrow('READ_ONLY_PROFILE')
    expect(await f.classify({ action: 'close' })).toEqual({ access: 'read' })
    expect(await approval.validateBeforeExecution?.()).toMatchObject({ blocked: true })
  })

  it('denies alternate hosts, commands, ambiguous actions and unsafe directories before launch', async () => {
    const f = await fixture()
    for (const input of [
      { action: 'open', port: 3000, host: '127.0.0.1' },
      { action: 'open', port: 1023 },
      { action: 'open', port: 65536 },
      { action: 'open', port: 3000.5 },
      { action: 'open', url: 'http://localhost/' },
      { action: 'serve', command: 'npm run dev' },
      { ...serve, port: 3000 },
      { action: 'close', port: 3000 },
      ...['..', 'dist/../other', 'C:\\dir', '/tmp', '.git', 'dist\0x'].map(directory => ({ action: 'serve', directory })),
    ]) {
      expect(await f.classify(input)).toMatchObject({ blocked: true })
      await expect(f.execute(input)).rejects.toThrow('VALIDATION_FAILED')
    }
  })
})

describe.skipIf(process.platform !== 'linux')('isolated Linux target with real bootstrap, supervisor, Python and HTTP', () => {
  it.each(['SSH', 'WSL'] as const)('keeps %s static content available across calls, then reaps the target on close', async (kind) => {
    const f = await fixture(kind)
    const oneTool = new AbortController()
    const url = await f.start(serve, oneTool.signal)
    oneTool.abort()
    expect((await fetch(url)).body.toString()).toBe('<h1>目标</h1>')
    await writeFile(join(f.dist, 'index.html'), '<p>updated</p>')
    expect((await fetch(url)).body.toString()).toBe('<p>updated</p>')
    await expect(f.start()).rejects.toThrow('PREVIEW_ALREADY_OPEN')
    await f.execute({ action: 'close' })
    await expect(fetch(url)).rejects.toThrow()
    expect(f.run.onRelease?.size).toBe(0)
  })

  it('cancels during shared target setup without dispatching a late service', async () => {
    const f = await fixture()
    const selected = Promise.withResolvers<typeof f.target>()
    f.sessionWorkspace.shellTarget = () => selected.promise
    const pending = f.start()
    f.capability.revoke()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    selected.resolve(f.target)
    expect(f.run.onRelease?.size).toBe(0)
  })

  it.each(['close', 'reopen', 'release', 'dispose'] as const)('reports a lost release receipt once on %s after passive disconnection', async (action) => {
    const f = await fixture()
    const settled = loseServiceReleaseReceipt()
    const url = await f.start()
    const release = [...f.run.onRelease!][0]!
    f.connection.abort()
    await settled
    await expect(fetch(url)).rejects.toThrow()
    expect(f.run.onRelease?.has(release)).toBe(true)

    f.target.signal = new AbortController().signal
    const observe = {
      close: () => f.execute({ action: 'close' }),
      reopen: () => f.start(),
      release,
      dispose: () => f.capability.dispose!(),
    }
    await expect(observe[action]()).rejects.toThrow('PREVIEW_RELEASE_UNCONFIRMED')
    expect(f.run.cleanupDegraded).toBe(true)
    expect(f.run.onRelease?.size).toBe(0)
    await release()
    if (action === 'dispose')
      return
    f.state.run = { ...f.run, runId: 'next', onRelease: new Set(), cleanupDegraded: false }
    const next = await f.start()
    await release()
    expect(f.state.run.cleanupDegraded).toBe(false)
    expect((await fetch(next)).body.toString()).toBe('<h1>目标</h1>')
    await f.execute({ action: 'close' })
    expect(f.state.run.onRelease?.size).toBe(0)
  })

  it('reports an unconfirmed service release instead of the startup failure and drops the consumed hook', async () => {
    const f = await fixture()
    loseServiceReleaseReceipt()
    await expect(f.start({ action: 'serve', directory: '.' })).rejects.toThrow('PREVIEW_RELEASE_UNCONFIRMED')
    expect(f.run.onRelease?.size).toBe(0)
    await f.execute({ action: 'close' })
  })

  it.each([1, 2])('cancels a stalled authorization at dispatch check %i without waiting for it to finish', async (stage) => {
    const f = await fixture()
    const checking = Promise.withResolvers<void>()
    const pending = Promise.withResolvers<void>()
    let checks = 0
    f.target.authorizeDispatch = async () => {
      if (++checks === stage) {
        checking.resolve()
        await pending.promise
      }
    }
    const startup = f.start()
    await checking.promise
    const release = [...f.run.onRelease!][0]!
    f.turn.abort()
    const results = Promise.allSettled([startup, release()])
    try {
      await vi.waitFor(() => expect(f.run.onRelease?.size).toBe(0))
    }
    finally {
      pending.resolve()
    }
    await expect(results).resolves.toMatchObject([
      { status: 'rejected', reason: { name: 'AbortError' } },
      { status: 'fulfilled' },
    ])
  })

  it('requires index.html, does not serve a moved directory, and scopes release to its original lease', async () => {
    const f = await fixture()
    await expect(f.start({ action: 'serve', directory: '.' })).rejects.toThrow('PREVIEW_STATIC_INDEX_REQUIRED')
    const url = await f.start()
    const oldRelease = [...f.run.onRelease!][0]!
    await rename(f.dist, join(f.cwd, 'old'))
    await mkdir(f.dist)
    await writeFile(join(f.dist, 'index.html'), 'replacement')
    expect((await fetch(url)).status).toBe(404)
    await oldRelease()
    const next = await f.start()
    await oldRelease()
    expect((await fetch(next)).body.toString()).toBe('replacement')
    const secondRun = { ...f.run, runId: 'second', onRelease: new Set<() => Promise<void>>() }
    f.state.run = secondRun
    await f.execute({ action: 'close' })
    expect(f.run.onRelease?.size).toBe(1)
    await expect(fetch(next)).rejects.toThrow()
  })

  it('rejects a redirecting entry point without contacting its destination', async () => {
    const f = await fixture()
    let redirected = false
    const port = await listen(createServer((req, res) => {
      if (req.url === '/destination')
        redirected = true
      res.writeHead(302, { Location: '/destination' }).end()
    }))
    await expect(f.start({ action: 'open', port })).rejects.toThrow('PREVIEW_REDIRECT_UNSUPPORTED')
    expect(redirected).toBe(false)
    expect(f.run.onRelease?.size).toBe(0)
  })

  it.skipIf(!process.env.BUDDY_TEST_CHROMIUM).each(['static', 'vite'])('loads %s modules, styles and fetch in isolated Chromium', async (kind) => {
    const { chromium } = await import('@playwright/test')
    const f = await fixture()
    await writeFile(join(f.dist, 'index.html'), '<!doctype html><link rel="stylesheet" href="/style.css"><main>initial</main><script type="module" src="/app.js"></script>')
    await writeFile(join(f.dist, 'style.css'), 'main { color: rgb(12, 34, 56); }')
    await writeFile(join(f.dist, 'app.js'), 'const data = await fetch("/data.json"); document.querySelector("main").textContent = (await data.json()).value')
    await writeFile(join(f.dist, 'data.json'), '{"value":"rendered"}')
    let port: number | undefined
    if (kind === 'vite') {
      const vite = await import('vite')
      const dev = await vite.createServer({
        root: f.dist,
        cacheDir: join(f.cwd, 'cache'),
        configFile: false,
        envDir: false,
        server: { middlewareMode: true, hmr: false, ws: false, watch: null },
        optimizeDeps: { noDiscovery: true },
      })
      onTestFinished(() => dev.close())
      port = await listen(createServer(dev.middlewares))
    }
    const url = await f.start(port ? { action: 'open', port } : serve)
    const browser = await chromium.launch({ executablePath: process.env.BUDDY_TEST_CHROMIUM, headless: true })
    try {
      const page = await browser.newPage()
      await page.goto(url)
      await page.getByText('rendered').waitFor({ timeout: 3000 })
      expect(await page.evaluate('getComputedStyle(document.querySelector("main")).color')).toBe('rgb(12, 34, 56)')
    }
    finally { await browser.close() }
    await f.execute({ action: 'close' })
    if (port)
      expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200)
  })

  it('fails closed for hidden, linked and non-web assets, including a linked serve root', async () => {
    const f = await fixture()
    const privateFile = join(f.cwd, 'private.txt')
    await writeFile(privateFile, 'private')
    await symlink(privateFile, join(f.dist, 'leak.txt'))
    await link(privateFile, join(f.dist, 'copy.txt'))
    await symlink(f.cwd, join(f.dist, 'back'))
    await writeFile(join(f.dist, '.secret.txt'), 'private')
    await writeFile(join(f.dist, 'code.py'), 'private')
    await expect(f.start({ action: 'serve', directory: 'dist/back' })).rejects.toThrow()
    const url = await f.start()
    for (const path of ['leak.txt', 'copy.txt', 'back/private.txt', '%2esecret.txt', 'code.py'])
      expect((await fetch(url + path)).status).toBe(404)
    for (const path of ['%2f%2flocalhost/', '%5cfile.txt', '%00.txt', 'a%2Fb.txt'])
      expect((await fetch(url + path)).status).toBe(403)
  })

  it('strips request credentials and upstream cookies, redirects and cross-origin policy, and pins the listener', async () => {
    const f = await fixture()
    const received: string[] = []
    const service = createServer((req, res) => {
      received.push(`${req.method} ${req.url} ${req.headers.host} ${req.headers.cookie ?? '-'} ${req.headers.authorization ?? '-'}`)
      res.setHeader('Set-Cookie', 'test=value')
      res.setHeader('Access-Control-Allow-Origin', '*')
      res.setHeader('Content-Type', 'application/octet-stream')
      if (req.url === '/jump')
        res.writeHead(302, { Location: 'http://127.0.0.1:9999/' })
      res.end(Uint8Array.from([0, 10, 255]))
    })
    const port = await listen(service)
    const url = await f.start({ action: 'open', port })
    const result = await fetch(`${url}page?q=1`, { headers: { Cookie: 'not=shared', Authorization: 'Bearer example' } })
    expect([...result.body]).toEqual([0, 10, 255])
    expect(result.headers['set-cookie']).toBeUndefined()
    expect(result.headers['access-control-allow-origin']).toBeUndefined()
    expect(received).toEqual([`HEAD / 127.0.0.1:${port} - -`, `GET /page?q=1 127.0.0.1:${port} - -`])
    expect((await fetch(`${url}jump`)).status).toBe(502)
    expect((await fetch(new URL('/', url))).status).toBe(403)
    expect((await fetch(url, { method: 'POST' })).status).toBe(403)
    expect((await fetch(url, { headers: { Origin: 'https://example.invalid' } })).status).toBe(403)
    expect(await sendRaw(url, 'Host: example.invalid')).toMatch(/^HTTP\/1.1 403/)
    expect(received).toHaveLength(3)
    await new Promise<void>(resolve => service.close(() => resolve()))
    await listen(createServer((_, res) => {
      received.push('replacement')
      res.end('other')
    }), port)
    expect((await fetch(url)).status).toBe(502)
    expect(received).not.toContain('replacement')
  })

  it('does not publish oversized or truncated responses as successful assets', async () => {
    const f = await fixture()
    const port = await listen(createServer((req, res) => {
      if (req.url === '/large')
        res.setHeader('Content-Length', 8 * 1024 * 1024 + 1)
      if (req.url === '/short')
        res.setHeader('Content-Length', 16)
      res.end('body')
    }))
    const url = await f.start({ action: 'open', port })
    for (const path of ['large', 'short']) {
      const result = await fetch(url + path)
      expect(result.status).toBe(502)
      expect(result.body).toHaveLength(0)
    }
    expect((await fetch(url)).body.toString()).toBe('body')
  })

  it.each(['turn', 'session', 'connection', 'release', 'revoke'] as const)('releases active and in-flight requests on %s', async (reason) => {
    const f = await fixture()
    const started = Promise.withResolvers<void>()
    const port = await listen(createServer((req, res) => {
      if (req.method === 'HEAD')
        res.end()
      else
        started.resolve()
    }))
    const url = await f.start({ action: 'open', port })
    const current = fetch(url).catch(() => undefined)
    await started.promise
    const release = [...f.run.onRelease!][0]!
    if (reason === 'revoke')
      f.capability.revoke()
    else if (reason !== 'release')
      f[reason].abort()
    if (reason === 'release')
      await release()
    await expect(current).resolves.toBeUndefined()
    await release()
    await expect(fetch(url)).rejects.toThrow()
  })

  it('rechecks target authority before publishing a response and never hands revoked bytes to the browser', async () => {
    const f = await fixture()
    const port = await listen(createServer((req, res) => {
      if (req.method === 'GET') {
        f.target.authorizeDispatch = async () => {
          throw new Error('revoked')
        }
      }
      res.end('withhold')
    }))
    const url = await f.start({ action: 'open', port })
    await expect(fetch(url)).rejects.toThrow()
    await expect(fetch(url)).rejects.toThrow()
  })

  it('distinguishes connection setup failure, cancellation and revoked directory access', async () => {
    const f = await fixture()
    f.sessionWorkspace.shellTarget = async () => {
      throw new Error('SSH_CONNECTION_FAILED')
    }
    await expect(f.start()).rejects.toThrow('WORKSPACE_CONNECTION_FAILED')
    f.sessionWorkspace.shellTarget = async () => {
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    }
    await expect(f.start()).rejects.toThrow('DIRECTORY_NOT_AUTHORIZED')
    f.sessionWorkspace.shellTarget = async () => f.target
    f.connection.abort()
    await expect(f.start()).rejects.toMatchObject({ name: 'AbortError' })
    expect(f.run.onRelease?.size).toBe(0)
  })

  it.each([
    [1, new Error('SSH_HOST_DISABLED'), 'WORKSPACE_HOST_DISABLED'],
    [2, Object.assign(new Error('changed'), { code: 'SSH_IDENTITY_CHANGED' }), 'WORKSPACE_IDENTITY_CHANGED'],
    [2, new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED'), 'DIRECTORY_NOT_AUTHORIZED'],
  ] as const)('preserves %s-stage dispatch failure %s as %s when serving', async (stage, error, reason) => {
    const f = await fixture()
    let checks = 0
    f.target.authorizeDispatch = async () => {
      if (++checks === stage)
        throw error
    }
    await expect(f.start()).rejects.toThrow(reason)
    expect(f.run.onRelease?.size).toBe(0)
  })

  it.each([
    [serve, 'echo "ssh: private transport diagnostic" >&2; exit 255', 'WORKSPACE_CONNECTION_FAILED'],
    [{ action: 'open', port: 5173 }, 'exit 255', 'WORKSPACE_CONNECTION_FAILED'],
    [serve, 'exit 7', 'WORKSPACE_IDENTITY_CHANGED'],
    [{ action: 'open', port: 5173 }, 'echo WSL_WORKSPACE_USER_CHANGED >&2; exit 1', 'WORKSPACE_IDENTITY_CHANGED'],
    [serve, 'exit 9', 'WORKSPACE_RUNTIME_UNAVAILABLE'],
  ] as const)('maps SSH startup failure for %j (%s) to %s before publishing a preview', async (input, script, reason) => {
    const f = await fixture()
    f.target.bootstrap = script
    await expect(f.start(input)).rejects.toMatchObject({ message: reason })
    expect(f.run.onRelease?.size).toBe(0)
  })

  it.each(['SSH', 'WSL'] as const)('preserves %s bootstrap diagnostics for a missing directory and broken runtime', async (kind) => {
    const f = await fixture(kind)
    await expect(f.start({ ...serve, directory: 'missing' })).rejects.toThrow('WORKSPACE_DIRECTORY_UNAVAILABLE')
    f.target.runtime.release = { ...release, sha256: '0'.repeat(64) }
    await expect(f.start()).rejects.toThrow('WORKSPACE_RUNTIME_UNAVAILABLE')
    expect(f.run.onRelease?.size).toBe(0)
  })

  it('rejects a replaced workspace or withdrawn dispatch authorization without hitting the host decoy', async () => {
    const f = await fixture()
    let hits = 0
    const service = createServer((_, res) => {
      hits++
      res.end('host decoy')
    })
    const port = await listen(service)
    const input = { action: 'open', port }
    const workspace = f.target.workspace
    f.target.workspace = { ...workspace, user: 'changed' }
    await expect(f.start(input)).rejects.toThrow('WORKSPACE_IDENTITY_CHANGED')
    f.target.workspace = workspace
    f.target.authorizeDispatch = async () => {
      throw new Error('SSH_HOST_DISABLED')
    }
    await expect(f.start(input)).rejects.toThrow('WORKSPACE_HOST_DISABLED')
    expect(hits).toBe(0)
    expect(f.run.onRelease?.size).toBe(0)
  })
})
