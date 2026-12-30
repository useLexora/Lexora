import type { Credential } from '@earendil-works/pi-ai'
import type { ApplicationDiagnosticReporter } from '../../../shared/diagnostics/applicationDiagnostic'
import type { ProviderRequestDiagnostic } from '../../../shared/diagnostics/providerRequestDiagnostic'
import type { DiscoveredModelMetadata } from '../../../shared/providers/providerDiscovery'
import type { ProviderRequestHeaders } from './ProviderRequestHeaders'
import { z } from 'zod'
import { safeDiagnosticReporter } from '../../../shared/diagnostics/applicationDiagnostic'
import { diagnosticResponseType, diagnosticTransportCode } from '../../../shared/diagnostics/providerRequestDiagnostic'
import { discoveredModelMetadataSchema } from '../../../shared/providers/providerDiscovery'
import { providerModelTypeSchema } from '../../../shared/providers/providerModelType'
import { diagnosticContext } from '../diagnostics/diagnosticContext'
import {
  ProviderAuthenticationRequiredError,
  ProviderModelSyncError,
  ProviderModelSyncUnsupportedError,
} from './ProviderFailure'

export interface ProviderModelDefinition {
  readonly id: string
  readonly catalogAlias?: string
  readonly name?: string
  readonly metadata?: DiscoveredModelMetadata
}

export interface ProviderModelDiscoveryResult {
  readonly models: readonly ProviderModelDefinition[]
  readonly complete: boolean
}

export interface ProviderModelDiscoveryInput {
  readonly signal?: AbortSignal
  readonly authentication?: 'api_key' | 'none'
  readonly credentialRef?: string | null
  readonly api: string
  readonly baseUrl: string
  readonly providerId: string
}

export interface ProviderModelDiscovery {
  discover: (
    input: ProviderModelDiscoveryInput,
  ) => Promise<ProviderModelDiscoveryResult>
  supports: (api: string) => boolean
}

export interface OpenAiCompatibleModelDiscoveryOptions {
  readonly credentials: {
    read: (providerId: string) => Promise<Credential | undefined>
  }
  readonly request?: typeof fetch
  readonly requestHeaders?: ProviderRequestHeaders
  readonly record?: ApplicationDiagnosticReporter
}

export class OpenAiCompatibleModelDiscovery implements ProviderModelDiscovery {
  readonly #credentials: OpenAiCompatibleModelDiscoveryOptions['credentials']
  readonly #request: typeof fetch
  readonly #requestHeaders?: ProviderRequestHeaders
  readonly #record: ApplicationDiagnosticReporter

  constructor(options: OpenAiCompatibleModelDiscoveryOptions) {
    this.#credentials = options.credentials
    this.#request = options.request ?? fetch
    this.#requestHeaders = options.requestHeaders
    this.#record = safeDiagnosticReporter(options.record)
  }

  supports(api: string): boolean {
    return api === 'openai-completions' || api === 'openai-responses'
  }

  async discover(
    input: ProviderModelDiscoveryInput,
  ): Promise<ProviderModelDiscoveryResult> {
    if (!this.supports(input.api))
      throw new ProviderModelSyncUnsupportedError()
    const credential = input.authentication === 'none' || input.credentialRef === null ? undefined : await this.#credentials.read(input.credentialRef ?? input.providerId)
    const apiKey = credential?.type === 'api_key' ? credential.key : undefined
    if (input.authentication !== 'none' && !apiKey)
      throw new ProviderAuthenticationRequiredError()

    const context = { ...diagnosticContext.getStore(), providerId: input.providerId, requestId: crypto.randomUUID(), component: 'runtime.providers' }
    const startedAt = performance.now()
    const evidence: ProviderRequestDiagnostic = { operation: 'models', api: input.api === 'openai-responses' ? 'openai-responses' : 'openai-completions', responseObserved: false }
    let failureStage: ProviderRequestDiagnostic['failureStage'] = 'request'
    this.#record({ ...context, event: 'provider.request.started', level: 'info' })
    try {
      const defaults: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {}
      const resolved = this.#requestHeaders?.resolve(input.providerId, defaults, apiKey) ?? defaults
      const headers = new Headers()
      for (const [name, value] of Object.entries(resolved)) {
        if (value !== null)
          headers.set(name, value)
      }
      const baseUrl = input.baseUrl.endsWith('/') ? input.baseUrl : `${input.baseUrl}/`
      const modelsUrl = new URL('models', baseUrl)
      if (isOpenRouterBaseUrl(modelsUrl))
        modelsUrl.searchParams.set('output_modalities', 'all')
      const response = await this.#request(modelsUrl, {
        headers,
        redirect: 'error',
        signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(input.signal ? [input.signal] : [])]),
      })
      evidence.responseObserved = true
      evidence.responseMs = Math.round(performance.now() - startedAt)
      evidence.status = response.status
      evidence.responseType = diagnosticResponseType(response.headers.get('content-type'))
      failureStage = 'http'
      if (!response.ok)
        throw new ProviderModelSyncError()
      failureStage = 'decode'
      let body: unknown = await response.json()
      if (isOpenRouterBaseUrl(modelsUrl))
        body = await readOpenRouterPages(body, modelsUrl, headers, this.#request, input.signal)
      failureStage = 'schema'
      const models = isRecord(body) && Array.isArray(body.models) ? parseCliProxyApiModels(body) : parseModelDefinitions(body)
      if (new Set(models.map(model => model.id)).size !== models.length)
        throw new ProviderModelSyncError()
      this.#record({ ...context, event: 'provider.request.completed', level: 'info', durationMs: Math.round(performance.now() - startedAt), count: models.length, providerRequest: evidence })
      return { models, complete: modelListIsComplete(body, response, models.length) }
    }
    catch (error) {
      evidence.failureStage = failureStage
      if (failureStage === 'request')
        evidence.transportCode = diagnosticTransportCode(error)
      this.#record({ ...context, event: 'provider.request.failed', level: 'error', errorCode: 'MODEL_SYNC_FAILED', durationMs: Math.round(performance.now() - startedAt), providerRequest: evidence })
      if (error instanceof ProviderModelSyncError)
        throw error
      throw new ProviderModelSyncError()
    }
  }
}

function modelListIsComplete(value: unknown, response: Response, modelCount: number): boolean {
  if (response.status !== 200 || response.headers.has('content-range') || response.headers.has('link') || !isRecord(value))
    return false
  if (value.pagination != null)
    return false
  for (const key of ['has_more', 'hasMore', 'partial', 'truncated']) {
    if (key in value && value[key] !== false)
      return false
  }
  for (const key of ['next', 'next_page', 'next_cursor', 'next_page_token', 'nextPageToken']) {
    if (value[key] != null && value[key] !== '')
      return false
  }
  if (value.links != null) {
    if (!isRecord(value.links))
      return false
    if (value.links.next != null || value.links.prev != null)
      return false
  }
  for (const key of ['total', 'total_count']) {
    if (key in value && value[key] !== modelCount)
      return false
  }
  if (value.offset != null && value.offset !== 0)
    return false
  if (value.page != null && value.page !== 1)
    return false
  return true
}

function parseModelDefinitions(value: unknown): readonly ProviderModelDefinition[] {
  if (!isRecord(value) || !Array.isArray(value.data))
    throw new ProviderModelSyncError()
  return value.data.map((item) => {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim())
      throw new ProviderModelSyncError()
    const declaredType = providerModelTypeSchema.safeParse(item.type)
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    const metadata = parseServiceMetadata(item)
    const id = item.id.trim()
    const type = declaredType.success ? declaredType.data : inferDiscoveredModelType(metadata)
    return {
      id,
      ...(item.owned_by === 'antigravity' && id === 'gemini-3.8-flash-tiered' ? { catalogAlias: 'gemini-3.8-flash' } : {}),
      ...(type || Object.keys(metadata).length ? { metadata: { ...metadata, ...(type ? { type } : {}) } } : {}),
      ...(name ? { name } : {}),
    }
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

const serviceModelMetadataSchema = z.object({
  context_window: z.number().int().positive().optional(),
  max_tokens: z.number().int().positive().optional(),
  input_modalities: z.array(z.string()).optional(),
  output_modalities: z.array(z.string()).optional(),
  architecture: z.object({
    input_modalities: z.array(z.string()).optional(),
    output_modalities: z.array(z.string()).optional(),
  }).optional(),
  tool_call: discoveredModelMetadataSchema.shape.toolCall,
  supported_reasoning_levels: z.array(z.object({
    effort: z.string().min(1).max(32).regex(/^[a-z0-9_-]+$/u),
  })).optional(),
})

const cliProxyApiModelSchema = serviceModelMetadataSchema.extend({
  slug: z.string().trim().min(1).max(200),
  display_name: z.string().trim().min(1).max(200).optional(),
})

function parseCliProxyApiModels(value: unknown): readonly ProviderModelDefinition[] {
  const body = z.object({ models: z.array(cliProxyApiModelSchema) }).parse(value)
  return body.models.map(model => ({
    id: model.slug,
    ...(model.display_name ? { name: model.display_name } : {}),
    metadata: {
      ...(model.display_name ? { name: model.display_name } : {}),
      ...parseServiceMetadata(model),
    },
  }))
}

function parseServiceMetadata(value: Record<string, unknown>): DiscoveredModelMetadata {
  const model = serviceModelMetadataSchema.parse(value)
  const input = normalizeModalities(model.input_modalities ?? model.architecture?.input_modalities)
  const output = normalizeModalities(model.output_modalities ?? model.architecture?.output_modalities)
  return discoveredModelMetadataSchema.parse({
    ...(input.length ? { input } : {}),
    ...(output.length ? { output } : {}),
    ...(model.supported_reasoning_levels
      ? { reasoningOptions: [...new Set(model.supported_reasoning_levels.map(level => level.effort === 'none' ? 'off' : level.effort))] }
      : {}),
    ...(model.tool_call !== undefined ? { toolCall: model.tool_call } : {}),
    ...(model.context_window !== undefined ? { contextWindow: model.context_window } : {}),
    ...(model.max_tokens !== undefined ? { maxTokens: model.max_tokens } : {}),
  })
}

function normalizeModalities(values: readonly string[] | undefined): string[] {
  return [...new Set((values ?? []).map(value => value === 'file' ? 'pdf' : value === 'embeddings' ? 'embedding' : value).filter(value => ['text', 'image', 'pdf', 'audio', 'video', 'embedding', 'rerank'].includes(value)))]
}

function inferDiscoveredModelType(metadata: DiscoveredModelMetadata) {
  if (metadata.output?.includes('image'))
    return 'image-generation' as const
  return undefined
}

function isOpenRouterBaseUrl(url: URL): boolean {
  return url.hostname === 'openrouter.ai' || url.hostname.endsWith('.openrouter.ai')
}

async function readOpenRouterPages(
  firstBody: unknown,
  firstUrl: URL,
  headers: Headers,
  request: typeof fetch,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!isRecord(firstBody) || !Array.isArray(firstBody.data))
    return firstBody
  const data = [...firstBody.data]
  let token = typeof firstBody.next_page_token === 'string' ? firstBody.next_page_token : undefined
  for (let page = 0; token && page < 50; page++) {
    const url = new URL(firstUrl)
    url.searchParams.set('page_token', token)
    const response = await request(url, {
      headers,
      redirect: 'error',
      signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]),
    })
    if (!response.ok)
      break
    const body: unknown = await response.json()
    if (!isRecord(body) || !Array.isArray(body.data))
      break
    const before = data.length
    data.push(...body.data)
    token = typeof body.next_page_token === 'string' ? body.next_page_token : undefined
    if (data.length === before)
      break
  }
  return { ...firstBody, data, ...(token ? { next_page_token: token } : { next_page_token: null }) }
}
