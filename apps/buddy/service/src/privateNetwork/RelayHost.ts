import type { Duplex } from 'node:stream'
import type { RelayStatus } from '../../../shared/privateNetwork/management'
import type { CloudSession } from './cloudSession'
import { setTimeout as delay } from 'node:timers/promises'
import { upgrade } from 'undici'
import { z } from 'zod'
import { privateNetworkSecretSchema } from '../../../shared/privateNetwork/pairing'
import { cloudPost, cloudSessionSchema } from './cloudSession'
import { isTrustedRelayOrigin } from './relayOrigins'
import { RelayYamux } from './RelayYamux'

const ticket = z.strictObject({ origin: z.string(), ticket: privateNetworkSecretSchema, expiresAt: z.iso.datetime() })
const protocol = 'lexora-relay-v2'

export class RelayHost {
  readonly #stop = new AbortController()
  readonly #session: CloudSession
  readonly #onExpired?: () => void
  readonly #identity: { serviceId: string, profileId: string }
  readonly #accept: (socket: Duplex, node: string) => void
  #state: RelayStatus['state'] = 'connecting'
  #generation?: AbortController
  #tunnel?: RelayYamux
  #expiry?: ReturnType<typeof setTimeout>

  constructor(auth: CloudSession, identity: { serviceId: string, profileId: string }, accept: (socket: Duplex, node: string) => void, onExpired?: () => void) {
    this.#session = cloudSessionSchema.parse(auth)
    this.#onExpired = onExpired
    this.#identity = identity
    this.#accept = accept
    this.#checkExpiry()
    void this.#listen()
  }

  status(): RelayStatus {
    return { state: this.#state, tunnels: this.#tunnel?.size ?? 0 }
  }

  pause() {
    if (this.#stop.signal.aborted)
      return
    this.#generation?.abort()
    this.#disconnect('paused')
  }

  close() {
    clearTimeout(this.#expiry)
    this.#stop.abort()
    this.#disconnect()
  }

  #disconnect(state: 'offline' | 'paused' = 'offline') {
    if (this.#state !== 'expired')
      this.#state = state
    this.#tunnel?.close()
    this.#tunnel = undefined
  }

  #checkExpiry() {
    const remaining = Date.parse(this.#session.expiresAt) - Date.now()
    if (remaining <= 0)
      return this.#expire()
    this.#expiry = setTimeout(() => this.#checkExpiry(), Math.min(remaining, 30_000)).unref()
  }

  #expire() {
    this.#state = 'expired'
    this.close()
    this.#onExpired?.()
  }

  async #connect(signal: AbortSignal) {
    const issued = ticket.parse(await cloudPost('/v1/relay/tickets', { role: 'host', ...this.#identity }, this.#session.token, signal))
    signal.throwIfAborted()
    if (!isTrustedRelayOrigin(issued.origin))
      throw new Error('RELAY_ORIGIN')
    const options = {
      protocol,
      allowH2: false,
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      headers: { authorization: `Bearer ${issued.ticket}` },
    }
    const { socket, headers } = await upgrade(`${issued.origin}/v2/tunnel`, options)
    socket.on('error', () => socket.destroy())
    socket.once('end', () => socket.destroy())
    if (signal.aborted || socket.destroyed || headers.upgrade !== protocol) {
      socket.destroy()
      throw new Error('RELAY_PROTOCOL')
    }
    const node = new URL(issued.origin).host
    return new RelayYamux(socket, stream => this.#accept(stream, node))
  }

  async #listen() {
    const { signal } = this.#stop
    let backoff = 1000
    while (!signal.aborted) {
      const generation = new AbortController()
      this.#generation = generation
      const active = AbortSignal.any([signal, generation.signal])
      let paused = false
      try {
        this.#tunnel = await this.#connect(active)
        active.throwIfAborted()
        this.#state = 'online'
        const started = Date.now()
        await this.#tunnel.closed
        if (Date.now() - started >= 10_000)
          backoff = 1000
      }
      catch (error) {
        if (!active.aborted && error instanceof Error && error.message === 'CLOUD_UNAUTHORIZED')
          return this.#expire()
        paused = error instanceof Error && error.message === 'CLOUD_FORBIDDEN'
      }
      finally {
        generation.abort()
        this.#generation = undefined
        this.#disconnect(paused || this.#state === 'paused' ? 'paused' : 'offline')
      }
      if (signal.aborted)
        return
      const retryMs = Math.round(backoff * (0.8 + Math.random() * 0.2))
      await delay(retryMs, null, { signal, ref: false }).catch(() => {})
      backoff = Math.min(30_000, backoff * 2)
    }
  }
}
