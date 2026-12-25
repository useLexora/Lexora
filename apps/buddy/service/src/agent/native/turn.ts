import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { Transcript } from './transcript'
import { DeltaWindow } from './flow'

export const nativeTurn = Symbol('nativeTurn')
type Handler = (method: string, data: any) => unknown
type Plan = {
  provider: object
  projection: ReturnType<Transcript['providerView']>
  additions: ReturnType<Transcript['additions']>
} | { message: AssistantMessage }

// The model runtime still resolves credentials, extensions and routing. Its
// first native stream transfers the plan to the waiting Rust loop. Other
// streams (including cache warming) must use independent requests.
export class NativeTurn {
  readonly window = new DeltaWindow()
  #completed?: { encoded: string, durationMs?: number }
  #plan = Promise.withResolvers<Plan>()
  #terminal = Promise.withResolvers<AssistantMessage>()
  #handle?: Handler
  #result?: Promise<AssistantMessage>
  #closed = false
  #cleanup?: () => void

  readonly #transcript: Transcript
  readonly #interrupt: () => void

  constructor(transcript: Transcript, interrupt: () => void) {
    this.#transcript = transcript
    this.#interrupt = interrupt
  }

  start(result: Promise<AssistantMessage>) {
    this.#result = result
    void result.then(
      message => this.#plan.resolve({ message }),
      error => this.#plan.reject(error),
    )
    return this.#plan.promise
  }

  capture(input: { messages: readonly object[] }, handle: Handler, signal?: AbortSignal) {
    if (this.#handle || this.#closed)
      return
    const { messages, ...provider } = input
    const projection = this.#transcript.providerView(messages)
    this.#handle = handle
    const abort = this.#interrupt
    signal?.addEventListener('abort', abort, { once: true })
    this.#cleanup = () => signal?.removeEventListener('abort', abort)
    this.#plan.resolve({ provider, projection, additions: this.#transcript.additions() })
    return this.#terminal.promise
  }

  handle(method: string, data: any) {
    if (!this.#handle || !this.#result || this.#closed)
      throw new Error('No active native stream')
    if (method !== 'providerEnd')
      return this.#handle(method, data)
    this.#cleanup?.()
    const original = JSON.stringify(data.value)
    if (data.error !== undefined)
      this.#terminal.reject(new Error(data.error))
    else
      this.#terminal.resolve(data.value)
    // Wait for diagnostics, usage reconciliation and all subscribers before
    // Rust is allowed to validate or execute any tool call.
    return this.#result.then((message) => {
      // Native output stays in Rust. Compare exact wire values, including
      // in-place extension changes and usage reconciliation.
      if (this.#closed)
        throw new Error('Native stream closed')
      const { durationMs } = message
      // The SDK times the request on the host. Preserve that measurement
      // without sending potentially megabytes of unchanged content back.
      if (original && typeof durationMs === 'number' && Number.isFinite(durationMs)
        && JSON.stringify({ ...message, durationMs: undefined }) === original) {
        this.#completed = { encoded: original, durationMs }
        return { durationMs }
      }
      const encoded = JSON.stringify(message)
      this.#completed = { encoded }
      return encoded === original ? null : { replace: JSON.parse(encoded) }
    })
  }

  // A final text response has no pending Rust tool action. Complete SDK
  // diagnostics and listeners locally, without a JSON comparison and reply.
  async complete(message: AssistantMessage) {
    if (!this.#result || !this.#handle || this.#closed)
      throw new Error('No active native stream')
    this.#cleanup?.()
    this.#terminal.resolve(message)
    const result = await this.#result
    if (this.#closed)
      throw new Error('Native stream closed')
    return result
  }

  takeMessage(thinkingLevel: AssistantMessage['thinkingLevel']): AssistantMessage {
    const completed = this.#completed
    this.#completed = undefined
    if (!completed)
      throw new Error('Missing native terminal message')
    const message = JSON.parse(completed.encoded) as AssistantMessage
    if (completed.durationMs !== undefined)
      message.durationMs = completed.durationMs
    message.thinkingLevel = thinkingLevel
    return message
  }

  close() {
    this.#closed = true
    this.window.close()
    this.#completed = undefined
    this.#cleanup?.()
    if (this.#handle)
      this.#terminal.reject(new Error('Native stream closed'))
    this.#handle = undefined
    this.#cleanup = undefined
    this.#result = undefined
  }
}
