import type { ToolCallEvent } from '@earendil-works/pi-coding-agent'
import type { Static } from 'typebox'
import type {
  BrowserAction,
  BrowserCapabilityActToolInput,
  BrowserErrorCode,
  BrowserFailureReason,
  BrowserObservation,
  BrowserReadOptions,
  BrowserRecoveryAction,
  BrowserStateSnapshot,
  BrowserWaitSpec,
} from '../../../shared/browser'
import type { BrowserApprovalReviewInput } from '../../../shared/permissions/approvalReviewPayload'
import type { BuddyToolClassificationResult } from '../approvals/toolClassification'
import type { GrantedPathError } from '../directories/resolveGrantedPath'
import type {
  BrowserActionApprovalValidationResult,
  BrowserCapabilityActionClassificationResult,
} from './BrowserCapabilityService'
import { isAbsolute } from 'node:path'
import { Type } from 'typebox'
import { Check } from 'typebox/value'
import {
  BROWSER_ACTION_KINDS,
  BROWSER_ACTION_TEXT_MAX_LENGTH,
  BROWSER_ERROR_CODES,
  BROWSER_MAX_OBSERVATION_ELEMENT_LIMIT,
  BROWSER_MAX_VIEWPORT_COORDINATE,
  BROWSER_MAX_WAIT_TIMEOUT_MS,
  BROWSER_PRESS_KEYS,
  BROWSER_WAIT_CONDITIONS,
  BROWSER_WAIT_MAX_QUIET_MS,
  BROWSER_WAIT_TEXT_MAX_LENGTH,
  browserCapabilityActToolInputSchema,
  browserReadOptionsSchema,
} from '../../../shared/browser'
import { browserReadModeSchema } from '../../../shared/browser/reading'
import { toPiToolGroup } from '../agent/extensions/piToolGroup'
import { createToolClassificationFailure } from '../approvals/toolClassification'

export const BROWSER_TOOLS = toPiToolGroup({ name: 'lexora_browser', description: 'List browser tabs, claim a user tab or resume a task tab by ID, open new tabs in the background or show them in Lexora’s context panel. Read pages, inspect console, network, memory, performance, resource timings, DOM layout and CSS, and interact with elements.', tools: [{ name: 'task_tabs' }, { name: 'open' }, { name: 'snapshot' }, { name: 'read' }, { name: 'act' }] })

export const BROWSER_TASK_TABS_TOOL_NAME = BROWSER_TOOLS.task_tabs.name
const browserTabId = Type.String({ pattern: '^t[0-9a-f]{12}$', description: 'Use the tabId returned by open or task_tabs.list. Required when multiple tabs are open.' })
export const browserTabsToolParameters = Type.Union([
  Type.Object({ action: Type.Literal('list') }, { additionalProperties: false }),
  Type.Object({ action: Type.Union([Type.Literal('claim'), Type.Literal('show'), Type.Literal('close')]), tabId: browserTabId }, { additionalProperties: false }),
], { type: 'object' })
export function isBrowserTabsToolInput(input: unknown): input is Static<typeof browserTabsToolParameters> {
  return Check(browserTabsToolParameters, input)
}
export const BROWSER_ACT_TOOL_NAME = BROWSER_TOOLS.act.name
export const BROWSER_OPEN_TOOL_NAME = BROWSER_TOOLS.open.name
export const BROWSER_READ_TOOL_NAME = BROWSER_TOOLS.read.name
export const BROWSER_SNAPSHOT_TOOL_NAME = BROWSER_TOOLS.snapshot.name

const explicitHttpScheme = /^https?:\/\//i
const browserUrl = Type.String({
  maxLength: 4_096,
  minLength: 1,
})

const browserEntryPath = Type.String({
  maxLength: 32_768,
  minLength: 1,
})

const browserWaitTimeoutMs = Type.Integer({
  maximum: BROWSER_MAX_WAIT_TIMEOUT_MS,
  minimum: 1,
})
const browserWaitText = Type.String({
  maxLength: BROWSER_WAIT_TEXT_MAX_LENGTH,
  minLength: 1,
})
const browserOpenWaitSpec = Type.Union([
  ...(['page-ready', 'url-changed'] as const).map(condition => Type.Object({
    condition: Type.Literal(condition),
    timeoutMs: browserWaitTimeoutMs,
  }, { additionalProperties: false })),
  Type.Object({
    condition: Type.Literal('url-matches'),
    pattern: browserWaitText,
    timeoutMs: browserWaitTimeoutMs,
  }, { additionalProperties: false }),
  Type.Object({
    condition: Type.Literal('text-visible'),
    text: browserWaitText,
    timeoutMs: browserWaitTimeoutMs,
  }, { additionalProperties: false }),
  Type.Object({
    condition: Type.Literal('dom-stable'),
    quietMs: Type.Optional(Type.Integer({
      maximum: BROWSER_WAIT_MAX_QUIET_MS,
      minimum: 50,
    })),
    timeoutMs: browserWaitTimeoutMs,
  }, { additionalProperties: false }),
])

const browserOpenOptions = {
  background: Type.Optional(Type.Boolean({ description: 'Defaults to true. Set false to show this page in the context panel; Lexora opens the panel automatically.' })),
  until: Type.Optional(browserOpenWaitSpec),
}

export const browserOpenUrlToolParameters = Type.Object({
  kind: Type.Literal('url'),
  ...browserOpenOptions,
  url: browserUrl,
}, { additionalProperties: false })

export const browserOpenToolParameters = Type.Union([
  browserOpenUrlToolParameters,
  Type.Object({
    entryPath: browserEntryPath,
    kind: Type.Literal('local-file'),
    ...browserOpenOptions,
  }, { additionalProperties: false }),
], { type: 'object' })

export const browserSnapshotToolParameters = Type.Object({
  tabId: Type.Optional(browserTabId),
  mode: Type.Optional(Type.Union(['semantic', 'screenshot'].map(mode => Type.Literal(mode)), { description: 'Defaults to semantic for DOM/accessibility inspection. Choose screenshot for visual reasoning or unavailable semantics; returns the current viewport image (or the region matched by selector), not an entire PDF or original image. Sensitive-value protection applies.' })),
  query: Type.Optional(Type.String({ minLength: 1, maxLength: 256, description: 'Match all whitespace-separated tokens in element names, descriptions, roles or safe values (semantic mode only).' })),
  selector: Type.Optional(Type.String({ minLength: 1, maxLength: 512, description: 'Limit semantic elements or clip a screenshot to the first matching CSS region in the main document.' })),
  maxElements: Type.Optional(Type.Integer({
    maximum: BROWSER_MAX_OBSERVATION_ELEMENT_LIMIT,
    minimum: 1,
  })),
}, { additionalProperties: false })

const browserElementRef = Type.String({ pattern: '^e[1-9]\\d*$', description: 'Element ref from the latest observation; place it inside action.' })
const browserFrameId = Type.String({ maxLength: 256, minLength: 1 })
const browserId = Type.String({
  pattern: '^[\\da-fA-F]{8}-[\\da-fA-F]{4}-[1-8][\\da-fA-F]{3}-[89abAB][\\da-fA-F]{3}-[\\da-fA-F]{12}$',
})
const browserRevision = Type.Integer({
  maximum: Number.MAX_SAFE_INTEGER,
  minimum: 0,
})
export const browserReadToolParameters = Type.Object({
  tabId: Type.Optional(browserTabId),
  cursor: Type.Optional(Type.String({ maxLength: 128, pattern: '^[\\da-fA-F-]{36}:\\d{1,6}$', description: 'Continue a captured read with only cursor, tabId and maxItems.' })),
  filter: Type.Optional(Type.String({ minLength: 1, maxLength: 256, description: 'Case-insensitive substring for console (level, message or source) or network (method, URL, resource type, state, status or error) or resources (URL or initiator), after redaction.' })),
  maxItems: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  mode: Type.Optional(Type.Union(browserReadModeSchema.options.map(mode => Type.Literal(mode)), { description: 'Defaults to text. Tables return indexed rows. Console, network, memory, performance and resources are tab-wide. Use dom or css with a simple selector or snapshot target; defaults to body.' })),
  selector: Type.Optional(Type.String({ minLength: 1, maxLength: 512, description: 'CSS region in the main document. For dom/css use simple selectors such as #panel or .form button; no attribute selectors, escapes or :has().' })),
  target: Type.Optional(Type.Object({
    documentRevision: browserRevision,
    frameId: browserFrameId,
    observationId: browserId,
    ref: browserElementRef,
  }, { additionalProperties: false, description: 'Read an element from the latest snapshot, including elements in frames. Use target or selector.' })),
}, { additionalProperties: false })

const browserPressKey = Type.Union(BROWSER_PRESS_KEYS.map(key => Type.Literal(key)))
const browserActionIdentity = {
  documentRevision: Type.Optional(browserRevision),
  observationId: Type.Optional(browserId),
  pageId: Type.Optional(browserId),
} as const

const browserViewportCoordinate = Type.Number({
  maximum: BROWSER_MAX_VIEWPORT_COORDINATE,
  minimum: 0,
})

export const browserActToolParameters = Type.Object({
  tabId: Type.Optional(browserTabId),
  ...browserActionIdentity,
  frameId: Type.Optional(Type.String({ ...browserFrameId, description: 'Optional: defaults to the element\'s frameId from the latest snapshot. Omit for actions without a ref.' })),
  action: Type.Object({
    kind: Type.Union(BROWSER_ACTION_KINDS.map(kind => Type.Literal(kind))),
    ref: Type.Optional(browserElementRef),
    clickCount: Type.Optional(Type.Union([Type.Literal(1), Type.Literal(2)], { description: 'Only for clickAt. Use 2 for a double click.' })),
    x: Type.Optional(Type.Number({ ...browserViewportCoordinate, description: 'Required only for clickAt: viewport X coordinate in CSS pixels.' })),
    y: Type.Optional(Type.Number({ ...browserViewportCoordinate, description: 'Required only for clickAt: viewport Y coordinate in CSS pixels.' })),
    text: Type.Optional(Type.String({ maxLength: BROWSER_ACTION_TEXT_MAX_LENGTH, description: 'Required for fill and type; fill replaces the field contents, including clearing with an empty string. Also required for wait with text-visible.' })),
    url: Type.Optional(Type.String({ ...browserUrl, description: 'Required only for navigate.' })),
    key: Type.Optional(browserPressKey),
    values: Type.Optional(Type.Array(Type.String({ maxLength: 4_096 }), { maxItems: 32, minItems: 1, uniqueItems: true, description: 'Required only for select: option values.' })),
    direction: Type.Optional(Type.Union([Type.Literal('up'), Type.Literal('down')], { description: 'Required only for scroll.' })),
    amount: Type.Optional(Type.Union([Type.Literal('page'), Type.Literal('half-page')], { description: 'Required only for scroll.' })),
    condition: Type.Optional(Type.Union(BROWSER_WAIT_CONDITIONS.map(condition => Type.Literal(condition)), { description: 'Required only for wait, together with timeoutMs. ref-visible and ref-hidden also require ref.' })),
    timeoutMs: Type.Optional(browserWaitTimeoutMs),
    pattern: Type.Optional(Type.String({ ...browserWaitText, description: 'Required only for wait with url-matches.' })),
    quietMs: Type.Optional(Type.Integer({ maximum: BROWSER_WAIT_MAX_QUIET_MS, minimum: 50, description: 'Optional only for wait with dom-stable.' })),
  }, { additionalProperties: false, description: 'One action; include only fields for that kind. click/dblclick/hover/fill/fillPassword/type/select require ref. fillPassword takes only kind and ref; never include a password. clickAt requires viewport x and y. press requires key and optionally ref. scroll optionally takes ref. Example: {"kind":"click","ref":"e1"}.' }),
}, { additionalProperties: false })

export type BrowserOpenToolInput = Static<typeof browserOpenToolParameters>
export type BrowserSnapshotToolInput = Static<typeof browserSnapshotToolParameters>
export type BrowserToolOperation = 'act' | 'open' | 'read' | 'snapshot' | 'tabs'
export type BrowserToolFailureCode
  = BrowserErrorCode
    | GrantedPathError['code']
    | 'BROWSER_CAPABILITY_FAILED'
    | 'BROWSER_FILE_ACTION_UNAVAILABLE'
    | 'CONTEXT_PANEL_UNAVAILABLE'
    | 'VALIDATION_FAILED'

export const browserToolFailureCodes = new Set<string>([
  ...BROWSER_ERROR_CODES,
  'BROWSER_CAPABILITY_FAILED',
  'BROWSER_FILE_ACTION_UNAVAILABLE',
  'CONTEXT_PANEL_UNAVAILABLE',
  'INVALID_PATH',
  'PATH_NOT_FOUND',
  'PATH_OUTSIDE_GRANTED_DIRECTORY',
  'VALIDATION_FAILED',
] satisfies readonly BrowserToolFailureCode[])

export interface BrowserToolDetails {
  actionKind?: BrowserAction['kind']
  code?: BrowserToolFailureCode
  documentRevision?: number
  elementCount?: number
  observationId?: string
  observationStatus?: 'ready' | 'unavailable'
  operation: BrowserToolOperation
  pageId?: string
  recovery?: BrowserRecoveryAction | null
  reason?: BrowserFailureReason | null
  sessionId?: string
  status?: BrowserObservation['status'] | BrowserStateSnapshot['status']
  truncated?: boolean
  url?: string
  warningCode?: BrowserToolFailureCode
}

export function isBrowserOpenToolInput(input: unknown): input is BrowserOpenToolInput {
  if (!Check(browserOpenToolParameters, input))
    return false
  const until = input.until as BrowserWaitSpec | undefined
  if (until?.condition === 'text-visible' && !until.text.trim())
    return false
  if (until?.condition === 'url-matches' && !until.pattern.trim())
    return false
  if (input.kind === 'local-file')
    return input.entryPath.trim().length > 0 && isAbsolute(input.entryPath)
  return explicitHttpScheme.test(input.url) && URL.canParse(input.url)
}

export function isBrowserSnapshotToolInput(input: unknown): input is BrowserSnapshotToolInput {
  if (!Check(browserSnapshotToolParameters, input))
    return false
  return (input.query === undefined || input.query.trim().length > 0)
    && (input.selector === undefined || input.selector.trim().length > 0)
}

export function isBrowserReadToolInput(input: unknown): input is BrowserReadOptions & { tabId?: string } {
  if (!Check(browserReadToolParameters, input))
    return false
  const { tabId: _tabId, ...options } = input
  return browserReadOptionsSchema.safeParse(options).success
}

export function isBrowserActToolInput(input: unknown): input is BrowserCapabilityActToolInput {
  if (!browserCapabilityActToolInputSchema.safeParse(input).success)
    return false
  const { action } = input as BrowserCapabilityActToolInput
  return action.kind !== 'navigate' || explicitHttpScheme.test(action.url)
}

export interface BrowserActionPolicyClassifier {
  classifyAction: (
    input: BrowserCapabilityActToolInput,
  ) => BrowserCapabilityActionClassificationResult
  validateActionApproval?: (
    input: BrowserCapabilityActToolInput,
    review: BrowserApprovalReviewInput,
  ) => Promise<BrowserActionApprovalValidationResult>
}

export function classifyBrowserTool(
  event: Pick<ToolCallEvent, 'input' | 'toolName'>,
  actionClassifier?: BrowserActionPolicyClassifier,
): BuddyToolClassificationResult | null {
  if (event.toolName === BROWSER_TASK_TABS_TOOL_NAME) {
    if (!isBrowserTabsToolInput(event.input))
      return createToolClassificationFailure('VALIDATION_FAILED')
    return event.input.action === 'close' || event.input.action === 'claim' ? { access: 'interaction' } : { access: 'read' }
  }
  if (event.toolName === BROWSER_ACT_TOOL_NAME) {
    if (!isBrowserActToolInput(event.input))
      return createToolClassificationFailure('VALIDATION_FAILED')
    const input = event.input
    const classification = actionClassifier?.classifyAction(input)
    if (!classification)
      return createToolClassificationFailure('BROWSER_TARGET_STALE')
    if ('blocked' in classification)
      return createToolClassificationFailure(classification.reason)
    if (classification.access === 'read')
      return { access: 'read' }
    return browserInteractionClassification(actionClassifier, input, classification.approvalReview)
  }

  if (event.toolName === BROWSER_READ_TOOL_NAME) {
    return isBrowserReadToolInput(event.input)
      ? { access: 'read' }
      : createToolClassificationFailure('VALIDATION_FAILED')
  }
  if (event.toolName === BROWSER_SNAPSHOT_TOOL_NAME) {
    return isBrowserSnapshotToolInput(event.input)
      ? { access: 'read' }
      : createToolClassificationFailure('VALIDATION_FAILED')
  }
  if (event.toolName !== BROWSER_OPEN_TOOL_NAME)
    return null
  if (!isBrowserOpenToolInput(event.input))
    return createToolClassificationFailure('VALIDATION_FAILED')
  return event.input.kind === 'url'
    ? { access: 'network', networkManaged: true }
    : {
        access: 'render',
        paths: [{ mode: 'existing', path: event.input.entryPath }],
      }
}

function browserInteractionClassification(
  actionClassifier: BrowserActionPolicyClassifier | undefined,
  input: BrowserCapabilityActToolInput,
  review: BrowserApprovalReviewInput | undefined,
): BuddyToolClassificationResult {
  if (
    !review
    || review.risk !== 'interaction'
    || review.effect !== null
    || !actionClassifier?.validateActionApproval
  ) {
    return createToolClassificationFailure('BROWSER_TARGET_STALE')
  }
  return {
    access: 'interaction',
    approval: {
      browser: review,
      kind: 'browser',
      summary: 'Interact with a browser page',
    },
    validateBeforeExecution: () => actionClassifier.validateActionApproval!(input, review),
  }
}
