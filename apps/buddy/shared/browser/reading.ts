import { z } from 'zod'
import { BROWSER_MAX_OBSERVATION_TEXT_BYTES, browserElementRefSchema, browserFrameIdSchema, browserIdSchema, browserRuntimeUrlSchema } from './primitives'
import { browserPageOwnerSchema } from './session'

export const BROWSER_MAX_READ_ITEMS = 100
const inspectionModes = z.enum(['performance', 'resources', 'dom', 'css', 'form'])
const diagnosticModes = z.enum(['console', 'network', 'memory', ...inspectionModes.options])
export const browserReadModeSchema = z.enum(['text', 'links', 'tables', ...diagnosticModes.options])
export type BrowserDiagnosticMode = z.infer<typeof diagnosticModes>
export type BrowserInspectionMode = z.infer<typeof inspectionModes>

export function isBrowserInspectionMode(mode: string | undefined): mode is BrowserInspectionMode {
  return mode !== undefined && Object.hasOwn(inspectionModes.enum, mode)
}

export function isBrowserDiagnosticMode(mode: string | undefined): mode is BrowserDiagnosticMode {
  return mode !== undefined && Object.hasOwn(diagnosticModes.enum, mode)
}

export const browserReadTargetSchema = z.object({
  documentRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  frameId: browserFrameIdSchema,
  observationId: browserIdSchema,
  ref: browserElementRefSchema,
}).strict()

export const browserReadOptionsSchema = z.object({
  cursor: z.string().max(128).regex(/^[\da-f-]{36}:\d{1,6}$/i).optional(),
  filter: z.string().trim().min(1).max(256).optional(),
  maxItems: z.number().int().min(1).max(BROWSER_MAX_READ_ITEMS).optional(),
  mode: browserReadModeSchema.optional(),
  selector: z.string().trim().min(1).max(512).optional(),
  target: browserReadTargetSchema.optional(),
}).strict().superRefine((input, context) => {
  const element = input.mode === 'dom' || input.mode === 'css' || input.mode === 'form'
  if (isBrowserDiagnosticMode(input.mode) && !element && (input.selector || input.target))
    context.addIssue({ code: 'custom', message: 'Tab diagnostics cannot select an element' })
  if (element && input.selector && (/[[\\]|:has\(/i.test(input.selector) || (input.mode === 'form' && input.selector.includes(':'))))
    context.addIssue({ code: 'custom', message: 'Use a simple selector or a snapshot target for element diagnostics' })
  if (input.filter && input.mode !== 'console' && input.mode !== 'network' && input.mode !== 'resources')
    context.addIssue({ code: 'custom', message: 'Filters require console, network or resources mode' })
  if ((input.cursor && (input.mode || input.selector || input.target)) || (input.selector && input.target)) {
    context.addIssue({ code: 'custom', message: 'Continue with only cursor and maxItems; select a region with either selector or target' })
  }
})

export const browserReadParamsSchema = browserReadOptionsSchema.safeExtend({
  owner: browserPageOwnerSchema.optional(),
  pageId: browserIdSchema,
  sessionId: browserIdSchema,
})

const browserDocumentItemSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), text: z.string().max(2_048) }).strict(),
  z.object({ kind: z.literal('link'), text: z.string().max(1_024), url: z.string().max(4_096), urlRedacted: z.boolean().optional() }).strict(),
  z.object({
    caption: z.string().max(512),
    cells: z.array(z.string().max(128)).max(32),
    kind: z.literal('table-row'),
    rowIndex: z.number().int().nonnegative(),
    tableIndex: z.number().int().nonnegative(),
  }).strict(),
])

const timestamp = z.number().int().nonnegative()
const count = z.number().int().nonnegative()
const nonnegative = z.number().nonnegative()
export const BROWSER_INSPECTED_STYLES = [
  'display',
  'visibility',
  'opacity',
  'position',
  'zIndex',
  'pointerEvents',
  'boxSizing',
  'width',
  'height',
  'minWidth',
  'minHeight',
  'maxWidth',
  'maxHeight',
  'margin',
  'padding',
  'borderWidth',
  'borderRadius',
  'overflowX',
  'overflowY',
  'transform',
  'flexDirection',
  'alignItems',
  'justifyContent',
  'gap',
  'color',
  'backgroundColor',
  'fontSize',
  'fontWeight',
  'lineHeight',
  'textAlign',
  'whiteSpace',
] as const
export const BROWSER_VALIDITY_ISSUES = [
  'badInput',
  'customError',
  'patternMismatch',
  'rangeOverflow',
  'rangeUnderflow',
  'stepMismatch',
  'tooLong',
  'tooShort',
  'typeMismatch',
  'valueMissing',
] as const
const formControlSchema = z.object({
  kind: z.literal('form'),
  index: count,
  formIndex: count.optional(),
  tag: z.enum(['input', 'textarea', 'select', 'button']),
  type: z.enum([
    'button',
    'checkbox',
    'color',
    'date',
    'datetime-local',
    'email',
    'file',
    'image',
    'month',
    'number',
    'password',
    'radio',
    'range',
    'reset',
    'search',
    'select-multiple',
    'select-one',
    'submit',
    'tel',
    'text',
    'textarea',
    'time',
    'url',
    'week',
  ]),
  visible: z.boolean(),
  disabled: z.boolean(),
  readOnly: z.boolean(),
  required: z.boolean(),
  noValidate: z.boolean(),
  willValidate: z.boolean(),
  protected: z.boolean(),
  ariaInvalid: z.boolean().optional(),
  valid: z.boolean().optional(),
  issues: z.array(z.enum(BROWSER_VALIDITY_ISSUES)).max(BROWSER_VALIDITY_ISSUES.length).optional(),
}).strict().refine((item) => {
  if ((item.type === 'password' || item.type === 'file') && !item.protected)
    return false
  if (item.protected && item.ariaInvalid !== undefined)
    return false
  if (item.protected || !item.willValidate)
    return item.valid === undefined && item.issues === undefined
  return !!item.issues && item.valid === (item.issues.length === 0)
}, 'Only ordinary controls subject to constraint validation may report validity')

const inspectionItemSchema = z.discriminatedUnion('kind', [
  formControlSchema,
  z.object({
    kind: z.literal('performance'),
    timestamp,
    timeOrigin: nonnegative,
    readyState: z.enum(['loading', 'interactive', 'complete']),
    ttfbMs: nonnegative.optional(),
    responseEndMs: nonnegative.optional(),
    domInteractiveMs: nonnegative.optional(),
    domContentLoadedMs: nonnegative.optional(),
    loadMs: nonnegative.optional(),
    firstPaintMs: nonnegative.optional(),
    firstContentfulPaintMs: nonnegative.optional(),
  }).strict(),
  z.object({
    kind: z.literal('resources'),
    url: z.string().max(1_024),
    initiatorType: z.string().max(32),
    startMs: nonnegative,
    durationMs: nonnegative,
    ttfbMs: nonnegative.optional(),
    transferBytes: count,
    encodedBytes: count,
    decodedBytes: count,
  }).strict(),
  z.object({
    kind: z.literal('dom'),
    tag: z.string().min(1).max(64),
    depth: z.union([z.literal(0), z.literal(1)]),
    childCount: count,
    rect: z.object({ x: z.number(), y: z.number(), width: nonnegative, height: nonnegative }).strict(),
    inViewport: z.boolean(),
    clientWidth: count,
    clientHeight: count,
    scrollWidth: count.optional(),
    scrollHeight: count.optional(),
  }).strict(),
  z.object({
    kind: z.literal('css'),
    tag: z.string().min(1).max(64),
    computed: z.record(z.enum(BROWSER_INSPECTED_STYLES), z.string().max(128)),
  }).strict(),
])
export const browserInspectionSourceSchema = z.object({
  items: z.array(inspectionItemSchema).max(200),
  sourceTruncated: z.boolean(),
}).strict()

export const browserReadItemSchema = z.discriminatedUnion('kind', [
  ...browserDocumentItemSchema.options,
  ...inspectionItemSchema.options,
  z.object({
    kind: z.literal('console'),
    timestamp,
    level: z.enum(['debug', 'info', 'warning', 'error']),
    message: z.string().max(2_048),
    line: z.number().int().nonnegative(),
    source: z.string().max(1_024).optional(),
  }).strict(),
  z.object({
    kind: z.literal('network'),
    timestamp,
    method: z.string().max(32),
    url: z.string().max(1_024),
    resourceType: z.string().max(32),
    state: z.enum(['pending', 'completed', 'redirected', 'failed']),
    status: z.number().int().optional(),
    durationMs: z.number().nonnegative().optional(),
    fromCache: z.boolean().optional(),
    error: z.string().max(128).optional(),
  }).strict(),
  z.object({
    kind: z.literal('memory'),
    timestamp,
    jsHeapUsedBytes: z.number().nonnegative(),
    jsHeapTotalBytes: z.number().nonnegative(),
    documents: z.number().int().nonnegative(),
    nodes: z.number().int().nonnegative(),
    jsEventListeners: z.number().int().nonnegative(),
  }).strict(),
])

export const browserReadSourceSchema = z.object({
  items: z.array(browserDocumentItemSchema).max(2_000),
  sourceTruncated: z.boolean(),
  url: z.string().max(4_096),
}).strict()

export const browserReadContentSchema = z.object({
  cursor: z.string().max(128).optional(),
  documentRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  frameId: browserFrameIdSchema.optional(),
  recordingSince: timestamp.optional(),
  items: z.array(browserReadItemSchema).max(BROWSER_MAX_READ_ITEMS),
  mode: browserReadModeSchema,
  pageId: browserIdSchema,
  sessionId: browserIdSchema,
  sourceTruncated: z.boolean(),
  title: z.string().max(512),
  truncated: z.boolean(),
  url: z.union([z.literal('about:blank'), browserRuntimeUrlSchema]),
}).strict().refine((value) => {
  if (value.recordingSince !== undefined && !['console', 'network', 'resources'].includes(value.mode))
    return false
  if (isBrowserDiagnosticMode(value.mode))
    return !!value.frameId === isBrowserInspectionMode(value.mode) && value.items.every(item => item.kind === value.mode)
  const kind = { text: 'text', links: 'link', tables: 'table-row' }[value.mode]
  return !!value.frameId && value.items.every(item => item.kind === kind)
}, 'Browser read items must match their scope').refine(value => new TextEncoder().encode(JSON.stringify(value)).byteLength <= BROWSER_MAX_OBSERVATION_TEXT_BYTES, 'Browser read exceeds the serialized text limit')

export type BrowserReadOptions = z.infer<typeof browserReadOptionsSchema>
export type BrowserReadParams = z.infer<typeof browserReadParamsSchema>
export type BrowserReadContent = z.infer<typeof browserReadContentSchema>
export type BrowserReadSource = z.infer<typeof browserReadSourceSchema>
export type BrowserReadItem = z.infer<typeof browserReadItemSchema>
