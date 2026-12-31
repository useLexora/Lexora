import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { BrowserBackend, BrowserBackendContext, BrowserBackendPage, BrowserBackendTarget } from '../../../../electron/main/browser/runtime/BrowserBackend'
import type { BrowserObservation } from '../../../../shared/browser'
import type { BuddyCapabilityContext } from '../../agent/extensions/BuddyCapability'
import type { BuddyExtensionRunContext } from '../../agent/extensions/BuddyExtensionRunContext'
import type { ApprovalRequest, ApprovalRequestResult } from '../../approvals/ApprovalService'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { configureSemanticObservation, createFixture } from '../../../../electron/main/browser/__tests__/browserHostFixture'
import { BrowserHost } from '../../../../electron/main/browser/BrowserHost'
import { registerBrowserHostRpc } from '../../../../electron/main/browser/registerBrowserHostRpc'
import { RuntimeRpcPeer } from '../../../../platform/ipc/runtimeRpcPeer'
import { DEFAULT_NETWORK_PERMISSIONS } from '../../../../shared/permissions/networkPermissions'
import { ToolAuthorizationService } from '../../permissions/ToolAuthorizationService'
import { createBrowserCapability } from '../browserExtension'
import { BrowserHostClient } from '../BrowserHostClient'
import { BROWSER_TOOLS } from '../browserToolContract'
import { browserPolicyBlock } from '../browserToolFailure'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0))
    await cleanup()
})

const source = { source: 'chromium' } as const
const original = { action: 'use', intent: 'original', browser: source }
const url = 'https://example.test/report'

// Only the native page is substituted. Tool policy, cancellation, wire parsing, ownership,
// network callbacks, leases and the public-to-native target mapping use the product chain.
function fixture(allowUserTabs = true, builtin?: BrowserHost, sourceId: 'chromium' | 'firefox' = 'chromium') {
  let receiveService: (message: unknown) => void
  let receiveHost: (message: unknown) => void
  const service = new RuntimeRpcPeer({ transport: {
    postMessage: message => queueMicrotask(() => receiveHost(structuredClone(message))),
    subscribe(listener) {
      receiveService = listener
      return () => {}
    },
  } })
  const main = new RuntimeRpcPeer({ transport: {
    postMessage: message => queueMicrotask(() => receiveService(structuredClone(message))),
    subscribe(listener) {
      receiveHost = listener
      return () => {}
    },
  } })
  const calls = vi.spyOn(service, 'request')
  const workspaceCalls = () => calls.mock.calls.filter(([method]) => method === 'host.browser.workspace').map(([, input]) => (input as { action: string }).action)
  const target: BrowserBackendTarget = {
    instanceId: 'instance-A',
    generation: 1,
    tabId: 'private-native-tab',
    documentId: 'private-document',
    title: 'Report',
    visible: true,
    url,
    capabilities: { actions: [], read: ['text'] },
  }
  let live = { ...target }
  const observation = (context: BrowserBackendContext): BrowserObservation => ({
    sessionId: context.sessionId,
    pageId: context.pageId,
    title: live.title,
    url: live.url,
    observationId: randomUUID(),
    documentRevision: 1,
    status: 'ready',
    truncated: false,
    elements: [],
  })
  const release = vi.fn()
  const detach = vi.fn()
  const close = vi.fn(async () => {})
  const show = vi.fn(async () => {})
  const act = vi.fn<NonNullable<BrowserBackendPage['act']>>(async (_input, context) => {
    context.onDispatch()
    return { receipt: { effect: 'dispatched' }, observation: observation(context) }
  })
  const page: BrowserBackendPage = {
    capabilities: target.capabilities!,
    state: () => live,
    acquire: context => ({ assertCurrent: context.assertCurrent, release }),
    observe: async (_input, context) => observation(context),
    read: async (_input, context) => ({
      mode: 'text',
      sessionId: context.sessionId,
      pageId: context.pageId,
      frameId: 'main',
      title: live.title,
      url: live.url,
      documentRevision: 1,
      sourceTruncated: false,
      truncated: false,
      items: [{ kind: 'text', text: 'Saved draft' }],
    }),
    show,
    close,
    detach,
    invalidate() {},
  }
  const list = vi.fn<BrowserBackend['list']>(async () => [target])
  const attach = vi.fn<BrowserBackend['attach']>(async () => page)
  const create = vi.fn<NonNullable<BrowserBackend['create']>>(async () => {
    live = { ...target, documentId: 'blank', tabId: 'private-new-tab', url: 'about:blank', visible: false }
    return {
      ...page,
      capabilities: { actions: ['navigate'], read: ['text'], screenshot: true, network: true, ephemeral: true },
      validateAction() {},
      act,
      navigate: async (destination, context) => {
        context.onDispatch()
        live = { ...live, url: destination, documentId: 'loaded' }
        return undefined
      },
    }
  })
  const discard = vi.fn()
  const backend = vi.fn(() => ({
    source: sourceId,
    list,
    attach,
    discard,
    isCurrent: (value: BrowserBackendTarget) => value.documentId === live.documentId && value.tabId === live.tabId && value.url === live.url,
    create: sourceId === 'chromium' ? create : undefined,
    dispose() {},
  }))
  const host = builtin ?? new BrowserHost({ backends: { [sourceId]: backend } })
  const unregister = registerBrowserHostRpc(main, { getHost: () => host })
  const lifetime = new AbortController()
  const run: BuddyExtensionRunContext = {
    runId: 'run',
    signal: lifetime.signal,
    flushProjectedEvents: async () => {},
    onToolExecutionAuthorized: async () => {},
  }
  const onRelease = new Set<() => Promise<void>>()
  const request = vi.fn(async (_request: ApprovalRequest): Promise<ApprovalRequestResult> => ({ approvalId: 'approved', decision: 'approved_once' }))
  const networkApproval = vi.fn(async (_request: ApprovalRequest): Promise<ApprovalRequestResult> => ({ approvalId: 'website', decision: 'approved_once' }))
  const networkSettings = structuredClone(DEFAULT_NETWORK_PERMISSIONS)
  const policy = new ToolAuthorizationService({
    approvalAvailable: allowUserTabs,
    approvalPolicy: 'manual',
    executionProfile: 'workspace_write',
    getGrants: () => [],
    cwd: process.cwd(),
    owner: { kind: 'conversation', id: 'task' },
    approvalService: { request: input => input.kind === 'network' ? networkApproval(input) : request(input) },
    networkPermissions: { get: async () => networkSettings, allow: async () => { throw new Error('Unexpected persistent permission') } },
  })
  const authorizeNetwork = vi.fn<NonNullable<BuddyCapabilityContext['authorizeNetwork']>>(async ({ toolName, toolCallId, url, operation, signal, transient }) => {
    const target = new URL(url)
    const event = { toolName, toolCallId, input: { url } }
    try {
      const denial = await policy.authorize(event, run, { access: 'network', paths: [] }, {
        network: { host: target.hostname, port: Number(target.port || (target.protocol === 'https:' ? 443 : 80)) },
        networkOperation: operation,
        signal,
      })
      if (denial)
        throw Object.assign(new Error(denial), { toolCallBlockReason: denial })
    }
    finally {
      if (transient)
        policy.releaseExecutionPermit(event, run)
    }
  })
  const presentPanel = vi.fn(async () => {})
  const capability = createBrowserCapability({
    hostPlatform: 'linux',
    conversationId: 'task',
    host: new BrowserHostClient(service),
    authorizeNetwork,
    getGrants: () => [],
    getOwner: () => ({ runId: run.runId, buddyId: 'actor' }),
    onOpening: presentPanel,
    getTurn: () => ({ allowUserTabs, signal: run.signal, branchId: 'branch', generation: 1, onRelease }),
    assertExecutionPermit(toolCallId, toolName, input) {
      const permit = policy.getExecutionPermit({ toolCallId, toolName, input }, run)
      if (!permit || !policy.isPermitCurrent(permit, run))
        throw new Error('TOOL_AUTHORIZATION_EXPIRED')
    },
  })
  const tools = new Map<string, ToolDefinition>()
  capability.extension.factory({
    on() {},
    registerTool(tool: ToolDefinition) { tools.set(tool.name, tool) },
  } as never)
  async function call(member: keyof typeof BROWSER_TOOLS, input: Record<string, unknown>, signal = run.signal) {
    const toolName = BROWSER_TOOLS[member].name
    const toolCallId = randomUUID()
    const event = { type: 'tool_call' as const, toolCallId, toolName, input }
    const classification = await capability.classify(event, signal)
    if (!classification)
      throw new Error('Unclassified browser call')
    const denial = 'blocked' in classification ? classification.reason : await policy.authorize(event, run, classification)
    if (denial)
      return JSON.parse(browserPolicyBlock(toolName, denial) ?? JSON.stringify({ code: denial }))
    try {
      const result = await tools.get(toolName)!.execute(toolCallId, input, signal, undefined, {} as never)
      const text = result.content[0]
      if (text?.type !== 'text')
        throw new Error('Missing browser result')
      return JSON.parse(text.text)
    }
    finally { policy.releaseExecutionPermit(event, run) }
  }
  cleanups.push(async () => {
    await capability.dispose?.()
    unregister()
    service.close(new Error('Done'))
    main.close(new Error('Done'))
    host.dispose()
    await host.whenIdle()
  })
  return {
    call,
    request,
    networkApproval,
    networkSettings,
    discard,
    async reference() {
      const [{ tabId, referenceId, browser: { source, instanceId, generation } }] = await host.runtime.discoverForUser(sourceId, 'task')
      return { ...original, tabId, referenceId, browser: { source, instanceId, generation } }
    },
    target,
    backend,
    list,
    attach,
    create,
    workspaceCalls,
    authorizeNetwork,
    release,
    detach,
    close,
    show,
    presentPanel,
    act,
    lifetime,
    onRelease,
    replaceDocument() { live = { ...live, documentId: 'same-url-different-document' } },
  }
}

describe('browser tools through Core, RPC and the host runtime', () => {
  it('uses the actual built-in manual document without an initial list and hands it back without closing it', async () => {
    const guest = createFixture()
    const f = fixture(true, guest.host)
    const manual = guest.host.ensureSession(null, 'user-draft')
    await guest.host.navigate(manual.sessionId, `${url}?token=private`)
    configureSemanticObservation(guest.webContents)
    const used = await f.call('task_tabs', { action: 'use', intent: 'original', match: 'example.test/report' })
    expect(used).toMatchObject({ original: true, browser: { source: 'builtin' }, observation: { sessionId: manual.sessionId, pageId: manual.pageId } })
    expect(f.workspaceCalls()).toEqual(['begin', 'discover', 'claim'])
    expect(JSON.stringify(used)).not.toContain('token=private')
    expect(guest.webContents.loadURL).toHaveBeenCalledOnce()
    expect(await f.call('task_tabs', { action: 'show', tabId: used.tabId })).toMatchObject({ shown: 'panel' })
    expect(f.presentPanel).toHaveBeenCalledOnce()
    expect(await f.call('task_tabs', { action: 'release', tabId: used.tabId })).toMatchObject({ released: true })
    expect(guest.host.getState(manual.sessionId)).toMatchObject({ conversationId: null, controller: 'human' })
    expect(guest.webContents.isDestroyed()).toBe(false)
  })

  it('resumes the same task page directly after a listed manual takeover and never replays a denied action', async () => {
    const guest = createFixture()
    const f = fixture(true, guest.host)
    const { tabId } = await f.call('open', { kind: 'url', url })
    configureSemanticObservation(guest.webContents)
    const first = await f.call('snapshot', { tabId })
    const paused = guest.host.takeControl(first.sessionId)
    expect(await f.call('task_tabs', { action: 'list' })).toMatchObject({ tabs: [{ tabId, canControl: false, reason: 'user_controlled' }] })
    for (const mode of ['text', 'network'])
      expect(await f.call('read', { tabId, mode })).toMatchObject({ code: 'BROWSER_USER_CONTROLLED', recovery: 'wait_for_handback' })
    expect(await f.call('act', { tabId, action: { kind: 'reload' } })).toMatchObject({ code: 'BROWSER_USER_CONTROLLED', receipt: { effect: 'not-dispatched' } })
    guest.host.returnToAgent(first.sessionId, paused.controlEpoch)
    const restored = await f.call('snapshot', { tabId })
    expect(restored).toMatchObject({ tabId, sessionId: first.sessionId, pageId: first.pageId })
    expect(restored.observationId).not.toBe(first.observationId)
    const requests = f.workspaceCalls()
    expect(requests).not.toContain('discover')
    expect(await f.call('snapshot', { tabId })).toMatchObject({ pageId: first.pageId })
    expect(f.workspaceCalls()).toEqual(requests)
    expect(guest.webContents.loadURL).toHaveBeenCalledOnce()
    expect(guest.webContents.reload).not.toHaveBeenCalled()
  })

  it('revalidates a paused original on explicit resume without reclaiming or switching to another same-URL page', async () => {
    const guest = createFixture()
    const f = fixture(true, guest.host)
    const manual = guest.host.ensureSession(null, 'manual')
    await guest.host.navigate(manual.sessionId, url)
    configureSemanticObservation(guest.webContents)
    const { tabId } = await f.call('task_tabs', { action: 'use', intent: 'original' })
    const paused = guest.host.takeControl(manual.sessionId)
    await f.call('task_tabs', { action: 'list' })
    guest.host.returnToAgent(manual.sessionId, paused.controlEpoch)
    expect(await f.call('task_tabs', { action: 'use', intent: 'resume', tabId })).toMatchObject({ tabId, original: true, observation: { pageId: manual.pageId } })
    const other = await f.call('open', { kind: 'url', url })
    expect(other.tabId).not.toBe(tabId)
    guest.host.takeControl(manual.sessionId)
    await f.call('task_tabs', { action: 'list' })
    await guest.host.close(manual.sessionId)
    expect(await f.call('snapshot', { tabId })).toMatchObject({ code: 'BROWSER_TAB_GONE' })
    expect(f.workspaceCalls().filter(action => action !== 'list')).toEqual(['begin', 'discover', 'claim'])
    expect(f.request).toHaveBeenCalledOnce()
  })

  it('claims the selected original once after approval and only uses its task binding thereafter', async () => {
    const f = fixture()
    expect(await f.call('task_tabs', { action: 'list' })).toEqual({ tabs: [] })
    expect(f.backend).not.toHaveBeenCalled()
    const used = await f.call('task_tabs', original)
    expect(used).toMatchObject({ tabId: expect.stringMatching(/^t[0-9a-f]{12}$/), original: true, browser: { ...source, instanceId: 'instance-A', generation: 1 }, observation: { title: 'Report' } })
    expect(used.browserNotice).toContain('Read-only personal Chromium')
    expect(used.browser).not.toHaveProperty('ephemeral')
    expect(JSON.stringify(used)).not.toContain('private-')
    const { tabId } = used
    expect(f.request).toHaveBeenCalledWith(expect.objectContaining({ kind: 'browser', browser: expect.objectContaining({ action: 'claim', origin: 'https://example.test', targetName: 'Report' }) }))
    expect(f.request.mock.invocationCallOrder[0]).toBeLessThan(f.attach.mock.invocationCallOrder[0]!)
    expect(f.authorizeNetwork).toHaveBeenCalledWith(expect.objectContaining({ url, operation: 'access' }))
    expect(await f.call('read', { tabId })).toMatchObject({ items: [{ text: 'Saved draft' }] })
    expect(await f.call('task_tabs', { action: 'use', intent: 'resume', tabId })).toMatchObject({ tabId, observation: { title: 'Report' } })
    expect(await f.call('snapshot', { tabId, mode: 'screenshot' })).toMatchObject({ code: 'BROWSER_CAPABILITY_UNAVAILABLE' })
    expect(await f.call('act', { tabId, action: { kind: 'reload' } })).toMatchObject({ code: 'BROWSER_CAPABILITY_UNAVAILABLE', receipt: { effect: 'not-dispatched' } })
    expect(f.workspaceCalls()).toEqual(['begin', 'discover', 'claim'])
    expect(await f.call('task_tabs', { action: 'show', tabId })).toMatchObject({ shown: 'external' })
    expect(f.show).toHaveBeenCalledOnce()
    expect(f.presentPanel).not.toHaveBeenCalled()
    expect(await f.call('task_tabs', { action: 'close', tabId })).toMatchObject({ code: 'BROWSER_CAPABILITY_UNAVAILABLE' })
    expect(await f.call('task_tabs', { action: 'release', tabId })).toMatchObject({ released: true })
    expect(f.detach).toHaveBeenCalledOnce()
    expect(f.close).not.toHaveBeenCalled()
    expect(f.list).toHaveBeenCalledOnce()
    expect(f.create).not.toHaveBeenCalled()
  })

  it.each([false, true])('checks the same URL twice under one task_tabs approval without granting a later tool or turn request (UI reference: %s)', async (picked) => {
    const f = fixture()
    const used = await f.call('task_tabs', picked ? await f.reference() : original)
    expect(used).toMatchObject({ original: true, observation: { url } })
    const [{ toolCallId, toolName }] = f.request.mock.calls[0]!
    expect(toolName).toBe('lexora_browser_task_tabs')
    expect(f.authorizeNetwork.mock.calls.map(([input]) => input)).toEqual([
      expect.objectContaining({ toolCallId, toolName, url, operation: 'access' }),
      expect.objectContaining({ toolCallId, toolName, url, operation: 'access' }),
    ])
    expect(f.networkApproval).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ toolCallId, toolName, networkPermission: { host: 'example.test', port: 443, operation: 'access' } }))
    expect(f.request.mock.invocationCallOrder[0]).toBeLessThan(f.networkApproval.mock.invocationCallOrder[0]!)
    expect(f.networkApproval.mock.invocationCallOrder[0]).toBeLessThan(f.attach.mock.invocationCallOrder[0]!)
    expect(await f.call('read', { tabId: used.tabId })).toMatchObject({ items: [{ text: 'Saved draft' }] })
    const readApproval = f.networkApproval.mock.calls[1]![0]
    expect(readApproval.toolName).toBe('lexora_browser_read')
    expect(readApproval.toolCallId).not.toBe(toolCallId)
    await f.attach.mock.calls[0]![1].authorize(`${url}/late`)
    expect(f.authorizeNetwork.mock.calls.at(-1)![0]).toMatchObject({ transient: true, toolName: 'lexora_browser_open', url: `${url}/late` })
    expect(f.networkApproval).toHaveBeenCalledTimes(3)
  })

  it('never applies permission for the selected URL to a same-origin substitution during attachment', async () => {
    const f = fixture()
    const attach = f.attach.getMockImplementation()!
    f.attach.mockImplementationOnce(async (target, context) => ({
      ...await attach(target, context),
      state: () => ({ ...target, url: `${target.url}?different=1` }),
    }))
    expect(await f.call('task_tabs', await f.reference())).toMatchObject({ code: 'BROWSER_TARGET_STALE' })
    expect(f.authorizeNetwork.mock.calls.map(([input]) => input.url)).toEqual([url])
    expect(f.detach).toHaveBeenCalledOnce()
    expect(await f.call('task_tabs', { action: 'list' })).toEqual({ tabs: [] })
  })

  it('discards a UI-selected page on website denial without attaching or falling back to the turn', async () => {
    const f = fixture()
    const selected = await f.reference()
    f.networkApproval.mockResolvedValueOnce({ approvalId: 'denied', decision: 'denied' })
    await expect(f.call('task_tabs', selected)).rejects.toMatchObject({ toolCallBlockReason: 'APPROVAL_DENIED' })
    expect(f.discard).toHaveBeenCalledOnce()
    expect(f.attach).not.toHaveBeenCalled()
    expect(f.authorizeNetwork).toHaveBeenCalledOnce()
    expect(await f.call('task_tabs', { action: 'list' })).toEqual({ tabs: [] })
  })

  it('cancels an in-flight website approval even when the turn is still active', async () => {
    const f = fixture()
    const selected = await f.reference()
    const controller = new AbortController()
    const started = Promise.withResolvers<void>()
    const late = Promise.withResolvers<ApprovalRequestResult>()
    f.networkApproval.mockImplementationOnce(async () => {
      started.resolve()
      return late.promise
    })
    const pending = f.call('task_tabs', selected, controller.signal)
    await started.promise
    controller.abort()
    late.resolve({ approvalId: 'too-late', decision: 'approved_once' })
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(f.discard).toHaveBeenCalledOnce())
    expect(f.attach).not.toHaveBeenCalled()
    expect(await f.call('task_tabs', { action: 'list' })).toEqual({ tabs: [] })
  })

  it('rechecks a policy change between claim and the first observation and releases the refused original', async () => {
    const f = fixture()
    const attach = f.attach.getMockImplementation()!
    f.attach.mockImplementationOnce((target, context) => {
      f.networkSettings.defaults.access = 'deny'
      return attach(target, context)
    })
    await expect(f.call('task_tabs', await f.reference())).rejects.toMatchObject({ toolCallBlockReason: 'NETWORK_PERMISSION_DENIED' })
    expect(f.authorizeNetwork).toHaveBeenCalledTimes(2)
    expect(f.detach).toHaveBeenCalledOnce()
    expect(f.close).not.toHaveBeenCalled()
    expect(await f.call('task_tabs', { action: 'list' })).toEqual({ tabs: [] })
  })

  it('rejects unsupported external creation before authorization, discovery or a new browser process', async () => {
    const f = fixture()
    for (const options of [
      { browser: source, background: false },
      { browser: source, until: { condition: 'page-ready', timeoutMs: 500 } },
      { browser: { ...source, instanceId: 'personal', generation: 1 } },
      { browser: { source: 'firefox' } },
    ]) {
      const denied = await f.call('open', { kind: 'url', url, ...options })
      expect(denied).toMatchObject({ code: 'BROWSER_CAPABILITY_UNAVAILABLE', hint: expect.stringContaining('cannot preserve or deliver') })
    }
    expect(f.workspaceCalls()).toEqual([])
    expect(f.backend).not.toHaveBeenCalled()
    expect(f.authorizeNetwork).not.toHaveBeenCalled()
    expect(f.presentPanel).not.toHaveBeenCalled()
    expect(f.request).not.toHaveBeenCalled()
  })

  it('describes Firefox as an isolated, manually opened read-only page, not an existing session', async () => {
    const f = fixture(true, undefined, 'firefox')
    const result = await f.call('task_tabs', { ...original, browser: { source: 'firefox' } })
    expect(result.browserNotice).toContain('not a personal profile or existing Firefox session')
    expect(result.browserNotice).toContain('manually open')
    expect(result.browser).not.toHaveProperty('ephemeral')
    expect(await f.call('read', { tabId: result.tabId })).toMatchObject({ items: [{ text: 'Saved draft' }] })
    expect(await f.call('act', { tabId: result.tabId, action: { kind: 'navigate', url } })).toMatchObject({ code: 'BROWSER_CAPABILITY_UNAVAILABLE' })
    expect(f.create).not.toHaveBeenCalled()
  })

  it('does not silently destroy a temporary page on handoff, expose an original session or preserve a draft', async () => {
    const f = fixture()
    const opened = await f.call('open', { kind: 'url', url, browser: source })
    const { tabId } = opened
    expect(opened.browser).toMatchObject({ ...source, ephemeral: true })
    expect(opened.browserNotice).toContain('authorized GET requests only')
    expect(opened.browserNotice).toContain('drafts are discarded at turn end')
    expect(opened.browser.capabilities).not.toContain('release')
    expect(opened.browser.capabilities).not.toContain('show')
    expect(await f.call('task_tabs', { action: 'use', intent: 'resume', tabId })).toMatchObject({ original: false, browserNotice: opened.browserNotice })
    expect(await f.call('task_tabs', { ...original, tabId })).toMatchObject({ code: 'BROWSER_TARGET_NOT_FOUND' })
    for (const action of ['show', 'release'])
      expect(await f.call('task_tabs', { action, tabId })).toMatchObject({ code: 'BROWSER_CAPABILITY_UNAVAILABLE' })
    for (const action of [
      { kind: 'authenticate', ref: 'e1' },
      { kind: 'fillPassword', ref: 'e1' },
      { kind: 'download', ref: 'e1' },
      { kind: 'upload', ref: 'e1', paths: [resolve('report.txt')] },
    ]) {
      expect(await f.call('act', { action, tabId })).toMatchObject({ code: 'BROWSER_CAPABILITY_UNAVAILABLE', receipt: { effect: 'not-dispatched' } })
    }
    expect(await f.call('read', { tabId, mode: 'console' })).toMatchObject({ code: 'BROWSER_CAPABILITY_UNAVAILABLE' })
    expect(f.workspaceCalls()).toEqual(['begin'])
    expect(f.request).not.toHaveBeenCalled()
    expect(f.show).not.toHaveBeenCalled()
    expect(f.close).not.toHaveBeenCalled()
    expect(f.detach).not.toHaveBeenCalled()
    await Promise.all([...f.onRelease].map(release => release()))
    expect(f.close).toHaveBeenCalledOnce()
    expect(f.detach).toHaveBeenCalledOnce()
  })

  it('opens a new external tab directly, uses the trusted network callback and never repeats uncertain input', async () => {
    const f = fixture()
    const opened = await f.call('open', { kind: 'url', url, browser: source })
    expect(opened).toMatchObject({ browser: { ...source, ephemeral: true }, url, title: 'Report' })
    expect(f.workspaceCalls()).toEqual(['begin'])
    expect(f.authorizeNetwork).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'lexora_browser_open', url }))
    expect(f.presentPanel).not.toHaveBeenCalled()
    expect(f.list).not.toHaveBeenCalled()
    f.act.mockImplementationOnce(async (_input, context) => {
      context.onDispatch()
      throw new Error('private transport diagnostic')
    })
    const result = await f.call('act', { tabId: opened.tabId, action: { kind: 'navigate', url } })
    expect(result).toMatchObject({ receipt: { effect: 'unknown' } })
    expect(JSON.stringify(result)).not.toContain('private transport diagnostic')
    expect(f.act).toHaveBeenCalledOnce()
    expect(f.release).toHaveBeenCalledTimes(2)
    expect(await f.call('act', { tabId: opened.tabId, action: { kind: 'navigate', url } })).toMatchObject({ code: 'BROWSER_TARGET_STALE' })
    expect(f.act).toHaveBeenCalledOnce()
    expect(await f.call('task_tabs', { action: 'close', tabId: opened.tabId })).toMatchObject({ closed: true })
    expect(f.close).toHaveBeenCalledOnce()
  })

  it('rejects a changed document even at the same URL between approval and attachment', async () => {
    const f = fixture()
    f.request.mockImplementationOnce(async () => {
      f.replaceDocument()
      return { approvalId: 'approved', decision: 'approved_once' }
    })
    expect(await f.call('task_tabs', original)).toMatchObject({ code: 'BROWSER_TARGET_STALE' })
    expect(f.detach).toHaveBeenCalledOnce()
    expect(f.create).not.toHaveBeenCalled()
    expect(f.list).toHaveBeenCalledOnce()
  })

  it('does not silently choose one of two matching authorized pages or expose native IDs', async () => {
    const f = fixture()
    f.list.mockResolvedValue([f.target, { ...f.target, tabId: 'private-native-other' }])
    expect(await f.call('task_tabs', { ...original, match: 'Report' })).toMatchObject({ code: 'BROWSER_TARGET_AMBIGUOUS' })
    expect(f.request).not.toHaveBeenCalled()
    expect(f.attach).not.toHaveBeenCalled()
    const listed = await f.call('task_tabs', { action: 'list', browser: source })
    expect(listed.tabs).toHaveLength(2)
    expect(JSON.stringify(listed)).not.toMatch(/private-|user_tab|sessionId|pageId/)
    const { tabId } = listed.tabs[0]
    expect(await f.call('task_tabs', { action: 'use', intent: 'original', tabId })).toMatchObject({ tabId, original: true })
    expect(f.list).toHaveBeenCalledTimes(2)
  })

  it('separates missing, unavailable and denied targets and never substitutes a browser', async () => {
    const f = fixture()
    expect(await f.call('task_tabs', { ...original, match: 'Nonexistent title' })).toMatchObject({ code: 'BROWSER_TARGET_NOT_FOUND' })
    expect(await f.call('task_tabs', { ...original, browser: { source: 'firefox' } })).toMatchObject({ code: 'BROWSER_SOURCE_UNAVAILABLE' })
    f.request.mockResolvedValueOnce({ approvalId: 'denied', decision: 'denied' })
    expect(await f.call('task_tabs', original)).toEqual({ code: 'APPROVAL_DENIED' })
    expect(f.attach).not.toHaveBeenCalled()
    expect(f.create).not.toHaveBeenCalled()
  })

  it('does not claim or re-discover after the run is cancelled during approval', async () => {
    const f = fixture()
    f.request.mockImplementationOnce(async () => {
      f.lifetime.abort()
      return { approvalId: 'too-late', decision: 'approved_once' }
    })
    await expect(f.call('task_tabs', original)).rejects.toMatchObject({ name: 'AbortError' })
    await Promise.all([...f.onRelease].map(release => release()))
    expect(f.workspaceCalls()).toEqual(['begin', 'discover', 'finish'])
    expect(f.attach).not.toHaveBeenCalled()
  })

  it('never starts an external backend for non-interactive tasks', async () => {
    const f = fixture(false)
    for (const input of [original, { action: 'list', browser: source }])
      expect(await f.call('task_tabs', input)).toMatchObject({ code: 'BROWSER_TARGET_UNAUTHORIZED' })
    expect(await f.call('open', { kind: 'url', browser: source, url })).toMatchObject({ code: 'BROWSER_TARGET_UNAUTHORIZED' })
    expect(f.backend).not.toHaveBeenCalled()
    expect(f.request).not.toHaveBeenCalled()
  })
})
