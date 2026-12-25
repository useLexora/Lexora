import type { ProviderWebFetch } from '../../../shared/network/webTransport'
import type { Api, Model, Models, Usage } from '../agent/contracts/ai'
import type { WebSearchResponse } from './webSearchBackends'
import { WebError } from '../../../shared/network/webProtocol'
import { requireWebSuccess } from '../../../shared/network/webTransport'
import { completeFromStream } from '../providers/completeFromStream'

interface SearchCollector {
  accept: (event: unknown) => void
  result: () => WebSearchResponse
  modelUsage: (model: Model<Api>) => Usage | undefined
}

export async function piNativeSearch(
  fetch: ProviderWebFetch,
  models: Pick<Models, 'completeSimple'>,
  model: Model<Api>,
  query: string,
  signal: AbortSignal,
  collector: SearchCollector,
  onPayload: (payload: unknown) => unknown,
  onUsage?: (usage: Usage) => void,
): Promise<WebSearchResponse> {
  let failure: unknown
  let requested = false
  try {
    const message = await completeFromStream(models, model, {
      systemPrompt: 'Use web search for the supplied query. Cite sources and keep the summary brief.',
      messages: [{ role: 'user', content: query, timestamp: Date.now() }],
    }, {
      signal,
      transport: 'sse',
      cacheRetention: 'none',
      maxRetries: 0,
      maxTokens: Math.min(model.maxTokens, 2048),
      onPayload,
      fetch: async (url, init) => {
        try {
          if (requested || !(typeof url === 'string' || url instanceof URL) || init?.method !== 'POST' || !(typeof init.body === 'string' || init.body instanceof Uint8Array))
            throw new WebError('WEB_INVALID_RESPONSE')
          requested = true
          return await fetch(String(url), {
            method: 'POST',
            headers: new Headers(init.headers),
            body: init.body,
            signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal,
            limit: 4 * 1024 * 1024,
          })
        }
        catch (error) {
          failure ??= error
          throw error
        }
      },
      onResponse: ({ status }) => {
        try {
          requireWebSuccess(status)
        }
        catch (error) {
          failure ??= error
        }
      },
      onProviderStreamEvent: (event) => {
        try {
          collector.accept(event)
        }
        catch (error) {
          failure ??= error
          throw error
        }
      },
    })
    // Pi 将 Provider 错误投影为消息；授权拒绝和宿主错误必须保留原始语义。
    if (failure)
      throw failure
    signal.throwIfAborted()
    if (message.stopReason === 'aborted')
      throw new WebError('WEB_CANCELLED')
    if (!requested)
      throw new WebError('WEB_PROVIDER_UNAVAILABLE')
    if (message.stopReason !== 'stop')
      throw new WebError('WEB_INVALID_RESPONSE')
    const result = collector.result()
    if (!result.sources.length)
      throw new WebError('WEB_EMPTY_CONTENT')
    return result
  }
  finally {
    const usage = collector.modelUsage(model)
    if (usage)
      onUsage?.(usage)
  }
}
