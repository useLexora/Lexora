import type { BrowserActParams, BrowserObservation, BrowserObserveParams, BrowserTabSummary } from '../../../../shared/browser'
import type { RuntimeRequestHandler } from '../../../../shared/runtime/rpcPeer'
import type { BrowserBackend, BrowserBackendContext, BrowserBackendPage, BrowserBackendTarget } from '../runtime/BrowserBackend'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { browserAcquireControlResultSchema, browserObserveResultSchema, browserOpenResultSchema, browserTabsResultSchema } from '../../../../shared/browser'
import { BrowserHost, BrowserHostError } from '../BrowserHost'
import { registerBrowserHostRpc } from '../registerBrowserHostRpc'
import { createFixture } from './browserHostFixture'

const owner = { runId: 'run', buddyId: 'buddy', turn: { generation: 3, branchId: 'main' } }
const scope = { owner, conversationId: 'task' }
const browser = { source: 'chromium' } as const
const managedOpen = { ...scope, owner: { ...owner, tabId: 't000000000001' }, browser, target: { kind: 'url', url: 'https://example.test/start' } } as const
const hosts = new Set<BrowserHost>()

afterEach(async () => {
  for (const host of hosts) {
    host.dispose()
    await host.whenIdle()
  }
  hosts.clear()
})

function fixture(maxSessions = 16) {
  const native: BrowserBackendTarget = {
    instanceId: 'browser_abc',
    generation: 2,
    tabId: 'private-native-tab',
    documentId: 'private-native-document',
    title: 'Title',
    url: 'https://example.test/item?private=1#secret',
    visible: true,
  }
  let current = { ...native }
  let bound: BrowserBackendContext | undefined
  let permit = true
  const release = vi.fn()
  const acquire = vi.fn((_context: BrowserBackendContext) => ({ release, assertCurrent: () => {} }))
  const detach = vi.fn()
  const invalidate = vi.fn()
  const close = vi.fn(async () => {})
  const show = vi.fn(async () => {})
  const observe = vi.fn(async ({ sessionId, pageId }: BrowserObserveParams): Promise<BrowserObservation> => ({
    sessionId,
    pageId,
    url: current.url,
    title: current.title,
    documentRevision: 1,
    observationId: randomUUID(),
    elements: [{ actions: ['click', 'fill'], frameId: 'main', name: 'Item', ref: 'e1', states: [], role: 'textbox' }],
    status: 'ready',
    truncated: false,
  }))
  const validateAction = vi.fn()
  const act = vi.fn(async (_input: BrowserActParams, context: BrowserBackendContext) => {
    context.onDispatch()
    return { receipt: { effect: 'dispatched' as const } }
  })
  const page: BrowserBackendPage = {
    state: () => current,
    acquire,
    invalidate,
    detach,
    close,
    show,
    observe,
    act,
    validateAction,
    capabilities: { actions: ['click', 'fill', 'fillPassword', 'authenticate', 'download', 'upload'], network: true },
    navigate: async (url, context) => {
      context.onDispatch()
      current = { ...current, url, documentId: randomUUID() }
      return undefined
    },
  }
  const list = vi.fn(async (_signal: AbortSignal) => [{ ...native }])
  const attach = vi.fn(async (_target: BrowserBackendTarget, context: BrowserBackendContext) => {
    bound = context
    return page
  })
  const discard = vi.fn()
  const dispose = vi.fn()
  const backend: BrowserBackend = {
    source: 'chromium',
    list,
    attach,
    discard,
    dispose,
    isCurrent: target => target.generation === current.generation && target.documentId === current.documentId && target.tabId === current.tabId,
    create: async (_instance, context) => {
      bound = context
      current = { ...current, url: 'about:blank', visible: false }
      return page
    },
  }
  const factory = vi.fn(() => backend)
  const host = new BrowserHost({ maxSessions, backends: { chromium: factory } })
  hosts.add(host)
  const handlers = new Map<string, RuntimeRequestHandler>()
  const request = vi.fn(async (method: string) => ({ ok: method === 'runtime.network.authorize' && permit }))
  const disconnect = registerBrowserHostRpc({
    onRequest: (name, handler) => {
      handlers.set(name, handler)
      return () => handlers.delete(name)
    },
    request,
    notify: vi.fn(),
    onNotification: () => () => {},
    close: vi.fn(),
  }, { getHost: () => host })
  const rpc = async (method: string, params: unknown, signal?: AbortSignal) => handlers.get(`host.browser.${method}`)!(params, signal, randomUUID())
  const workspace = (params: object, signal?: AbortSignal) => rpc('workspace', { ...scope, ...params }, signal)
  const begin = () => workspace({ action: 'begin', allowUserTabs: true })
  async function discover() {
    const result = browserTabsResultSchema.parse(await workspace({ action: 'discover', browser }))
    const tab = result.ok && result.tabs[0]
    if (!tab || !('target' in tab))
      throw new Error(`Missing authorized tab: ${JSON.stringify(result)}`)
    return tab
  }
  async function connect() {
    await begin()
    const { tabId, target } = await discover()
    const result = await workspace({ action: 'claim', tabId, target })
    expect(result).toMatchObject({ ok: true, tabs: [{ tabId, userTab: true, canControl: true }] })
    return { owner: { ...owner, tabId }, sessionId: target.sessionId, pageId: target.pageId }
  }
  async function create() {
    await begin()
    const result = browserOpenResultSchema.parse(await rpc('open', managedOpen))
    if (!result.ok)
      throw new Error(`Could not open a managed page: ${result.error.code}`)
    return { owner: managedOpen.owner, sessionId: result.state.sessionId, pageId: result.state.pageId }
  }
  async function prepare(identity: Awaited<ReturnType<typeof connect>>) {
    const result = browserObserveResultSchema.parse(await rpc('observe', identity))
    if (!result.ok)
      throw new Error(`Missing observation: ${result.error.code}`)
    const { documentRevision, observationId } = result.observation
    const input = { ...identity, observationId, documentRevision, action: { kind: 'click', ref: 'e1' }, frameId: 'main' }
    const lease = browserAcquireControlResultSchema.parse(await rpc('acquireControl', identity))
    if (!lease.ok)
      throw new Error(`Missing lease: ${lease.error.code}`)
    return { ...input, controlEpoch: lease.lease.controlEpoch }
  }
  return {
    host,
    rpc,
    workspace,
    begin,
    discover,
    connect,
    create,
    prepare,
    page,
    backend,
    factory,
    list,
    attach,
    discard,
    acquire,
    release,
    detach,
    close,
    show,
    act,
    observe,
    validateAction,
    request,
    disconnect,
    dispose,
    invalidate,
    change: (patch: Partial<BrowserBackendTarget>) => { current = { ...current, ...patch } },
    revoke: () => bound!.revoke('user_controlled'),
    deny: () => { permit = false },
  }
}

describe('main browser runtime routing', () => {
  it('does not create or probe a backend on ordinary workspace calls, including background execution', async () => {
    const f = fixture()
    await f.workspace({ action: 'begin' })
    await f.workspace({ action: 'list' })
    expect(await f.workspace({ action: 'discover', browser })).toMatchObject({ ok: false, error: { code: 'BROWSER_CONTROL_REQUIRED' } })
    await f.workspace({ action: 'finish' })
    expect(f.factory).not.toHaveBeenCalled()
    await f.begin()
    expect(await f.workspace({ action: 'discover', browser: { source: 'firefox' } })).toMatchObject({ ok: false, error: { code: 'BROWSER_SOURCE_UNAVAILABLE' } })
    expect(await f.workspace({ action: 'discover', browser: { ...browser, instanceId: 'unknown' } })).toMatchObject({ ok: false, error: { code: 'BROWSER_TARGET_UNAUTHORIZED' } })
    expect(f.factory).not.toHaveBeenCalled()
  })

  it('freezes the original page, excludes native IDs and private URLs, and returns it without closing', async () => {
    const f = fixture()
    const input = await f.connect()
    const tabs = await f.workspace({ action: 'list' })
    expect(f.list).toHaveBeenCalledOnce()
    expect(JSON.stringify(tabs)).not.toMatch(/private|secret/)
    const state = await f.rpc('findSession', { ...scope, owner: input.owner })
    expect(state).toMatchObject({ ok: true, state: { ...input, browser: { ...browser, generation: 2, capabilities: expect.arrayContaining(['release']) }, url: 'https://example.test/item' } })
    const session = { sessionId: input.sessionId, owner: input.owner }
    expect(await f.rpc('close', session)).toMatchObject({ ok: false, error: { code: 'BROWSER_CONTROL_REQUIRED' } })
    expect(await f.rpc('observe', { ...input, owner: { ...input.owner, runId: 'someone-else' } })).toMatchObject({ ok: false, error: { code: 'BROWSER_CONTROL_REQUIRED' } })
    expect(f.observe).not.toHaveBeenCalled()
    const result = await f.rpc('observe', input)
    expect(result).toMatchObject({ ok: true, observation: { url: 'https://example.test/item' } })
    expect(await f.workspace({ action: 'release', tabId: input.owner.tabId })).toEqual({ ok: true, tabs: [] })
    expect(await f.rpc('getState', session)).toMatchObject({ ok: false })
    expect(f.detach).toHaveBeenCalledOnce()
    expect(f.close).not.toHaveBeenCalled()
  })

  it('does not prompt a second time after denial or allow another branch to reuse a native selection', async () => {
    const f = fixture()
    await f.begin()
    f.list.mockRejectedValueOnce(new BrowserHostError('BROWSER_TARGET_UNAUTHORIZED', 'User declined'))
    const discover = { action: 'discover', browser }
    expect(await f.workspace(discover)).toMatchObject({ ok: false, error: { code: 'BROWSER_TARGET_UNAUTHORIZED' } })
    expect(await f.workspace(discover)).toMatchObject({ ok: false, error: { code: 'BROWSER_TARGET_UNAUTHORIZED' } })
    expect(f.list).toHaveBeenCalledOnce()
    await f.workspace({ action: 'finish' })
    const next = { ...owner, runId: 'next', turn: { generation: 4, branchId: 'next' } }
    await f.workspace({ action: 'begin', owner: next, allowUserTabs: true })
    expect(await f.workspace({ ...discover, owner: next, browser: { ...browser, instanceId: 'browser_abc' } })).toMatchObject({ ok: false })
    expect(f.list).toHaveBeenCalledOnce()
  })

  it('blocks all active turns for the revoked source, including a fresh user selection, but not a new turn', async () => {
    const f = fixture()
    const peer = { ...owner, buddyId: 'another', runId: 'peer' }
    const discover = { action: 'discover', browser }
    const denied = { ok: false, error: { code: 'BROWSER_TARGET_UNAUTHORIZED' } }
    await f.begin()
    await f.workspace({ action: 'begin', allowUserTabs: true, owner: peer })
    await f.host.runtime.revokeSource('chromium')
    await f.begin()
    expect(await f.workspace(discover)).toMatchObject(denied)
    expect(await f.workspace({ ...discover, owner: peer })).toMatchObject(denied)
    expect(await f.workspace({ action: 'discover', browser: { source: 'firefox' } })).toMatchObject({ error: { code: 'BROWSER_SOURCE_UNAVAILABLE' } })
    expect(await f.rpc('open', managedOpen)).toMatchObject(denied)
    expect(f.factory).not.toHaveBeenCalled()
    const [{ tabId, referenceId }] = await f.host.runtime.discoverForUser('chromium', 'task')
    const reference = { ...discover, tabId, referenceId }
    expect(await f.workspace(reference)).toMatchObject(denied)
    expect(f.host.runtime.isReferenceCurrent(referenceId, 'task')).toBe(true)
    await f.workspace({ action: 'finish' })
    const next = { ...owner, runId: 'next', turn: { ...owner.turn, generation: 4 } }
    await f.workspace({ action: 'begin', owner: next, allowUserTabs: true })
    expect(await f.workspace({ ...reference, owner: next })).toMatchObject({ ok: true, tabs: [{ tabId }] })
    expect(f.list).toHaveBeenCalledOnce()
  })

  it('cannot reconnect after revocation during candidate discard or reuse a pending approval', async () => {
    const f = fixture()
    await f.begin()
    const { tabId, target } = await f.discover()
    const pending = Promise.withResolvers<void>()
    f.discard.mockReturnValueOnce(pending.promise)
    const selecting = f.workspace({ action: 'discover', browser })
    await vi.waitFor(() => expect(f.discard).toHaveBeenCalledOnce())
    await f.host.runtime.revokeSource('chromium')
    pending.resolve()
    expect(await selecting).toMatchObject({ ok: false })
    expect(await f.workspace({ action: 'claim', tabId, target })).toMatchObject({ ok: false, error: { code: 'BROWSER_TARGET_UNAUTHORIZED' } })
    expect(f.attach).not.toHaveBeenCalled()
    expect(f.factory).toHaveBeenCalledOnce()
    expect(f.list).toHaveBeenCalledOnce()
  })

  it('aborts an in-flight picker only for its own source and refuses late results', async () => {
    const f = fixture()
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof f.list>>>()
    f.list.mockReturnValueOnce(pending.promise)
    const picking = f.host.runtime.discoverForUser('chromium', 'task')
    const [[signal]] = f.list.mock.calls
    await f.host.runtime.revokeSource('firefox')
    expect(signal.aborted).toBe(false)
    await f.host.runtime.revokeSource('chromium')
    expect(signal.aborted).toBe(true)
    pending.resolve([])
    await expect(picking).rejects.toThrow()
  })

  it('releases an existing external operation lease on source revocation without closing the original page', async () => {
    const f = fixture()
    const identity = await f.connect()
    const action = await f.prepare(identity)
    await f.host.runtime.revokeSource('builtin')
    expect(f.release).not.toHaveBeenCalled()
    await f.host.runtime.revokeSource('chromium')
    expect(f.release).toHaveBeenCalledOnce()
    expect(f.close).not.toHaveBeenCalled()
    expect(await f.rpc('act', action)).toMatchObject({ ok: false })
    expect(f.act).not.toHaveBeenCalled()
    expect(await f.workspace({ action: 'discover', browser })).toMatchObject({ error: { code: 'BROWSER_TARGET_UNAUTHORIZED' } })
    expect(f.list).toHaveBeenCalledOnce()
  })

  it('rejects a substituted instance, changed document and expired branch without a fallback', async () => {
    const f = fixture()
    await f.begin()
    const { tabId, target } = await f.discover()
    const claim = { action: 'claim', tabId, target }
    expect(await f.workspace({ ...claim, target: { ...target, browser: { ...target.browser!, generation: 44 } } })).toMatchObject({ ok: false, error: { code: 'BROWSER_TARGET_STALE' } })
    expect(f.attach).not.toHaveBeenCalled()
    f.change({ documentId: 'replaced' })
    expect(await f.workspace(claim)).toMatchObject({ ok: false, error: { code: 'BROWSER_TARGET_STALE' } })
    expect(f.detach).toHaveBeenCalledOnce()
    await f.workspace({ action: 'finish' })
    expect(await f.workspace(claim)).toMatchObject({ ok: false })
    expect(f.attach).toHaveBeenCalledOnce()
    expect(f.host.listGuests()).toHaveLength(0)
  })

  it('does not use the turn callback for an external claim missing its tool authorizer', async () => {
    const f = fixture()
    await f.begin()
    const { tabId, target } = await f.discover()
    await expect(f.host.runtime.workspace({ ...scope, action: 'claim', tabId, target })).rejects.toMatchObject({ code: 'BROWSER_TARGET_UNAUTHORIZED' })
    expect(f.request).not.toHaveBeenCalled()
    expect(f.attach).not.toHaveBeenCalled()
    expect(f.discard).toHaveBeenCalledOnce()
    expect(await f.workspace({ action: 'list' })).toEqual({ ok: true, tabs: [] })
  })

  it('rejects an unauthorized network origin before attaching and discards the selected page', async () => {
    const f = fixture()
    await f.begin()
    const { tabId, target } = await f.discover()
    f.deny()
    expect(await f.workspace({ action: 'claim', tabId, target })).toMatchObject({ ok: false, error: { code: 'BROWSER_NAVIGATION_BLOCKED', reason: 'NETWORK_POLICY_BLOCKED' } })
    expect(f.attach).not.toHaveBeenCalled()
    expect(f.discard).toHaveBeenCalledOnce()
  })

  it('does not allow password actions, files, screenshots or input without network mediation', async () => {
    const f = fixture()
    const identity = await f.connect()
    const action = await f.prepare(identity)
    const { controlEpoch, ...validation } = action
    expect(await f.rpc('validateAction', { ...validation, action: { kind: 'fillPassword', ref: 'e1' } })).toMatchObject({ ok: false, error: { code: 'BROWSER_CAPABILITY_UNAVAILABLE' } })
    expect(await f.rpc('validateAction', { ...validation, action: { kind: 'upload', ref: 'e1', paths: ['/no-access'] } })).toMatchObject({ ok: false, error: { code: 'BROWSER_CAPABILITY_UNAVAILABLE' } })
    expect(await f.rpc('observe', { ...identity, mode: 'screenshot' })).toMatchObject({ ok: false, error: { code: 'BROWSER_CAPABILITY_UNAVAILABLE' } })
    expect(f.validateAction).not.toHaveBeenCalled()
    await f.rpc('releaseControl', { ...identity, controlEpoch })
    Object.assign(f.page, { capabilities: { actions: ['click'] } })
    expect(await f.rpc('validateAction', validation)).toMatchObject({ ok: false, error: { code: 'BROWSER_CAPABILITY_UNAVAILABLE' } })
    expect(f.act).not.toHaveBeenCalled()
  })

  it('refuses stale control releases and never replays an indeterminate dispatch under a fresh lease', async () => {
    const f = fixture()
    const identity = await f.connect()
    const action = await f.prepare(identity)
    const { controlEpoch } = action
    expect(await f.rpc('releaseControl', { ...identity, controlEpoch: controlEpoch - 1 })).toMatchObject({ ok: false })
    expect(f.release).not.toHaveBeenCalled()
    f.act.mockImplementationOnce(async (_input, context) => {
      context.onDispatch()
      throw new Error('untrusted backend diagnostic')
    })
    const failed = await f.rpc('act', action)
    expect(failed).toMatchObject({ ok: false, receipt: { effect: 'unknown' } })
    expect(JSON.stringify(failed)).not.toContain('diagnostic')
    expect(await f.rpc('act', action)).toMatchObject({ ok: false, receipt: { effect: 'not-dispatched' } })
    await f.rpc('releaseControl', { ...identity, controlEpoch })
    const lease = browserAcquireControlResultSchema.parse(await f.rpc('acquireControl', identity))
    if (!lease.ok)
      throw new Error('Could not reacquire control')
    expect(await f.rpc('act', { ...action, controlEpoch: lease.lease.controlEpoch })).toMatchObject({ ok: false, error: { code: 'BROWSER_TARGET_STALE' } })
    expect(f.act).toHaveBeenCalledOnce()
    expect(f.release).toHaveBeenCalledOnce()
  })

  it('releases actual control and rejects a late action when a user takes over while validation is pending', async () => {
    const f = fixture()
    const identity = await f.connect()
    const action = await f.prepare(identity)
    const pending = Promise.withResolvers<void>()
    f.validateAction.mockReturnValueOnce(pending.promise)
    const response = f.rpc('act', action)
    await vi.waitFor(() => expect(f.validateAction).toHaveBeenCalledOnce())
    f.revoke()
    pending.resolve()
    expect(await response).toMatchObject({ ok: false })
    expect(f.act).not.toHaveBeenCalled()
    expect(f.release).toHaveBeenCalledOnce()
    expect(f.detach).toHaveBeenCalledOnce()
    expect(f.close).not.toHaveBeenCalled()
  })

  it('shares admission with built-in pages and holds it until actual detach completes', async () => {
    const f = fixture(1)
    const page = await f.connect()
    expect(() => f.host.ensureSession('other')).toThrow('BROWSER_SESSION_LIMIT_REACHED')
    const pending = Promise.withResolvers<void>()
    f.detach.mockReturnValueOnce(pending.promise)
    const release = f.workspace({ action: 'release', tabId: page.owner.tabId })
    await vi.waitFor(() => expect(f.detach).toHaveBeenCalledOnce())
    expect(() => f.host.ensureSession('other')).toThrow('BROWSER_SESSION_LIMIT_REACHED')
    pending.resolve()
    await release
    expect(f.host.ensureSession('other').conversationId).toBe('other')
    const { tabId, target } = await f.discover()
    expect(await f.workspace({ action: 'claim', tabId, target })).toMatchObject({ ok: false, error: { code: 'BROWSER_SESSION_LIMIT_REACHED' } })
    expect(f.attach).toHaveBeenCalledOnce()
  })

  it('waits for detach already started by the backend when the turn signal aborts', async () => {
    const f = fixture(1)
    f.attach.mockImplementationOnce(async (_target, context) => {
      context.signal.addEventListener('abort', () => context.revoke('disconnected'), { once: true })
      return f.page
    })
    await f.connect()
    const pending = Promise.withResolvers<void>()
    f.detach.mockReturnValueOnce(pending.promise)
    const finished = f.workspace({ action: 'finish' }).then(() => f.host.runtime.externalUsage.count)
    await new Promise<void>(resolve => setImmediate(resolve))
    pending.resolve()
    expect(await finished).toBe(0)
    expect(f.detach).toHaveBeenCalledOnce()
    expect(f.close).not.toHaveBeenCalled()
    expect(f.host.hasSessionCapacity).toBe(true)
  })

  it('returns a lease acquired after cancellation and removes an attachment whose release cannot be confirmed', async () => {
    const f = fixture()
    const identity = await f.connect()
    const pending = Promise.withResolvers<ReturnType<typeof f.acquire>>()
    const acquire = vi.fn(() => pending.promise)
    Object.assign(f.page, { acquire })
    const abort = new AbortController()
    const response = f.rpc('acquireControl', identity, abort.signal)
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce())
    abort.abort()
    pending.resolve({ release: f.release, assertCurrent: () => {} })
    expect(await response).toMatchObject({ ok: false })
    expect(f.release).toHaveBeenCalledOnce()
    Object.assign(f.page, { acquire: f.acquire })
    const { controlEpoch } = await f.prepare(identity)
    f.release.mockRejectedValueOnce(new Error('release failed'))
    expect(await f.rpc('releaseControl', { ...identity, controlEpoch })).toMatchObject({ ok: false })
    expect(await f.workspace({ action: 'list' })).toEqual({ ok: true, tabs: [] })
    expect(f.detach).toHaveBeenCalledOnce()
    expect(f.close).not.toHaveBeenCalled()
  })

  it.each(['finish', 'cancel', 'revoke'] as const)('waits for an already launched process to finish cleanup before %s resolves', async (reason) => {
    const f = fixture(1)
    const started = Promise.withResolvers<AbortSignal>()
    const cleanup = Promise.withResolvers<void>()
    let cleaned = false
    f.backend.create = async (_instance, context) => {
      context.onLaunch?.()
      started.resolve(context.signal)
      await cleanup.promise
      cleaned = true
      context.signal.throwIfAborted()
      return f.page
    }
    await f.begin()
    const opening = f.rpc('open', managedOpen)
    const signal = await started.promise
    const stop = reason === 'finish'
      ? f.workspace({ action: 'finish' })
      : reason === 'cancel'
        ? f.rpc('cancel', { ...scope, owner: managedOpen.owner })
        : f.host.runtime.revokeSource('chromium')
    const settled = stop.then(() => cleaned)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(signal.aborted).toBe(true)
    expect(f.host.hasSessionCapacity).toBe(false)
    cleanup.resolve()
    expect(await settled).toBe(true)
    expect(await opening).toMatchObject({ ok: false })
    expect(f.host.hasSessionCapacity).toBe(true)
  })

  it('can finish while a native confirmation is unanswered and cannot launch after late consent', async () => {
    const f = fixture(1)
    const shown = Promise.withResolvers<void>()
    const consent = Promise.withResolvers<void>()
    let launched = false
    f.backend.create = async (_instance, context) => {
      shown.resolve()
      await consent.promise
      context.onLaunch?.()
      launched = true
      return f.page
    }
    await f.begin()
    const opening = f.rpc('open', managedOpen)
    await shown.promise
    const finished = f.workspace({ action: 'finish' })
    const result = await Promise.race([finished, new Promise<void>(resolve => setImmediate(resolve))])
    consent.resolve()
    expect(result).toMatchObject({ ok: true })
    expect(await opening).toMatchObject({ ok: false })
    expect(launched).toBe(false)
    expect(f.host.hasSessionCapacity).toBe(true)
  })

  it('does not publish or keep a late attachment after cancellation or source revocation', async () => {
    const f = fixture()
    await f.begin()
    const { tabId, target } = await f.discover()
    const pending = Promise.withResolvers<BrowserBackendPage>()
    f.attach.mockImplementationOnce(() => pending.promise)
    const reply = f.workspace({ action: 'claim', tabId, target })
    await vi.waitFor(() => expect(f.attach).toHaveBeenCalledOnce())
    await f.host.runtime.revokeSource('chromium')
    pending.resolve(f.page)
    expect(await reply).toMatchObject({ ok: false })
    expect(await f.workspace({ action: 'list' })).toEqual({ ok: true, tabs: [] })
    expect(f.dispose).toHaveBeenCalledOnce()
    expect(f.detach).toHaveBeenCalledOnce()
    expect(f.close).not.toHaveBeenCalled()
  })
})

describe('document-bound desktop references', () => {
  it('discards only pending choices in the matching conversation, never in-turn references', async () => {
    const f = fixture()
    const runtime = f.host.runtime
    const [unused] = await runtime.discoverForUser('chromium', 'task')
    runtime.discardReferences('other', [unused.referenceId])
    expect(runtime.isReferenceCurrent(unused.referenceId, 'task')).toBe(true)
    runtime.discardReferences('task', [unused.referenceId, unused.referenceId])
    expect(runtime.isReferenceCurrent(unused.referenceId, 'task')).toBe(false)
    expect(f.discard).toHaveBeenCalledOnce()
    const [current] = await runtime.discoverForUser('chromium', 'task')
    await f.begin()
    expect(await f.workspace({ action: 'discover', tabId: current.tabId, browser, referenceId: current.referenceId })).toMatchObject({ ok: true })
    runtime.discardReferences('task', [current.referenceId])
    expect(runtime.isReferenceCurrent(current.referenceId, 'task')).toBe(true)
    expect(f.discard).toHaveBeenCalledOnce()
    await f.workspace({ action: 'finish' })
    expect(f.discard).toHaveBeenCalledTimes(2)
  })

  it('revokes pending and in-turn references across tasks only for the selected source', async () => {
    const f = fixture()
    const runtime = f.host.runtime
    const [pending] = await runtime.discoverForUser('chromium', 'other')
    const [current] = await runtime.discoverForUser('chromium', 'task')
    await f.begin()
    const discover = { action: 'discover', tabId: current.tabId, browser, referenceId: current.referenceId }
    expect(await f.workspace(discover)).toMatchObject({ ok: true })
    await runtime.revokeSource('firefox')
    expect(runtime.isReferenceCurrent(pending.referenceId, 'other')).toBe(true)
    expect(runtime.isReferenceCurrent(current.referenceId, 'task')).toBe(true)
    await runtime.revokeSource('chromium')
    expect(runtime.isReferenceCurrent(pending.referenceId, 'other')).toBe(false)
    expect(await f.workspace(discover)).toMatchObject({ ok: false, error: { code: 'BROWSER_TARGET_STALE' } })
    await runtime.revokeSource('chromium')
    expect(f.discard).toHaveBeenCalledTimes(2)
    expect(f.dispose).toHaveBeenCalledOnce()
    expect(f.factory).toHaveBeenCalledOnce()
    expect(f.list).toHaveBeenCalledTimes(2)
  })

  it('isolates a user-picked tab from bare discovery, validates it again at claim and consumes it once', async () => {
    const f = fixture()
    const [reference] = await f.host.runtime.discoverForUser('chromium', 'task')
    expect(reference).toMatchObject({ origin: 'https://example.test', title: 'Title' })
    expect(JSON.stringify(reference)).not.toMatch(/private|secret/)
    const { tabId, referenceId, browser: { source, instanceId, generation } } = reference
    const selector = { source, instanceId, generation }
    await f.begin()
    const discover = { action: 'discover', tabId, browser: selector }
    expect(await f.workspace(discover)).toMatchObject({ ok: false })
    const result = browserTabsResultSchema.parse(await f.workspace({ ...discover, referenceId }))
    const tab = result.ok && result.tabs[0]
    if (!tab || !('target' in tab))
      throw new Error('Missing frozen candidate')
    const claim = { action: 'claim', tabId, target: tab.target }
    expect(await f.workspace(claim)).toMatchObject({ ok: false })
    expect(f.attach).not.toHaveBeenCalled()
    expect(await f.workspace({ ...claim, referenceId })).toMatchObject({ ok: true, tabs: [{ tabId, userTab: true }] })
    await f.workspace({ action: 'release', tabId })
    expect(await f.workspace({ ...discover, referenceId })).toMatchObject({ ok: false })
    expect(f.list).toHaveBeenCalledOnce()
    expect(f.attach).toHaveBeenCalledOnce()
  })

  it.each(['document', 'revocation', 'timeout', 'task'] as const)('refuses a stale selection after %s without reopening the picker', async (change) => {
    const f = fixture()
    vi.useFakeTimers()
    try {
      const [ref] = await f.host.runtime.discoverForUser('chromium', change === 'task' ? 'different' : 'task')
      await f.begin()
      if (change === 'document')
        f.change({ documentId: 'other-document' })
      if (change === 'revocation')
        await f.host.runtime.revokeSource('chromium')
      if (change === 'timeout')
        await vi.advanceTimersByTimeAsync(120_001)
      const result = await f.workspace({ action: 'discover', tabId: ref.tabId, browser, referenceId: ref.referenceId })
      expect(result).toMatchObject({ ok: false })
      expect(f.list).toHaveBeenCalledOnce()
      expect(f.attach).not.toHaveBeenCalled()
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('uses a one-time alias for a built-in user tab and restores its original identity on release', async () => {
    const { host } = createFixture()
    hosts.add(host)
    const user = host.ensureSession('task', 'manual')
    await host.navigate(user.sessionId, 'https://example.test/original')
    const [ref] = await host.runtime.discoverForUser('builtin', 'task')
    const { tabId, referenceId } = ref
    const [original] = await host.runtime.workspace({ ...scope, action: 'begin', allowUserTabs: true })
    expect(original.tabId).not.toBe(tabId)
    const discover = { ...scope, action: 'discover' as const, tabId, browser: { source: 'builtin' as const, instanceId: 'builtin', generation: 0 }, referenceId }
    const [tab] = await host.runtime.workspace(discover)
    if (!('target' in tab))
      throw new Error('Missing built-in selection')
    const claim = { ...scope, action: 'claim' as const, tabId, target: tab.target }
    await expect(host.runtime.workspace(claim)).rejects.toMatchObject({ code: 'BROWSER_TAB_GONE' })
    await expect(host.runtime.workspace({ ...claim, referenceId })).resolves.toMatchObject([{ tabId, userTab: true }])
    expect(host.runtime.findSession('task', { ...owner, tabId })).toMatchObject({ sessionId: user.sessionId, pageId: user.pageId })
    await host.runtime.workspace({ ...scope, action: 'release', tabId })
    expect(host.listUserTabs('task')).toMatchObject([{ tabId: original.tabId }])
    await expect(host.runtime.workspace(discover)).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
  })

  it('prevents a revoked turn from reclaiming any built-in original even with a refreshed target or fresh UI reference', async () => {
    const { host } = createFixture()
    hosts.add(host)
    const user = host.ensureSession('task', 'manual')
    await host.navigate(user.sessionId, 'https://example.test/user')
    const begin = { ...scope, action: 'begin', allowUserTabs: true } as const
    const [tab] = await host.runtime.workspace(begin)
    if (!('target' in tab))
      throw new Error('Missing candidate')
    await host.runtime.revokeSource('builtin')
    const claim = { ...scope, action: 'claim' as const, tabId: tab.tabId, target: tab.target }
    const denied = { code: 'BROWSER_TARGET_UNAUTHORIZED' }
    await expect(host.runtime.workspace(claim)).rejects.toMatchObject(denied)
    expect(await host.runtime.workspace(begin)).toEqual([])
    expect(await host.runtime.workspace({ ...scope, action: 'list' })).toEqual([])
    await expect(host.runtime.workspace({ ...scope, action: 'discover' })).rejects.toMatchObject(denied)
    const [current] = host.listUserTabs('task')
    await expect(host.runtime.workspace({ ...claim, target: current.target })).rejects.toMatchObject(denied)
    const [{ tabId, referenceId }] = await host.runtime.discoverForUser('builtin', 'task')
    const discover = { ...scope, action: 'discover' as const, tabId, referenceId }
    await expect(host.runtime.workspace(discover)).rejects.toMatchObject(denied)
    const taskOwner = { ...owner, tabId: 't000000000005' }
    const task = host.ensureAgentSession('task', taskOwner)
    expect(host.runtime.findSession('task', taskOwner)).toMatchObject({ sessionId: task.sessionId })
    expect(await host.runtime.workspace({ ...scope, action: 'list' })).toMatchObject([{ tabId: taskOwner.tabId }])
    await host.runtime.workspace({ ...scope, action: 'finish' })
    const next = { ...owner, runId: 'next', turn: { ...owner.turn, generation: 4 } }
    await host.runtime.workspace({ ...begin, owner: next })
    const [fresh] = await host.runtime.workspace({ ...discover, owner: next })
    if (!('target' in fresh))
      throw new Error('Missing candidate for the next turn')
    await host.runtime.workspace({ ...claim, owner: next, tabId, referenceId, target: fresh.target })
    const lease = await host.runtime.acquireControl({ sessionId: user.sessionId, pageId: user.pageId, owner: { ...next, tabId } })
    await host.runtime.revokeSource('builtin')
    expect(host.hasPage(user)).toBe(true)
    expect(host.getState(user.sessionId).controller).toBe('human')
    expect(() => host.assertControl(lease)).toThrow()
    expect(() => host.runtime.findSession('task', { ...next, tabId })).toThrow()
  })

  it('rejects assigning a claimed manual tab to a different task until it has been returned', async () => {
    const { host } = createFixture()
    hosts.add(host)
    const user = host.ensureSession(null, 'manual')
    await host.navigate(user.sessionId, 'https://example.test/user')
    const [tab] = await host.runtime.workspace({ ...scope, action: 'begin', allowUserTabs: true })
    if (!('target' in tab))
      throw new Error('Missing candidate')
    await host.runtime.workspace({ ...scope, action: 'claim', tabId: tab.tabId, target: tab.target })
    expect(() => host.setManualTabTask(user.sessionId, 'other')).toThrow('another task')
    expect(host.manualTabTask(user.sessionId)).toBeUndefined()
    await host.runtime.workspace({ ...scope, action: 'release', tabId: tab.tabId })
    expect(await host.runtime.workspace({ ...scope, action: 'list' })).toMatchObject([{ tabId: tab.tabId, reason: 'user_tab' }])
    host.setManualTabTask(user.sessionId, 'other')
    expect(host.manualTabTask(user.sessionId)).toBe('other')
  })

  it('rejects a same-URL replacement between approval and claim in the built-in browser', async () => {
    const fixture = createFixture()
    const { host } = fixture
    hosts.add(host)
    const user = host.ensureSession('task', 'manual')
    await host.navigate(user.sessionId, 'https://example.test/same')
    const [{ tabId, referenceId }] = await host.runtime.discoverForUser('builtin', 'task')
    await host.runtime.workspace({ ...scope, action: 'begin', allowUserTabs: true })
    const [tab] = await host.runtime.workspace({ ...scope, action: 'discover', browser: { source: 'builtin' }, tabId, referenceId })
    if (!('target' in tab))
      throw new Error('Missing selection')
    expect(host.runtime.isReferenceCurrent(referenceId, 'task')).toBe(true)
    fixture.webContents.emit('did-navigate', {}, fixture.webContents.currentUrl)
    expect(host.runtime.isReferenceCurrent(referenceId, 'task')).toBe(false)
    await expect(host.runtime.workspace({ ...scope, action: 'claim', tabId, referenceId, target: tab.target })).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
    expect(host.getState(user.sessionId).controller).toBe('human')
  })
})

describe('page retention is independent from visibility', () => {
  it.each(['finish', 'cancel', 'disconnect'] as const)('reclaims an unshown managed page after %s, but never its user-owned peer', async (reason) => {
    for (const type of ['created', 'original']) {
      const f = fixture()
      const identity = type === 'created' ? await f.create() : await f.connect()
      f.change({ visible: type === 'created' })
      await f.workspace({ action: 'list' })
      if (reason === 'finish')
        await f.workspace({ action: 'finish' })
      else if (reason === 'cancel')
        await f.rpc('cancel', { ...scope, owner: identity.owner })
      else
        f.disconnect()
      await vi.waitFor(() => expect(f.detach).toHaveBeenCalledOnce())
      expect(f.close).toHaveBeenCalledTimes(type === 'created' ? 1 : 0)
    }
  })

  it('never promises delivery or draft retention for an explicitly disposable process', async () => {
    const f = fixture()
    Object.assign(f.page, { capabilities: { ...f.page.capabilities, ephemeral: true } })
    const identity = await f.create()
    const state = f.host.runtime.getState({ sessionId: identity.sessionId, owner: identity.owner })
    expect(state.browser).toMatchObject({ ephemeral: true, capabilities: expect.arrayContaining(['close']) })
    expect(state.browser?.capabilities).not.toContain('show')
    expect(state.browser?.capabilities).not.toContain('release')
    const action = await f.prepare(identity)
    for (const kind of ['show', 'release'])
      expect(await f.workspace({ action: kind, tabId: identity.owner.tabId })).toMatchObject({ ok: false, error: { code: 'BROWSER_CAPABILITY_UNAVAILABLE' } })
    expect(f.show).not.toHaveBeenCalled()
    expect(f.detach).not.toHaveBeenCalled()
    expect(f.close).not.toHaveBeenCalled()
    expect(await f.rpc('act', { ...action, action: { kind: 'fill', ref: 'e1', text: 'temporary' } })).toMatchObject({ ok: true })
    await f.workspace({ action: 'finish' })
    expect(f.close).toHaveBeenCalledOnce()
  })

  it.each(['close', 'cancel', 'revoke'] as const)('does not treat release as destruction, but cleans up a disposable page on %s', async (reason) => {
    const f = fixture()
    Object.assign(f.page, { capabilities: { ...f.page.capabilities, ephemeral: true } })
    const { sessionId, owner } = await f.create()
    const session = { sessionId, owner }
    expect(await f.workspace({ action: 'release', tabId: owner.tabId })).toMatchObject({ ok: false, error: { code: 'BROWSER_CAPABILITY_UNAVAILABLE' } })
    expect(await f.rpc('getState', session)).toMatchObject({ ok: true, state: { browser: { ephemeral: true } } })
    if (reason === 'revoke') {
      await f.host.runtime.revokeSource('chromium')
      expect(f.dispose).toHaveBeenCalledOnce()
    }
    else {
      const result = await f.rpc(reason, reason === 'close' ? session : { ...scope, owner })
      expect(result).toMatchObject({ ok: true })
      expect(f.close).toHaveBeenCalledOnce()
    }
    expect(await f.workspace({ action: 'list' })).toEqual({ ok: true, tabs: [] })
    await f.workspace({ action: 'finish' })
    expect(f.detach).toHaveBeenCalledOnce()
  })

  it('preserves explicitly shown and taken-over pages even after they are hidden', async () => {
    for (const intent of ['show', 'takeover']) {
      const f = fixture()
      const input = await f.create()
      if (intent === 'show')
        expect(await f.workspace({ action: 'show', tabId: input.owner.tabId })).toEqual({ ok: true, tabs: [] })
      else
        f.revoke()
      f.change({ visible: false })
      await f.workspace({ action: 'finish' })
      await vi.waitFor(() => expect(f.detach).toHaveBeenCalledOnce())
      expect(f.close).not.toHaveBeenCalled()
    }
  })

  it.each([true, false])('protects an edited document until the main document changes (replaced: %s)', async (replaced) => {
    const f = fixture()
    const identity = await f.create()
    const action = await f.prepare(identity)
    expect(await f.rpc('act', { ...action, action: { kind: 'fill', ref: 'e1', text: 'draft' } })).toMatchObject({ ok: true })
    await f.rpc('releaseControl', { ...identity, controlEpoch: action.controlEpoch })
    if (replaced)
      f.change({ documentId: 'replacement' })
    await f.workspace({ action: 'list' })
    await f.workspace({ action: 'finish' })
    expect(f.close).toHaveBeenCalledTimes(replaced ? 1 : 0)
  })

  it('does not convert a transient Electron visibility update into delivery or change a user tab into a work page', async () => {
    const { host } = createFixture()
    hosts.add(host)
    const user = host.ensureSession('task', 'manual')
    await host.navigate(user.sessionId, 'https://example.test/user')
    const tabs: BrowserTabSummary[] = host.workspace({ ...scope, action: 'begin', allowUserTabs: true })
    const [tab] = tabs
    if (!('target' in tab))
      throw new Error('Missing user tab')
    host.workspace({ ...scope, action: 'claim', tabId: tab.tabId, target: tab.target })
    const temporary = host.ensureAgentSession('task', { ...owner, tabId: 't0123456789ab' })
    host.setSurface({ sessionId: temporary.sessionId, visible: true }, 'presentation')
    host.setSurface({ sessionId: temporary.sessionId, visible: false }, 'presentation')
    const retained = host.ensureAgentSession('task', { ...owner, tabId: 't0123456789ac' })
    host.takeControl(retained.sessionId)
    host.returnToAgent(retained.sessionId, host.getState(retained.sessionId).controlEpoch)
    host.workspace({ ...scope, action: 'finish' })
    expect(host.hasPage(user)).toBe(true)
    expect(host.hasPage(temporary)).toBe(false)
    expect(host.hasPage(retained)).toBe(true)
  })
})
