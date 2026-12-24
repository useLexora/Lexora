import type { Api, Model, Usage } from '@earendil-works/pi-ai'
import type { WebRequestBudget, WebSearchProvider, WebSearchWeakReason, WebSettings } from '../../../shared/network/webProtocol'
import type { PublicWebGet, WebResource } from '../../../shared/network/webTransport'
import type { NativeSearchModels } from './NativeWebSearch'
import type { WebAttempt, WebFailure, WebOperationObserver } from './WebCapabilityEvents'
import type { WebHostClient } from './WebHostClient'
import type { WebSearchResponse } from './webSearchBackends'
import type { WebSearchHistory, WebSearchQuality } from './webSearchQuality'
import type { WebSettingsService } from './WebSettingsService'
import { WebError, webError } from '../../../shared/network/webProtocol'
import { throwIfNetworkAuthorizationFailed } from '../network/networkAuthorizationContext'
import { nativeSearchFamily, nativeWebSearch } from './NativeWebSearch'
import { officialSiteSearch, officialSiteTarget } from './officialSiteSearch'
import { LOCAL_ADMISSION_ERRORS } from './WebCapabilityEvents'
import { WebRequestContext, webRequestContext } from './webRequestContext'
import { publicWebSearch, tavilySearch } from './webSearchBackends'
import { webSearchQuality } from './webSearchQuality'
import { webSearchScope } from './webSearchScope'

export interface WebSearchOptions {
  host: Pick<WebHostClient, 'get' | 'providerFetch'>
  models: NativeSearchModels
  settings: Pick<WebSettingsService, 'get' | 'getTavilyKey'>
  resolveSearchModel?: (selection: NonNullable<WebSettings['searchModel']>) => Promise<Model<Api> | undefined>
}

interface UsageSource { provider: string, model: string }

export interface SearchInput {
  query: string
  history?: WebSearchHistory
  directories?: Map<string, Promise<WebResource>>
  onUsage?: (source: UsageSource, usage: Usage) => void
  domains?: string[]
  preferredDomains?: string[]
  provider?: string
  model?: Model<Api>
  signal?: AbortSignal
}

type SearchSuccess = WebSearchResponse & { ok: true, query: string, provider: string, attempts: WebAttempt[] }
export type SearchResult = (WebFailure | SearchSuccess) & {
  availableProviders: string[]
  quality?: 'strong' | 'weak' | 'empty'
  reason?: WebSearchWeakReason
  modelUsage?: Usage
  usageSource?: UsageSource
}

type RatedSearch = SearchSuccess & WebSearchQuality
interface ProviderRoute { provider: WebSearchProvider, id: string }
type SearchRoute = ProviderRoute | { provider: 'official', id: 'official', target: NonNullable<ReturnType<typeof officialSiteTarget>> }

export class WebSearchOperation {
  readonly #options: WebSearchOptions
  readonly #input: SearchInput
  readonly #routes: ProviderRoute[] = []
  readonly #unavailable = new Set<string>()
  #selection?: WebSettings['searchModel']
  #model?: Model<Api>
  #usage?: { modelUsage: Usage, usageSource: UsageSource }

  constructor(options: WebSearchOptions, input: SearchInput) {
    this.#options = options
    this.#input = input
  }

  #enabled(provider: WebSearchProvider) {
    const settings = this.#options.settings.get()
    if (provider === 'native' && (settings.searchModel?.providerId !== this.#selection?.providerId || settings.searchModel?.modelId !== this.#selection?.modelId))
      return false
    return settings.search.some(source => source.provider === provider && source.enabled)
  }

  #canReadDirectory(attempts: WebAttempt[]) {
    if (attempts.some(item => item.code === 'WEB_CHALLENGE' || item.code === 'WEB_ACCESS_DENIED' || item.code === 'WEB_RATE_LIMITED'))
      return false
    return attempts.some(item => (item.quality === 'weak' || item.code === 'WEB_EMPTY_CONTENT' || item.code === 'WEB_DOMAIN_MISMATCH')
      && this.#routes.some(route => route.id === item.provider && this.#enabled(route.provider)))
  }

  result(response: WebFailure | RatedSearch): SearchResult {
    const availableProviders = this.#routes.filter(route => !this.#unavailable.has(route.id) && this.#enabled(route.provider)).map(route => route.id)
    if (response.ok && !(response.provider === 'official' ? this.#canReadDirectory(response.attempts) : availableProviders.includes(response.provider)))
      return { ok: false, code: 'WEB_PROVIDER_UNAVAILABLE', provider: response.provider, attempts: response.attempts, availableProviders, ...this.#usage }
    const empty = !response.ok && (response.code === 'WEB_EMPTY_CONTENT' || response.code === 'WEB_DOMAIN_MISMATCH')
    return { ...response, availableProviders, ...(empty && { quality: 'empty' as const }), ...this.#usage }
  }

  async #plan(domains: readonly string[]): Promise<SearchRoute[]> {
    const settings = this.#options.settings.get()
    this.#selection = settings.searchModel && { ...settings.searchModel }
    const sources = settings.search.filter(source => source.enabled)
    if (sources.some(source => source.provider === 'native')) {
      this.#model = this.#selection
        ? await this.#options.resolveSearchModel?.(this.#selection)
        : this.#input.model
    }
    const nativeId = this.#model && nativeSearchFamily(this.#model) ? `${this.#model.provider}-native` : null
    const hasKey = sources.some(source => source.provider === 'tavily') && await this.#options.settings.getTavilyKey().catch(() => null)
    for (const { provider } of sources) {
      if ((provider === 'native' && !nativeId) || (provider === 'tavily' && !hasKey))
        continue
      this.#routes.push({ provider, id: provider === 'native' ? nativeId! : provider })
    }
    const requested = this.#input.provider
    if (requested && requested !== 'auto')
      return this.#routes.filter(route => route.id === requested || route.provider === requested)
    const target = this.#routes.length && officialSiteTarget(this.#input.query, domains)
    return target ? [...this.#routes, { provider: 'official', id: 'official', target }] : this.#routes
  }

  async execute(signal: AbortSignal, attempts: WebAttempt[], publish: WebOperationObserver, budget: Omit<WebRequestBudget, 'executionMs'>): Promise<RatedSearch> {
    const { query, domains, history, onUsage } = this.#input
    const scope = webSearchScope(query, domains, this.#input.preferredDomains)
    const routes = await this.#plan(scope.domains)
    const weak: { provider: SearchRoute['provider'], result: RatedSearch }[] = []
    const active = (provider: SearchRoute['provider']) => provider === 'official' ? this.#canReadDirectory(attempts) : this.#enabled(provider)
    for (const route of routes) {
      const { provider, id } = route
      signal.throwIfAborted()
      if ((provider === 'native' || provider === 'tavily') && attempts.some(item => item.quality === 'weak' || item.code === 'WEB_CHALLENGE' || item.code === 'WEB_ACCESS_DENIED'))
        continue
      if (!active(provider))
        continue
      const started = Date.now()
      const attempt = attempts.length + 1
      const check = () => {
        signal.throwIfAborted()
        if (!active(provider))
          throw new WebError('WEB_PROVIDER_UNAVAILABLE')
      }
      const context = new WebRequestContext({ ...budget, executionMs: provider === 'native' ? 50_000 : 15_000 }, check)
      publish({ phase: 'attempt-started', provider, attempt })
      try {
        const response = await webRequestContext.run(context, () => this.#search(route, scope, signal, check))
        signal.throwIfAborted()
        const result = scope.filter(response)
        const enabled = active(provider)
        const rating = webSearchQuality({ provider: id, domains: scope.domains, query, sources: result.sources }, enabled ? history : undefined)
        const durationMs = Date.now() - started
        attempts.push({ provider: id, code: null, durationMs, ...(rating.quality === 'weak' && rating) })
        publish({ phase: 'attempt-finished', provider, attempt, count: result.sources.length, durationMs })
        if (!enabled)
          continue
        const candidate = { ...result, ok: true as const, provider: id, query, attempts, ...rating }
        if (rating.quality === 'strong')
          return candidate
        weak.push({ provider, result: candidate })
      }
      catch (error) {
        throwIfNetworkAuthorizationFailed(error)
        const failure = webError(error, signal)
        if (failure.code === 'WEB_PROVIDER_UNAVAILABLE') {
          this.#unavailable.add(id)
          continue
        }
        if (LOCAL_ADMISSION_ERRORS.has(failure.code))
          throw failure
        const durationMs = Date.now() - started
        attempts.push({ provider: id, code: failure.code, durationMs, ...(failure.status && { status: failure.status }) })
        publish({ phase: 'attempt-finished', provider, attempt, errorCode: failure.code, durationMs })
        if (failure.code === 'WEB_URL_BLOCKED')
          throw failure
        if (failure.code === 'WEB_RATE_LIMITED' || (provider === 'official' && (failure.code === 'WEB_CHALLENGE' || failure.code === 'WEB_ACCESS_DENIED')))
          break
      }
      finally {
        if (provider === 'native' && onUsage && this.#usage) {
          const { usageSource, modelUsage } = this.#usage
          this.#usage = undefined
          onUsage(usageSource, modelUsage)
        }
      }
    }
    signal.throwIfAborted()
    const fallback = weak.find(candidate => active(candidate.provider))
    if (fallback)
      return fallback.result
    throw new WebError(attempts.at(-1)?.code ?? 'WEB_PROVIDER_UNAVAILABLE')
  }

  async #search(route: SearchRoute, scope: ReturnType<typeof webSearchScope>, signal: AbortSignal, check: () => void) {
    const { host, models, settings } = this.#options
    const { provider } = route
    const fetch: WebHostClient['providerFetch'] = (url, init) => {
      check()
      return host.providerFetch(url, init)
    }
    if (provider === 'native') {
      const model = this.#model!
      return nativeWebSearch(fetch, models, model, scope.query, signal, (modelUsage) => {
        this.#usage = { modelUsage, usageSource: { provider: model.provider, model: model.id } }
      })
    }
    if (provider === 'tavily') {
      const key = await settings.getTavilyKey()
      if (!key)
        throw new WebError('WEB_PROVIDER_UNAVAILABLE')
      return tavilySearch(fetch, this.#input.query, key, signal, scope.domains)
    }
    const get: PublicWebGet = (...args) => {
      check()
      return host.get(...args)
    }
    if (provider === 'official')
      return officialSiteSearch(get, route.target, signal, this.#input.directories)
    return publicWebSearch(get, provider, scope.query, signal)
  }
}
