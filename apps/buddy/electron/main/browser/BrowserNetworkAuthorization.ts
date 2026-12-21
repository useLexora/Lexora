import type { NetworkAuthorizer } from '../../../shared/network/networkAuthorization'

export class BrowserNetworkAuthorization {
  #turn?: { authorize: NetworkAuthorizer, controller: AbortController }
  #current: { authorize: NetworkAuthorizer, controller: AbortController, signal: AbortSignal } | null = null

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

  async run<T>(authorize: NetworkAuthorizer, signal: AbortSignal | undefined, operation: () => Promise<T>, stop: () => void): Promise<T> {
    if (this.#current && !this.#current.signal.aborted)
      throw new Error('BROWSER_NETWORK_OPERATION_BUSY')
    const controller = new AbortController()
    const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])])
    let failure: unknown
    const current = {
      controller,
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
