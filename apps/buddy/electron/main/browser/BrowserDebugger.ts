import { BrowserHostError } from './BrowserHostError'

export const BROWSER_OPERATION_TIMEOUT_MS = 30_000

export type BrowserDebuggerListener = (method: string, params: Record<string, unknown>, sessionId?: string) => void

type ElectronMessageListener = (event: unknown, ...args: Parameters<BrowserDebuggerListener>) => void

export interface BrowserDebuggerPort {
  attach: (protocolVersion?: string) => void | Promise<void>
  detach: () => void | Promise<void>
  isAttached: () => boolean
  sendCommand: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<unknown>
  subscribe?: (listener: BrowserDebuggerListener) => () => void
  on?: (event: 'message', listener: ElectronMessageListener) => unknown
  off?: (event: 'message', listener: ElectronMessageListener) => unknown
}

export interface BrowserCdpSession {
  sendCommand: (method: string, params?: Record<string, unknown>) => Promise<unknown>
}

interface BrowserDebuggerOptions {
  operationTimeoutMs?: number
  onAbort?: (reason: Error) => Promise<void>
}

interface PendingOperation {
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout> | null
}

export class BrowserDebugger {
  readonly #port: BrowserDebuggerPort
  readonly #options: BrowserDebuggerOptions
  readonly #pending = new Set<PendingOperation>()
  #ownsAttachment = false
  #attaching?: Promise<void>
  #mouseInputs = 0
  #keyInputs = 0
  #abortReason: Error | null = null
  #cleanup: Promise<void> | null = null

  constructor(port: BrowserDebuggerPort, options: BrowserDebuggerOptions = {}) {
    this.#port = port
    this.#options = options
  }

  get disposed(): boolean {
    return this.#abortReason !== null
  }

  get hasPendingOperations(): boolean {
    return this.#pending.size > 0
  }

  ensureAttached(): void | Promise<void> {
    if (this.#abortReason)
      throw this.#abortReason
    if (this.#attaching)
      return this.#attaching
    if (this.#port.isAttached())
      return
    const attaching = this.#port.attach('1.3')
    this.#ownsAttachment = true
    if (attaching) {
      this.#attaching = this.run(() => attaching.then(async () => {
        if (this.#abortReason && this.#port.isAttached())
          await this.#port.detach()
        if (!this.#port.isAttached())
          throw new BrowserHostError('BROWSER_PAGE_FAILED', 'Browser debugger attachment could not be confirmed')
      })).finally(() => { this.#attaching = undefined })
      return this.#attaching
    }
  }

  session(sessionId?: string): BrowserCdpSession {
    return sessionId ? { sendCommand: (method, params) => this.sendCommand(method, params, sessionId) } : this
  }

  subscribe(listener: BrowserDebuggerListener): (() => void) | undefined {
    if (this.#port.subscribe)
      return this.#port.subscribe(listener)
    if (!this.#port.on || !this.#port.off)
      return
    const onMessage: ElectronMessageListener = (_event, method, params, sessionId) => listener(method, params, sessionId || undefined)
    this.#port.on('message', onMessage)
    return () => this.#port.off?.('message', onMessage)
  }

  get sendingMouseInput() { return !this.disposed && this.#mouseInputs > 0 }
  get sendingKeyInput() { return !this.disposed && this.#keyInputs > 0 }

  sendKeyInput(send: () => void) {
    this.#keyInputs++
    try {
      send()
    }
    finally {
      this.#keyInputs--
    }
  }

  sendCommand(...args: Parameters<BrowserDebuggerPort['sendCommand']>): Promise<unknown> {
    const command = args[0]
    if (command !== 'Input.dispatchMouseEvent' && command !== 'Input.dispatchKeyEvent' && command !== 'Input.insertText')
      return this.run(() => this.#port.sendCommand(...args))
    return this.run(async () => {
      const mouse = command === 'Input.dispatchMouseEvent'
      if (mouse)
        this.#mouseInputs++
      else
        this.#keyInputs++
      try {
        return await this.#port.sendCommand(...args)
      }
      finally {
        if (mouse)
          this.#mouseInputs--
        else
          this.#keyInputs--
      }
    })
  }

  run<T>(operation: () => Promise<T>, options: { timeoutMs?: number | null } = {}): Promise<T> {
    if (this.#abortReason)
      return Promise.reject(this.#abortReason)
    const timeout = options.timeoutMs === undefined
      ? this.#options.operationTimeoutMs ?? BROWSER_OPERATION_TIMEOUT_MS
      : options.timeoutMs
    return new Promise<T>((resolve, reject) => {
      const pending: PendingOperation = {
        reject,
        timer: timeout === null
          ? null
          : setTimeout(() => {
              void this.abort(new BrowserHostError(
                'BROWSER_PAGE_UNRESPONSIVE',
                'Browser page operation exceeded its deadline',
              )).catch(() => {})
            }, timeout),
      }
      this.#pending.add(pending)
      const finish = (settle: () => void) => {
        if (this.#abortReason)
          return
        if (pending.timer)
          clearTimeout(pending.timer)
        this.#pending.delete(pending)
        settle()
      }
      try {
        void operation().then(
          result => finish(() => resolve(result)),
          error => finish(() => reject(error)),
        )
      }
      catch (error) {
        finish(() => reject(error))
      }
    })
  }

  abort(reason: Error): Promise<void> {
    if (this.#cleanup)
      return this.#cleanup
    this.#abortReason = reason
    for (const pending of this.#pending) {
      if (pending.timer)
        clearTimeout(pending.timer)
    }
    let resolve!: () => void
    let reject!: (error: unknown) => void
    this.#cleanup = new Promise<void>((resolveCleanup, rejectCleanup) => {
      resolve = resolveCleanup
      reject = rejectCleanup
    })
    const cleanup = async () => {
      try {
        if ((this.#ownsAttachment || this.hasPendingOperations) && (this.#port.isAttached() || this.#attaching)) {
          const detaching = this.#port.detach()
          if (detaching)
            await detaching
          if (this.#port.isAttached())
            throw new BrowserHostError('BROWSER_PAGE_UNRESPONSIVE', 'Browser debugger detachment could not be confirmed')
        }
        this.#ownsAttachment = false
      }
      catch (error) {
        if (!this.#options.onAbort)
          throw error
      }
      await this.#options.onAbort?.(reason)
      for (const pending of this.#pending)
        pending.reject(reason)
      this.#pending.clear()
    }
    void cleanup().then(resolve, reject)
    return this.#cleanup
  }

  dispose(reason: Error = new BrowserHostError('BROWSER_PAGE_FAILED', 'Browser debugger was released')): void {
    void this.abort(reason).catch(() => {})
  }
}
