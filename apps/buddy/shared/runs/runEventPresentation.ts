import { z } from 'zod'
import { BROWSER_ACTION_KINDS } from '../browser'
import { BUDDY_ATTACHMENT_COUNT_LIMIT } from '../conversation/attachmentPolicy'
import { imageGenerationFailureSchema, imageRequestRefSchema } from '../images/imageGeneration'
import { imageSourceSchema } from '../images/imagePreferences'
import { isHttpEndpointUrl } from '../network/networkSecurity'
import { WEB_SEARCH_PROVIDERS, webErrorCodeSchema, webSearchWeakReasonSchema } from '../network/webProtocol'
import { shellDialectSchema } from '../shell/shellProgram'

const legacyDirectoryScopeRelationSchema = z.enum([
  'ancestor',
  'descendant',
  'exact',
  'unrelated',
])

const previewSchema = z.object({
  description: z.string().min(1).max(4 * 1024).nullable(),
  output: z.string().max(64 * 1024).nullable(),
  truncated: z.boolean(),
}).strict()

const pathSchema = z.string().min(1).max(4_096)

const imageToolSourceSchema = z.union([
  z.object({ kind: z.literal('file'), name: z.string().min(1).max(256) }).strict(),
  z.object({ kind: z.enum(['attachment', 'artifact']), id: z.string().min(1).max(256) }).strict(),
])
export type ImageToolSource = z.infer<typeof imageToolSourceSchema>

export const imageToolPresentationSchema = z.object({
  artifactIds: z.array(z.string().min(1).max(256)).max(BUDDY_ATTACHMENT_COUNT_LIMIT),
  card: z.literal('image'),
  description: z.string().min(1).max(4 * 1024).nullable(),
  generatedCount: z.number().int().nonnegative().nullable(),
  source: imageSourceSchema.optional(),
  prompt: z.string().min(1).max(32 * 1024).nullable(),
  reference: z.discriminatedUnion('mode', [
    z.object({
      mode: z.literal('sources'),
      sources: z.array(imageToolSourceSchema).min(1).max(4),
    }).strict(),
    z.object({
      resourceIds: z.array(z.string().min(1).max(256)).max(4),
      mode: z.literal('resources'),
    }).strict(),
    z.object({
      mode: z.literal('latest'),
    }).strict(),
  ]).nullable(),
  status: z.enum(['completed', 'failed', 'running', 'unknown', 'partial', 'blocked']),
  failure: imageGenerationFailureSchema.optional(),
  request: imageRequestRefSchema.optional(),
}).strict()

export const WEB_CARD_LIMITS = { items: 4, sources: 12, title: 300, snippet: 240, query: 512, url: 4096, excerpt: 600, sections: 16, attempts: WEB_SEARCH_PROVIDERS.length + 1 } as const

export function webToolProvider(value: unknown) {
  if (typeof value === 'string' && value.endsWith('-native'))
    return 'native'
  return value === 'local' || value === 'official' ? value : WEB_SEARCH_PROVIDERS.find(provider => provider === value) ?? null
}

export function isWebSourceUrl(value: string) {
  if (value.length > WEB_CARD_LIMITS.url || !/^https?:\/\//i.test(value) || /[\s\\]/.test(value) || !isHttpEndpointUrl(value))
    return false
  const url = new URL(value)
  const keys = [...url.searchParams.keys()]
  if (url.hash.includes('=')) {
    const fragment = url.hash.slice(1)
    keys.push(...new URLSearchParams(fragment).keys())
    if (fragment.includes('?'))
      keys.push(...new URLSearchParams(fragment.slice(fragment.indexOf('?') + 1)).keys())
  }
  return !keys.some(key => /(?:api[-_]?key|token|authorization|password|secret|credential|signature|^sig)$/i.test(key))
}

const webSourceUrlSchema = z.string().max(WEB_CARD_LIMITS.url).refine(isWebSourceUrl)
const webSourceSchema = z.object({
  url: webSourceUrlSchema,
  title: z.string().min(1).max(WEB_CARD_LIMITS.title),
  snippet: z.string().min(1).max(WEB_CARD_LIMITS.snippet).optional(),
  cited: z.boolean().optional(),
}).strict()
const webProvider = z.string().min(1).max(256)
export const webToolCodeSchema = webErrorCodeSchema.or(z.literal('WEB_CURSOR_INVALID_OR_EXPIRED'))
const webResultFields = {
  ok: z.boolean(),
  provider: webProvider.nullable(),
  code: webToolCodeSchema.optional(),
  attempted: z.array(z.union([
    webProvider,
    z.object({ provider: webProvider, code: webErrorCodeSchema }).strict(),
    z.object({ provider: webProvider, code: z.null(), quality: z.literal('weak'), reason: webSearchWeakReasonSchema }).strict(),
  ])).max(WEB_CARD_LIMITS.attempts).optional(),
}
const webResultItemSchema = z.discriminatedUnion('operation', [
  z.object({
    ...webResultFields,
    operation: z.literal('search'),
    query: z.string().max(WEB_CARD_LIMITS.query),
    quality: z.enum(['strong', 'weak', 'empty']).optional(),
    reason: webSearchWeakReasonSchema.optional(),
    sources: z.array(webSourceSchema).max(WEB_CARD_LIMITS.sources),
    sourcesTruncated: z.literal(true).optional(),
  }).strict().refine(({ quality, reason, ok, code }) => {
    if (quality === 'weak')
      return ok && reason !== undefined
    if (reason !== undefined)
      return false
    if (quality === 'empty')
      return !ok && (code === 'WEB_EMPTY_CONTENT' || code === 'WEB_DOMAIN_MISMATCH')
    return quality === undefined || ok
  }),
  z.object({
    ...webResultFields,
    operation: z.literal('fetch'),
    url: webSourceUrlSchema.nullable(),
    title: z.string().max(WEB_CARD_LIMITS.title),
    mode: z.enum(['http', 'remote', 'render', 'snapshot']).nullable(),
    outputTruncated: z.boolean(),
    acquisitionIncomplete: z.boolean(),
    excerpt: z.string().min(1).max(WEB_CARD_LIMITS.excerpt).optional(),
    found: z.boolean().optional(),
    anchorFound: z.boolean().optional(),
    sectionCount: z.number().int().positive().max(WEB_CARD_LIMITS.sections).optional(),
  }).strict().refine((item) => {
    if (item.attempted?.some(attempt => typeof attempt !== 'string' && attempt.code === null))
      return false
    return item.ok
      ? item.found !== false || !item.excerpt
      : !item.excerpt && item.found === undefined && item.anchorFound === undefined && item.sectionCount === undefined
  }),
])
export type WebResultItem = z.infer<typeof webResultItemSchema>
export type WebSource = z.infer<typeof webSourceSchema>

export const webToolPresentationSchema = previewSchema.extend({
  card: z.literal('web'),
  operation: z.enum(['search', 'fetch']),
  target: z.string().max(4096),
  provider: z.string().max(256).nullable(),
  result: z.object({
    partial: z.boolean(),
    items: z.array(webResultItemSchema).min(1).max(WEB_CARD_LIMITS.items),
  }).strict().optional(),
}).strict().refine(({ operation, result }) => !result || (
  result.items.every(item => item.operation === operation)
  && result.items.reduce((n, item) => n + (item.operation === 'search' ? item.sources.length : 0), 0) <= WEB_CARD_LIMITS.sources
))
export type WebToolPresentation = z.infer<typeof webToolPresentationSchema>

export function visibleWebFetchLabel(value: string) {
  return /^(?:src|doc):[\w-]+(?:\s|$)/i.test(value.trim()) ? '' : value
}

export function webToolTarget({ operation, result, target }: WebToolPresentation) {
  const items = result?.items ?? []
  if (operation === 'search')
    return target || (items[0]?.operation === 'search' ? items[0].query : '')
  const hosts = new Set(items.flatMap(item => item.operation === 'fetch' && item.url ? [new URL(item.url).hostname] : []))
  return hosts.size ? [...hosts].join(' · ').slice(0, 4096) : visibleWebFetchLabel(target)
}

export const buddyToolPresentationSchema = z.discriminatedUnion('card', [
  previewSchema.extend({
    card: z.literal('session'),
    sessionId: z.string().min(1).max(128).nullable(),
    title: z.string().max(200).nullable(),
    target: z.string().max(4096).nullable(),
  }).strict(),
  webToolPresentationSchema,
  previewSchema.extend({
    argumentNames: z.array(z.string().min(1).max(256)).max(32),
    card: z.literal('generic'),
  }).strict(),
  previewSchema.extend({
    card: z.literal('terminal'),
    shellDialect: shellDialectSchema.optional(),
    command: z.string().max(4 * 1024),
    cwd: pathSchema.nullable(),
    exitCode: z.number().int().nullable(),
    signal: z.string().min(1).max(128).nullable(),
  }).strict(),
  previewSchema.extend({
    card: z.literal('read'),
    language: z.string().min(1).max(128).nullable(),
    lineStart: z.number().int().positive(),
    path: pathSchema,
  }).strict(),
  previewSchema.extend({
    card: z.literal('search'),
    glob: z.string().min(1).max(4 * 1024).nullable(),
    path: pathSchema.nullable(),
    query: z.string().max(4 * 1024),
  }).strict(),
  previewSchema.extend({
    card: z.literal('diff'),
    diff: z.string().max(64 * 1024).nullable(),
    firstChangedLine: z.number().int().positive().nullable(),
    operation: z.enum(['created', 'edited']),
    path: pathSchema,
  }).strict(),
  previewSchema.extend({
    argumentNames: z.array(z.string().min(1).max(256)).max(32),
    card: z.literal('connector'),
    connector: z.string().min(1).max(256),
    tool: z.string().min(1).max(256),
  }).strict(),
  imageToolPresentationSchema,
  z.object({
    card: z.literal('pet'),
    description: z.string().min(1).max(4 * 1024).nullable(),
    macro: z.string().min(1).max(256),
    status: z.string().min(1).max(256),
  }).strict(),
  z.object({
    automationId: z.string().min(1).max(256).nullable(),
    card: z.literal('automation'),
    itemCount: z.number().int().nonnegative().nullable(),
    name: z.string().min(1).max(80).nullable(),
    nextRunAt: z.iso.datetime().nullable(),
    occurrenceId: z.string().min(1).max(256).nullable(),
    operation: z.enum(['list', 'get', 'upsert', 'pause', 'resume', 'delete', 'run_now']),
    status: z.string().min(1).max(256).nullable(),
  }).strict(),
  z.object({
    actionKind: z.enum(BROWSER_ACTION_KINDS).nullable(),
    card: z.literal('browser'),
    description: z.null(),
    documentRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
    elementCount: z.number().int().nonnegative().max(400).nullable(),
    errorCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/).nullable(),
    fieldType: z.enum(['selection', 'text']).nullable(),
    inputLength: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
    observationTruncated: z.boolean().nullable(),
    operation: z.enum(['act', 'open', 'read', 'snapshot', 'tabs']),
    origin: z.string().min(1).max(4_096).refine((value) => {
      if (value === 'file://')
        return true
      try {
        const url = new URL(value)
        return (url.protocol === 'http:' || url.protocol === 'https:')
          && url.origin === value
      }
      catch {
        return false
      }
    }).nullable(),
    output: z.null(),
    pageId: z.uuid().nullable(),
    pageStatus: z.enum(['error', 'idle', 'loading', 'ready']).nullable(),
    pathname: z.enum(['/', '/[redacted]']).nullable(),
    sessionId: z.uuid().nullable(),
    status: z.enum(['completed', 'failed', 'running']),
    truncated: z.literal(false),
  }).strict().superRefine((presentation, context) => {
    if ((presentation.origin === null) !== (presentation.pathname === null)) {
      context.addIssue({
        code: 'custom',
        message: 'Browser origin and pathname must be projected together',
        path: ['pathname'],
      })
    }
    if ((presentation.sessionId === null) !== (presentation.pageId === null)) {
      context.addIssue({
        code: 'custom',
        message: 'Browser session and page identity must be projected together',
        path: ['pageId'],
      })
    }
    if ((presentation.status === 'failed') !== (presentation.errorCode !== null)) {
      context.addIssue({
        code: 'custom',
        message: 'Browser failures must include one stable error code',
        path: ['errorCode'],
      })
    }
    if (
      presentation.operation !== 'snapshot'
      && (
        presentation.documentRevision !== null
        || presentation.elementCount !== null
        || presentation.observationTruncated !== null
      )
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Only browser snapshot events can include observation metadata',
        path: ['operation'],
      })
    }
    if (presentation.operation !== 'act') {
      if (
        presentation.actionKind !== null
        || presentation.fieldType !== null
        || presentation.inputLength !== null
      ) {
        context.addIssue({
          code: 'custom',
          message: 'Only browser act events can include action metadata',
          path: ['operation'],
        })
      }
      return
    }
    const expectedFieldType = presentation.actionKind === 'fill'
      || presentation.actionKind === 'type'
      ? 'text'
      : presentation.actionKind === 'select'
        ? 'selection'
        : null
    if (
      presentation.fieldType !== expectedFieldType
      || (expectedFieldType === null) !== (presentation.inputLength === null)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Browser input metadata must match the action kind',
        path: ['fieldType'],
      })
    }
  }),
  z.object({
    authorizedRoot: pathSchema.nullable(),
    card: z.literal('directory-authorization'),
    coveredDirectoryCount: z.number().int().nonnegative().max(32),
    errorCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/).nullable(),
    grantStatus: z.enum([
      'already_authorized',
      'already_covered',
      'expanded',
      'granted',
    ]).nullable(),
    relation: legacyDirectoryScopeRelationSchema.nullable(),
    requestSatisfied: z.boolean().nullable(),
    requestedRoot: pathSchema.nullable(),
    selectedRoot: pathSchema.nullable(),
    status: z.enum([
      'authorized',
      'awaiting-authorization',
      'cancelled',
      'failed',
      'scope-changed',
    ]),
  }).strict(),
  previewSchema.extend({
    action: z.enum([
      'kill-process',
      'restart-service',
      'start-service',
      'stop-service',
      'terminate-process',
    ]),
    card: z.literal('system'),
    status: z.string().min(1).max(256).nullable(),
    target: z.string().min(1).max(256).nullable(),
    verified: z.boolean().nullable(),
  }).strict(),
])

export const buddyToolPresentationDeltaSchema = z.object({
  card: z.literal('terminal'),
  outputDelta: z.string().max(64 * 1024),
  outputStart: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  truncated: z.boolean(),
}).strict()

export type BuddyToolPresentation = z.infer<typeof buddyToolPresentationSchema>
export type BuddyToolPresentationDelta = z.infer<typeof buddyToolPresentationDeltaSchema>
