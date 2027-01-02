import type { WebErrorCode, WebRequestBudget } from '../../../shared/network/webProtocol'
import type { WebAttempt, WebFailure, WebOperationObserver } from './WebCapabilityEvents'
import type { WebDocument } from './webContent'
import type { WebContentCache, WebContentPages } from './WebContentCache'
import type { WebAcquisition, WebEvidence } from './WebEvidence'
import type { WebHostClient } from './WebHostClient'
import type { WebSettingsService } from './WebSettingsService'
import { Buffer } from 'node:buffer'
import { z } from 'zod'
import { publicWebUrl } from '../../../platform/network/publicWebTransport'
import { WebError, webError } from '../../../shared/network/webProtocol'
import { throwIfNetworkAuthorizationFailed } from '../network/networkAuthorizationContext'
import { GitHubApiRateLimit, githubWebFetch } from './githubWebFetch'
import { LOCAL_ADMISSION_ERRORS } from './WebCapabilityEvents'
import { extractHtml, extractWebResource } from './webContent'
import { webTextPage, webTextWindow } from './WebContentCache'
import { WebRequestContext, webRequestContext } from './webRequestContext'
import { tavilyRequest } from './webSearchBackends'

type Budget = Omit<WebRequestBudget, 'executionMs'>
type EvidenceWriter = ReturnType<WebEvidence['writer']>
type PageReference = { nextCursor?: string | null, resultId?: string, nextOffset?: number } & Partial<NonNullable<ReturnType<EvidenceWriter['document']>>>
type Page = Omit<WebDocument, 'anchorOffsets'> & PageReference & {
  offset: number
  outputTruncated: boolean
  contentPath: string | null
  fragmentPages?: ReadonlyMap<string, ReturnType<typeof webTextWindow>>
}
type FetchSuccess = Page & { ok: true, provider: string, mode: WebAcquisition, attempts: WebAttempt[] }
export type FetchResult = ((WebFailure & { mode?: WebAcquisition }) | FetchSuccess) & { availableProviders: string[] }

export interface FetchInput {
  url: string
  conversationId: string
  provider?: string
  signal?: AbortSignal
  sourceRef?: string
  fragments?: readonly string[]
  pages?: WebContentPages
  evidence?: EvidenceWriter
  pageBytes?: number
}

interface DocumentOptions {
  host: Pick<WebHostClient, 'get' | 'providerFetch' | 'render' | 'authorize'>
  settings: Pick<WebSettingsService, 'get' | 'getTavilyKey'>
}

const STOP_FALLBACK = new Set<WebErrorCode>([
  'WEB_ACCESS_DENIED',
  'WEB_CHALLENGE',
  'WEB_PAGE_SHELL',
  'WEB_PAGE_NOT_FOUND',
  'WEB_URL_BLOCKED',
  'WEB_RATE_LIMITED',
  'WEB_UNSUPPORTED_CONTENT',
  'WEB_RESPONSE_TOO_LARGE',
  'WEB_CACHE_FAILED',
])
const extractionSchema = z.object({
  results: z.array(z.object({ url: z.string(), raw_content: z.string() })),
  usage: z.object({ credits: z.number().nonnegative() }).optional(),
})

export class WebDocumentOperation {
  readonly #input: FetchInput
  readonly #cache: WebContentCache
  readonly #options: DocumentOptions
  readonly #savePage?: ReturnType<WebContentPages['writer']>
  #providers: ('local' | 'tavily')[] = []
  #mode?: WebAcquisition

  constructor(options: DocumentOptions, cache: WebContentCache, input: FetchInput) {
    this.#options = options
    this.#cache = cache
    this.#input = input
    this.#savePage = input.pages?.writer()
  }

  result(response: FetchSuccess | WebFailure): FetchResult {
    const availableProviders = this.#providers.filter(provider => provider === 'local' || this.#options.settings.get().fetch.remote)
    return { ...response, ...(!response.ok && this.#mode && { mode: this.#mode }), availableProviders }
  }

  async execute(signal: AbortSignal, attempts: WebAttempt[], publish: WebOperationObserver, budget: Budget): Promise<FetchSuccess> {
    const { host, settings } = this.#options
    const url = publicWebUrl(this.#input.url).href
    const requested = this.#input.provider
    this.#providers.push('local')
    if (settings.get().fetch.remote && await settings.getTavilyKey().catch(() => null))
      this.#providers.push('tavily')
    const selected = !requested || requested === 'auto' ? this.#providers : this.#providers.filter(provider => provider === requested)
    if (!selected.length)
      throw new WebError('WEB_PROVIDER_UNAVAILABLE')
    await host.authorize(url, signal)
    for (const provider of selected) {
      signal.throwIfAborted()
      if (provider === 'tavily' && !settings.get().fetch.remote)
        continue
      const started = Date.now()
      const attempt = attempts.length + 1
      this.#mode = provider === 'local' ? 'http' : 'remote'
      publish({ phase: 'attempt-started', provider, attempt })
      try {
        const acquired = provider === 'local'
          ? await this.#local(url, signal, budget, () => publish({ phase: 'render-fallback', provider, mode: 'render', attempt }))
          : await this.#remote(url, signal, budget)
        signal.throwIfAborted()
        const mode = this.#mode
        const document = { ...acquired, title: acquired.title.slice(0, 512) }
        publish({ phase: 'received', provider, mode, count: Buffer.byteLength(document.content) })
        const output = await this.#publish(document, provider, signal, publish)
        signal.throwIfAborted()
        const reference = this.#input.evidence?.document(document, output.resultId, { acquisition: mode, sourceRef: this.#input.sourceRef })
        const continuation = reference && output.outputTruncated ? { nextOffset: output.content.length } : {}
        const durationMs = Date.now() - started
        attempts.push({ provider, code: null, durationMs })
        publish({ phase: 'attempt-finished', provider, mode, attempt, durationMs })
        return { ...output, ...reference, ...continuation, ok: true, provider, mode, attempts }
      }
      catch (error) {
        throwIfNetworkAuthorizationFailed(error)
        const failure = webError(error, signal)
        if (LOCAL_ADMISSION_ERRORS.has(failure.code))
          throw failure
        const durationMs = Date.now() - started
        attempts.push({
          provider,
          code: failure.code,
          durationMs,
          ...(failure.status && { status: failure.status }),
          ...(failure instanceof GitHubApiRateLimit && { rateLimitScope: 'github-api' }),
        })
        publish({ phase: 'attempt-finished', provider, mode: this.#mode, attempt, errorCode: failure.code, durationMs })
        if (STOP_FALLBACK.has(failure.code))
          throw failure
      }
    }
    signal.throwIfAborted()
    throw new WebError(attempts.at(-1)?.code ?? 'WEB_PROVIDER_UNAVAILABLE')
  }

  async #local(url: string, signal: AbortSignal, budget: Budget, onRender: () => void) {
    const { host, settings } = this.#options
    const context = new WebRequestContext({ ...budget, executionMs: 45_000 })
    const get: WebHostClient['get'] = (...args) => webRequestContext.run(context, () => host.get(...args))
    try {
      return await githubWebFetch(get, new URL(url), signal) ?? await extractWebResource(await get(url, signal), signal, this.#input.fragments)
    }
    catch (error) {
      throwIfNetworkAuthorizationFailed(error)
      const failure = webError(error, signal)
      if (failure.code === 'WEB_HTTP_ERROR' && (failure.status === 404 || failure.status === 410))
        throw new WebError('WEB_PAGE_NOT_FOUND', failure.status)
      if (failure.code !== 'WEB_RENDER_REQUIRED' || !settings.get().fetch.render)
        throw failure
    }
    this.#mode = 'render'
    onRender()
    const renderContext = new WebRequestContext({ ...budget, executionMs: 20_000 }, () => {
      if (!settings.get().fetch.render)
        throw new WebError('WEB_PROVIDER_UNAVAILABLE')
    })
    try {
      const rendered = await webRequestContext.run(renderContext, () => host.render(url, signal))
      if (!rendered.ok)
        throw new WebError(rendered.code)
      return extractHtml(rendered.html, rendered.url, this.#input.fragments)
    }
    catch (error) {
      if (error instanceof WebError && error.code === 'WEB_RENDER_REQUIRED')
        throw new WebError('WEB_PAGE_SHELL')
      throw error
    }
  }

  async #remote(url: string, signal: AbortSignal, budget: Budget): Promise<WebDocument> {
    const { host, settings } = this.#options
    const key = await settings.getTavilyKey()
    const check = () => {
      signal.throwIfAborted()
      if (!settings.get().fetch.remote || !key)
        throw new WebError('WEB_PROVIDER_UNAVAILABLE')
    }
    check()
    const context = new WebRequestContext({ ...budget, executionMs: 20_000 }, check)
    const response = await webRequestContext.run(context, () => tavilyRequest((...args) => host.providerFetch(...args), 'extract', key!, {
      urls: [url],
      extract_depth: 'basic',
      format: 'markdown',
      include_usage: true,
    }, signal))
    const result = extractionSchema.safeParse(response)
    if (!result.success)
      throw new WebError('WEB_INVALID_RESPONSE')
    const extracted = result.data.results[0]
    if (!extracted?.raw_content.trim())
      throw new WebError('WEB_EMPTY_CONTENT')
    const finalUrl = publicWebUrl(extracted.url).href
    await host.authorize(finalUrl, signal)
    return {
      url: finalUrl,
      title: finalUrl,
      content: extracted.raw_content,
      contentType: 'text/markdown',
      acquisitionIncomplete: true,
      warnings: ['Remote extraction does not guarantee complete page coverage.'],
      handler: 'text',
      ...(result.data.usage && { usage: { credits: result.data.usage.credits, cost: null } }),
    }
  }

  async #publish(document: WebDocument, provider: string, signal: AbortSignal, publish: WebOperationObserver): Promise<Page> {
    const bytes = Buffer.from(document.content)
    if (bytes.byteLength > 4 * 1024 * 1024)
      throw new WebError('WEB_RESPONSE_TOO_LARGE')
    const { anchorOffsets, ...page } = document
    const { pageBytes, url, fragments } = this.#input
    const { content, end } = webTextPage(bytes, 0, pageBytes)
    const outputTruncated = end < bytes.length
    const reference = outputTruncated && this.#savePage ? this.#savePage(url, document.content, end, provider, document.acquisitionIncomplete, fragments) : undefined
    const contentPath = outputTruncated && !this.#savePage ? await this.#writeCache(document, signal, publish) : null
    const fragmentPages = new Map<string, ReturnType<typeof webTextWindow>>()
    for (const [hash, offset] of anchorOffsets ?? []) {
      const start = Buffer.byteLength(document.content.slice(0, offset))
      fragmentPages.set(hash, webTextWindow(bytes, start, offset, pageBytes, reference?.nextCursor))
    }
    return { ...page, content, offset: 0, outputTruncated, contentPath, ...reference, ...(fragmentPages.size && { fragmentPages }) }
  }

  async #writeCache(document: WebDocument, signal: AbortSignal, publish: WebOperationObserver) {
    const receipt = await this.#cache.write(this.#input.conversationId, `Source: ${document.url}\nUntrusted external content.\n\n${document.content}`, signal).catch(() => {
      throw new WebError('WEB_CACHE_FAILED')
    })
    publish({ phase: 'cache-published', count: receipt.bytes, cancelled: signal.aborted })
    if (receipt.cleanup === 'failed')
      publish({ phase: 'cache-cleanup-failed', errorCode: 'WEB_CACHE_FAILED', count: receipt.removed })
    return receipt.path
  }
}
