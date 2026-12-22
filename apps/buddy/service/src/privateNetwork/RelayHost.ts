import type { Buffer } from 'node:buffer'
import type { Duplex } from 'node:stream'
import type { RelayStatus } from '../../../shared/privateNetwork/management'
import type { CloudSession } from './cloudSession'
import { setTimeout as delay } from 'node:timers/promises'
import { upgrade } from 'undici'
import { z } from 'zod'
import { privateNetworkSecretSchema } from '../../../shared/privateNetwork/pairing'
import { cloudPost, cloudSessionSchema } from './cloudSession'
import { isTrustedRelayOrigin } from './relayOrigins'

// Reserve transit time within the relay's six-second matching window.
const workBudgetMs = 5500
const ticket = z.strictObject({ origin: z.string(), ticket: privateNetworkSecretSchema, expiresAt: z.iso.datetime() })
const protocol = 'lexora-relay-v1'

interface WorkRequest {
  id: string
  control: Duplex
  origin: string
}

function monitor(socket: Duplex, open: (id: string) => void): Promise<void> {
  return new Promise((resolve) => {
    const timeout = setTimeout(() => socket.destroy(), 25_000).unref()
    let readingId = false
    function read() {
      while (!socket.destroyed) {
        const frame = socket.read(readingId ? 16 : 1) as Buffer | null
        if (!frame)
          return
        if (readingId && frame.length === 16) {
          readingId = false
          open(frame.toString('hex'))
        }
        else if (!readingId && frame[0] === 0) {
          timeout.refresh()
          if (!socket.write(frame))
            socket.destroy()
        }
        else if (!readingId && frame[0] === 1) {
          readingId = true
        }
        else {
          socket.destroy()
        }
      }
    }
    socket.once('close', () => {
      clearTimeout(timeout)
      socket.off('readable', read)
      resolve()
    })
    socket.on('readable', read)
    read()
  })
}

export class RelayHost {
  readonly #tunnels = new Set<Duplex>()
  readonly #stop = new AbortController()
  readonly #session: CloudSession
  readonly #onExpired?: () => void
  readonly #identity: { serviceId: string, profileId: string }
  readonly #accept: (socket: Duplex, node: string) => void
  #state: RelayStatus['state'] = 'connecting'
  #generation?: AbortController
  #control?: Duplex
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
    return { state: this.#state, tunnels: this.#tunnels.size }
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
    this.#control?.destroy()
    this.#control = undefined
    for (const socket of this.#tunnels) socket.destroy()
    this.#tunnels.clear()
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

  async #connect(signal: AbortSignal, work?: WorkRequest) {
    const issued = ticket.parse(await cloudPost('/v1/relay/tickets', { role: 'host', ...this.#identity }, this.#session.token, signal))
    if (signal.aborted || work?.control.destroyed)
      throw new Error('RELAY_DISCONNECTED')
    if (!isTrustedRelayOrigin(issued.origin) || (work && issued.origin !== work.origin)) {
      work?.control.destroy()
      throw new Error('RELAY_ORIGIN')
    }
    const { socket, headers } = await upgrade(`${issued.origin}/v1/tunnel`, {
      protocol,
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      headers: { authorization: `Bearer ${issued.ticket}`, ...(work ? { 'x-lexora-request': work.id } : {}) },
    })
    socket.on('error', () => socket.destroy())
    socket.once('end', () => socket.destroy())
    if (signal.aborted || socket.destroyed || headers.upgrade !== protocol) {
      socket.destroy()
      throw new Error('RELAY_PROTOCOL')
    }
    return { socket, origin: issued.origin }
  }

  async #open(signal: AbortSignal, request: WorkRequest) {
    let tunnel: Duplex | undefined
    try {
      const { socket, origin } = await this.#connect(signal, request)
      if (signal.aborted || request.control !== this.#control || request.control.destroyed || this.#tunnels.size >= 24) {
        socket.destroy()
        return
      }
      tunnel = socket
      this.#tunnels.add(socket)
      socket.once('close', () => this.#tunnels.delete(socket))
      this.#accept(socket, new URL(origin).host)
    }
    catch (error) {
      tunnel?.destroy()
      if (!signal.aborted && error instanceof Error && error.message === 'CLOUD_UNAUTHORIZED')
        this.#expire()
    }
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
        const { socket: control, origin } = await this.#connect(active)
        if (active.aborted || control.destroyed) {
          control.destroy()
          throw new Error('RELAY_DISCONNECTED')
        }
        this.#control = control
        this.#state = 'online'
        const started = Date.now()
        let pending = 0
        await monitor(control, (id) => {
          if (pending >= 8)
            return
          pending++
          const work = AbortSignal.any([active, AbortSignal.timeout(workBudgetMs)])
          void this.#open(work, { id, control, origin }).finally(() => pending--)
        })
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
