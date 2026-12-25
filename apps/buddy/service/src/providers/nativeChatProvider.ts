import type { ReadableStreamDefaultReader } from 'node:stream/web'
import type { Api, AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream as AssistantStream, Model, Provider, TranscriptContext } from '../agent/contracts/ai'
import type { NativeTurn } from '../agent/native/turn'
import type { NativeChatOptions } from './nativeProviderRequest'
import { Buffer } from 'node:buffer'
import { runNative } from '../agent/native/client'
import { DeltaWindow } from '../agent/native/flow'
import { AssistantMessageEventStream } from '../agent/native/stream'
import { nativeTurn } from '../agent/native/turn'
import { builtinPresets } from './nativeCatalog'
import { isUnchangedPayload, requestLimits } from './nativePayload'
import { NativeProviderEvents } from './nativeProviderEvents'
import { prepareNativeRequest } from './nativeProviderRequest'

export const nativeChat = Symbol('nativeChat')
export const nativeDeltaWindow = Symbol('nativeDeltaWindow')
export const nativeDiagnostics = Symbol('nativeDiagnostics')
export const observeResponse = Symbol('observeResponse')
type Options = NativeChatOptions & {
  [nativeTurn]?: WeakRef<NativeTurn>
  [observeResponse]?: boolean
  [nativeDiagnostics]?: (data: { done?: boolean, usage?: unknown }) => void
  [nativeDeltaWindow]?: { events: number, bytes: number }
}

// A standalone stream can be consumed via iteration or just result(). In
// the latter case avoid queueing an unbounded transcript nobody will read.
// Captured turns use the window at the outer session listener instead, since
// SDK middleware can eagerly forward events to another internal queue.
class NativeStream extends AssistantMessageEventStream {
  readonly window = new DeltaWindow()
  #iterating = false
  #requested = false
  #full = false

  override result() {
    this.#requested = true
    if (this.#full && !this.#iterating)
      this.window.close()
    return super.result()
  }

  drain() {
    // Wait until the first full window before selecting result-only mode.
    // A caller can request result() and start iterating concurrently. Once
    // started, the iterator owns demand until it finishes or returns.
    this.#full = true
    if (this.#requested && !this.#iterating)
      this.window.close()
    return this.window.drain()
  }

  override [Symbol.asyncIterator](): AsyncIterator<AssistantMessageEvent> {
    const source = super[Symbol.asyncIterator]()
    let started = false
    return {
      next: () => {
        if (started) {
          this.window.consumed()
        }
        else {
          this.#iterating = true
          started = true
        }
        return source.next()
      },
      return: () => {
        this.window.close()
        return source.return!()
      },
    }
  }
}

export function withNativeBuiltinChat(provider: Provider): Provider {
  // An instance must keep its mapping back to the catalog provider, even
  // when an older installation uses the same id for both.
  if (nativeChat in provider || !builtinPresets().has(provider.id))
    return provider
  return withNativeChat(provider)
}

export function withNativeChat(provider: Provider): Provider {
  const native = { ...provider, [nativeChat]: true, stream: streamNative, streamSimple: streamNative }
  return native
}

export function streamNative(model: Model<Api>, context: TranscriptContext, options: Options = {}): AssistantStream {
  const stream = new NativeStream()
  let window = stream.window
  const updates = new NativeProviderEvents()
  const { signal } = options
  const started = Date.now()
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined

  async function post(data: { url: string, headers: Record<string, string>, body: string }) {
    await reader?.cancel().catch(() => {})
    const response = await options.fetch!(data.url, { method: 'POST', headers: data.headers, body: data.body, signal })
    reader = response.body?.getReader()
    return { status: response.status, headers: Object.fromEntries(response.headers) }
  }

  async function read() {
    const chunk = await reader?.read()
    return !chunk || chunk.done ? null : Buffer.from(chunk.value).toString('base64')
  }

  async function run() {
    signal?.throwIfAborted()
    const request = await prepareNativeRequest(model, context, options)
    signal?.throwIfAborted()
    const target = request.model
    const limits = !request.sign && !request.deployment ? requestLimits(target, options) : undefined
    const input = {
      limits,
      window: options[nativeDeltaWindow] ?? { events: 1024, bytes: 128 * 1024 },
      model: target,
      messages: context.messages,
      options: request.fields,
      fetch: Boolean(options.fetch),
      sign: Boolean(request.sign),
      payload: !limits && (Boolean(request.deployment)
        || (!!options.onPayload && (!!request.sign || !isUnchangedPayload(target, options)))),
      response: Boolean(options.onResponse),
      observe: options[observeResponse],
      raw: Boolean(options.onProviderStreamEvent),
      diagnostics: Boolean(options[nativeDiagnostics]),
    }
    function handle(method: string, data: any) {
      switch (method) {
        case 'fetch':
          return post(data)
        case 'read':
          return read()
        case 'sign':
          return request.sign!(data)
        case 'payload': {
          if (request.deployment)
            data.model = request.deployment
          // The hook may replace the payload or edit it in place.
          return Promise.resolve(options.onPayload?.(data, target)).then(replacement => replacement === undefined ? data : replacement)
        }
        case 'response':
          return options.onResponse?.(data, target)
        case 'raw':
          return options.onProviderStreamEvent?.(data, target)
        case 'diagnostic':
          return options[nativeDiagnostics]?.(data)
        case 'drain':
          return window === stream.window ? stream.drain() : window.drain()
        case 'deltas':
          for (const delta of data) {
            const event = updates.apply(delta)
            if (event && window.sent())
              stream.push(event)
          }
          return
        default:
          throw new Error(`Unknown provider callback: ${method}`)
      }
    }
    const turn = options[nativeTurn]?.deref()
    if (turn) {
      const terminal = turn.capture(input, handle, signal)
      if (terminal) {
        window = turn.window
        return terminal
      }
    }
    return runNative<AssistantMessage>('provider', input, handle, signal)
  }

  void run().catch((error): AssistantMessage => ({
    ...updates.partial ?? {
      role: 'assistant',
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp: started,
      content: [],
      usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } },
    },
    stopReason: signal?.aborted ? 'aborted' : 'error',
    errorMessage: signal?.aborted ? 'Request aborted' : error instanceof Error ? error.message : String(error),
  })).then((message) => {
    window.close()
    void reader?.cancel().catch(() => {})
    const reason = message.stopReason
    if (reason === 'error' || reason === 'aborted')
      stream.push({ type: 'error', reason, error: message })
    else if (reason === 'pending')
      stream.push({ type: 'error', reason: 'error', error: { ...message, stopReason: 'error', errorMessage: 'Unfinished model response' } })
    else
      stream.push({ type: 'done', reason, message })
    stream.end()
  })

  return stream
}
