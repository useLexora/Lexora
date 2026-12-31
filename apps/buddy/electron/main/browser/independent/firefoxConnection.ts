import type { BrowserErrorCode } from '../../../../shared/browser'
import { WebSocket } from 'ws'
import { z } from 'zod'
import { BrowserHostError } from '../BrowserHostError'

export function firefoxError(code: BrowserErrorCode = 'BROWSER_SOURCE_UNAVAILABLE') {
  return new BrowserHostError(code, code)
}

const envelope = z.discriminatedUnion('type', [
  z.object({ type: z.literal('success'), id: z.number(), result: z.unknown() }),
  z.object({ type: z.literal('error'), id: z.number(), error: z.string() }),
  z.object({ type: z.literal('event'), method: z.string(), params: z.record(z.string(), z.unknown()) }),
])

type Method = 'session.new' | 'session.subscribe' | 'session.end' | 'browsingContext.getTree' | 'browsingContext.activate' | 'script.callFunction'
type Listener = (method: string, params: Record<string, unknown>) => void

/** This is a direct, non-reconnecting BiDi session. No protocol command is exposed to the renderer. */
export class FirefoxConnection {
  readonly #socket: WebSocket
  readonly #pending = new Map<number, { resolve: (value: unknown) => void, reject: (reason: unknown) => void }>()
  readonly #listeners = new Set<Listener>()
  readonly #disconnected = new AbortController()
  #next = 0

  private constructor(socket: WebSocket) {
    this.#socket = socket
    socket.on('close', () => this.disconnect())
    socket.on('error', () => this.disconnect())
    socket.on('message', (data, binary) => {
      try {
        if (binary)
          return this.disconnect()
        const message = envelope.parse(JSON.parse(data.toString()))
        if (message.type === 'event') {
          for (const listener of this.#listeners)
            listener(message.method, message.params)
          return
        }
        const pending = this.#pending.get(message.id)
        if (message.type === 'success')
          pending?.resolve(message.result)
        else
          pending?.reject(firefoxError(message.error === 'no such frame' || message.error === 'no such realm' ? 'BROWSER_TARGET_STALE' : 'BROWSER_PAGE_FAILED'))
      }
      catch {
        this.disconnect()
      }
    })
  }

  static async connect(host: '127.0.0.1' | '::1', port: number, signal: AbortSignal) {
    signal.throwIfAborted()
    const socket = new WebSocket(`ws://${host === '::1' ? '[::1]' : host}:${port}/session`, {
      agent: false,
      followRedirects: false,
      handshakeTimeout: 5_000,
      maxPayload: 4 * 1024 * 1024,
      perMessageDeflate: false,
    })
    const connection = new FirefoxConnection(socket)
    const fail = () => connection.disconnect()
    signal.addEventListener('abort', fail, { once: true })
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('open', resolve)
        connection.signal.addEventListener('abort', () => reject(firefoxError()), { once: true })
      })
      signal.throwIfAborted()
      return connection
    }
    finally {
      signal.removeEventListener('abort', fail)
    }
  }

  get signal() {
    return this.#disconnected.signal
  }

  listen(listener: Listener) {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  async command(method: Method, params: object, signal: AbortSignal, timeout = 10_000): Promise<unknown> {
    signal.throwIfAborted()
    if (this.signal.aborted || this.#socket.readyState !== WebSocket.OPEN)
      throw firefoxError()
    const id = ++this.#next
    const pending = Promise.withResolvers<unknown>()
    this.#pending.set(id, pending)
    const abort = () => pending.reject(signal.reason)
    const timer = setTimeout(() => pending.reject(firefoxError('BROWSER_PAGE_UNRESPONSIVE')), timeout)
    signal.addEventListener('abort', abort, { once: true })
    try {
      this.#socket.send(JSON.stringify({ id, method, params }), (error) => {
        if (error)
          this.disconnect()
      })
      return await pending.promise
    }
    finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      this.#pending.delete(id)
    }
  }

  async end() {
    if (!this.signal.aborted)
      await this.command('session.end', {}, this.signal, 1_000).catch(() => {})
    this.disconnect()
  }

  disconnect() {
    if (this.signal.aborted)
      return
    this.#disconnected.abort(firefoxError())
    for (const pending of this.#pending.values())
      pending.reject(firefoxError())
    this.#listeners.clear()
    this.#socket.terminate()
  }
}
