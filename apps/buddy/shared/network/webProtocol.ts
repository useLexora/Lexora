import { z } from 'zod'
import { idSchema } from '../runtime/apiValidation'

export const WEB_SEARCH_PROVIDERS = ['native', 'tavily', 'google', 'bing', 'duckduckgo', 'brave'] as const
export const webSearchWeakReasonSchema = z.enum(['navigation', 'off_topic', 'repeated'])
export type WebSearchWeakReason = z.infer<typeof webSearchWeakReasonSchema>
export const webSearchSourceSchema = z.object({
  provider: z.enum(WEB_SEARCH_PROVIDERS),
  enabled: z.boolean(),
}).strict()
export type WebSearchSource = z.infer<typeof webSearchSourceSchema>
export type WebSearchProvider = WebSearchSource['provider']

const webSearchModelSchema = z.object({
  providerId: idSchema,
  modelId: idSchema,
}).strict()
export type WebSearchModelSelection = z.infer<typeof webSearchModelSchema>

export const webSettingsSchema = z.object({
  searchModel: webSearchModelSchema.optional(),
  search: z.array(webSearchSourceSchema).length(WEB_SEARCH_PROVIDERS.length).refine(sources => new Set(sources.map(source => source.provider)).size === WEB_SEARCH_PROVIDERS.length),
  fetch: z.object({
    render: z.boolean(),
    remote: z.boolean(),
  }).strict(),
}).strict()

export const DEFAULT_WEB_SETTINGS: WebSettings = {
  search: WEB_SEARCH_PROVIDERS.map(provider => ({ provider, enabled: provider !== 'tavily' })),
  fetch: { render: true, remote: false },
}

export const webSettingsSnapshotSchema = z.object({
  settings: webSettingsSchema,
  tavilyKeyConfigured: z.boolean(),
}).strict()

export const webCredentialInputSchema = z.object({
  key: z.string().trim().min(1).max(4096).nullable(),
}).strict()

export const WEB_ERROR_CODES = [
  'WEB_PROVIDER_UNAVAILABLE',
  'WEB_NETWORK_ERROR',
  'WEB_HTTP_ERROR',
  'WEB_RATE_LIMITED',
  'WEB_ACCESS_DENIED',
  'WEB_CHALLENGE',
  'WEB_URL_BLOCKED',
  'WEB_DOMAIN_MISMATCH',
  'WEB_REFERENCE_EXPIRED',
  'WEB_SECTION_INVALID',
  'WEB_OFFSET_INVALID',
  'WEB_PAGE_NOT_FOUND',
  'WEB_PAGE_SHELL',
  'WEB_UNSUPPORTED_CONTENT',
  'WEB_EMPTY_CONTENT',
  'WEB_RENDER_REQUIRED',
  'WEB_RESPONSE_TOO_LARGE',
  'WEB_CACHE_FAILED',
  'WEB_INVALID_RESPONSE',
  'WEB_NATIVE_SEARCH_NOT_USED',
  'WEB_TIMEOUT',
  'WEB_CANCELLED',
  'WEB_BUSY',
  'WEB_QUEUE_TIMEOUT',
] as const

export const webErrorCodeSchema = z.enum(WEB_ERROR_CODES)
export type WebErrorCode = z.infer<typeof webErrorCodeSchema>
export type WebSettings = z.infer<typeof webSettingsSchema>
export type WebSettingsSnapshot = z.infer<typeof webSettingsSnapshotSchema>

export const webRequestBudgetSchema = z.object({
  operationId: z.uuid(),
  deadline: z.number().int().positive(),
  executionMs: z.number().int().min(1).max(50_000),
}).strict()
export type WebRequestBudget = z.infer<typeof webRequestBudgetSchema>

export const webPreflightResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), executionMs: z.number().int().min(1).max(50_000) }).strict(),
  z.object({ ok: z.literal(false), code: webErrorCodeSchema }).strict(),
])

export const webResourceFactSchema = z.object({
  requestId: z.uuid(),
  operationId: z.uuid(),
  kind: z.enum(['network', 'render']),
  phase: z.enum(['queued', 'running', 'cleaning', 'released', 'rejected', 'cleanup-failed']),
  active: z.number().int().nonnegative(),
  queued: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(),
  code: webErrorCodeSchema.optional(),
}).strict()
export type WebResourceFact = z.infer<typeof webResourceFactSchema>

export const webRenderInputSchema = z.object({
  requestId: z.uuid(),
  budget: webRequestBudgetSchema,
  url: z.string().min(1).max(4096),
}).strict()
export const webRenderCancelSchema = webRenderInputSchema.pick({ requestId: true })
export const webRenderResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    url: z.string().max(4096),
    html: z.string().max(4 * 1024 * 1024),
  }).strict(),
  z.object({ ok: z.literal(false), code: webErrorCodeSchema }).strict(),
])
export type WebRenderResult = z.infer<typeof webRenderResultSchema>

const webRequestBodyLimit = 64 * 1024
export const webNetworkRequestSchema = z.object({
  requestId: z.uuid(),
  budget: webRequestBudgetSchema,
  url: z.string().min(1).max(4096),
  scope: z.enum(['public', 'provider']),
  redirects: z.literal('same-origin').optional(),
  method: z.enum(['GET', 'POST']),
  headers: z.record(z.string().max(256), z.string().max(16 * 1024)),
  body: z.string().refine(value => value.length <= webRequestBodyLimit && new TextEncoder().encode(value).byteLength <= webRequestBodyLimit).optional(),
  bytes: z.custom<Uint8Array>(value => value instanceof Uint8Array && value.byteLength <= webRequestBodyLimit).optional(),
  limit: z.number().int().min(1).max(12 * 1024 * 1024),
}).strict().refine(({ bytes, body, scope, method }) => bytes === undefined || (scope === 'provider' && method === 'POST' && body === undefined))
export type WebNetworkRequest = z.infer<typeof webNetworkRequestSchema>
export const webNetworkHeadSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), status: z.number().int().min(200).max(599), headers: z.record(z.string(), z.string()), url: z.string() }).strict(),
  z.object({ ok: z.literal(false), code: webErrorCodeSchema }).strict(),
])
export const webNetworkChunkSchema = z.object({
  requestId: z.uuid(),
  chunk: z.string().max(128 * 1024).optional(),
  done: z.boolean().optional(),
  code: webErrorCodeSchema.optional(),
}).strict()

export class WebError extends Error {
  readonly code: WebErrorCode
  readonly status?: number

  constructor(code: WebErrorCode, status?: number) {
    super(code)
    this.code = code
    this.status = status
    this.name = 'WebError'
  }
}

export function webError(error: unknown, signal?: AbortSignal): WebError {
  if (signal?.aborted && signal.reason?.name === 'TimeoutError' && error instanceof WebError && error.code === 'WEB_QUEUE_TIMEOUT')
    return error
  if (signal?.aborted)
    return signal.reason instanceof WebError ? signal.reason : new WebError(signal.reason?.name === 'TimeoutError' ? 'WEB_TIMEOUT' : 'WEB_CANCELLED')
  return error instanceof WebError ? error : new WebError('WEB_NETWORK_ERROR')
}
