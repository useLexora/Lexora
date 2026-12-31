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
import process from 'node:process'
import { Type } from 'typebox'
import { Check } from 'typebox/value'
import {
  BROWSER_ACTION_KINDS,
  BROWSER_ACTION_TEXT_MAX_LENGTH,
  BROWSER_BATCH_MAX_ACTIONS,
  BROWSER_ERROR_CODES,
  BROWSER_MAX_OBSERVATION_ELEMENT_LIMIT,
  BROWSER_MAX_VIEWPORT_COORDINATE,
  BROWSER_MAX_WAIT_TIMEOUT_MS,
  BROWSER_MODIFIERS,
  BROWSER_MOUSE_BUTTONS,
  BROWSER_PRESS_KEYS,
  BROWSER_UPLOAD_MAX_FILES,
  BROWSER_WAIT_CONDITIONS,
  BROWSER_WAIT_MAX_QUIET_MS,
  BROWSER_WAIT_TEXT_MAX_LENGTH,
  browserCapabilityActToolInputSchema,
  browserReadOptionsSchema,
  browserSelectorSchema,
  browserSnapshotOptionsSchema,
} from '../../../shared/browser'
import { browserReadModeSchema } from '../../../shared/browser/reading'
import { isLinux } from '../../../shared/platform/identifiers'
import { toPiToolGroup } from '../agent/extensions/piToolGroup'
import { createToolClassificationFailure } from '../approvals/toolClassification'
import { browserToolGroup } from './browserGuidance'

export const BROWSER_TOOLS = toPiToolGroup(browserToolGroup)

export const BROWSER_TASK_TABS_TOOL_NAME = BROWSER_TOOLS.task_tabs.name
const browserTabId = Type.String({ pattern: '^t[0-9a-f]{12}$', description: 'Opaque task tabId from a user reference or browser result. Never use a native ID or a URL.' })
const browserSelector = Type.Object({
  source: Type.Union([Type.Literal('builtin'), Type.Literal('chromium'), Type.Literal('firefox')]),
  instanceId: Type.Optional(Type.String({ pattern: '^[\\w-]{1,128}$' })),
  generation: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
}, { additionalProperties: false, description: 'Specify only the browser requested by the user. For a known instance copy instanceId and generation exactly. Chromium denotes a family, not a verified Chrome or Edge brand.' })
export const browserTabsToolParameters = Type.Union([
  Type.Object({ action: Type.Literal('list'), browser: Type.Optional(browserSelector) }, { additionalProperties: false }),
  Type.Object({
    action: Type.Literal('use'),
    intent: Type.Union([Type.Literal('auto'), Type.Literal('resume'), Type.Literal('original')], { description: 'auto: one existing task tab or a supplied reference. resume: a task tab only. original: the user’s actual tab; never substitute another page.' }),
    browser: Type.Optional(browserSelector),
    tabId: Type.Optional(browserTabId),
    referenceId: Type.Optional(Type.String({ pattern: '^[\\w-]{1,128}$', description: 'For a user-supplied browser reference, copy this opaque ID with the exact tabId and browser in intent:"original". Never invent, omit or replace it.' })),
    match: Type.Optional(Type.String({ minLength: 1, maxLength: 256, description: 'Optional literal text from the requested title or displayed URL. Not a navigation target or proof of identity.' })),
  }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal('claim'), tabId: browserTabId }, { additionalProperties: false }),
  Type.Object({ action: Type.Union([Type.Literal('show'), Type.Literal('release'), Type.Literal('close')]), tabId: browserTabId }, { additionalProperties: false }),
], { type: 'object' })
export type BrowserTabsToolInput = Static<typeof browserTabsToolParameters>
export type BrowserUseInput = Extract<BrowserTabsToolInput, { action: 'use' | 'claim' }>
export function isBrowserTabsToolInput(input: unknown): input is BrowserTabsToolInput {
  return Check(browserTabsToolParameters, input)
    && (!('browser' in input) || !input.browser || browserSelectorSchema.safeParse(input.browser).success)
    && (input.action !== 'use' || input.match === undefined || !!input.match.trim())
    && (input.action !== 'use' || !input.referenceId || (input.intent === 'original' && !!input.tabId && !!input.browser?.instanceId && input.browser.generation !== undefined && !input.match))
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
  background: Type.Optional(Type.Boolean({ description: 'Defaults to true. Only a new built-in page can be shown with false. Temporary Chromium has no window and cannot be handed off.' })),
  until: Type.Optional(browserOpenWaitSpec),
}

export const browserOpenUrlToolParameters = Type.Object({
  kind: Type.Literal('url'),
  browser: Type.Optional(Type.Object(browserSelector.properties, { additionalProperties: false, description: 'Default: built-in. Only on explicit request, source:"chromium" alone creates a temporary Linux browser. No instance, until, foreground, personal login or retained drafts. Firefox does not support open.' })),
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
  mode: Type.Optional(Type.Union(['semantic', 'screenshot'].map(mode => Type.Literal(mode)), { description: 'Defaults to semantic. A screenshot captures the current viewport unless selector or fullPage is specified. Sensitive-value protection applies.' })),
  compact: Type.Optional(Type.Boolean({ description: 'Semantic only: request a shorter observation.' })),
  includeDiff: Type.Optional(Type.Boolean({ description: 'Semantic only: request changes since the previous comparable observation, when available.' })),
  fullPage: Type.Optional(Type.Boolean({ description: 'Screenshot only: capture the rendered page within size limits. Do not combine with selector.' })),
  query: Type.Optional(Type.String({ minLength: 1, maxLength: 256, description: 'Match all whitespace-separated tokens in element names, descriptions, roles or safe values (semantic mode only).' })),
  selector: Type.Optional(Type.String({ minLength: 1, maxLength: 512, description: 'Limit semantic elements or clip a screenshot to the first matching CSS region in the main document.' })),
  maxElements: Type.Optional(Type.Integer({
    maximum: BROWSER_MAX_OBSERVATION_ELEMENT_LIMIT,
    minimum: 1,
  })),
}, { additionalProperties: false })

const browserElementRef = Type.String({ pattern: '^e[1-9]\\d*$', description: 'Element ref from this tab’s latest semantic observation.' })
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
  mode: Type.Optional(Type.String({ enum: browserReadModeSchema.options, description: 'Defaults to text. Use form for field structure, not secrets. Console, network, memory, performance and resources are tab-wide. Use dom or css with a simple selector or snapshot target; defaults to body.' })),
  selector: Type.Optional(Type.String({ minLength: 1, maxLength: 512, description: 'CSS region in the main document. For dom/css use simple selectors such as #panel or .form button; no attribute selectors, escapes or :has().' })),
  target: Type.Optional(Type.Object({
    documentRevision: browserRevision,
    frameId: browserFrameId,
    observationId: browserId,
    ref: browserElementRef,
  }, { additionalProperties: false, description: 'Read an element from the latest snapshot, including elements in frames. Use target or selector.' })),
}, { additionalProperties: false })

const browserFormFields = {
  text: Type.Optional(Type.String({ maxLength: BROWSER_ACTION_TEXT_MAX_LENGTH, description: 'fill replaces or clears with ""; type inserts nonempty text. Never pass secrets.' })),
  slowly: Type.Optional(Type.Boolean({ description: 'type only: send individual keystrokes for up to 256 characters.' })),
  checked: Type.Optional(Type.Boolean({ description: 'setChecked: desired state, not a toggle.' })),
  by: Type.Optional(Type.String({ enum: ['value', 'label'], description: 'select: match by exact option value (default) or unique visible label.' })),
  values: Type.Optional(Type.Array(Type.String({ maxLength: 4_096 }), { minItems: 1, maxItems: 32, uniqueItems: true, description: 'select: use the parent select ref. Pass exact labels with by: "label" when only option names are visible.' })),
}
const browserBatchAction = Type.Object({
  kind: Type.String({ enum: ['fill', 'type', 'select', 'setChecked'] }),
  ref: browserElementRef,
  ...browserFormFields,
}, { additionalProperties: false })

const browserActionIdentity = {
  documentRevision: Type.Optional(browserRevision),
  observationId: Type.Optional(browserId),
  pageId: Type.Optional(browserId),
} as const

const browserViewportCoordinate = Type.Number({
  maximum: BROWSER_MAX_VIEWPORT_COORDINATE,
  minimum: 0,
})

function createBrowserActToolParameters(webOnly: boolean) {
  const kinds = BROWSER_ACTION_KINDS.filter(kind => !webOnly || (kind !== 'upload' && kind !== 'download'))
  return Type.Object({
    tabId: Type.Optional(browserTabId),
    ...browserActionIdentity,
    frameId: Type.Optional(Type.String({ ...browserFrameId, description: 'Defaults to the observed element’s frame. Omit for actions without a ref.' })),
    action: Type.Object({
      kind: Type.String({ enum: kinds }),
      ref: Type.Optional(browserElementRef),
      ...browserFormFields,
      actions: Type.Optional(Type.Array(browserBatchAction, {
        minItems: 1,
        maxItems: BROWSER_BATCH_MAX_ACTIONS,
        description: 'batch: independent edits to distinct ordinary fields from one observation. No nesting, sensitive input, navigation or submission. May stop partway.',
      })),
      usernameRef: Type.Optional(Type.String({ ...browserElementRef, description: 'authenticate only: username field paired with the password ref, not an OTP.' })),
      submitRef: Type.Optional(Type.String({ ...browserElementRef, description: 'authenticate only: explicit submit control, only if required and authorized. Omit for auto-submit.' })),
      button: Type.Optional(Type.String({ enum: [...BROWSER_MOUSE_BUTTONS], description: 'click or clickAt only. Defaults to left.' })),
      modifiers: Type.Optional(Type.Array(Type.String({ enum: [...BROWSER_MODIFIERS] }), { minItems: 1, maxItems: BROWSER_MODIFIERS.length, uniqueItems: true, description: 'click, clickAt or press only.' })),
      holdMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 2_000, description: 'click or clickAt only: hold the mouse button for this long.' })),
      clickCount: Type.Optional(Type.Integer({ minimum: 1, maximum: 2, description: 'clickAt only. Use 2 for a double click.' })),
      x: Type.Optional(Type.Number({ ...browserViewportCoordinate, description: 'clickAt: viewport X in CSS pixels.' })),
      y: Type.Optional(Type.Number({ ...browserViewportCoordinate, description: 'clickAt: viewport Y in CSS pixels.' })),
      toRef: Type.Optional(Type.String({ ...browserElementRef, description: 'drag: destination distinct from the source ref.' })),
      url: Type.Optional(Type.String({ ...browserUrl, description: 'navigate: verified HTTP(S) URL.' })),
      key: Type.Optional(Type.String({ enum: [...BROWSER_PRESS_KEYS], description: 'press: a, z and y require ref and Control or Meta. No clipboard shortcuts.' })),
      direction: Type.Optional(Type.String({ enum: ['up', 'down', 'left', 'right'], description: 'scroll: direction.' })),
      amount: Type.Optional(Type.Union([Type.String({ enum: ['page', 'half-page'] }), Type.Integer({ minimum: 1, maximum: 4_096 })], { description: 'scroll: page fraction or positive pixel count.' })),
      ...webOnly
        ? {}
        : {
            paths: Type.Optional(Type.Array(browserEntryPath, { minItems: 1, maxItems: BROWSER_UPLOAD_MAX_FILES, uniqueItems: true, description: 'upload: absolute paths of authorized local files for the observed file input ref.' })),
          },
      dialogId: Type.Optional(Type.String({ ...browserId, description: 'dialog: current observation.dialog.dialogId for an alert or confirm on this tab. Inspect the message first.' })),
      accept: Type.Optional(Type.Boolean({ description: 'dialog: true to accept, false to dismiss.' })),
      condition: Type.Optional(Type.String({ enum: [...BROWSER_WAIT_CONDITIONS], description: 'wait requires condition and timeoutMs. Add ref for ref-visible/ref-hidden or text for text-visible.' })),
      timeoutMs: Type.Optional(browserWaitTimeoutMs),
      pattern: Type.Optional(Type.String({ ...browserWaitText, description: 'wait: required for url-matches or network-response. Match a known, non-secret substring. Only new responses count; check read.network for past activity.' })),
      quietMs: Type.Optional(Type.Integer({ maximum: BROWSER_WAIT_MAX_QUIET_MS, minimum: 50, description: 'wait with dom-stable only.' })),
    }, { additionalProperties: false, description: 'Supply only fields for the chosen kind. Element actions require ref except clickAt (x,y); press and scroll optionally target a ref. fillPassword takes only ref; authenticate takes a password or single OTP field ref, never values.' }),
  }, { additionalProperties: false })
}

export const browserActToolParameters = createBrowserActToolParameters(false)
export const browserActWebToolParameters = createBrowserActToolParameters(true)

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
  return (!input.browser || browserSelectorSchema.safeParse(input.browser).success) && explicitHttpScheme.test(input.url) && URL.canParse(input.url)
}

export function supportsBrowserOpen(input: BrowserOpenToolInput, hostPlatform: NodeJS.Platform = process.platform) {
  if (input.kind !== 'url' || !input.browser || input.browser.source === 'builtin')
    return true
  return input.browser.source === 'chromium' && isLinux(hostPlatform)
    && !input.browser.instanceId && !input.until && input.background !== false
}

export function isBrowserSnapshotToolInput(input: unknown): input is BrowserSnapshotToolInput {
  if (!Check(browserSnapshotToolParameters, input))
    return false
  const { tabId: _tabId, ...options } = input
  return browserSnapshotOptionsSchema.safeParse(options).success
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
  if (action.kind === 'upload')
    return action.paths.every(path => isAbsolute(path) && path.trim() === path && !/[\r\n\0]/.test(path))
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
  hostPlatform?: NodeJS.Platform,
): BuddyToolClassificationResult | null {
  if (event.toolName === BROWSER_TASK_TABS_TOOL_NAME) {
    if (!isBrowserTabsToolInput(event.input))
      return createToolClassificationFailure('VALIDATION_FAILED')
    if (event.input.action === 'claim' || event.input.action === 'use')
      return createToolClassificationFailure('BROWSER_TARGET_STALE')
    return event.input.action === 'close' || event.input.action === 'release' ? { access: 'interaction' } : { access: 'read' }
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
  if (!supportsBrowserOpen(event.input, hostPlatform))
    return createToolClassificationFailure('BROWSER_CAPABILITY_UNAVAILABLE')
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
  const { action } = input
  return {
    access: action.kind === 'download' ? 'write' : 'interaction',
    ...action.kind === 'download' && { paths: [] },
    ...action.kind === 'upload' && { readPaths: action.paths },
    approval: {
      browser: review,
      ...action.kind === 'upload' || action.kind === 'download' ? { reuse: { operation: [review.sessionId, review.origin, review.actionDigest] } } : {},
      kind: 'browser',
      summary: 'Interact with a browser page',
    },
    validateBeforeExecution: () => actionClassifier.validateActionApproval!(input, review),
  }
}
