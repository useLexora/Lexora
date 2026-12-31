import type { Readable, Writable } from 'node:stream'
import type { BrowserDebuggerListener } from '../BrowserDebugger'
import { Buffer } from 'node:buffer'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'
import process from 'node:process'
import { WebSocket } from 'ws'
import { BROWSER_OPERATION_TIMEOUT_MS } from '../BrowserDebugger'
import { BrowserHostError } from '../BrowserHostError'

export function unavailable() {
  return new BrowserHostError('BROWSER_SOURCE_UNAVAILABLE', 'Enable remote debugging in the selected browser and approve the connection there.')
}

// A browser-created file is the only endpoint source. Never accept an address, follow
// a redirect, query /json, use an application proxy or try another port on failure.
async function readEndpoint(path: string) {
  if (!isAbsolute(path) || /^[/\\]{2}/.test(path) || basename(path) !== 'DevToolsActivePort')
    throw unavailable()
  const info = await lstat(path)
  if (!info.isFile() || info.size > 128 || (process.getuid && info.uid !== process.getuid()))
    throw unavailable()
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const current = await file.stat()
    if (!current.isFile() || info.dev !== current.dev || info.ino !== current.ino)
      throw unavailable()
    const { bytesRead, buffer } = await file.read(Buffer.alloc(129), 0, 129, 0)
    const match = /^([1-9]\d{3,4})\r?\n(\/devtools\/browser(?:\/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})?)(?:\r?\n)?$/i.exec(buffer.toString('utf8', 0, bytesRead))
    if (!match || Number(match[1]) < 1024 || Number(match[1]) > 65535)
      throw unavailable()
    return `ws://127.0.0.1:${match[1]}${match[2]}`
  }
  finally {
    await file.close()
  }
}

interface PendingCommand {
  sessionId?: string
  resolve: (result: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const MAX_PAYLOAD = 48 * 1024 * 1024

interface ChromiumTransport {
  send: (message: string, done: (error?: Error | null) => void) => void
  terminate: () => void
}

/** One browser transport per consent. A lost command is never re-sent. */
export class ChromiumConnection {
  readonly #socket: ChromiumTransport
  readonly #closed = new AbortController()
  readonly #pending = new Map<number, PendingCommand>()
  #id = 0
  onEvent?: BrowserDebuggerListener

  static async connect(path: string, signal: AbortSignal): Promise<ChromiumConnection> {
    signal.throwIfAborted()
    const endpoint = await readEndpoint(path).catch(() => {
      throw unavailable()
    })
    signal.throwIfAborted()
    const socket = new WebSocket(endpoint, {
      agent: false,
      followRedirects: false,
      handshakeTimeout: 60_000,
      maxPayload: MAX_PAYLOAD,
      perMessageDeflate: false,
    })
    const connection = new ChromiumConnection(socket)
    const cancel = () => connection.close()
    socket.on('unexpected-response', (_request, response) => {
      response.destroy()
      connection.close(response.statusCode === 403
        ? new BrowserHostError('BROWSER_TARGET_UNAUTHORIZED', 'The browser declined remote debugging.')
        : unavailable())
    })
    socket.on('error', cancel)
    socket.once('close', cancel)
    socket.on('message', (data, binary) => binary ? cancel() : connection.#receive(data.toString()))
    signal.addEventListener('abort', cancel, { once: true })
    try {
      return await new Promise<ChromiumConnection>((resolve, reject) => {
        const failed = () => reject(connection.closed.reason)
        connection.closed.addEventListener('abort', failed, { once: true })
        socket.once('open', () => {
          connection.closed.removeEventListener('abort', failed)
          resolve(connection)
        })
      })
    }
    finally {
      signal.removeEventListener('abort', cancel)
    }
  }

  /** NUL-delimited JSON on the two inherited descriptors of an owned browser. */
  static fromPipe(input: Writable, output: Readable): ChromiumConnection {
    const parts: Buffer[] = []
    let size = 0
    const connection = new ChromiumConnection({
      send: (message, done) => input.write(`${message}\0`, done),
      terminate: () => {
        parts.length = 0
        // This pipe belongs only to the disposable browser. Flush its terminal
        // command so the namespace supervisor can reap even a busy browser.
        if (input.writable)
          input.end('{"id":0,"method":"Browser.close"}\0', () => input.destroy())
        else
          input.destroy()
        output.destroy()
      },
    })
    const cancel = () => connection.close()
    input.on('error', cancel)
    output.on('error', cancel)
    input.once('close', cancel)
    output.once('close', cancel)
    output.once('end', cancel)
    output.on('data', (chunk: Buffer) => {
      let start = 0
      while (start < chunk.length && !connection.closed.aborted) {
        const end = chunk.indexOf(0, start)
        const bytes = chunk.subarray(start, end < 0 ? chunk.length : end)
        size += bytes.length
        if (size > MAX_PAYLOAD)
          return cancel()
        parts.push(bytes)
        if (end < 0)
          return
        const message = parts.length === 1 ? bytes : Buffer.concat(parts, size)
        parts.length = 0
        size = 0
        connection.#receive(message.toString('utf8'))
        start = end + 1
      }
    })
    return connection
  }

  private constructor(socket: ChromiumTransport) {
    this.#socket = socket
  }

  #receive(raw: string) {
    try {
      const message = JSON.parse(raw) as Record<string, unknown>
      const sessionId = typeof message.sessionId === 'string' ? message.sessionId : undefined
      if (typeof message.id === 'number') {
        const request = this.#pending.get(message.id)
        if (!request || request.sessionId !== sessionId)
          return this.close()
        clearTimeout(request.timer)
        this.#pending.delete(message.id)
        if (message.error)
          request.reject(new BrowserHostError('BROWSER_PAGE_FAILED', 'Chromium rejected the command.'))
        else
          request.resolve(message.result)
      }
      else if (typeof message.method === 'string' && message.params && typeof message.params === 'object') {
        this.onEvent?.(message.method, message.params as Record<string, unknown>, sessionId)
      }
    }
    catch {
      this.close()
    }
  }

  get closed() { return this.#closed.signal }

  command(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown> {
    if (this.closed.aborted)
      return Promise.reject(unavailable())
    const id = ++this.#id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close(), BROWSER_OPERATION_TIMEOUT_MS)
      this.#pending.set(id, { sessionId, timer, resolve, reject })
      this.#socket.send(JSON.stringify({ id, method, params, sessionId }), (error) => {
        if (error)
          this.close()
      })
    })
  }

  close(reason = unavailable()) {
    if (this.closed.aborted)
      return
    this.onEvent = undefined
    this.#closed.abort(reason)
    for (const request of this.#pending.values()) {
      clearTimeout(request.timer)
      request.reject(unavailable())
    }
    this.#pending.clear()
    this.#socket.terminate()
  }
}
