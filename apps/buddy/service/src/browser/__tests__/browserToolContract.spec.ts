import type { JsonObject } from '@earendil-works/pi-ai'
import type { BrowserActionPolicyClassifier } from '../browserToolContract'
import { resolve } from 'node:path'
import { validateToolArguments } from '@earendil-works/pi-ai'
import { Check } from 'typebox/value'
import { describe, expect, it } from 'vitest'
import { PermissionEngine } from '../../permissions/PermissionEngine'
import {
  BROWSER_ACT_TOOL_NAME,
  BROWSER_OPEN_TOOL_NAME,
  BROWSER_TASK_TABS_TOOL_NAME,
  browserActToolParameters,
  browserActWebToolParameters,
  browserOpenToolParameters,
  browserSnapshotToolParameters,
  browserTabsToolParameters,
  classifyBrowserTool,
  isBrowserActToolInput,
  isBrowserOpenToolInput,
  isBrowserSnapshotToolInput,
  isBrowserTabsToolInput,
} from '../browserToolContract'

const dialogId = '00000000-0000-4000-8000-000000000001'
const paths = [resolve('report.txt')]
const responseWait = { condition: 'network-response', pattern: '/reports', timeoutMs: 3_000 }
const formEdits: JsonObject[] = [
  { kind: 'fill', ref: 'e1', text: '' },
  { kind: 'type', ref: 'e2', text: 'Test', slowly: true },
  { kind: 'setChecked', ref: 'e3', checked: false },
  { kind: 'select', ref: 'e4', by: 'label', values: ['One', 'Two'] },
]

describe('browser tool input contract', () => {
  it('preserves use intentions through Pi normalization and cannot classify a claim without a frozen target', () => {
    const browser = { source: 'chromium', instanceId: 'chosen-1', generation: 2 }
    const tabId = 't123456789abc'
    const tool = { name: BROWSER_TASK_TABS_TOOL_NAME, parameters: browserTabsToolParameters, description: '' }
    const inputs: JsonObject[] = [
      { action: 'list' },
      { action: 'list', browser },
      { action: 'release', tabId },
      { action: 'use', intent: 'auto' },
      { action: 'use', intent: 'resume', tabId },
      { action: 'use', intent: 'original', browser, tabId, match: 'Reports' },
      { action: 'use', intent: 'original', browser, tabId, referenceId: 'selected-page' },
    ]
    for (const input of inputs) {
      const normalized = validateToolArguments(tool, { type: 'toolCall', name: tool.name, id: 'test', arguments: input })
      expect(normalized).toEqual(input)
      expect(isBrowserTabsToolInput(normalized)).toBe(true)
    }
    for (const input of [{ action: 'use', intent: 'original', tabId }, { action: 'claim', tabId }])
      expect(classifyBrowserTool({ toolName: tool.name, input })).toEqual({ blocked: true, reason: 'BROWSER_TARGET_STALE' })
    for (const bad of [{ ...browser, endpoint: 'http://localhost:9222' }, { source: 'chromium', generation: 7 }, { source: 'other' }])
      expect(isBrowserTabsToolInput({ action: 'use', intent: 'original', browser: bad })).toBe(false)
    expect(isBrowserTabsToolInput({ action: 'use', intent: 'original', match: '  ' })).toBe(false)
    expect(isBrowserTabsToolInput({ action: 'use', intent: 'resume', browser, tabId, referenceId: 'selected-page' })).toBe(false)
    expect(isBrowserTabsToolInput({ action: 'use', intent: 'original', browser, referenceId: 'selected-page' })).toBe(false)
    expect(isBrowserTabsToolInput({ action: 'use', intent: 'original', url: 'https://example.test/' })).toBe(false)
    const open = { name: BROWSER_OPEN_TOOL_NAME, parameters: browserOpenToolParameters, description: '' }
    const args = { kind: 'url', url: 'https://example.test/', browser }
    expect(validateToolArguments(open, { type: 'toolCall', name: open.name, id: 'open', arguments: args })).toEqual(args)
    expect(isBrowserOpenToolInput(args)).toBe(true)
    expect(isBrowserOpenToolInput({ ...args, browser: { ...browser, profile: '/tmp' } })).toBe(false)
  })

  it('only admits new temporary Chromium pages on a Linux host, independently of the workspace kind', () => {
    const event = { toolName: BROWSER_OPEN_TOOL_NAME, input: { kind: 'url', url: 'https://example.test/', browser: { source: 'chromium' } } }
    expect(classifyBrowserTool(event, undefined, 'linux')).toEqual({ access: 'network', networkManaged: true })
    for (const host of ['darwin', 'win32'] as const) {
      expect(classifyBrowserTool(event, undefined, host)).toEqual({ blocked: true, reason: 'BROWSER_CAPABILITY_UNAVAILABLE' })
      expect(classifyBrowserTool({ ...event, input: { ...event.input, browser: { source: 'builtin' }, background: false } }, undefined, host)).toEqual({ access: 'network', networkManaged: true })
    }
    expect(isBrowserOpenToolInput({ ...event.input, browser: { ...event.input.browser, ephemeral: true } })).toBe(false)
  })

  it('preserves supported actions through Pi schema normalization and strict validation', () => {
    const tool = { name: BROWSER_ACT_TOOL_NAME, parameters: browserActToolParameters, description: '' }
    const actions: JsonObject[] = [
      { kind: 'authenticate', ref: 'e1', usernameRef: 'e2', submitRef: 'e3' },
      { kind: 'authenticate', ref: 'e1' },
      { kind: 'fillPassword', ref: 'e1' },
      { kind: 'click', ref: 'e1', button: 'middle', modifiers: ['Shift'], holdMs: 2_000 },
      { kind: 'clickAt', x: 1, y: 2, clickCount: 2, button: 'right', modifiers: ['Alt'], holdMs: 1 },
      { kind: 'drag', ref: 'e1', toRef: 'e2' },
      { kind: 'press', ref: 'e1', key: 'a', modifiers: ['Control'] },
      { kind: 'scroll', direction: 'left', amount: 4_096 },
      { kind: 'scroll', direction: 'right', amount: 'half-page' },
      { kind: 'dialog', dialogId, accept: true },
      { kind: 'wait', ...responseWait },
      { kind: 'upload', ref: 'e1', paths },
      { kind: 'download', ref: 'e2' },
      ...formEdits,
      { kind: 'batch', actions: formEdits },
    ]
    for (const action of actions) {
      const input = { action }
      const normalized = validateToolArguments(tool, { type: 'toolCall', name: tool.name, id: 'test', arguments: input })
      expect(normalized).toEqual(input)
      expect(isBrowserActToolInput(normalized)).toBe(true)
      expect(Check(browserActWebToolParameters, input)).toBe(action.kind !== 'upload' && action.kind !== 'download')
    }
  })

  it('rejects bare credentials, clipboard input, unrelated fields and unsafe batch shapes before dispatch', () => {
    for (const action of [
      { kind: 'authenticate', ref: 'e1', text: 'invalid' },
      { kind: 'authenticate', ref: 'e1', usernameRef: 'e1' },
      { kind: 'fillPassword', ref: 'e1', submitRef: 'e2' },
      { kind: 'press', ref: 'e1', key: 'v', modifiers: ['Control'] },
      { kind: 'press', key: 'a', modifiers: ['Meta'] },
      { kind: 'click', ref: 'e1', modifiers: ['Shift', 'Shift'] },
      { kind: 'type', ref: 'e1', text: 'x'.repeat(257), slowly: true },
      { kind: 'dialog', dialogId, accept: false, promptText: 'invalid' },
      { kind: 'dialog', accept: true },
      { kind: 'upload', ref: 'e1', paths: ['relative.txt'] },
      { kind: 'upload', ref: 'e1', paths: [`${paths[0]}\0`] },
      { kind: 'download', ref: 'e1', paths },
      { kind: 'wait', condition: 'network-response', timeoutMs: 3_000 },
      { kind: 'batch', actions: [formEdits[0], formEdits[0]] },
      { kind: 'batch', actions: [{ kind: 'batch', actions: formEdits }] },
      { kind: 'batch', actions: [{ kind: 'authenticate', ref: 'e1' }] },
      { kind: 'batch', actions: [{ kind: 'click', ref: 'e1' }] },
      { kind: 'batch', actions: Array.from({ length: 9 }, (_, i) => ({ kind: 'fill', ref: `e${i + 1}`, text: '' })) },
    ]) {
      expect(isBrowserActToolInput({ action }), action.kind).toBe(false)
    }
    expect(isBrowserOpenToolInput({ kind: 'url', url: 'https://example.test', until: responseWait })).toBe(false)
  })

  it('scopes compact and diff to semantics and fullPage to unclipped screenshots', () => {
    for (const input of [{ compact: true, includeDiff: true }, { mode: 'screenshot', fullPage: true }]) {
      expect(Check(browserSnapshotToolParameters, input)).toBe(true)
      expect(isBrowserSnapshotToolInput(input)).toBe(true)
    }
    for (const input of [{ fullPage: true }, { mode: 'screenshot', fullPage: true, selector: 'main' }, { mode: 'screenshot', compact: true }, { mode: 'screenshot', includeDiff: true }])
      expect(isBrowserSnapshotToolInput(input)).toBe(false)
  })
})

const classifier: BrowserActionPolicyClassifier = {
  classifyAction: ({ action }) => ({
    access: 'interaction',
    approvalReview: {
      action: action.kind,
      actionDigest: '0'.repeat(64),
      documentRevision: 1,
      effect: null,
      key: null,
      observationId: dialogId,
      origin: 'https://example.test',
      pageId: dialogId,
      risk: 'interaction',
      sessionId: dialogId,
      targetName: 'Report',
      targetRole: 'button',
    },
  }),
  validateActionApproval: async () => ({ blocked: true, reason: 'BROWSER_TARGET_STALE' }),
}

it('keeps browser revalidation and applies local read and write policy to file actions', async () => {
  const toolName = BROWSER_ACT_TOOL_NAME
  const input = { action: { kind: 'download', ref: 'e1' } }
  const download = classifyBrowserTool({ toolName, input }, classifier)
  if (!download || 'blocked' in download)
    throw new Error('Expected a classified download')
  const request = {
    ...download,
    toolName,
    arguments: input,
    approvalAvailable: true,
    approvalPolicy: 'manual' as const,
    cwd: resolve('.'),
    grants: [],
    owner: { kind: 'conversation' as const, id: 'test' },
  }
  const engine = new PermissionEngine()
  expect(await engine.decide({ ...request, profile: 'workspace_write' })).toMatchObject({ type: 'ask', kind: 'browser' })
  expect(await engine.decide({ ...request, profile: 'read_only' })).toMatchObject({ type: 'deny', code: 'READ_ONLY_PROFILE' })
  expect(await engine.decide({ ...request, profile: 'full_access', fileAccessLimit: 'read_only' })).toMatchObject({ type: 'deny', code: 'READ_ONLY_PROFILE' })
  expect(await download.validateBeforeExecution?.()).toMatchObject({ blocked: true, reason: 'BROWSER_TARGET_STALE' })
  const upload = classifyBrowserTool({ toolName, input: { action: { kind: 'upload', ref: 'e1', paths } } }, classifier)
  expect(upload).toMatchObject({ access: 'interaction', readPaths: paths, approval: { kind: 'browser' } })
})
