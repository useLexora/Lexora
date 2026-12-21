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
    return api === 'openai-completions' || api === 'openai-responses' || api === 'typesafe-system-one'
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
    const evidence: ProviderRequestDiagnostic = { operation: 'models', api: input.api === 'openai-responses' ? 'openai-responses' : input.api === 'openai-completions' ? 'openai-completions' : 'other', responseObserved: false }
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
      const response = await this.#request(new URL('models', baseUrl), {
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
      const body: unknown = await response.json()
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
    const type = providerModelTypeSchema.safeParse(item.type)
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    const metadata = parseServiceMetadata(item)
    return {
      id: item.id.trim(),
      ...(item.owned_by === 'antigravity' && item.id.trim() === 'gemini-3.8-flash-tiered' ? { catalogAlias: 'gemini-3.8-flash' } : {}),
      ...(type.success || Object.keys(metadata).length ? { metadata: { ...metadata, ...(type.success ? { type: type.data } : {}) } } : {}),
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
  input_modalities: discoveredModelMetadataSchema.shape.input,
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
  return discoveredModelMetadataSchema.parse({
    ...(model.input_modalities ? { input: [...new Set(model.input_modalities)] } : {}),
    ...(model.supported_reasoning_levels
      ? { reasoningOptions: [...new Set(model.supported_reasoning_levels.map(level => level.effort === 'none' ? 'off' : level.effort))] }
      : {}),
    ...(model.tool_call !== undefined ? { toolCall: model.tool_call } : {}),
    ...(model.context_window !== undefined ? { contextWindow: model.context_window } : {}),
    ...(model.max_tokens !== undefined ? { maxTokens: model.max_tokens } : {}),
  })
}
