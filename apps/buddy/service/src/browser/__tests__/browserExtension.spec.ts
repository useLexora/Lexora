import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type {
  BrowserObservation,
  BrowserPageOwner,
  BrowserStateSnapshot,
} from '../../../../shared/browser'
import type { ContextPanelOperationRecord } from '../../../../shared/context-panel/contextPanel'
import type { RuntimeRpcPeerContract } from '../../../../shared/runtime/rpcPeer'
import type { LinuxWorkspace } from '../../../../shared/spaces/linuxWorkspace'
import { Check } from 'typebox/value'
import { describe, expect, it, vi } from 'vitest'
import { ContextPanelHost } from '../../../../electron/main/context-panel/ContextPanelHost'
import { createBrowserCapability, createBrowserExtension } from '../browserExtension'
import { BrowserHostClient } from '../BrowserHostClient'
import { classifyBrowserTool, isBrowserActToolInput, isBrowserOpenToolInput, isBrowserSnapshotToolInput } from '../browserToolContract'

const SESSION_ID = '6f828cc1-6549-4245-b26e-43b2917c9281'
const PAGE_ID = 'ed312709-baf9-44b3-a292-108055838477'
const OBSERVATION_ID = 'b3a5d63b-17b7-4b5a-863a-37f135e297d4'
const POST_ACTION_OBSERVATION_ID = '2e7d9de1-fd2f-4f83-aef2-74a3b830dc48'

const READY_STATE: BrowserStateSnapshot = {
  canGoBack: false,
  canGoForward: false,
  controller: 'human',
  controlEpoch: 0,
  conversationId: 'conversation-1',
  error: null,
  pageId: PAGE_ID,
  profileMode: 'default',
  security: { kind: 'secure', origin: 'https://example.com' },
  sessionId: SESSION_ID,
  status: 'ready',
  title: 'Example',
  url: 'https://example.com/docs',
  visible: true,
}

const OBSERVATION: BrowserObservation = {
  documentRevision: 3,
  elements: [{
    actions: [],
    frameId: 'main-frame',
    inputMode: 'human',
    name: 'Password',
    ref: 'e1',
    role: 'textbox',
    states: ['editable'],
    valueState: 'redacted',
  }],
  observationId: OBSERVATION_ID,
  pageId: PAGE_ID,
  sessionId: SESSION_ID,
  status: 'ready',
  title: 'Example',
  truncated: false,
  url: 'https://example.com/docs',
}

const POST_ACTION_OBSERVATION: BrowserObservation = {
  ...OBSERVATION,
  documentRevision: 4,
  observationId: POST_ACTION_OBSERVATION_ID,
}

const linuxUser = { uid: 1000, user: 'tester', home: '/home/tester' }
const ssh = { ...linuxUser, alias: 'dev', identity: 'a'.repeat(64) }
const wsl = { ...linuxUser, distributionName: 'Test', distributionId: '0f71f4f4-86a7-4bb2-b24a-5536ac411fe7' }

describe('core browser in a Linux workspace', () => {
  it.each([['WSL', wsl], ['SSH', ssh]] as const)('discloses the Core boundary and blocks %s file actions before authorization or host access', async (name, workspace) => {
    const fixture = createCoreBrowser(workspace)
    const open = requireTool(fixture.tools, 'lexora_browser_open')
    const act = requireTool(fixture.tools, 'lexora_browser_act')
    for (const tool of fixture.tools.values()) {
      const guidelines = tool.promptGuidelines?.join(' ')
      expect(guidelines).toContain('Core host')
      expect(guidelines).toContain(`${name} Linux workspace`)
      expect(guidelines).toContain('localhost refers to Core')
      expect(guidelines).toContain('file uploads and saving downloads are unavailable')
    }
    expect(open.description).not.toContain('granted local HTML')
    expect(JSON.stringify(open.parameters)).not.toContain('entryPath')
    expect(Check(open.parameters, { kind: 'url', url: READY_STATE.url, background: false })).toBe(true)
    const path = '/home/tester/project/private.html'
    expect(Check(open.parameters, { kind: 'local-file', entryPath: path })).toBe(false)
    for (const [tool, input] of [
      [open, { kind: 'local-file', entryPath: path, background: false }],
      [open, { kind: 'local-file', entryPath: 'relative.html' }],
      [open, { kind: 'url', url: `file://${path}` }],
      [act, { action: { kind: 'navigate', url: `FILE://${path}` } }],
      [act, { action: { kind: 'upload', path } }],
      [act, { action: { kind: 'download', path } }],
    ] as const) {
      await expect(fixture.classify(tool.name, input)).resolves.toEqual({ blocked: true, reason: 'BROWSER_FILE_ACTION_UNAVAILABLE' })
      const result = await execute(tool, input)
      expect(result).toMatchObject({ isError: true, details: { code: 'BROWSER_FILE_ACTION_UNAVAILABLE' } })
      expect(JSON.stringify(result)).not.toContain(path)
    }
    expect(fixture.request).not.toHaveBeenCalled()
    expect(fixture.openLocal).not.toHaveBeenCalled()
    expect(fixture.getGrants).not.toHaveBeenCalled()
    expect(fixture.getExecutionGrants).not.toHaveBeenCalled()
    expect(fixture.onOpening).not.toHaveBeenCalled()
    expect(fixture.authorizeNetwork).not.toHaveBeenCalled()
  })

  it('keeps a Core web tab bound to its owner, network authorization and reviewed action', async () => {
    const fixture = createCoreBrowser(ssh)
    const { request, tools, classify } = fixture
    let tabId: string | undefined
    const url = READY_STATE.url
    const target = { kind: 'url', url, background: false }
    const open = requireTool(tools, 'lexora_browser_open')
    const act = requireTool(tools, 'lexora_browser_act')
    const tabs = requireTool(tools, 'lexora_browser_task_tabs')
    request.mockImplementation(async (method, input, _timeout, signal, requestId) => {
      const { owner } = input as { owner: BrowserPageOwner }
      const state = { ...READY_STATE, owner }
      switch (method) {
        case 'host.browser.workspace':
          return { ok: true, tabs: tabId ? [{ tabId, url, title: 'Example', visible: true, workState: 'working', status: 'ready', canControl: true }] : [] }
        case 'host.browser.open':
          await fixture.authorize(requestId, signal)
          tabId = owner.tabId
          return { ok: true, state }
        case 'host.browser.getState':
          return { ok: true, state }
        case 'host.browser.observe':
          return { ok: true, observation: OBSERVATION }
        case 'host.browser.read':
          return { ok: true, content: { mode: 'text', items: [{ kind: 'text', text: 'Core page' }], sourceTruncated: false, truncated: false, frameId: 'main', title: 'Example', url, documentRevision: 3, pageId: PAGE_ID, sessionId: SESSION_ID } }
        case 'host.browser.validateAction':
        case 'host.browser.releaseControl':
          return { ok: true }
        case 'host.browser.acquireControl':
          return { ok: true, lease: { owner, pageId: PAGE_ID, sessionId: SESSION_ID, controlEpoch: 1, controller: 'agent' } }
        case 'host.browser.act':
          return { ok: true, state, observation: POST_ACTION_OBSERVATION, actionKind: 'reload' }
        default:
          throw new Error(`Unexpected browser request: ${method}`)
      }
    })
    expect(readContent(await execute(tabs, { action: 'list' }))).toEqual({ tabs: [] })
    const turnId = request.mock.calls[0]![4]
    await expect(classify(open.name, target)).resolves.toEqual({ access: 'network', networkManaged: true })
    expect(readContent(await execute(open, target))).toMatchObject({ tabId: expect.stringMatching(/^t[0-9a-f]{12}$/), observationId: OBSERVATION_ID })
    expect(fixture.onOpening).toHaveBeenCalledWith({ runId: 'run-1', buddyId: 'actor', tabId, turn: { branchId: 'branch-1', generation: 1 } })
    expect(fixture.authorizeNetwork).toHaveBeenCalledWith(expect.objectContaining({ toolName: open.name, toolCallId: 'tool-call-1', operation: 'access', url }))
    await expect(fixture.authorize(turnId)).resolves.toEqual({ ok: true })
    expect(fixture.authorizeNetwork).toHaveBeenLastCalledWith(expect.objectContaining({ transient: true, url }))
    expect(readContent(await execute(requireTool(tools, 'lexora_browser_snapshot'), { tabId }))).toMatchObject({ observationId: OBSERVATION_ID })
    expect(readContent(await execute(requireTool(tools, 'lexora_browser_read'), { tabId }))).toMatchObject({ items: [{ kind: 'text', text: 'Core page' }] })
    const action = { tabId, action: { kind: 'reload' } }
    const review = await classify(act.name, action)
    expect(review).toMatchObject({ access: 'interaction', approval: { kind: 'browser', browser: { pageId: PAGE_ID, observationId: OBSERVATION_ID, action: 'reload' } } })
    if (!review || 'blocked' in review || !review.validateBeforeExecution)
      throw new Error('Expected browser approval revalidation')
    await expect(review.validateBeforeExecution()).resolves.toBeNull()
    expect(readContent(await execute(act, action))).toMatchObject({ tabId, observation: { observationId: POST_ACTION_OBSERVATION_ID } })
    await expect(review.validateBeforeExecution()).resolves.toEqual({ blocked: true, reason: 'BROWSER_TARGET_STALE' })
    expect(fixture.getGrants).not.toHaveBeenCalled()
    expect(fixture.getExecutionGrants).not.toHaveBeenCalled()
    expect(fixture.openLocal).not.toHaveBeenCalled()
    expect(JSON.stringify(request.mock.calls)).not.toContain(linuxUser.home)
    await fixture.capability.dispose?.()
    await expect(fixture.authorize(turnId)).resolves.toEqual({ ok: false })
  })

  it('revalidates an explicit UI reference at discovery and claim, even when the same tab is already listed', async () => {
    const f = createCoreBrowser(wsl)
    const tabs = requireTool(f.tools, 'lexora_browser_task_tabs')
    const tabId = 't123456789abc'
    const referenceId = 'selected-document'
    const ui = { action: 'use', intent: 'original', browser: { source: 'builtin', instanceId: 'builtin', generation: 0 }, tabId, referenceId }
    const summary = { tabId, visible: true, workState: 'idle', status: 'ready', title: READY_STATE.title, url: READY_STATE.url }
    const target = { pageId: PAGE_ID, sessionId: SESSION_ID, documentVersion: 1, locationRevision: 1, controlEpoch: 0 }
    const candidate = { ...summary, canControl: false, reason: 'user_tab', target }
    f.request.mockImplementation(async (method, params) => {
      const { action, owner } = params as { action: string, owner: BrowserPageOwner }
      if (method === 'host.browser.workspace') {
        if (action === 'discover' && (params as { referenceId: string }).referenceId !== referenceId)
          return { ok: false, error: { code: 'BROWSER_TARGET_STALE', reason: null, recovery: null } }
        const tab = action === 'claim' ? { ...summary, canControl: true, userTab: true } : candidate
        return { ok: true, tabs: [tab] }
      }
      if (method === 'host.browser.findSession')
        return { ok: true, state: { ...READY_STATE, owner } }
      if (method === 'host.browser.observe')
        return { ok: true, observation: OBSERVATION }
      throw new Error(`Unexpected request: ${method}`)
    })
    const review = await f.classify(tabs.name, ui)
    if (!review || 'blocked' in review || !review.validateBeforeExecution)
      throw new Error('Expected target-specific review')
    expect(review).toMatchObject({ access: 'interaction', approval: { browser: { action: 'claim', pageId: PAGE_ID, sessionId: SESSION_ID } } })
    await expect(review.validateBeforeExecution()).resolves.toBeNull()
    expect(readContent(await execute(tabs, ui))).toMatchObject({ tabId, original: true, observation: OBSERVATION })
    expect(f.request.mock.calls[1]?.[1]).toMatchObject({ action: 'discover', browser: { source: 'builtin' }, referenceId, tabId })
    expect(f.request.mock.calls[2]?.[1]).toMatchObject({ action: 'claim', referenceId, tabId, target })
    await expect(f.classify(tabs.name, { ...ui, referenceId: 'expired' })).resolves.toEqual({ blocked: true, reason: 'BROWSER_TARGET_STALE' })
    expect(f.request.mock.calls.filter(([, params]) => (params as { action: string }).action === 'claim')).toHaveLength(1)
    await f.capability.dispose?.()
  })

  it('keeps denied network access blocked without a fallback to local files', async () => {
    const fixture = createCoreBrowser(wsl)
    const denied = Object.assign(new Error('NETWORK_POLICY_BLOCKED'), { toolCallBlockReason: 'NETWORK_POLICY_BLOCKED' })
    fixture.authorizeNetwork.mockRejectedValue(denied)
    fixture.request.mockImplementation(async (method, _input, _timeout, signal, requestId) => {
      if (method === 'host.browser.workspace')
        return { ok: true, tabs: [] }
      await fixture.authorize(requestId, signal)
      return { ok: false, error: { code: 'BROWSER_NAVIGATION_BLOCKED', reason: 'NETWORK_POLICY_BLOCKED', recovery: null } }
    })
    await expect(execute(requireTool(fixture.tools, 'lexora_browser_open'), { kind: 'url', url: READY_STATE.url })).rejects.toBe(denied)
    expect(fixture.openLocal).not.toHaveBeenCalled()
    await fixture.capability.dispose?.()
  })

  it('does not expose or reuse a host file tab in a Linux workspace', async () => {
    const fixture = createCoreBrowser(wsl)
    const tabId = 't123456789abc'
    fixture.request.mockResolvedValue({ ok: true, tabs: [{ tabId, visible: true, workState: 'idle', canControl: true, title: 'Private', url: 'file:///[redacted]', status: 'ready' }] })
    const listed = await execute(requireTool(fixture.tools, 'lexora_browser_task_tabs'), { action: 'list' })
    expect(readContent(listed)).toEqual({ tabs: [{ tabId, visible: true, workState: 'idle', canControl: false, reason: 'unavailable' }] })
    expect(readContent(await execute(requireTool(fixture.tools, 'lexora_browser_read'), { tabId }))).toMatchObject({ code: 'BROWSER_CONTROL_REQUIRED' })
    expect(fixture.request.mock.calls.map(([method]) => method)).toEqual(['host.browser.workspace'])
    await fixture.capability.dispose?.()
  })
})

describe('browserExtension', () => {
  it('offers a conditional built-in capture hint without showing the window or replaying an action', async () => {
    const onOpening = vi.fn(async () => {})
    const fixture = createFixture(onOpening)
    const observation = { ...OBSERVATION, screenshotIssue: 'capture-failed' }
    fixture.service.observe.mockResolvedValue({ ok: true, observation })
    const snapshot = await execute(requireTool(fixture.tools, 'lexora_browser_snapshot'), { mode: 'screenshot' })
    expect(snapshot.isError).toBe(false)
    expect(snapshot.content).toHaveLength(1)
    expect(readContent(snapshot)).toMatchObject({
      ...observation,
      screenshotHint: expect.stringMatching(/could not be verified.*semantic snapshot or read.*If the Lexora main window is hidden, ask the user.*retrying only the screenshot/),
    })

    const receipt = { effect: 'confirmed', evidence: ['navigation'] }
    fixture.service.act.mockResolvedValue({ ok: true, actionKind: 'reload', observation, receipt, state: READY_STATE })
    const action = await execute(requireTool(fixture.tools, 'lexora_browser_act'), { action: { kind: 'reload' } })
    expect(action.isError).toBe(false)
    expect(readContent(action)).toMatchObject({ observation, receipt, screenshotHint: expect.stringContaining('Do not show the window yourself or replay any action') })
    expect(fixture.service.act).toHaveBeenCalledOnce()
    expect(fixture.service.observe).toHaveBeenCalledOnce()
    expect(fixture.service.readScreenshot).not.toHaveBeenCalled()
    expect(onOpening).not.toHaveBeenCalled()
  })

  it.each(['sensitive-input', 'privacy-unavailable', 'capture-failed'])('does not suggest a window retry for privacy denials or external capture issues: %s', async (screenshotIssue) => {
    const browser: BrowserStateSnapshot['browser'] = screenshotIssue === 'capture-failed'
      ? { source: 'chromium', instanceId: 'personal', generation: 1, capabilities: ['screenshot'] }
      : undefined
    const fixture = createFixture(undefined, browser)
    const observation = { ...OBSERVATION, screenshotIssue }
    fixture.service.observe.mockResolvedValue({ ok: true, observation })
    const snapshot = await execute(requireTool(fixture.tools, 'lexora_browser_snapshot'), { mode: 'screenshot' })
    expect(snapshot.content).toEqual([{ type: 'text', text: JSON.stringify(observation) }])
    expect(fixture.service.observe).toHaveBeenCalledOnce()
    expect(fixture.service.readScreenshot).not.toHaveBeenCalled()
  })

  it('keeps screenshot results compact and preserves completed actions when delivery fails', async () => {
    const fixture = createFixture()
    const observation = { ...OBSERVATION, screenshot: { byteLength: 8, height: 600, mimeType: 'image/png', reasons: ['explicit-request'], screenshotId: 'da56fda3-f4de-4622-908b-39978c98194d', width: 800 } }
    const image = { data: 'iVBORw0KGgo=', mimeType: 'image/png' }
    fixture.service.observe.mockResolvedValue({ ok: true, observation })
    fixture.service.readScreenshot.mockResolvedValue({ ok: true, image })
    const snapshot = await execute(requireTool(fixture.tools, 'lexora_browser_snapshot'), { mode: 'screenshot' })
    expect(snapshot.content).toEqual([{ type: 'text', text: JSON.stringify(observation) }, { type: 'image', ...image }])
    expect(snapshot).toMatchObject({
      details: {
        documentRevision: 3,
        elementCount: 1,
        observationId: OBSERVATION_ID,
        operation: 'snapshot',
        pageId: PAGE_ID,
        sessionId: SESSION_ID,
        status: 'ready',
        truncated: false,
        url: observation.url,
      },
      isError: false,
    })
    expect(snapshot.details).not.toHaveProperty('elements')
    expect(snapshot.details).not.toHaveProperty('screenshot')
    fixture.service.act.mockResolvedValue({ ok: true, actionKind: 'reload', observation, state: READY_STATE })
    fixture.service.readScreenshot.mockRejectedValue(new Error('private host failure'))
    const action = await execute(requireTool(fixture.tools, 'lexora_browser_act'), { action: { kind: 'reload' }, documentRevision: 3, observationId: OBSERVATION_ID, pageId: PAGE_ID })
    expect(action.isError).toBe(false)
    expect(readContent(action)).toMatchObject({ actionKind: 'reload', observation })
    expect(action.content).toContainEqual({ type: 'text', text: JSON.stringify({ screenshotDeliveryIssue: { code: 'BROWSER_CAPABILITY_FAILED', recovery: 'read_again' } }) })
    expect(JSON.stringify(action)).not.toContain('private host failure')
  })

  it('keeps a background navigation and its observation from opening the resource panel', async () => {
    const host = new ContextPanelHost(async () => {})
    const source = { conversationId: 'conversation-1', runId: 'run-1' }
    const fixture = createFixture(async () => {
      await host.execute({ action: 'open', target: { kind: 'browser', source } }, 'harness')
    })
    let complete!: (result: unknown) => void
    fixture.service.open.mockImplementation(() => new Promise((resolve) => {
      complete = resolve
    }))
    fixture.service.observe.mockResolvedValue({ observation: OBSERVATION, ok: true })
    const opening = execute(requireTool(fixture.tools, 'lexora_browser_open'), { kind: 'url', url: READY_STATE.url })
    await vi.waitFor(() => expect(fixture.service.open).toHaveBeenCalledOnce())
    expect(host.getState().open).toBe(false)
    complete({ ok: true, state: READY_STATE })
    expect((await opening).isError).not.toBe(true)
    expect(host.getState().open).toBe(false)
  })

  it('presents an explicit foreground open while preserving observation and wait results', async () => {
    const operations: ContextPanelOperationRecord[] = []
    const host = new ContextPanelHost(async (operation) => {
      operations.push(operation)
    })
    const source = { conversationId: 'conversation-1', runId: 'run-1' }
    const fixture = createFixture(async () => {
      await host.execute({ action: 'open', target: { kind: 'browser', source } }, 'harness')
    })
    const until = { condition: 'text-visible' as const, elapsedMs: 320, satisfied: true }
    fixture.service.open
      .mockResolvedValueOnce({ ok: true, state: READY_STATE, until })
      .mockResolvedValue({ ok: true, state: READY_STATE })
    fixture.service.observe.mockResolvedValue({ observation: OBSERVATION, ok: true })
    const open = requireTool(fixture.tools, 'lexora_browser_open')
    const first = await execute(open, {
      kind: 'url',
      url: READY_STATE.url,
      background: false,
      until: { condition: 'text-visible', text: 'Example', timeoutMs: 8_000 },
    })
    expect(host.getState()).toMatchObject({ open: true, target: { kind: 'browser', source } })
    expect(readContent(first)).toEqual({ observation: OBSERVATION, until })
    const second = await execute(open, { kind: 'url', url: READY_STATE.url })
    expect(readContent(second)).toEqual(OBSERVATION)
    expect(operations.map(({ action, actor }) => ({ action, actor }))).toEqual([{ action: 'open', actor: 'harness' }])
    await host.execute({ action: 'close', source })
    await execute(requireTool(fixture.tools, 'lexora_browser_snapshot'), {})
    expect(host.getState().open).toBe(false)
    fixture.service.open.mockResolvedValue({ ok: false, error: { code: 'BROWSER_SESSION_NOT_FOUND', reason: null, recovery: 'open_again' } })
    expect((await execute(open, { kind: 'url', url: READY_STATE.url })).isError).toBe(true)
    expect(host.getState().open).toBe(false)
    expect(operations.map(operation => operation.action)).toEqual(['open', 'close'])
  })

  it('keeps a panel closed by the user while the foreground document is loading', async () => {
    const host = new ContextPanelHost(async () => {})
    const source = { conversationId: 'conversation-1', runId: 'run-1' }
    const fixture = createFixture(async () => {
      await host.execute({ action: 'open', target: { kind: 'browser', source } }, 'harness')
    })
    const loading = Promise.withResolvers<void>()
    const document = Promise.withResolvers<unknown>()
    fixture.service.open.mockImplementation(() => {
      loading.resolve()
      return document.promise
    })
    fixture.service.observe.mockResolvedValue({ ok: true, observation: OBSERVATION })
    const result = execute(requireTool(fixture.tools, 'lexora_browser_open'), { kind: 'url', url: READY_STATE.url, background: false })
    await loading.promise
    expect(host.getState()).toMatchObject({ open: true, target: { kind: 'browser', source } })
    await host.execute({ action: 'close', source })
    document.resolve({ ok: true, state: READY_STATE })
    expect((await result).isError).toBe(false)
    expect(host.getState().open).toBe(false)
  })

  it('reports unavailable foreground presentation to the caller', async () => {
    const fixture = createFixture(async () => {
      throw new Error('lost desktop connection')
    })
    const result = await execute(requireTool(fixture.tools, 'lexora_browser_open'), { kind: 'url', url: READY_STATE.url, background: false })
    expect(result.isError).toBe(true)
    expect(readContent(result)).toMatchObject({ code: 'CONTEXT_PANEL_UNAVAILABLE' })
  })

  it.each([
    ['open', { kind: 'url', url: 'https://example.com/docs?q=hello', until: { condition: 'text-visible', text: 'Ready now', timeoutMs: 100 } }],
    ['open', { kind: 'local-file', entryPath: '/workspace/my reports/index.html', until: { condition: 'url-matches', pattern: '/my-reports', timeoutMs: 100 } }],
    ['snapshot', { query: 'release notes', selector: 'main article' }],
    ['read', { selector: 'main article' }],
    ['read', { target: { documentRevision: 1, frameId: 'main-frame', observationId: OBSERVATION_ID, ref: 'e12' } }],
    ['act', { action: { kind: 'navigate', url: 'https://example.com/docs' } }],
    ['act', { action: { kind: 'click', ref: 'e12' }, frameId: 'main-frame' }],
    ['act', { action: { kind: 'wait', condition: 'url-matches', pattern: '/my-reports', timeoutMs: 100 } }],
  ] as const)('allows full-length arguments when the provider matches whole strings: %s %j', (name, input) => {
    const tool = requireTool(createFixture().tools, `lexora_browser_${name}`)
    const schema = JSON.parse(JSON.stringify(tool.parameters, (key, value) =>
      key === 'pattern' && typeof value === 'string' ? `^(?:${value})$` : value))
    expect(Check(schema, input)).toBe(true)
  })

  it.each([
    ['HTTPS://example.com/reports', true],
    ['https:example.com', false],
    ['http:/example.com', false],
    [' https://example.com', false],
    ['https://', false],
  ] as const)('requires an explicit HTTP(S) URL for open and navigate: %s', (url, accepted) => {
    expect(isBrowserOpenToolInput({ kind: 'url', url })).toBe(accepted)
    expect(isBrowserActToolInput({ action: { kind: 'navigate', url } })).toBe(accepted)
  })

  it('validates browser tool inputs at the model boundary', () => {
    const { tools } = createFixture()
    const act = requireTool(tools, 'lexora_browser_act')
    const open = requireTool(tools, 'lexora_browser_open')
    const snapshot = requireTool(tools, 'lexora_browser_snapshot')
    const read = requireTool(tools, 'lexora_browser_read')
    expect(Check(snapshot.parameters, { mode: 'screenshot' })).toBe(true)
    expect(Check(snapshot.parameters, { mode: 'auto' })).toBe(false)
    expect(Check(read.parameters, { mode: 'tables', selector: '#report', maxItems: 50 })).toBe(true)
    expect(Check(read.parameters, { mode: 'text', evaluate: 'document.cookie' })).toBe(false)
    expect(Check(read.parameters, { mode: 'console', filter: 'error', maxItems: 5 })).toBe(true)
    for (const input of [{ mode: 'performance' }, { mode: 'resources', filter: '.js' }, { mode: 'dom', selector: '#main' }, { mode: 'css', selector: '.panel > button' }])
      expect(classifyBrowserTool({ input, toolName: 'lexora_browser_read' })).toEqual({ access: 'read' })
    for (const input of [
      { mode: 'console', selector: 'body' },
      { mode: 'network', headers: true },
      { mode: 'memory', filter: 'heap' },
      { mode: 'memory', command: 'Runtime.evaluate' },
      { mode: 'text', filter: 'error' },
      { mode: 'dom', selector: 'input[value^="a"]' },
      { mode: 'css', properties: ['content'] },
      { mode: 'dom', evaluate: 'document.cookie' },
      { mode: 'css', filter: 'password' },
      { mode: 'resources', selector: 'script' },
      { mode: 'performance', command: 'Page.reload' },
    ])
      expect(classifyBrowserTool({ input, toolName: 'lexora_browser_read' })).toEqual({ blocked: true, reason: 'VALIDATION_FAILED' })
    expect(Check(open.parameters, {
      kind: 'url',
      url: 'https://example.com/docs',
    })).toBe(true)
    expect(Check(open.parameters, {
      kind: 'url',
      until: {
        condition: 'text-visible',
        text: 'Ready now',
        timeoutMs: 8_000,
      },
      url: 'https://example.com/docs/path?q=hello',
    })).toBe(true)
    expect(Check(open.parameters, {
      entryPath: '/workspace/my reports/index.html',
      kind: 'local-file',
      until: {
        condition: 'url-matches',
        pattern: 'https://example.com/reports',
        timeoutMs: 8_000,
      },
    })).toBe(true)
    expect(Check(open.parameters, {
      kind: 'url',
      until: {
        condition: 'ref-visible',
        ref: 'e1',
        timeoutMs: 8_000,
      },
      url: 'https://example.com/docs',
    })).toBe(false)
    expect(isBrowserOpenToolInput({
      kind: 'url',
      until: {
        condition: 'text-visible',
        text: '   ',
        timeoutMs: 8_000,
      },
      url: 'https://example.com/docs',
    })).toBe(false)
    expect(isBrowserOpenToolInput({
      kind: 'url',
      until: {
        condition: 'url-matches',
        pattern: '   ',
        timeoutMs: 8_000,
      },
      url: 'https://example.com/docs',
    })).toBe(false)
    expect(isBrowserOpenToolInput({
      entryPath: '   ',
      kind: 'local-file',
    })).toBe(false)
    expect(isBrowserSnapshotToolInput({ query: '   ' })).toBe(false)
    expect(isBrowserSnapshotToolInput({ selector: '   ' })).toBe(false)
    expect(classifyBrowserTool({ input: { query: '   ' }, toolName: 'lexora_browser_snapshot' })).toEqual({ blocked: true, reason: 'VALIDATION_FAILED' })
    expect(classifyBrowserTool({ input: { mode: 'text', selector: '   ' }, toolName: 'lexora_browser_read' })).toEqual({ blocked: true, reason: 'VALIDATION_FAILED' })
    expect(Check(open.parameters, {
      javascript: 'document.body.innerHTML',
      kind: 'url',
      url: 'https://example.com/docs',
    })).toBe(false)
    expect(Check(open.parameters, {
      kind: 'url',
      selector: '#submit',
      url: 'https://example.com/docs',
    })).toBe(false)
    expect(Check(open.parameters, {
      cdp: 'Runtime.evaluate',
      entryPath: '/workspace/report.html',
      kind: 'local-file',
    })).toBe(false)
    expect(isBrowserOpenToolInput({
      kind: 'url',
      url: 'javascript:alert(1)',
    })).toBe(false)
    expect(Check(snapshot.parameters, { maxElements: 400 })).toBe(true)
    expect(Check(snapshot.parameters, { maxElements: 401 })).toBe(false)
    expect(Check(snapshot.parameters, { selector: 'body', query: 'checkout', mode: 'screenshot' })).toBe(true)
    expect(Check(act.parameters, {
      action: { kind: 'fill', ref: 'e1', text: 'query' },
      documentRevision: 3,
      frameId: 'main-frame',
      observationId: OBSERVATION_ID,
      pageId: PAGE_ID,
    })).toBe(true)
    expect(Check(act.parameters, {
      action: {
        condition: 'url-matches',
        kind: 'wait',
        pattern: '/reports',
        timeoutMs: 8_000,
      },
      documentRevision: 3,
      observationId: OBSERVATION_ID,
      pageId: PAGE_ID,
    })).toBe(true)
    expect(Check(act.parameters, {
      action: {
        condition: 'ref-hidden',
        kind: 'wait',
        ref: 'e1',
        timeoutMs: 8_000,
      },
      documentRevision: 3,
      frameId: 'main-frame',
      observationId: OBSERVATION_ID,
      pageId: PAGE_ID,
    })).toBe(true)
    expect(Check(act.parameters, {
      action: { kind: 'fill', ref: 'e1', selector: '#search', text: 'query' },
      documentRevision: 3,
      frameId: 'main-frame',
      observationId: OBSERVATION_ID,
      pageId: PAGE_ID,
    })).toBe(false)
    expect(Check(act.parameters, {
      action: { kind: 'evaluate', script: 'document.body.innerHTML' },
      documentRevision: 3,
      observationId: OBSERVATION_ID,
      pageId: PAGE_ID,
    })).toBe(false)
  })

  it.each([
    { action: { kind: 'fill', ref: 'e1' }, frameId: 'main-frame' },
    { action: { kind: 'click', ref: 'e1', text: 'private input' }, frameId: 'main-frame' },
    { action: { kind: 'clickAt', x: 10 } },
    { action: { kind: 'reload' }, frameId: 'main-frame' },
    { action: { kind: 'wait', condition: 'text-visible', timeoutMs: 100 } },
  ])('keeps action-specific validation strict behind compact model parameters: %j', async (action) => {
    const fixture = createFixture()
    const act = requireTool(fixture.tools, 'lexora_browser_act')
    const input = { ...action, documentRevision: 3, observationId: OBSERVATION_ID, pageId: PAGE_ID }
    expect(Check(act.parameters, input)).toBe(true)
    const result = await execute(act, input)
    expect(result).toMatchObject({ isError: true, details: { code: 'VALIDATION_FAILED', operation: 'act' } })
    expect(JSON.stringify(result)).not.toContain('private input')
    expect(fixture.service.act).not.toHaveBeenCalled()
  })

  it('retries immediate post-open observation once after transient stale document revision', async () => {
    const fixture = createFixture()
    fixture.service.open.mockResolvedValue({ ok: true, state: READY_STATE })
    fixture.service.observe
      .mockResolvedValueOnce({
        error: { code: 'BROWSER_TARGET_STALE', reason: 'DOCUMENT_CHANGED', recovery: 'read_again' },
        ok: false,
      })
      .mockResolvedValueOnce({ ok: true, observation: OBSERVATION })
    const open = requireTool(fixture.tools, 'lexora_browser_open')

    const result = await execute(open, { kind: 'url', url: READY_STATE.url })
    expect(result.isError).toBe(false)
    expect(fixture.service.observe).toHaveBeenCalledTimes(2)
  })

  it('keeps a successful navigation successful when the immediate observation is unavailable', async () => {
    const fixture = createFixture()
    fixture.service.open.mockResolvedValue({ ok: true, state: READY_STATE })
    fixture.service.observe.mockResolvedValue({
      error: {
        code: 'BROWSER_PAGE_FAILED',
        reason: null,
        recovery: 'read_again',
      },
      ok: false,
    })
    const open = requireTool(fixture.tools, 'lexora_browser_open')

    const result = await execute(open, {
      kind: 'url',
      url: READY_STATE.url,
    })

    expect(result).toMatchObject({
      details: {
        observationStatus: 'unavailable',
        operation: 'open',
        pageId: PAGE_ID,
        sessionId: SESSION_ID,
        status: 'ready',
        url: READY_STATE.url,
        warningCode: 'BROWSER_PAGE_FAILED',
      },
      isError: false,
    })
    expect(readContent(result)).toEqual({
      observation: null,
      observationIssue: {
        code: 'BROWSER_PAGE_FAILED',
        reason: null,
        recovery: 'read_again',
      },
      opened: true,
      page: {
        pageId: PAGE_ID,
        status: 'ready',
        title: READY_STATE.title,
        url: READY_STATE.url,
      },
    })
  })

  it('executes an action without copying its input into tool content or details', async () => {
    const fixture = createFixture()
    fixture.service.act.mockResolvedValue({
      actionKind: 'fill',
      ok: true,
      observation: POST_ACTION_OBSERVATION,
      state: READY_STATE,
    })
    const act = requireTool(fixture.tools, 'lexora_browser_act')
    const input = {
      action: { kind: 'fill' as const, ref: 'e1', text: 'private search phrase' },
      documentRevision: 3,
      frameId: 'main-frame',
      observationId: OBSERVATION_ID,
      pageId: PAGE_ID,
    }

    const result = await execute(act, input)

    expect(fixture.service.act).toHaveBeenCalledOnce()
    expect(fixture.service.act.mock.calls[0]?.[0]).toEqual(input)
    expect(result).toMatchObject({
      details: {
        actionKind: 'fill',
        operation: 'act',
        pageId: PAGE_ID,
        sessionId: SESSION_ID,
        status: 'ready',
        url: READY_STATE.url,
      },
      isError: false,
    })
    expect(JSON.stringify(result)).not.toContain('private search phrase')
    expect(readContent(result)).toEqual({
      actionKind: 'fill',
      observation: POST_ACTION_OBSERVATION,
    })
  })

  it('returns stable validation and recoverable Host failures', async () => {
    const fixture = createFixture()
    fixture.service.observe.mockResolvedValue({
      error: {
        code: 'BROWSER_SESSION_NOT_FOUND',
        reason: null,
        recovery: 'open_again',
      },
      ok: false,
    })
    const open = requireTool(fixture.tools, 'lexora_browser_open')
    const snapshot = requireTool(fixture.tools, 'lexora_browser_snapshot')

    const invalid = await execute(open, {
      kind: 'url',
      url: 'javascript:alert(1)',
    })
    const unavailable = await execute(snapshot, {})

    expect(invalid).toMatchObject({
      details: { code: 'VALIDATION_FAILED', operation: 'open', recovery: null },
      isError: true,
    })
    expect(readContent(invalid)).toEqual({
      code: 'VALIDATION_FAILED',
      reason: null,
      recovery: null,
    })
    expect(fixture.service.open).not.toHaveBeenCalled()
    expect(unavailable).toMatchObject({
      details: {
        code: 'BROWSER_SESSION_NOT_FOUND',
        operation: 'snapshot',
        recovery: 'open_again',
      },
      isError: true,
    })
    expect(readContent(unavailable)).toEqual({
      code: 'BROWSER_SESSION_NOT_FOUND',
      reason: null,
      recovery: 'open_again',
    })

    fixture.service.open.mockResolvedValue({
      error: {
        code: 'BROWSER_NAVIGATION_BLOCKED',
        reason: 'NON_PUBLIC_RESOLUTION',
        recovery: 'diagnose_network',
      },
      ok: false,
    })

    const result = await execute(open, { kind: 'url', url: 'https://example.com/' })

    expect(readContent(result)).toEqual({
      code: 'BROWSER_NAVIGATION_BLOCKED',
      reason: 'NON_PUBLIC_RESOLUTION',
      recovery: 'diagnose_network',
    })
    expect(result.details).toMatchObject({
      code: 'BROWSER_NAVIGATION_BLOCKED',
      operation: 'open',
      reason: 'NON_PUBLIC_RESOLUTION',
      recovery: 'diagnose_network',
    })
  })
})

function createFixture(onOpening?: () => Promise<void>, browser?: BrowserStateSnapshot['browser']) {
  const service = {
    act: vi.fn(),
    observe: vi.fn(),
    read: vi.fn(),
    readScreenshot: vi.fn(),
    open: vi.fn(),
  }
  const extension = createBrowserExtension({ workspace: { resolve: async () => ({ service, browser }) as never, list: async () => [], use: vi.fn(), manage: vi.fn(), opened: vi.fn(), forget: vi.fn() }, onOpening })
  return { service, tools: registerTools(extension) }
}

function createCoreBrowser(linuxWorkspace: LinuxWorkspace) {
  const request = vi.fn<RuntimeRpcPeerContract['request']>()
  const onRequest = vi.fn<RuntimeRpcPeerContract['onRequest']>()
  const host = new BrowserHostClient({ request, onRequest })
  const openLocal = vi.spyOn(host, 'openLocal').mockRejectedValue(new Error('Unexpected host filesystem access'))
  const authorizeNetwork = vi.fn(async () => {})
  const getGrants = vi.fn(() => [])
  const getExecutionGrants = vi.fn(() => [])
  const onOpening = vi.fn(async () => {})
  const signal = new AbortController().signal
  const capability = createBrowserCapability({
    conversationId: READY_STATE.conversationId,
    getOwner: () => ({ runId: 'run-1', buddyId: 'actor' }),
    getTurn: () => ({ allowUserTabs: true, branchId: 'branch-1', generation: 1, onRelease: new Set(), signal }),
    linuxWorkspace,
    host,
    authorizeNetwork,
    getGrants,
    getExecutionGrants,
    onOpening,
  })
  const classify = (toolName: string, input: Record<string, unknown>) => capability.classify({ type: 'tool_call', toolCallId: 'tool-call-1', toolName, input }, signal)
  const authorize = async (requestId?: string, parent?: AbortSignal) => onRequest.mock.calls[0]![1]({ requestId, operation: 'access', url: READY_STATE.url }, parent)
  return { capability, request, openLocal, authorize, authorizeNetwork, getGrants, getExecutionGrants, onOpening, classify, tools: registerTools(capability.extension) }
}

function registerTools(extension: ReturnType<typeof createBrowserExtension>) {
  const tools = new Map<string, ToolDefinition>()
  extension.factory({
    on() {},
    registerTool(tool: ToolDefinition) {
      tools.set(tool.name, tool)
    },
  } as never)
  return tools
}

function requireTool(tools: Map<string, ToolDefinition>, name: string): ToolDefinition {
  const tool = tools.get(name)
  if (!tool)
    throw new Error(`Browser extension did not register ${name}`)
  return tool
}

async function execute(tool: ToolDefinition, input: unknown) {
  const invoke = tool.execute as unknown as (
    toolCallId: string,
    input: unknown,
    signal: AbortSignal,
  ) => Promise<{
    content: Array<{ text: string, type: 'text' }>
    details: Record<string, unknown>
    isError?: boolean
  }>
  return invoke('tool-call-1', input, new AbortController().signal)
}

function readContent(result: Awaited<ReturnType<typeof execute>>): unknown {
  const text = result.content[0]?.text
  if (!text)
    throw new Error('Browser tool result did not include text content')
  return JSON.parse(text)
}
