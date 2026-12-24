import type { BrowserCertificateInteraction, BrowserInteractionHandler, BrowserInteractionMessage, BrowserInteractionResult } from '../../../shared/browser/browserInteraction'
import type { NetworkAuthorizer } from '../../../shared/network/networkAuthorization'

export class BrowserNetworkAuthorization {
  #turn?: { authorize: NetworkAuthorizer, controller: AbortController }
  #current: { authorize: NetworkAuthorizer, controller: AbortController, signal: AbortSignal, interact?: BrowserInteractionHandler, uploads: Set<Promise<void>> } | null = null

  get transferScope() {
    const current = this.#current
    if (!current || current.signal.aborted)
      throw new Error('NETWORK_AUTHORIZATION_UNAVAILABLE')
    return { signal: current.signal, lifetime: this.#turn?.controller.signal ?? current.signal }
  }

  async authorizeUpload(url: URL, lifetime: AbortSignal) {
    const current = this.#current
    const authorize = async () => {
      await this.authorize(url.href, 'access', lifetime)
      await this.authorize(url.origin, 'upload', lifetime)
    }
    if (!current || (current.signal.aborted && !this.#turn))
      throw new Error('NETWORK_AUTHORIZATION_UNAVAILABLE')
    if (current.signal.aborted)
      return authorize()
    const pending = authorize()
    current.uploads.add(pending)
    try {
      await pending
    }
    finally {
      current.uploads.delete(pending)
    }
  }

  async interact(message: BrowserInteractionMessage, signal: AbortSignal): Promise<BrowserInteractionResult> {
    const current = this.#current
    if (!current?.interact || current.signal.aborted || signal.aborted)
      return { kind: 'denied' }
    const lifetime = AbortSignal.any([signal, current.signal])
    const result = await current.interact(message, lifetime)
    lifetime.throwIfAborted()
    return this.#current === current ? result : { kind: 'denied' }
  }

  async requestCertificate(interaction: BrowserCertificateInteraction, signal: AbortSignal): Promise<boolean> {
    try {
      return (await this.interact({ kind: 'request', interaction }, signal)).kind === 'approved'
    }
    catch {
      return false
    }
  }

  readonly authorize: NetworkAuthorizer = async (url, operation = 'access', signal, options) => {
    const turn = this.#turn
    if (turn && (!this.#current || this.#current.signal.aborted)) {
      const lifetime = turn.controller.signal
      const request = signal ? AbortSignal.any([signal, lifetime]) : lifetime
      request.throwIfAborted()
      await turn.authorize(url, operation, request, options)
      request.throwIfAborted()
      return
    }
    const current = this.#current
    if (!current)
      return
    current.signal.throwIfAborted()
    await current.authorize(url, operation, AbortSignal.any([current.signal, ...(signal ? [signal] : [])]), options)
    current.signal.throwIfAborted()
    if (this.#current !== current)
      throw new Error('BROWSER_NETWORK_CONTEXT_CHANGED')
  }

  async run<T>(authorize: NetworkAuthorizer, signal: AbortSignal | undefined, operation: () => Promise<T>, stop: () => void, interact?: BrowserInteractionHandler): Promise<T> {
    if (this.#current && !this.#current.signal.aborted)
      throw new Error('BROWSER_NETWORK_OPERATION_BUSY')
    const controller = new AbortController()
    const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])])
    let failure: unknown
    const current = {
      controller,
      uploads: new Set<Promise<void>>(),
      interact,
      signal: combined,
      authorize: async (...args: Parameters<NetworkAuthorizer>) => {
        const options = args[3]
        try {
          await authorize(...args)
        }
        catch (error) {
          if (!options?.subresource)
            failure ??= error
          throw error
        }
      },
    }
    this.#current = current
    combined.addEventListener('abort', stop, { once: true })
    try {
      combined.throwIfAborted()
      const result = await operation()
      if (current.uploads.size)
        await Promise.allSettled(current.uploads)
      if (failure)
        throw failure
      combined.throwIfAborted()
      return result
    }
    finally {
      combined.removeEventListener('abort', stop)
      controller.abort()
    }
  }

  continueDuringTurn(authorize: NetworkAuthorizer) {
    if (this.#turn?.authorize === authorize)
      return
    this.endTurn()
    this.#turn = { authorize, controller: new AbortController() }
  }

  endTurn() {
    this.#turn?.controller.abort()
    this.#turn = undefined
  }

  requireAgentAuthorization(): void {
    if (this.#current)
      return
    const controller = new AbortController()
    controller.abort()
    this.#current = {
      controller,
      uploads: new Set(),
      signal: controller.signal,
      authorize: async () => {
        throw new Error('NETWORK_AUTHORIZATION_UNAVAILABLE')
      },
    }
  }

  useHumanControl(): void {
    this.endTurn()
    this.#current?.controller.abort()
    this.#current = null
  }

  dispose(): void {
    this.endTurn()
    this.#current?.controller.abort()
  }
}
