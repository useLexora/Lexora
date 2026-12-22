import type { Duplex } from 'node:stream'
import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { Agent, buildConnector, getGlobalDispatcher, setGlobalDispatcher } from 'undici'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RelayHost } from '../RelayHost'

const identity = { serviceId: 'service', profileId: 'profile' }
const ping = Buffer.from('0002000100000000fedcba98', 'hex')
const pong = Buffer.from('0002000200000000fedcba98', 'hex')
const open = Buffer.from('000100010000000100000000', 'hex')
let cleanup: () => Promise<void>

afterEach(async () => {
  await cleanup?.()
})

async function fixture(status = 200, lifetime = 60_000, origin = 'https://relay.uselexora.app') {
  const auth = { origin: 'https://cloud.uselexora.app', token: 't'.repeat(43), login: 'test', expiresAt: new Date(Date.now() + lifetime).toISOString() } as const
  const controls: Duplex[] = []
  const tickets = new Map<string, string>()
  const received: Buffer[][] = []
  const frames: Buffer[] = []
  const state = { status, origin, issuing: 0, hold: false, protocol: 'lexora-relay-v2', upgrades: 0, expired: 0 }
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
    tickets.set(ticket, state.origin)
    response.end(JSON.stringify({ origin: state.origin, ticket, expiresAt: auth.expiresAt }))
  })
  server.on('upgrade', (request, socket) => {
    state.upgrades++
    socket.on('error', () => socket.destroy())
    const token = request.headers.authorization?.match(/^Bearer (.+)$/)?.[1]
    if (request.method !== 'GET' || request.httpVersion !== '1.1' || request.url !== '/v2/tunnel' || request.headers.connection?.toLowerCase() !== 'upgrade' || request.headers.upgrade !== 'lexora-relay-v2' || request.headers['x-lexora-request'] || !token || tickets.get(token) !== `https://${request.headers.host}` || !tickets.delete(token)) {
      socket.destroy()
      return
    }
    controls.push(socket)
    socket.on('data', (chunk: Buffer) => frames.push(chunk))
    if (!state.hold) {
      const accepted = Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${state.protocol}\r\n\r\n`)
      socket.write(Buffer.concat([accepted, ping]))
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
  const streams: Duplex[] = []
  const host = new RelayHost(auth, identity, (socket, node) => {
    nodes.push(node)
    streams.push(socket)
    const chunks: Buffer[] = []
    received.push(chunks)
    socket.on('data', (chunk: Buffer) => chunks.push(chunk))
  }, () => state.expired++)
  cleanup = async () => {
    host.close()
    setGlobalDispatcher(original)
    for (const socket of controls) socket.destroy()
    await dispatcher.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  return { host, controls, received, frames, state, nodes, streams }
}

describe('relayHost', () => {
  it('multiplexes immediate TLS data on one ticket and rediscovers the node only after disconnect', async () => {
    const { host, controls, received, frames, state, nodes, streams } = await fixture(200, 60_000, 'https://a.relay.uselexora.app')
    expect(host.status()).toEqual({ state: 'connecting', tunnels: 0 })
    await vi.waitFor(() => expect(Buffer.concat(frames)).toEqual(pong))
    expect(host.status()).toEqual({ state: 'online', tunnels: 0 })
    const second = Buffer.from('000100010000000300000000', 'hex')
    const data = Buffer.from('0000000000000003000000041603010300000000000000010000000416030101', 'hex')
    controls[0]!.write(second.subarray(0, 5))
    controls[0]!.write(Buffer.concat([second.subarray(5), open, data]))
    await vi.waitFor(() => expect(received.map(chunks => Buffer.concat(chunks))).toEqual([Buffer.from([22, 3, 1, 3]), Buffer.from([22, 3, 1, 1])]))
    expect(nodes).toEqual(['a.relay.uselexora.app', 'a.relay.uselexora.app'])
    expect(state).toMatchObject({ issuing: 1, upgrades: 1 })
    expect(host.status()).toEqual({ state: 'online', tunnels: 2 })
    state.origin = `https://${'x'.repeat(30)}-9.relay.uselexora.app`
    controls[0]!.destroy()
    await vi.waitFor(() => expect(host.status()).toEqual({ state: 'offline', tunnels: 0 }))
    expect(streams.every(s => s.destroyed)).toBe(true)
    await vi.waitFor(() => expect(host.status()).toEqual({ state: 'online', tunnels: 0 }), { timeout: 3000 })
    controls[1]!.write(open)
    await vi.waitFor(() => expect(nodes[2]).toBe(new URL(state.origin).host))
    expect(state).toMatchObject({ issuing: 2, upgrades: 2 })
  })

  it('aborts the in-flight upgrade on close', async () => {
    const { host, controls, streams, state } = await fixture()
    state.hold = true
    await vi.waitFor(() => expect(controls).toHaveLength(1))
    host.close()
    await vi.waitFor(() => expect(controls[0]!.readableEnded || controls[0]!.destroyed).toBe(true))
    expect(host.status()).toEqual({ state: 'offline', tunnels: 0 })
    expect(streams).toHaveLength(0)
  })

  it('rejects a 101 for another protocol without treating it as an expired login', async () => {
    const { host, controls, frames, state } = await fixture()
    state.protocol = 'other'
    await vi.waitFor(() => expect(host.status()).toEqual({ state: 'offline', tunnels: 0 }))
    expect(controls).toHaveLength(1)
    expect(frames).toHaveLength(0)
    expect(state.expired).toBe(0)
  })

  it('closes live streams on pause and resumes only with a fresh host ticket', async () => {
    const { host, controls, state, streams } = await fixture()
    await vi.waitFor(() => expect(host.status().state).toBe('online'))
    controls[0]!.write(open)
    await vi.waitFor(() => expect(host.status().tunnels).toBe(1))
    state.status = 403
    host.pause()
    expect(host.status()).toEqual({ state: 'paused', tunnels: 0 })
    expect(streams[0]!.destroyed).toBe(true)
    await vi.waitFor(() => expect(state.issuing).toBe(2), { timeout: 2500 })
    expect(host.status()).toEqual({ state: 'paused', tunnels: 0 })
    expect(controls).toHaveLength(1)
    state.status = 200
    await vi.waitFor(() => expect(host.status()).toEqual({ state: 'online', tunnels: 0 }), { timeout: 3500 })
    expect(controls).toHaveLength(2)
    expect(state.issuing).toBe(3)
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

  it('does not open a tunnel with an expired session', async () => {
    const { host, state } = await fixture(200, -1)
    expect(host.status()).toEqual({ state: 'expired', tunnels: 0 })
    expect(state.issuing).toBe(0)
  })

  it('closes live streams when the login expires', async () => {
    const { host, controls, state, streams } = await fixture(200, 600)
    await vi.waitFor(() => expect(host.status().state).toBe('online'))
    controls[0]!.write(open)
    await vi.waitFor(() => expect(host.status().tunnels).toBe(1))
    await vi.waitFor(() => expect(host.status()).toEqual({ state: 'expired', tunnels: 0 }))
    expect(streams[0]!.destroyed).toBe(true)
    expect(state.expired).toBe(1)
  })

  it('expires the session on 401 when reconnecting', async () => {
    const { host, controls, state } = await fixture()
    await vi.waitFor(() => expect(host.status().state).toBe('online'))
    state.status = 401
    controls[0]!.destroy()
    await vi.waitFor(() => expect(host.status()).toEqual({ state: 'expired', tunnels: 0 }), { timeout: 3000 })
    expect(state.issuing).toBe(2)
    expect(state.expired).toBe(1)
  })
})
