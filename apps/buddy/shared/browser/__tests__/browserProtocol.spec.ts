import type { BrowserDescriptor } from '..'
import { describe, expect, expectTypeOf, it } from 'vitest'
import {
  BROWSER_ACTION_TEXT_MAX_LENGTH,
  BROWSER_MAX_WAIT_TIMEOUT_MS,
  browserAcquireControlParamsSchema,
  browserActionSchema,
  browserActParamsSchema,
  browserCapabilityActParamsSchema,
  browserClaimTargetSchema,
  browserControlLeaseSchema,
  browserDescriptorSchema,
  browserInstanceSchema,
  browserObservationSchema,
  browserOpenParamsSchema,
  browserReleaseControlParamsSchema,
  browserSelectorSchema,
  browserTabsResultSchema,
  browserWorkspaceParamsSchema,
} from '..'

const SESSION_ID = '6f828cc1-6549-4245-b26e-43b2917c9281'
const PAGE_ID = 'ed312709-baf9-44b3-a292-108055838477'
const OBSERVATION_ID = 'b3a5d63b-17b7-4b5a-863a-37f135e297d4'

const OBSERVATION = {
  documentRevision: 2,
  elements: [
    {
      actions: ['click'],
      frameId: 'main-frame',
      name: 'Continue',
      ref: 'e1',
      role: 'button',
      states: ['focusable'],
    },
    {
      actions: [],
      frameId: 'main-frame',
      inputMode: 'human',
      name: 'Password',
      ref: 'e2',
      role: 'textbox',
      states: ['editable'],
      valueState: 'redacted',
    },
  ],
  observationId: OBSERVATION_ID,
  pageId: PAGE_ID,
  sessionId: SESSION_ID,
  status: 'ready',
  title: 'Example',
  truncated: false,
  url: 'https://example.com/docs',
} as const

describe('browser host protocol', () => {
  it('routes only opaque instances and tab references, not endpoints, scripts or local file targets', () => {
    const browser = { source: 'chromium', instanceId: 'local-A', generation: 7 }
    const workspace = { conversationId: 'task', owner: { buddyId: 'actor', runId: 'run', turn: { branchId: 'branch', generation: 1 } } }
    const tabId = 't123456789abc'
    const discover = { ...workspace, action: 'discover', browser, tabId, referenceId: 'approved-opaque-document' }
    expect(browserWorkspaceParamsSchema.parse(discover)).toEqual(discover)
    expect(browserWorkspaceParamsSchema.safeParse({ ...discover, tabId: undefined }).success).toBe(false)
    expect(browserWorkspaceParamsSchema.safeParse({ ...discover, referenceId: 'file:///home/user' }).success).toBe(false)
    for (const bad of [{ source: 'webkit' }, { ...browser, endpoint: 'http://localhost:9222' }, { ...browser, instanceId: '/profile' }, { ...browser, generation: -1 }, { source: 'firefox', generation: 1 }])
      expect(browserSelectorSchema.safeParse(bad).success).toBe(false)
    for (const input of [{ ...discover, allowUserTabs: true }, { ...discover, targetId: 'CDP-1' }, { ...discover, action: 'list' }, { ...discover, tabId: 'native-22' }, { ...discover, script: 'void 0' }])
      expect(browserWorkspaceParamsSchema.safeParse(input).success).toBe(false)
    const open = { ...workspace, owner: { ...workspace.owner, tabId }, browser, target: { kind: 'url', url: OBSERVATION.url } }
    expect(browserOpenParamsSchema.parse(open)).toEqual(open)
    expect(browserOpenParamsSchema.safeParse({ ...open, target: { kind: 'local-file', entryPath: '/tmp/page', rootPath: '/tmp' } }).success).toBe(false)
    const tab = { tabId, browser: { ...browser, capabilities: ['observe', 'release'] }, canControl: true, userTab: true, visible: true, workState: 'working', title: 'Page', url: OBSERVATION.url, status: 'ready' }
    expect(browserTabsResultSchema.safeParse({ ok: true, tabs: [tab] }).success).toBe(true)
    expect(browserTabsResultSchema.safeParse({ ok: true, tabs: [{ ...tab, browser: { ...tab.browser, capabilities: ['evaluate'] } }] }).success).toBe(false)
  })

  it('keeps the temporary Chromium flag out of selectors, references and personal tab claims', () => {
    expectTypeOf<BrowserDescriptor['ephemeral']>().toEqualTypeOf<true | undefined>()
    const identity = { source: 'chromium', instanceId: 'temporary-instance', generation: 1 }
    const descriptor = { ...identity, capabilities: ['observe', 'close'], ephemeral: true }
    expect(browserDescriptorSchema.parse(descriptor)).toEqual(descriptor)
    for (const invalid of [{ source: 'firefox' }, { source: 'builtin' }, { ephemeral: false }, { ephemeral: 'true' }])
      expect(browserDescriptorSchema.safeParse({ ...descriptor, ...invalid }).success).toBe(false)
    expect(browserSelectorSchema.safeParse({ ...identity, ephemeral: true }).success).toBe(false)
    expect(browserInstanceSchema.safeParse({ ...identity, ephemeral: true }).success).toBe(false)
    const claim = { browser: descriptor, sessionId: SESSION_ID, pageId: PAGE_ID, documentVersion: 1, locationRevision: 0, controlEpoch: 0 }
    expect(browserClaimTargetSchema.safeParse(claim).success).toBe(false)
    const tab = { tabId: 't123456789abc', browser: descriptor, canControl: true, visible: false, workState: 'working', title: 'Temporary', url: OBSERVATION.url, status: 'ready' }
    expect(browserTabsResultSchema.safeParse({ ok: true, tabs: [tab] }).success).toBe(true)
    expect(browserTabsResultSchema.safeParse({ ok: true, tabs: [{ ...tab, userTab: true }] }).success).toBe(false)
  })

  it('bounds action payloads without arbitrary selectors, scripts, keys, or waits', () => {
    const rejectedActions = [
      { kind: 'navigate', url: 'javascript:alert(1)' },
      { kind: 'click', ref: 'e1', selector: '#submit' },
      { kind: 'click', ref: 'button.primary' },
      { kind: 'fill', ref: 'e1', text: 'x'.repeat(BROWSER_ACTION_TEXT_MAX_LENGTH + 1) },
      { kind: 'type', ref: 'e1', text: '' },
      { key: 'Control+Shift+I', kind: 'press' },
      { kind: 'select', ref: 'e1', values: [] },
      { kind: 'select', ref: 'e1', values: ['duplicate', 'duplicate'] },
      { amount: 'pixels', direction: 'down', kind: 'scroll' },
      { amount: 4_097, direction: 'left', kind: 'scroll' },
      { kind: 'authenticate', ref: 'e1', usernameRef: 'e1' },
      { kind: 'authenticate', ref: 'e1', password: 'untrusted' },
      { kind: 'dialog', dialogId: OBSERVATION_ID, accept: false, promptText: 'untrusted' },
      { kind: 'press', key: 'a', modifiers: ['Control'] },
      { kind: 'press', ref: 'e1', key: 'v', modifiers: ['Meta'] },
      { kind: 'batch', actions: [{ kind: 'click', ref: 'e1' }] },
      { kind: 'batch', actions: [{ kind: 'setChecked', ref: 'e1', checked: true }, { kind: 'fill', ref: 'e1', text: 'x' }] },
      { kind: 'type', ref: 'e1', slowly: true, text: 'x'.repeat(257) },
      { condition: 'network-idle', kind: 'wait', timeoutMs: 1_000 },
      { condition: 'page-ready', kind: 'wait', timeoutMs: 0 },
      { condition: 'page-ready', kind: 'wait', text: 'x', timeoutMs: 1 },
      { condition: 'text-visible', kind: 'wait', timeoutMs: 1 },
      { condition: 'text-visible', kind: 'wait', text: '', timeoutMs: 1 },
      { condition: 'url-matches', kind: 'wait', text: '/jobs', timeoutMs: 1 },
      { condition: 'ref-visible', kind: 'wait', timeoutMs: 1 },
      { condition: 'ref-visible', kind: 'wait', ref: '#id', timeoutMs: 1 },
      { condition: 'url-changed', kind: 'wait', quietMs: 100, timeoutMs: 1 },
      { condition: 'dom-stable', kind: 'wait', quietMs: 10, timeoutMs: 1 },
      {
        condition: 'page-ready',
        kind: 'wait',
        timeoutMs: BROWSER_MAX_WAIT_TIMEOUT_MS + 1,
      },
      { kind: 'evaluate', script: 'document.body.innerHTML' },
    ]

    expect(rejectedActions.every(action => !browserActionSchema.safeParse(action).success)).toBe(true)
  })

  it('binds every action to one observation, document revision, page, and control epoch', () => {
    const context = {
      controlEpoch: 3,
      documentRevision: 2,
      observationId: OBSERVATION_ID,
      pageId: PAGE_ID,
      sessionId: SESSION_ID,
    }

    expect(browserActParamsSchema.safeParse({
      ...context,
      action: { kind: 'click', ref: 'e1' },
      frameId: 'main-frame',
    }).success).toBe(true)
    const capabilityContext = {
      documentRevision: context.documentRevision,
      observationId: context.observationId,
      pageId: context.pageId,
    }
    expect(browserCapabilityActParamsSchema.safeParse({
      ...capabilityContext,
      action: { kind: 'click', ref: 'e1' },
      frameId: 'main-frame',
    }).success).toBe(true)
    expect(browserCapabilityActParamsSchema.safeParse({
      ...capabilityContext,
      action: { kind: 'click', ref: 'e1' },
      controlEpoch: 3,
      frameId: 'main-frame',
    }).success).toBe(false)
    expect(browserActParamsSchema.safeParse({
      ...context,
      action: { kind: 'navigate', url: 'https://example.com/next' },
    }).success).toBe(true)
    expect(browserActParamsSchema.safeParse({
      ...context,
      action: { key: 'Enter', kind: 'press' },
    }).success).toBe(true)

    const rejectedInputs = [
      {
        ...context,
        action: { kind: 'click', ref: 'e1' },
      },
      {
        ...context,
        action: { kind: 'navigate', url: 'https://example.com/next' },
        frameId: 'main-frame',
      },
      {
        ...context,
        action: { key: 'Enter', kind: 'press', ref: 'e1' },
      },
      {
        ...context,
        action: { kind: 'click', ref: 'e1' },
        frameId: 'main-frame',
        observationId: 'not-an-observation-id',
      },
      {
        ...context,
        action: { kind: 'click', ref: 'e1' },
        controlEpoch: -1,
        frameId: 'main-frame',
      },
    ]

    expect(rejectedInputs.every(input => !browserActParamsSchema.safeParse(input).success)).toBe(true)
  })

  it('defines strict page-bound control acquire, lease, and release contracts', () => {
    expect(browserAcquireControlParamsSchema.safeParse({
      pageId: PAGE_ID,
      sessionId: SESSION_ID,
    }).success).toBe(true)
    expect(browserControlLeaseSchema.safeParse({
      controller: 'agent',
      controlEpoch: 1,
      pageId: PAGE_ID,
      sessionId: SESSION_ID,
    }).success).toBe(true)
    expect(browserReleaseControlParamsSchema.safeParse({
      controlEpoch: 1,
      pageId: PAGE_ID,
      sessionId: SESSION_ID,
    }).success).toBe(true)

    expect(browserAcquireControlParamsSchema.safeParse({
      pageId: PAGE_ID,
      sessionId: SESSION_ID,
      takeover: true,
    }).success).toBe(false)
    expect(browserControlLeaseSchema.safeParse({
      controller: 'human',
      controlEpoch: 1,
      pageId: PAGE_ID,
      sessionId: SESSION_ID,
    }).success).toBe(false)
    expect(browserControlLeaseSchema.safeParse({
      controller: 'agent',
      controlEpoch: 0,
      pageId: PAGE_ID,
      sessionId: SESSION_ID,
    }).success).toBe(false)
  })

  it('bounds semantic observations and rejects leaked redacted values', () => {
    expect(browserObservationSchema.safeParse(OBSERVATION).success).toBe(true)
    expect(browserObservationSchema.safeParse({
      ...OBSERVATION,
      elements: [{
        ...OBSERVATION.elements[1],
        value: 'not-allowed',
      }],
    }).success).toBe(false)
    expect(browserObservationSchema.safeParse({
      ...OBSERVATION,
      elements: [{
        ...OBSERVATION.elements[1],
        value: 'not-empty',
        valueState: 'empty',
      }],
    }).success).toBe(false)
    expect(browserObservationSchema.safeParse({
      ...OBSERVATION,
      elements: [{
        ...OBSERVATION.elements[1],
        valueState: 'present',
      }],
    }).success).toBe(false)
    expect(browserObservationSchema.safeParse({
      ...OBSERVATION,
      elements: Array.from({ length: 401 }, (_, index) => ({
        actions: [],
        frameId: 'main-frame',
        name: `Node ${index + 1}`,
        ref: `e${index + 1}`,
        role: 'generic',
        states: [],
      })),
    }).success).toBe(false)
  })

  it('only advertises a textless login action on an empty protected password field', () => {
    const action = { kind: 'fillPassword', ref: 'e1' }
    expect(browserActionSchema.safeParse(action).success).toBe(true)
    expect(browserActionSchema.safeParse({ ...action, text: 'never' }).success).toBe(false)
    const field = { ...OBSERVATION.elements[0], role: 'textbox', actions: ['fillPassword'], inputMode: 'password', valueState: 'empty' }
    const valid = (element: unknown) => browserObservationSchema.safeParse({ ...OBSERVATION, elements: [element] }).success
    expect(valid(field)).toBe(true)
    expect(valid({ ...field, actions: ['fill'] })).toBe(false)
    expect(valid({ ...field, value: 'never', valueState: 'present' })).toBe(false)
    expect(valid({ ...field, inputMode: undefined })).toBe(false)
  })

  it('makes human-only input and filled state explicit without exposing its value', () => {
    const sensitiveElement = OBSERVATION.elements[1]
    expect(browserObservationSchema.safeParse(OBSERVATION).success).toBe(true)
    expect(browserObservationSchema.safeParse({
      ...OBSERVATION,
      elements: [{
        ...sensitiveElement,
        actions: ['fill'],
      }],
    }).success).toBe(false)
    expect(browserObservationSchema.safeParse({
      ...OBSERVATION,
      elements: [{
        ...sensitiveElement,
        inputMode: undefined,
      }],
    }).success).toBe(false)
    expect(browserObservationSchema.safeParse({
      ...OBSERVATION,
      elements: [{
        ...sensitiveElement,
        valueState: 'empty',
      }],
    }).success).toBe(true)
  })

  it('binds truncated observations to bounded screenshot resource references', () => {
    const truncatedObservation = {
      ...OBSERVATION,
      screenshot: {
        byteLength: 128,
        height: 600,
        mimeType: 'image/png',
        reasons: ['semantic-content-truncated'],
        screenshotId: '7a2d7f0d-c0d0-4e95-a1ef-0a9f271b1f82',
        width: 800,
      },
      truncated: true,
      truncation: {
        reasons: ['element-limit'],
        suggestedMaxElements: 320,
      },
    }

    expect(browserObservationSchema.safeParse(truncatedObservation).success).toBe(true)
    expect(browserObservationSchema.safeParse({
      ...truncatedObservation,
      screenshot: {
        ...truncatedObservation.screenshot,
        data: 'iVBORw0KGgo=',
      },
    }).success).toBe(false)
    expect(browserObservationSchema.safeParse({
      ...OBSERVATION,
      truncated: true,
    }).success).toBe(false)
    expect(browserObservationSchema.safeParse({
      ...OBSERVATION,
      truncation: truncatedObservation.truncation,
    }).success).toBe(false)
  })

  it('rejects semantic observations whose complete UTF-8 JSON exceeds 32 KiB', () => {
    const oversizedObservation = {
      ...OBSERVATION,
      elements: Array.from({ length: 16 }, (_, index) => ({
        actions: [],
        frameId: 'main-frame',
        name: '界'.repeat(1_024),
        ref: `e${index + 1}`,
        role: 'text',
        states: [],
      })),
    }

    expect(serializedByteLength(oversizedObservation)).toBeGreaterThan(32 * 1_024)
    expect(browserObservationSchema.safeParse(oversizedObservation).success).toBe(false)
  })
})

function serializedByteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength
}
