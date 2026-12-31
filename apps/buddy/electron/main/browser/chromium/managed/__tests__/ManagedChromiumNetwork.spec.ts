import type { DesktopNetwork } from '../../../../network/DesktopNetwork'
import type { BrowserBackendContext } from '../../../runtime/BrowserBackend'
import { Buffer } from 'node:buffer'
import { setImmediate } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { ManagedChromiumNetwork } from '../ManagedChromiumNetwork'

const site = 'https://site.example/'
const local = 'http://127.0.0.1:8123/'
const denied = 'https://denied.example/'

function fixture() {
  const turn = new AbortController()
  const transport = new AbortController()
  const decisions: string[] = []
  const get = vi.fn<DesktopNetwork['get']>(async () => new Response('ok'))
  const authorize = vi.fn<BrowserBackendContext['authorize']>(async (url) => {
    decisions.push(url)
    if (url === denied)
      throw new Error('denied')
  })
  const context: BrowserBackendContext = {
    pageId: 'page',
    sessionId: 'tab',
    signal: turn.signal,
    authorize,
    assertCurrent: () => turn.signal.throwIfAborted(),
    revoke: vi.fn(),
    onDispatch: vi.fn(),
  }
  const replies = new Map<string, ReturnType<typeof Promise.withResolvers<Record<string, unknown>>>>()
  const command = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (typeof params?.requestId === 'string')
      replies.get(params.requestId)?.resolve({ method, ...params })
  })
  const bridge = new ManagedChromiumNetwork({ command, closed: transport.signal }, context, get)
  function request(url: string, overrides: Record<string, unknown> = {}) {
    const requestId = `request-${replies.size}`
    const result = Promise.withResolvers<Record<string, unknown>>()
    replies.set(requestId, result)
    bridge.onEvent('Fetch.requestPaused', {
      requestId,
      networkId: requestId,
      frameId: 'main',
      resourceType: 'Document',
      request: { method: 'GET', url },
      ...overrides,
    }, 'root')
    return result.promise
  }
  return { turn, transport, authorize, decisions, get, context, command, bridge, request }
}

const blocked = { method: 'Fetch.failRequest', errorReason: 'BlockedByClient' }

it('requires a live authorizer and a single rooted session before enabling the bridge', async () => {
  const { context, bridge, command } = fixture()
  Reflect.deleteProperty(context, 'authorize')
  await expect(bridge.enable('root', 'main')).rejects.toThrow()
  expect(command).not.toHaveBeenCalled()
})

it('only lets the initial root document choose a loopback service; ports, frames and redirects cannot widen it', async () => {
  const { bridge, request, get, decisions } = fixture()
  await bridge.enable('root', 'main')
  await expect(request(local, { resourceType: 'Fetch' })).resolves.toMatchObject(blocked)
  await expect(request(local, { frameId: 'iframe' })).resolves.toMatchObject(blocked)
  await expect(request(local, { redirectedRequestId: 'unknown' })).resolves.toMatchObject(blocked)
  const other = 'http://127.0.0.1:8124/'
  await expect(request(other)).resolves.toMatchObject({ responseCode: 200 })
  await expect(request(local, { resourceType: 'Script' })).resolves.toMatchObject(blocked)
  get.mockResolvedValueOnce(Response.redirect(local))
  await expect(request(other)).resolves.toMatchObject(blocked)
  await expect(request(site)).resolves.toMatchObject({ responseCode: 200 })
  await expect(request(other)).resolves.toMatchObject(blocked)
  expect(decisions).toEqual([other, other, site])
})

it('authorizes every real hop, including delayed subresources, without leaking credentials or weakening CSP/CORS', async () => {
  const { bridge, request, get, decisions, authorize } = fixture()
  await bridge.enable('root', 'main')
  get.mockResolvedValueOnce(new Response('fixture', { headers: {
    'content-security-policy': 'default-src \'self\'',
    'access-control-allow-origin': site,
    'content-type': 'text/html',
    'set-cookie': 'secret',
    'alt-svc': 'untrusted',
    'x-frame-options': 'DENY',
  } }))
  const result = await request(site, { request: { url: site, method: 'GET', headers: { Cookie: 'private', Authorization: 'private' } } })
  expect(Buffer.from(String(result.body), 'base64').toString()).toBe('fixture')
  expect(result.responseHeaders).toEqual([
    { name: 'access-control-allow-origin', value: site },
    { name: 'content-security-policy', value: 'default-src \'self\'' },
    { name: 'content-type', value: 'text/html' },
    { name: 'x-frame-options', value: 'DENY' },
  ])
  expect(get.mock.calls[0]).toEqual([site, { signal: expect.any(AbortSignal) }])
  await setImmediate()
  get.mockResolvedValueOnce(Response.redirect(denied, 302))
  const redirect = await request(`${site}start`, { resourceType: 'Fetch' })
  expect(redirect).toMatchObject({ responseCode: 302, responseHeaders: [{ name: 'location', value: denied }] })
  await expect(request(denied, { resourceType: 'Fetch', redirectedRequestId: redirect.requestId })).resolves.toMatchObject(blocked)
  expect(decisions).toEqual([site, `${site}start`, denied])
  expect(authorize.mock.calls[2]).toEqual([denied, 'access', expect.any(AbortSignal), { subresource: true }])
  expect(get.mock.calls.map(([url]) => url)).toEqual([site, `${site}start`])
})

it('rejects non-web destinations, uploads and unsupported protocols without contacting them', async () => {
  const { bridge, request, get } = fixture()
  await bridge.enable('root', 'main')
  for (const url of ['file:///tmp/file', 'https://user:pass@site.example/', 'http://192.168.0.1/', 'http://127.0.0.1/', 'https://service.local/', 'ws://site.example/'])
    await expect(request(url)).resolves.toMatchObject(blocked)
  for (const data of [{ method: 'POST' }, { method: 'GET', hasPostData: true }, { method: 'GET', postData: 'secret' }])
    await expect(request(site, { request: { url: site, ...data } })).resolves.toMatchObject(blocked)
  expect(get).not.toHaveBeenCalled()
})

it('cancels file responses before reading and refuses oversized content', async () => {
  const { bridge, request, get } = fixture()
  await bridge.enable('root', 'main')
  const cancel = vi.fn()
  const pull = vi.fn()
  get.mockResolvedValueOnce(new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 }), { headers: { 'content-disposition': 'attachment; filename=private' } }))
  await expect(request(site)).resolves.toMatchObject(blocked)
  expect(cancel).toHaveBeenCalledOnce()
  expect(pull).not.toHaveBeenCalled()
  get.mockResolvedValueOnce(new Response(new Uint8Array(4 * 1024 * 1024 + 1)))
  await expect(request(site)).resolves.toMatchObject(blocked)
})

it('bounds concurrency and stops cancelled or late approvals before they can dispatch a request', async () => {
  const { bridge, request, get, authorize, turn } = fixture()
  await bridge.enable('root', 'main')
  const approval = Promise.withResolvers<void>()
  authorize.mockImplementation(() => approval.promise)
  void request(site)
  for (let index = 1; index < 8; index++)
    void request(site, { resourceType: 'Fetch' })
  await expect(request(site, { resourceType: 'Fetch' })).resolves.toMatchObject(blocked)
  expect(authorize).toHaveBeenCalledTimes(8)
  turn.abort()
  approval.resolve()
  await setImmediate()
  expect(get).not.toHaveBeenCalled()
})

it('never uses approvals from a document replaced while authorization was pending', async () => {
  const { bridge, request, get, authorize } = fixture()
  await bridge.enable('root', 'main')
  await request(site)
  const slow = Promise.withResolvers<void>()
  authorize.mockImplementationOnce(() => slow.promise)
  const previous = request(`${site}stale`, { resourceType: 'Fetch' })
  await request(`${site}next`)
  slow.resolve()
  await expect(previous).resolves.toMatchObject(blocked)
  expect(get.mock.calls.map(([url]) => url)).toEqual([site, `${site}next`])
})

it('revokes late old-document requests at root commit even without networkId or loadingFailed', async () => {
  const { bridge, request, get, authorize } = fixture()
  await bridge.enable('root', 'main')
  await request(site)
  const navigation = Promise.withResolvers<void>()
  const approval = Promise.withResolvers<void>()
  authorize.mockImplementationOnce(() => navigation.promise).mockImplementationOnce(() => approval.promise)
  const next = request(`${site}next`)
  const old = request(`${site}late`, { resourceType: 'Fetch', networkId: undefined })
  const signal = authorize.mock.calls.at(-1)?.[2]
  bridge.onEvent('Page.frameNavigated', { frame: { id: 'child', parentId: 'main', loaderId: 'frame' } }, 'root')
  bridge.onEvent('Page.frameNavigated', { frame: { id: 'main', loaderId: 'other' } }, 'other-session')
  expect(signal?.aborted).toBe(false)
  navigation.resolve()
  await expect(next).resolves.toMatchObject({ responseCode: 200 })
  bridge.onEvent('Page.frameNavigated', { frame: { id: 'main', loaderId: 'new-document' } }, 'root')
  expect(signal?.aborted).toBe(true)
  approval.resolve()
  await expect(old).resolves.toMatchObject(blocked)
  await expect(request(`${site}fresh`, { resourceType: 'Fetch' })).resolves.toMatchObject({ responseCode: 200 })
  expect(get.mock.calls.map(([url]) => url)).toEqual([site, `${site}next`, `${site}fresh`])
})

it('admits a new document when all eight slots are waiting on old approvals without raising the limit', async () => {
  const { bridge, request, get, authorize } = fixture()
  await bridge.enable('root', 'main')
  await request(site)
  await setImmediate()
  const approval = Promise.withResolvers<void>()
  authorize.mockImplementation(async url => url === `${site}next` ? undefined : approval.promise)
  const old = Array.from({ length: 8 }, (_, index) => request(`${site}old-${index}`, { resourceType: 'Fetch' }))
  const signals = authorize.mock.calls.slice(1).map(([, , signal]) => signal)
  expect(signals).toHaveLength(8)
  await expect(request(`${site}overflow`, { resourceType: 'Fetch' })).resolves.toMatchObject(blocked)
  const next = request(`${site}next`)
  expect(signals.every(signal => signal?.aborted)).toBe(true)
  await expect(next).resolves.toMatchObject({ responseCode: 200 })
  approval.resolve()
  for (const reply of await Promise.all(old))
    expect(reply).toMatchObject(blocked)
  expect(get.mock.calls.map(([url]) => url)).toEqual([site, `${site}next`])
})

it('aborts the matching request on browser cancellation; late replies never reach the page', async () => {
  const { bridge, request, get, command, transport } = fixture()
  await bridge.enable('root', 'main')
  const slow = Promise.withResolvers<Response>()
  get.mockImplementation(() => slow.promise)
  void request(site)
  void request(site, { resourceType: 'Fetch' })
  await setImmediate()
  bridge.onEvent('Network.loadingFailed', { requestId: 'request-0' }, 'root')
  expect(get.mock.calls.map(([, init]) => init?.signal?.aborted)).toEqual([true, false])
  transport.abort()
  expect(get.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)
  slow.resolve(new Response('late'))
  await setImmediate()
  expect(command.mock.calls.some(([method]) => method === 'Fetch.fulfillRequest')).toBe(false)
})
