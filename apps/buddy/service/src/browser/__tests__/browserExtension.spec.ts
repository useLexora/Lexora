import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type {
  BrowserObservation,
  BrowserStateSnapshot,
} from '../../../../shared/browser'
import type { ContextPanelOperationRecord } from '../../../../shared/context-panel/contextPanel'
import { Check } from 'typebox/value'
import { describe, expect, it, vi } from 'vitest'
import { ContextPanelHost } from '../../../../electron/main/context-panel/ContextPanelHost'
import { createBrowserExtension } from '../browserExtension'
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

describe('browserExtension', () => {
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

function createFixture(onOpening?: () => Promise<void>) {
  const service = {
    act: vi.fn(),
    observe: vi.fn(),
    read: vi.fn(),
    readScreenshot: vi.fn(),
    open: vi.fn(),
  }
  const tools = new Map<string, ToolDefinition>()
  createBrowserExtension({ workspace: { resolve: async () => ({ service }) as never, list: async () => [], claim: vi.fn() }, onOpening }).factory({
    on() {},
    registerTool(tool: ToolDefinition) {
      tools.set(tool.name, tool)
    },
  } as never)
  return {
    service,
    tools,
  }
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
