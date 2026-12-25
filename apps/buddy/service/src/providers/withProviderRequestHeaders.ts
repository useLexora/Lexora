import type { Api, AssistantMessageEventStream, Model, Provider, ProviderRequestOptions } from '@earendil-works/pi-ai'
import type { ProviderRequestHeaders } from './ProviderRequestHeaders'
import { lazyStream } from '../agent/native/stream'

export function withProviderRequestHeaders(provider: Provider, headers: ProviderRequestHeaders, authentication?: 'api_key' | 'none'): Provider {
  function prepare<T extends Pick<ProviderRequestOptions, 'headers' | 'apiKey' | 'identity'>>(options?: T): T {
    const unauthenticated = authentication === 'none'
    const apiKey = unauthenticated ? undefined : options?.apiKey
    const defaults = unauthenticated ? { authorization: null, ...options?.headers } : options?.headers
    const resolvedHeaders = headers.resolve(provider.id, defaults, apiKey)
    return {
      ...options,
      apiKey: unauthenticated ? 'unused' : apiKey,
      headers: resolvedHeaders,
      identity: { ...options?.identity, attribution: null },
    } as T
  }

  // Header lookup is synchronous. Return the original stream so every delta
  // crosses only one queue. Preserve stream-shaped errors on setup failures.
  function open(model: Model<Api>, start: () => AssistantMessageEventStream) {
    try {
      return start()
    }
    catch (error) {
      return lazyStream(model, () => Promise.reject(error))
    }
  }
  return {
    ...provider,
    stream: (model, context, options) => open(model, () => provider.stream(model, context, prepare(options))),
    streamSimple: (model, context, options) => open(model, () => provider.streamSimple(model, context, prepare(options))),
    fetchDeferred: provider.fetchDeferred
      ? (model, handle, options) => open(model, () => provider.fetchDeferred!(model, handle, prepare(options)))
      : undefined,
    cancelDeferred: provider.cancelDeferred
      ? async (model, handle, options) => provider.cancelDeferred!(model, handle, prepare(options))
      : undefined,
    generateImages: provider.generateImages
      ? async (model, context, options) => provider.generateImages!(model, context, prepare(options))
      : undefined,
    classify: provider.classify
      ? async (model, context, options) => provider.classify!(model, context, prepare(options))
      : undefined,
  }
}
