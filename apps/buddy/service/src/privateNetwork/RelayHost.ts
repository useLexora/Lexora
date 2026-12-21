import type { Buffer } from 'node:buffer'
import type { Duplex } from 'node:stream'
import type { relayLoginSchema, RelayStatus } from '../../../shared/privateNetwork/management'
import { setTimeout as delay } from 'node:timers/promises'
import { request, upgrade } from 'undici'
import { z } from 'zod'
import { relayOriginSchema } from '../../../shared/privateNetwork/management'

const token = z.string().regex(/^[\w-]{43}$/)
const session = z.strictObject({ login: z.string().min(3).max(32), token, expiresAt: z.iso.datetime() })
const ticket = z.strictObject({ origin: relayOriginSchema, ticket: token, expiresAt: z.iso.datetime() })
export const relaySessionSchema = session.extend({ origin: relayOriginSchema })
export type RelaySession = z.infer<typeof relaySessionSchema>
const protocol = 'lexora-relay-v1'

export async function relayPost(origin: string, path: string, input: object, bearer?: string, signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(8000)
  const response = await request(`${origin}${path}`, {
    method: 'POST',
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify(input),
  })
  if (response.statusCode < 200 || response.statusCode >= 300) {
    await response.body.dump({ limit: 4096 }).catch(() => {})
    if (response.statusCode === 403)
      throw new Error('RELAY_FORBIDDEN')
    throw new Error(response.statusCode === 401 ? 'RELAY_UNAUTHORIZED' : 'RELAY_UNAVAILABLE')
  }
  if (response.statusCode === 204) {
    await response.body.dump()
    return null
  }
  let text = ''
  for await (const chunk of response.body) {
    text += chunk
    if (text.length > 4096)
      throw new Error('RELAY_INVALID_RESPONSE')
  }
  return JSON.parse(text) as unknown
}

export async function loginRelay({ origin, invitation, login, password }: z.output<typeof relayLoginSchema>): Promise<RelaySession> {
  const path = invitation ? '/v1/auth/register' : '/v1/auth/login'
  const result = session.parse(await relayPost(origin, path, { login, password, invitation }))
  return { ...result, origin }
}

export async function logoutRelay({ origin, token }: RelaySession) {
  await relayPost(origin, '/v1/auth/logout', {}, token)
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
  readonly #session: RelaySession
  readonly #identity: { serviceId: string, profileId: string }
  readonly #accept: (socket: Duplex) => void
  #state: RelayStatus['state'] = 'connecting'
  #control?: Duplex
  #expiry?: ReturnType<typeof setTimeout>

  constructor(auth: RelaySession, identity: { serviceId: string, profileId: string }, accept: (socket: Duplex) => void) {
    this.#session = auth
    this.#identity = identity
    this.#accept = accept
    this.#checkExpiry()
    void this.#listen()
  }

  status(): Pick<RelayStatus, 'state' | 'tunnels'> {
    return { state: this.#state, tunnels: this.#tunnels.size }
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
  }

  async #connect(signal: AbortSignal, id?: string) {
    const { origin, token } = this.#session
    const issued = ticket.parse(await relayPost(origin, '/v1/relay/tickets', { role: 'host', ...this.#identity }, token, signal))
    const { socket, headers } = await upgrade(`${issued.origin}/v1/tunnel`, {
      protocol,
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      headers: { authorization: `Bearer ${issued.ticket}`, ...(id ? { 'x-lexora-request': id } : {}) },
    })
    socket.on('error', () => socket.destroy())
    socket.once('end', () => socket.destroy())
    if (signal.aborted || socket.destroyed || headers.upgrade !== protocol) {
      socket.destroy()
      throw new Error('RELAY_PROTOCOL')
    }
    return socket
  }

  async #open(signal: AbortSignal, id: string) {
    let tunnel: Duplex | undefined
    try {
      const socket = await this.#connect(signal, id)
      if (signal.aborted || !this.#control || this.#control.destroyed || this.#tunnels.size >= 24) {
        socket.destroy()
        return
      }
      tunnel = socket
      this.#tunnels.add(socket)
      socket.once('close', () => this.#tunnels.delete(socket))
      this.#accept(socket)
    }
    catch (error) {
      tunnel?.destroy()
      if (!signal.aborted && error instanceof Error && error.message === 'RELAY_UNAUTHORIZED')
        this.#expire()
    }
  }

  async #listen() {
    const { signal } = this.#stop
    let backoff = 1000
    while (!signal.aborted) {
      const generation = new AbortController()
      const active = AbortSignal.any([signal, generation.signal])
      let paused = false
      try {
        const control = await this.#connect(active)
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
          void this.#open(active, id).finally(() => pending--)
        })
        if (Date.now() - started >= 10_000)
          backoff = 1000
      }
      catch (error) {
        if (!signal.aborted && error instanceof Error && error.message === 'RELAY_UNAUTHORIZED')
          return this.#expire()
        paused = error instanceof Error && error.message === 'RELAY_FORBIDDEN'
      }
      finally {
        generation.abort()
        this.#disconnect(paused ? 'paused' : 'offline')
      }
      if (signal.aborted)
        return
      await delay(backoff, null, { signal, ref: false }).catch(() => {})
      backoff = Math.min(30_000, backoff * 2)
    }
  }
}
