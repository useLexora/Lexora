import type { Duplex } from 'node:stream'
import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { Agent, buildConnector, getGlobalDispatcher, setGlobalDispatcher } from 'undici'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RelayHost } from '../RelayHost'

const identity = { serviceId: 'service', profileId: 'profile' }
const accepted = Buffer.from('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: lexora-relay-v1\r\n\r\n')
let cleanup: () => Promise<void>

afterEach(async () => {
  await cleanup?.()
})

async function fixture(status = 200, lifetime = 60_000, origin = 'https://relay.uselexora.app') {
  const auth = { origin: 'https://cloud.uselexora.app', token: 't'.repeat(43), login: 'test', expiresAt: new Date(Date.now() + lifetime).toISOString() } as const
  const controls: Duplex[] = []
  const work = new Map<string, Duplex>()
  const tickets = new Map<string, string>()
  const received: Buffer[][] = []
  const pongs: Buffer[] = []
  const state = { status, origin, issuing: 0, hold: false, issueDelay: 0, upgrades: 0 }
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const part of request) body += part
    if (request.headers.host !== 'cloud.uselexora.app' || request.method !== 'POST' || request.url !== '/v1/relay/tickets' || request.headers.authorization !== `Bearer ${auth.token}` || body !== JSON.stringify({ role: 'host', ...identity })) {
      response.writeHead(400).end()
      return
    }
    state.issuing++
    if (state.status !== 200) {
      response.writeHead(state.status).end()
      return
    }
    const ticket = String(state.issuing).padStart(43, 'a')
    const issuedOrigin = state.origin
    tickets.set(ticket, issuedOrigin)
    if (state.issueDelay)
      await delay(state.issueDelay)
    response.end(JSON.stringify({ origin: issuedOrigin, ticket, expiresAt: auth.expiresAt }))
  })
  server.on('upgrade', (request, socket) => {
    state.upgrades++
    socket.on('error', () => socket.destroy())
    const id = request.headers['x-lexora-request']
    const token = request.headers.authorization?.slice(7)
    if (request.url !== '/v1/tunnel' || request.headers.upgrade !== 'lexora-relay-v1' || !token || tickets.get(token) !== `https://${request.headers.host}` || !tickets.delete(token)) {
      socket.destroy()
      return
    }
    if (typeof id === 'string') {
      work.set(id, socket)
      if (!state.hold)
        socket.write(Buffer.concat([accepted, Buffer.from([22, 3, 1, Number.parseInt(id.slice(0, 2), 16)])]))
    }
    else {
      controls.push(socket)
      socket.on('data', (chunk: Buffer) => pongs.push(chunk))
      socket.write(Buffer.concat([accepted, Buffer.from([0])]))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('Missing loopback address')
  const original = getGlobalDispatcher()
  const connect = buildConnector({})
  const dispatcher = new Agent({ connect: (options, callback) => connect({ ...options, hostname: '127.0.0.1', port: String(address.port), protocol: 'http:' }, callback) })
  setGlobalDispatcher(dispatcher)
  const nodes: string[] = []
  const host = new RelayHost(auth, identity, (socket, node) => {
    nodes.push(node)
    const chunks: Buffer[] = []
    received.push(chunks)
    socket.on('data', (chunk: Buffer) => chunks.push(chunk))
  })
  cleanup = async () => {
    host.close()
    setGlobalDispatcher(original)
    for (const socket of [...controls, ...work.values()]) socket.destroy()
    await dispatcher.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  return { host, controls, work, received, pongs, state, nodes }
}

describe('relayHost', () => {
  it('keeps one control, handles split and coalesced requests, and passes raw TLS bytes only to work sockets', async () => {
    const { host, controls, work, received, pongs, state } = await fixture()
    expect(host.status()).toEqual({ state: 'connecting', tunnels: 0 })
    await vi.waitFor(() => expect(Buffer.concat(pongs)).toEqual(Buffer.from([0])))
    expect(host.status()).toEqual({ state: 'online', tunnels: 0 })
    expect(state.issuing).toBe(1)
    controls[0]!.write(Buffer.from([1, 10, 10]))
    controls[0]!.write(Buffer.concat([Buffer.alloc(14, 10), Buffer.from([0, 1]), Buffer.alloc(16, 11)]))
    await vi.waitFor(() => expect(Buffer.concat(received.flat()).length).toBe(8))
    expect(Buffer.concat(pongs)).toEqual(Buffer.from([0, 0]))
    expect(received.map(chunks => Buffer.concat(chunks))).toEqual(expect.arrayContaining([Buffer.from([22, 3, 1, 10]), Buffer.from([22, 3, 1, 11])]))
    expect([...work.keys()].sort()).toEqual(['0a'.repeat(16), '0b'.repeat(16)])
    expect(state.issuing).toBe(3)
    expect(controls).toHaveLength(1)
    expect(host.status()).toEqual({ state: 'online', tunnels: 2 })
    work.get('0a'.repeat(16))!.destroy()
    await vi.waitFor(() => expect(host.status()).toEqual({ state: 'online', tunnels: 1 }))
    controls[0]!.destroy()
    await vi.waitFor(() => expect(host.status()).toEqual({ state: 'offline', tunnels: 0 }))
    await vi.waitFor(() => expect(host.status()).toEqual({ state: 'online', tunnels: 0 }), { timeout: 3000 })
    expect(controls).toHaveLength(2)
  })

  it.each(['https://eu-west-1.relay.uselexora.app', 'https://relay.invalid'])('drops a control instead of forwarding its request ID to %s and rediscovers the node', async (origin) => {
    const { host, controls, work, received, state, nodes } = await fixture(200, 60_000, 'https://a.relay.uselexora.app')
    await vi.waitFor(() => expect(host.status().state).toBe('online'))
    state.origin = origin
    controls[0]!.write(Buffer.concat([Buffer.from([1]), Buffer.alloc(16, 10)]))
    await vi.waitFor(() => expect(host.status()).toEqual({ state: 'offline', tunnels: 0 }))
    expect(state.issuing).toBe(2)
    expect(state.upgrades).toBe(1)
    expect(work.size).toBe(0)

    state.origin = `https://${'x'.repeat(30)}-9.relay.uselexora.app`
    await vi.waitFor(() => expect(host.status().state).toBe('online'), { timeout: 3000 })
    expect(controls).toHaveLength(2)
    expect(state.issuing).toBe(3)
    controls[1]!.write(Buffer.concat([Buffer.from([1]), Buffer.alloc(16, 11)]))
    await vi.waitFor(() => expect(Buffer.concat(received.flat())).toEqual(Buffer.from([22, 3, 1, 11])))
    expect([...work.keys()]).toEqual(['0b'.repeat(16)])
    expect(nodes).toEqual([new URL(state.origin).host])
    expect(state.issuing).toBe(4)
    expect(state.upgrades).toBe(3)
  })

  it('keeps the session and accepts the next work request after a temporary ticket failure', async () => {
    const { host, controls, work, state } = await fixture()
    await vi.waitFor(() => expect(host.status().state).toBe('online'))
    state.status = 503
    controls[0]!.write(Buffer.concat([Buffer.from([1]), Buffer.alloc(16, 12)]))
    await vi.waitFor(() => expect(state.issuing).toBe(2))
    state.status = 200
    controls[0]!.write(Buffer.concat([Buffer.from([1]), Buffer.alloc(16, 13)]))
    await vi.waitFor(() => expect(host.status()).toEqual({ state: 'online', tunnels: 1 }))
    expect([...work.keys()]).toEqual(['0d'.repeat(16)])
    expect(state.issuing).toBe(3)
  })

  it('aborts pending work on close, even when the work upgrade has not completed', async () => {
    const { host, controls, work, received, state } = await fixture()
    await vi.waitFor(() => expect(host.status().state).toBe('online'))
    state.hold = true
    controls[0]!.write(Buffer.concat([Buffer.from([1]), Buffer.alloc(16, 12)]))
    await vi.waitFor(() => expect(work.size).toBe(1))
    const pending = work.get('0c'.repeat(16))!
    pending.resume()
    host.close()
    await vi.waitFor(() => expect(pending.readableEnded || pending.destroyed).toBe(true))
    expect(host.status()).toEqual({ state: 'offline', tunnels: 0 })
    expect(received).toHaveLength(0)
  })

  it('shares one deadline across work ticket and upgrade, freeing the slot for the next request', async () => {
    const { host, controls, work, state, received } = await fixture()
    await vi.waitFor(() => expect(host.status().state).toBe('online'))
    state.hold = true
    state.issueDelay = 1500
    const started = performance.now()
    const frame = (id: number) => Buffer.concat([Buffer.from([1]), Buffer.alloc(16, id)])
    controls[0]!.write(Buffer.concat(Array.from({ length: 8 }, (_, i) => frame(i))))
    await vi.waitFor(() => expect(work.size).toBe(8), { timeout: 3500 })
    for (const socket of work.values()) socket.resume()
    await vi.waitFor(() => expect([...work.values()].every(socket => socket.readableEnded || socket.destroyed)).toBe(true), { timeout: 5000 })
    expect(performance.now() - started).toBeLessThan(6500)
    state.issueDelay = 0
    state.hold = false
    controls[0]!.write(frame(9))
    await vi.waitFor(() => expect(received).toHaveLength(1))
    expect(host.status()).toEqual({ state: 'online', tunnels: 1 })
  }, 9000)

  it('closes live tunnels on an account pause and resumes only with a fresh control ticket', async () => {
    const { host, controls, state } = await fixture()
    await vi.waitFor(() => expect(host.status().state).toBe('online'))
    controls[0]!.write(Buffer.concat([Buffer.from([1]), Buffer.alloc(16, 16)]))
    await vi.waitFor(() => expect(host.status().tunnels).toBe(1))
    state.status = 403
    host.pause()
    expect(host.status()).toEqual({ state: 'paused', tunnels: 0 })
    await vi.waitFor(() => expect(state.issuing).toBeGreaterThan(2), { timeout: 2500 })
    expect(host.status()).toEqual({ state: 'paused', tunnels: 0 })
    expect(controls).toHaveLength(1)
    state.status = 200
    await vi.waitFor(() => expect(host.status()).toEqual({ state: 'online', tunnels: 0 }), { timeout: 3500 })
    expect(controls).toHaveLength(2)
  }, 7000)

  it.each([403, 503])('retries a %i pause without expiring the session', async (status) => {
    const { host, state } = await fixture(status)
    await vi.waitFor(() => expect(host.status()).toEqual({ state: status === 403 ? 'paused' : 'offline', tunnels: 0 }))
    state.status = 200
    await vi.waitFor(() => expect(host.status()).toEqual({ state: 'online', tunnels: 0 }), { timeout: 3000 })
  })

  it.each([
    'https://relay.invalid',
    'https://relay.uselexora.app:8443',
    'https://relay.uselexora.app:443',
    'https://relay.uselexora.app/',
    'http://a.relay.uselexora.app',
    'HTTPS://a.relay.uselexora.app',
    'https://A.relay.uselexora.app',
    'https://a.relay.uselexora.app.',
    'https://a.relay.uselexora.app.invalid',
    'https://a.b.relay.uselexora.app',
    'https://.relay.uselexora.app',
    'https://-a.relay.uselexora.app',
    'https://a-.relay.uselexora.app',
    'https://a_b.relay.uselexora.app',
    `https://${'x'.repeat(33)}.relay.uselexora.app`,
    'https://%61.relay.uselexora.app',
    'https://user@a.relay.uselexora.app',
    'https://a.relay.uselexora.app:443',
    'https://a.relay.uselexora.app/path',
    'https://a.relay.uselexora.app?q=1',
    'https://a.relay.uselexora.app#fragment',
    ' https://a.relay.uselexora.app',
    'https://a.relay.uselexora.app\n',
  ])('rejects a ticket naming %j before upgrading', async (origin) => {
    const { host, state } = await fixture(200, 60_000, origin)
    await vi.waitFor(() => expect(host.status().state).toBe('offline'))
    expect(state.issuing).toBe(1)
    expect(state.upgrades).toBe(0)
  })

  it('does not open a control with an expired session', async () => {
    const { host, state } = await fixture(200, -1)
    expect(host.status()).toEqual({ state: 'expired', tunnels: 0 })
    expect(state.issuing).toBe(0)
  })

  it('expires the session if a work ticket is denied with 401', async () => {
    const { host, controls, state } = await fixture()
    await vi.waitFor(() => expect(host.status().state).toBe('online'))
    state.status = 401
    controls[0]!.write(Buffer.concat([Buffer.from([1]), Buffer.alloc(16, 13)]))
    await vi.waitFor(() => expect(host.status()).toEqual({ state: 'expired', tunnels: 0 }))
    expect(state.issuing).toBe(2)
  })
})
