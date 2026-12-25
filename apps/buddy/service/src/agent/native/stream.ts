import type { AssistantMessage, AssistantMessageEvent, ToolCall } from '@earendil-works/pi-ai'

type Step = IteratorResult<AssistantMessageEvent>
type Output = ReturnType<typeof import('@earendil-works/pi-ai').createAssistantMessageEventStream>

// Consumers can await a terminal message, iterate deltas, or do both. A blocked
// reader receives the next event directly without enqueueing another promise.
class ResponseChannel implements AsyncIterable<AssistantMessageEvent> {
  readonly #start = performance.now()
  readonly #timestamp = Date.now()
  readonly #result = Promise.withResolvers<AssistantMessage>()
  readonly #waiting: ((step: Step) => void)[] = []
  readonly #events: AssistantMessageEvent[] = []
  #offset = 0
  #closed = false

  push(event: AssistantMessageEvent) {
    if (this.#closed)
      return
    const read = this.#waiting.shift()
    if (read)
      read({ value: event, done: false })
    else
      this.#events.push(event)
    if (event.type === 'done' || event.type === 'error')
      this.end(event.type === 'done' ? event.message : event.error)
  }

  end(result?: AssistantMessage) {
    if (this.#closed)
      return
    this.#closed = true
    if (result) {
      if (result.durationMs === undefined && result.timestamp >= this.#timestamp)
        result.durationMs = Math.round(performance.now() - this.#start)
      this.#result.resolve(result)
    }
    for (const read of this.#waiting.splice(0))
      read({ done: true, value: undefined })
  }

  result() {
    return this.#result.promise
  }

  [Symbol.asyncIterator](): AsyncIterator<AssistantMessageEvent> {
    let finished = false
    return {
      return: async () => {
        finished = true
        return { done: true, value: undefined }
      },
      next: () => {
        if (finished)
          return Promise.resolve({ done: true, value: undefined })
        if (this.#offset < this.#events.length) {
          const value = this.#events[this.#offset++]!
          if (this.#offset === this.#events.length) {
            this.#events.length = 0
            this.#offset = 0
          }
          else if (this.#offset >= 256 && this.#offset * 2 >= this.#events.length) {
            this.#events.splice(0, this.#offset)
            this.#offset = 0
          }
          return Promise.resolve({ done: false, value })
        }
        if (this.#closed)
          return Promise.resolve({ done: true, value: undefined })
        return new Promise(resolve => this.#waiting.push(resolve))
      },
    }
  }
}

// The upstream declarations brand the stream with private fields. Narrow the
// compatibility cast to this constructor, keeping the implementation checked.
export const AssistantMessageEventStream = ResponseChannel as unknown as new () => Output
export function createAssistantMessageEventStream() {
  return new AssistantMessageEventStream()
}

export const lazyStream: typeof import('@earendil-works/pi-ai').lazyStream = (model, setup, observer, signal) => {
  const channel = createAssistantMessageEventStream()
  const timestamp = Date.now()
  async function forward() {
    let result: AssistantMessage | undefined
    try {
      const source = await setup()
      for await (const event of source) {
        channel.push(event)
        observer?.onEvent?.(event)
        if (event.type === 'done' || event.type === 'error')
          result = event.type === 'done' ? event.message : event.error
      }
      if ('result' in source && typeof source.result === 'function')
        result = await source.result()
      if (!result)
        throw new Error('Provider stream ended without a terminal message')
    }
    catch (cause) {
      const reason: 'aborted' | 'error' = signal?.aborted ? 'aborted' : 'error'
      result = {
        role: 'assistant',
        model: model.id,
        api: model.api,
        provider: model.provider,
        content: [],
        stopReason: reason,
        errorMessage: cause instanceof Error ? cause.message : String(cause),
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        timestamp,
      }
      const error = { type: 'error' as const, reason, error: result }
      channel.push(error)
      observer?.onEvent?.(error)
    }
    finally {
      channel.end(result)
      observer?.onResult?.(result)
    }
  }
  void forward()
  return channel
}

// Incremental UI previews only. The executable arguments and parser errors
// always come from Rust at toolcall_end. Never parse the full buffer per delta.
interface Frame {
  value: Record<string, unknown> | unknown[]
  name?: string
}
export class ToolCallArgumentsStream {
  readonly #frames: Frame[] = []
  #root: Record<string, unknown> = {}
  #string = false
  #escape = false
  #key = false
  #token = ''
  #invalid = false

  #commit(value: unknown) {
    const frame = this.#frames.at(-1)
    if (!frame)
      return
    if (Array.isArray(frame.value)) {
      frame.value.push(value)
    }
    else if (frame.name !== undefined) {
      Object.defineProperty(
        frame.value,
        frame.name,
        { value, enumerable: true, configurable: true, writable: true },
      )
      frame.name = undefined
    }
  }

  append(delta: string) {
    if (this.#invalid)
      return this.#root as ToolCall['arguments']
    try {
      for (const c of delta) {
        if (this.#string) {
          this.#token += c
          if (this.#escape) {
            this.#escape = false
          }
          else if (c === '\\') {
            this.#escape = true
          }
          else if (c === '"') {
            const value = JSON.parse(this.#token)
            if (this.#key)
              this.#frames.at(-1)!.name = value
            else
              this.#commit(value)
            this.#string = false
            this.#token = ''
          }
          continue
        }
        if (/[\w.+-]/.test(c)) {
          this.#token += c
          continue
        }
        if (this.#token) {
          this.#commit(JSON.parse(this.#token))
          this.#token = ''
        }
        const parent = this.#frames.at(-1)
        if (c === '"') {
          this.#key = !!parent && !Array.isArray(parent.value) && parent.name === undefined
          this.#string = true
          this.#token = c
        }
        else if (c === '{' || c === '[') {
          if (this.#frames.length >= 128)
            throw new Error('Preview depth exceeded')
          const value = c === '[' ? [] : {}
          if (parent)
            this.#commit(value)
          else if (!Array.isArray(value))
            this.#root = value
          this.#frames.push({ value })
        }
        else if (c === '}' || c === ']') {
          this.#frames.pop()
        }
      }
    }
    catch {
      this.#invalid = true
      this.#token = ''
    }
    return { ...this.#root } as ToolCall['arguments']
  }
}
