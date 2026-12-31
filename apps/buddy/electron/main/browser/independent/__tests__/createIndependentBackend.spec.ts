import type { BrowserBackendContext } from '../../runtime/BrowserBackend'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { createIndependentBackend } from '../createIndependentBackend'
import { FirefoxConnection } from '../firefoxConnection'
import { launchFirefox } from '../launchFirefox'

const prompt = vi.hoisted(() => vi.fn<(options: { detail: string }) => Promise<{ response: number }>>())
vi.mock('electron', () => ({ app: { getLocale: () => 'en' }, dialog: { showMessageBox: prompt } }))
vi.mock('../launchFirefox', () => ({ launchFirefox: vi.fn() }))

beforeEach(() => {
  vi.clearAllMocks()
  prompt.mockResolvedValue({ response: 1 })
})

function caller(): BrowserBackendContext {
  return {
    sessionId: randomUUID(),
    pageId: randomUUID(),
    signal: new AbortController().signal,
    authorize: async () => {},
    assertCurrent: vi.fn(),
    onDispatch: vi.fn(),
    revoke: vi.fn(),
  }
}

const url = 'https://example.test/page?token=private-fragment#fragment'

async function fixture() {
  const signal = AbortSignal.timeout(5_000)
  const backend = createIndependentBackend()
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/session' })
  await once(server, 'listening')
  onTestFinished(async () => {
    await backend.dispose()
    for (const client of server.clients)
      client.terminate()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('Expected an isolated loopback endpoint')
  vi.mocked(launchFirefox).mockImplementation(parent => FirefoxConnection.connect('127.0.0.1', address.port, parent))
  const requests: string[] = []
  const model = { context: 'original', userContext: 'default', visible: true, framed: false, realm: 'first', url, holdRead: false }
  const blocked = Promise.withResolvers<void>()
  const scope = { channel: '' }
  const scripts = new Set<string>()
  server.on('connection', socket => socket.on('message', (data) => {
    const { id, method, params } = JSON.parse(data.toString())
    requests.push(method)
    let result: unknown = {}
    if (method === 'browsingContext.getTree') {
      result = {
        contexts: params.root
          ? [{ parent: null, userContext: model.userContext, context: model.context, url: model.url }]
          : [{ parent: null, userContext: 'default', context: 'original', url: 'about:blank' }],
      }
    }
    if (method === 'script.callFunction') {
      const operation = params.arguments[0].value
      scripts.add(params.functionDeclaration)
      if (operation === 'watch')
        scope.channel = params.arguments[3].value.channel
      if (operation === 'read' && model.holdRead) {
        blocked.resolve()
        return
      }
      const content = operation === 'observe'
        ? { elements: [{ name: 'Ready', role: 'heading' }], truncated: false }
        : { url, items: [{ kind: 'text', text: 'Ready' }, { kind: 'text', text: 'token=private-value' }], sourceTruncated: false }
      const value = JSON.stringify({ data: ['observe', 'read'].includes(operation) ? content : undefined, title: 'Original', url: model.url, visible: model.visible, framed: model.framed, ready: true })
      result = { type: 'success', realm: model.realm, result: { type: 'string', value } }
    }
    socket.send(JSON.stringify({ type: 'success', result, id }))
  }))
  function event(method: string, params: object) {
    for (const socket of server.clients)
      socket.send(JSON.stringify({ type: 'event', method, params }))
  }
  return { backend, requests, model, scripts, server, blocked, scope, signal, event }
}

it('does nothing on startup or when given an unknown instance, cancelled call or denied launch', async () => {
  const backend = createIndependentBackend()
  expect(prompt).not.toHaveBeenCalled()
  const signal = new AbortController().signal
  await expect(backend.list(signal, { instanceId: 'ws://127.0.0.1:9222' })).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
  await expect(backend.list(AbortSignal.abort())).rejects.toThrow()
  expect(prompt).not.toHaveBeenCalled()
  prompt.mockResolvedValueOnce({ response: 0 })
  await expect(backend.list(signal)).rejects.toMatchObject({ code: 'BROWSER_TARGET_UNAUTHORIZED' })
  expect(launchFirefox).not.toHaveBeenCalled()
  await backend.dispose()
})

it('authorizes one document, projects bounded results, refuses input and consumes an exact wait lease', async () => {
  const { backend, requests, scripts, signal } = await fixture()
  const [target] = await backend.list(signal)
  expect(prompt.mock.lastCall?.[0].detail).not.toContain('private-fragment')
  expect(target.capabilities).toMatchObject({ actions: ['wait'], network: false })
  const context = caller()
  for (const mismatch of [{ instanceId: randomUUID() }, { generation: 0 }, { documentId: randomUUID() }, { tabId: 'other' }, { url: `${url}2` }])
    await expect(backend.attach({ ...target, ...mismatch }, context)).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
  const page = await backend.attach(target, context)
  const params = { sessionId: context.sessionId, pageId: context.pageId }
  const observation = await page.observe({ ...params, query: `'); globalThis.example = true; ('` }, context)
  expect(observation.elements).toContainEqual(expect.objectContaining({ name: 'Ready', role: 'heading', actions: [] }))
  expect(observation.truncated).toBe(false)
  expect(observation.url).toBe('https://example.test/page')
  expect([...scripts].some(script => script.includes('globalThis.example'))).toBe(false)
  await expect(page.observe({ ...params, mode: 'screenshot' }, context)).rejects.toMatchObject({ code: 'BROWSER_CAPABILITY_UNAVAILABLE' })
  await expect(page.read!({ ...params, selector: 'input[value^="A"]' }, context)).rejects.toMatchObject({ code: 'BROWSER_READ_INVALID_SELECTOR' })
  const first = await page.read!({ ...params, maxItems: 1 }, context)
  expect(first.items).toEqual([{ kind: 'text', text: 'Ready' }])
  expect(first.cursor).toBeTruthy()
  const second = await page.read!({ ...params, cursor: first.cursor }, context)
  expect(second.items).toEqual([{ kind: 'text', text: '[redacted]' }])
  await expect(page.read!({ ...params, cursor: first.cursor }, context)).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
  const input = { ...params, documentRevision: 0, observationId: observation.observationId, controlEpoch: 1, action: { kind: 'wait', condition: 'page-ready', timeoutMs: 100 } } as const
  const lease = await page.acquire(context)
  await expect(page.act!({ ...input, observationId: randomUUID() }, context)).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
  await expect(page.act!({ ...input, action: { kind: 'navigate', url } }, context)).rejects.toMatchObject({ code: 'BROWSER_CAPABILITY_UNAVAILABLE' })
  await expect(page.act!(input, context)).resolves.toMatchObject({ receipt: { effect: 'confirmed' } })
  await lease.release()
  expect(() => lease.assertCurrent()).toThrow()
  await page.show!(context)
  await page.detach()
  await expect(backend.attach(target, context)).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
  await backend.dispose()
  expect(new Set(requests)).toEqual(new Set(['browsingContext.getTree', 'script.callFunction', 'browsingContext.activate', 'session.end']))
})

it.each([{ context: 'other-tab' }, { userContext: 'container' }, { url: 'file:///private' }, { url: 'https://user:password@example.test' }, { visible: false }])('refuses a nonselected or ineligible document: %o', async (change) => {
  const { backend, model, signal } = await fixture()
  Object.assign(model, change)
  await expect(backend.list(signal)).rejects.toMatchObject({ code: expect.stringMatching(/^BROWSER_TARGET_(?:REQUIRED|STALE)$/) })
})

it('refuses an unguarded child before consent or if it appears without a creation event', async () => {
  const { backend, model, signal } = await fixture()
  model.framed = true
  await expect(backend.list(signal)).rejects.toMatchObject({ code: 'BROWSER_CAPABILITY_UNAVAILABLE' })
  model.framed = false
  const [approved] = await backend.list(signal)
  const context = caller()
  const page = await backend.attach(approved, context)
  model.framed = true
  await expect(page.read!({ pageId: context.pageId, sessionId: context.sessionId }, context)).rejects.toMatchObject({ code: 'BROWSER_CAPABILITY_UNAVAILABLE' })
  expect(context.revoke).toHaveBeenCalledWith('revoked')
  expect(() => page.state()).toThrow()
})

it('discards unclaimed grants without letting stale cleanup or another discovery interrupt a claimed page', async () => {
  const { backend, signal } = await fixture()
  const [first] = await backend.list(signal)
  expect(backend.isCurrent!(first)).toBe(true)
  expect(backend.isCurrent!({ ...first, generation: first.generation + 1 })).toBe(false)
  await expect(backend.list(signal)).rejects.toMatchObject({ code: 'BROWSER_IN_USE' })
  await backend.discard!(first)
  expect(backend.isCurrent!(first)).toBe(false)
  await expect(backend.attach(first, caller())).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
  const [next] = await backend.list(signal)
  await backend.discard!(first)
  const page = await backend.attach(next, caller())
  expect(backend.isCurrent!(next)).toBe(false)
  await backend.discard!(next)
  expect(page.state()).toMatchObject({ documentId: next.documentId })
  await page.detach()
})

it('does not attach a same-URL replacement realm, nor reuse a previous approval', async () => {
  const { backend, model, signal } = await fixture()
  const [old] = await backend.list(signal)
  model.realm = 'replacement'
  await expect(backend.attach(old, caller())).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
  const [next] = await backend.list(signal, old)
  expect(next.documentId).not.toBe(old.documentId)
  await expect(backend.attach(old, caller())).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
})

it.each(['disconnect', 'navigate', 'takeover', 'cancel', 'frame'])('cancels outstanding commands and rejects stale control on %s', async (reason) => {
  const { backend, model, signal, blocked, server, event, scope } = await fixture()
  const [target] = await backend.list(signal)
  const lifetime = new AbortController()
  const context = { ...caller(), signal: lifetime.signal }
  const page = await backend.attach(target, context)
  const lease = await page.acquire(context)
  model.holdRead = true
  const reading = expect(page.read!({ sessionId: context.sessionId, pageId: context.pageId }, context)).rejects.toThrow()
  await blocked.promise
  if (reason === 'disconnect')
    server.clients.forEach(socket => socket.terminate())
  if (reason === 'navigate')
    event('browsingContext.navigationStarted', { context: model.context, url })
  if (reason === 'takeover')
    event('script.message', scope)
  if (reason === 'frame')
    event('browsingContext.contextCreated', { context: 'child', parent: model.context })
  if (reason === 'cancel')
    lifetime.abort()
  await reading
  expect(() => page.state()).toThrow()
  expect(() => lease.assertCurrent()).toThrow()
  if (reason !== 'cancel')
    expect(context.revoke).toHaveBeenCalledOnce()
  expect(launchFirefox).toHaveBeenCalledOnce()
})
