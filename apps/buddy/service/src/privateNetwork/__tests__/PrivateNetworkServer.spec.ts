import type { DatabaseSync } from 'node:sqlite'
import type { PrivateNetworkServerOptions } from '../PrivateNetworkServer'
import { Buffer } from 'node:buffer'
import { createHash, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:https'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkServerIdentity } from 'node:tls'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { PRIVATE_NETWORK_LIMITS as limits } from '../../../../shared/privateNetwork/limits'
import { deviceBearer } from '../../../../shared/privateNetwork/pairing'
import { ProductConnection } from '../../productProtocol/ProductConnection'
import { openBuddyMigrationCandidate } from '../../storage/database'
import { DeviceAuthorizationService } from '../DeviceAuthorizationService'
import { PrivateNetworkServer } from '../PrivateNetworkServer'
import { isPrivateNetworkAddress, loadPrivateNetworkTlsIdentity } from '../PrivateNetworkTlsIdentity'

const directories: string[] = []
const databases: DatabaseSync[] = []
const servers: PrivateNetworkServer[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close()
  for (const database of databases.splice(0)) {
    if (database.isOpen)
      database.close()
  }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
async function fixture(bytes?: PrivateNetworkServerOptions['bytes']) {
  const directory = mkdtempSync(join(tmpdir(), 'lexora-private-network-'))
  directories.push(directory)
  const database = openBuddyMigrationCandidate({ databasePath: join(directory, 'buddy.sqlite3') })
  databases.push(database)
  database.exec('UPDATE storage_profile SET authority = \'sqlite\', migration_state = \'ready\'')
  let stored: unknown | null = null
  const secrets = { read: async () => stored, write: async (_id: string, value: unknown) => {
    stored = structuredClone(value)
  } }
  const tls = await loadPrivateNetworkTlsIdentity({ database, profileId: 'profile', secrets, addresses: ['127.0.0.1'] })
  const auth = new DeviceAuthorizationService({ database, serviceId: 'service', profileId: 'profile', serviceInstanceId: 'instance' })
  const server = new PrivateNetworkServer({ auth, identity: { serviceId: 'service', profileId: 'profile' }, tls, bytes, endpoints: () => [], connect: (identity, transport) => new ProductConnection({ ...transport, context: auth.context(identity), assertCurrent: () => auth.assertCurrent(identity), phase: () => 'ready', handlers: { 'conversations.list': { handle: () => ({ items: [], nextCursor: null }) } } }) })
  servers.push(server)
  const endpoint = await server.listen('127.0.0.1', 0, 'lan')
  const call = (path: string, body?: unknown, bearer?: string, pin = tls.spkiPin, origin = endpoint) => new Promise<{ status: number, body: any }>((resolve, reject) => {
    const payload = Buffer.isBuffer(body) ? body : body === undefined ? undefined : JSON.stringify(body)
    const req = request(`${origin}${path}`, { method: Buffer.isBuffer(payload) ? 'PUT' : payload === undefined ? 'GET' : 'POST', ca: tls.certificate, checkServerIdentity: (host, cert) => {
      const failure = checkServerIdentity(host, cert)
      if (failure)
        return failure
      const actual = `sha256/${createHash('sha256').update(new X509Certificate(cert.raw).publicKey.export({ format: 'der', type: 'spki' })).digest('base64')}`
      return actual === pin ? undefined : new Error('PIN_MISMATCH')
    }, headers: { ...(payload ? { 'Content-Type': Buffer.isBuffer(payload) ? 'application/octet-stream' : 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}), ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) } }, (response) => {
      let value = ''
      response.setEncoding('utf8')
      response.on('data', chunk => value += chunk)
      response.on('end', () => resolve({ status: response.statusCode!, body: value ? JSON.parse(value) : null }))
    })
    req.on('error', reject)
    req.end(payload)
  })
  return { database, secrets, tls, auth, server, endpoint, call }
}

async function relayFixture(f: Awaited<ReturnType<typeof fixture>>, node = 'relay.example.test') {
  const relay = createServer(socket => f.server.acceptRelay(socket, node))
  relay.listen(0, '127.0.0.1')
  await once(relay, 'listening')
  const address = relay.address()
  if (!address || typeof address === 'string')
    throw new Error('Missing relay address')
  const origin = `https://127.0.0.1:${address.port}`
  const viaRelay = (path: string, body?: unknown, token?: string) => f.call(path, body, token, f.tls.spkiPin, origin)
  return { origin, viaRelay, close: () => relay.close() }
}

function pairedDevice(f: Awaited<ReturnType<typeof fixture>>) {
  const { serviceId, profileId, issuerInstanceId, ticketId, ticketSecret } = f.auth.issue(f.endpoint, f.tls.spkiPin)
  const pairing = { serviceId, profileId, issuerInstanceId, ticketId, ticketSecret }
  const { attemptId, recoverySecret } = f.auth.prepare({ ...pairing, deviceName: 'Mobile' })
  const credential = f.auth.redeem({ ...pairing, attemptId, recoverySecret })
  const token = deviceBearer(credential)
  f.auth.confirm(token)
  return token
}

describe('private TLS transport', () => {
  it('reuses its protected key across certificates and rejects missing keys or public bindings', async () => {
    const f = await fixture()
    const renewed = await loadPrivateNetworkTlsIdentity({ database: f.database, profileId: 'profile', secrets: f.secrets, addresses: ['127.0.0.1', '::1'] })
    expect(renewed.spkiPin).toBe(f.tls.spkiPin)
    expect(new X509Certificate(renewed.certificate).checkIP('::1')).toBe('::1')
    await f.secrets.write('', null)
    await expect(loadPrivateNetworkTlsIdentity({ database: f.database, profileId: 'profile', secrets: f.secrets, addresses: ['127.0.0.1'] })).rejects.toThrow('TLS_IDENTITY_UNAVAILABLE')
    expect(['0.0.0.0', '::', '8.8.8.8', 'example.com', '127.0.0.1.example.com'].map(isPrivateNetworkAddress)).toEqual([false, false, false, false, false])
    expect(['127.0.0.1', '10.0.0.2', '192.168.1.2', '100.100.1.1', '::1', 'fd00::1'].every(isPrivateNetworkAddress)).toBe(true)
  })

  it('requires existing device trust on a relay and rejects pairing and revoked credentials', async () => {
    const f = await fixture()
    const { viaRelay, close } = await relayFixture(f)
    try {
      const { serviceId, profileId, issuerInstanceId, ticketId, ticketSecret } = f.auth.issue(f.endpoint, f.tls.spkiPin)
      const pairing = { serviceId, profileId, issuerInstanceId, ticketId, ticketSecret }
      const prepare = { ...pairing, deviceName: 'Mobile' }
      expect((await viaRelay('/v1/connection-info')).status).toBe(403)
      expect((await viaRelay('/v1/pairing/prepare', prepare)).status).toBe(403)
      expect((await viaRelay('/v1/pairing/pin', f.auth.pairingPin(ticketId))).status).toBe(403)
      expect((await viaRelay('/v1/device')).status).toBe(401)
      const { attemptId, recoverySecret } = f.auth.prepare(prepare)
      expect((await viaRelay('/v1/pairing/redeem', { ...pairing, attemptId, recoverySecret })).status).toBe(403)
      const credentials = f.auth.redeem({ ...pairing, attemptId, recoverySecret })
      expect((await viaRelay('/v1/pairing/recover', { serviceId, profileId, attemptId, recoverySecret })).status).toBe(403)
      const token = deviceBearer(credentials)
      expect((await viaRelay('/v1/pairing/confirm', {}, token)).status).toBe(403)
      expect((await viaRelay('/v1/device', undefined, token)).status).toBe(401)
      f.auth.confirm(token)
      expect((await viaRelay('/v1/device', undefined, token)).body).toMatchObject({ deviceId: credentials.deviceId, state: 'active' })
      f.auth.revoke(credentials.deviceId)
      expect((await viaRelay('/v1/device', undefined, token)).status).toBe(401)
    }
    finally {
      close()
    }
  })

  it('exchanges a PIN exactly once over HTTPS, sharing the resulting QR with the scanner', async () => {
    const f = await fixture()
    const qr = f.auth.issue(f.endpoint, f.tls.spkiPin)
    const pin = f.auth.pairingPin(qr.ticketId)
    expect((await f.call('/v1/pairing/pin', { pin: Number(pin.pin) })).status).toBe(400)
    const attempts = await Promise.all([f.call('/v1/pairing/pin', pin), f.call('/v1/pairing/pin', pin)])
    expect(attempts).toContainEqual({ status: 200, body: qr })
    expect(attempts).toContainEqual({ status: 400, body: { error: 'PAIRING_UNAVAILABLE' } })
    const { serviceId, profileId, issuerInstanceId, ticketId, ticketSecret } = qr
    const context = { serviceId, profileId, issuerInstanceId, ticketId, ticketSecret }
    const a = f.auth.prepare({ ...context, deviceName: 'PIN' })
    const b = f.auth.prepare({ ...context, deviceName: 'QR' })
    f.auth.redeem({ ...context, attemptId: a.attemptId, recoverySecret: a.recoverySecret })
    expect(() => f.auth.redeem({ ...context, attemptId: b.attemptId, recoverySecret: b.recoverySecret })).toThrow('PAIRING_USED')
  })

  it('allows a relay-only v3 PIN, recovery and confirmation without disclosing connection information', async () => {
    const f = await fixture()
    const { viaRelay, close } = await relayFixture(f)
    try {
      const qr = f.auth.issue(undefined, f.tls.spkiPin, undefined, true)
      const pin = f.auth.pairingPin(qr.ticketId)
      expect(await viaRelay('/v1/pairing/pin', pin)).toEqual({ status: 200, body: qr })
      expect((await f.call('/v1/pairing/pin', pin)).status).toBe(400)
      const { serviceId, profileId, issuerInstanceId, ticketId, ticketSecret } = qr
      const context = { serviceId, profileId, issuerInstanceId, ticketId, ticketSecret }
      const prepared = await viaRelay('/v1/pairing/prepare', { ...context, deviceName: 'Relay' })
      expect(prepared.status).toBe(200)
      const { attemptId, recoverySecret } = prepared.body
      const redeemed = await viaRelay('/v1/pairing/redeem', { ...context, attemptId, recoverySecret })
      expect(redeemed.status).toBe(200)
      const recovered = await viaRelay('/v1/pairing/recover', { serviceId, profileId, attemptId, recoverySecret })
      expect(recovered.status).toBe(200)
      expect(recovered.body.deviceId).toBe(redeemed.body.deviceId)
      const token = deviceBearer(recovered.body)
      expect((await viaRelay('/v1/pairing/confirm', {}, token)).body.state).toBe('active')
      expect((await viaRelay('/v1/device/endpoints', undefined, token)).body).toEqual({ endpoints: [] })
      expect((await viaRelay('/v1/connection-info', undefined, token)).status).toBe(403)
      expect((await viaRelay('/v1/device', undefined, deviceBearer(redeemed.body))).status).toBe(200)
    }
    finally { close() }
  })

  it('leaves HTTP capacity for queued downloads and device requests when all transfer slots are occupied', async () => {
    const full = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let active = 0
    const f = await fixture(async (request, response) => {
      if (request.url === '/v1/resources/active') {
        if (++active === limits.resourceStreams)
          full.resolve()
        await release.promise
      }
      response.writeHead(204).end()
      return true
    })
    const token = pairedDevice(f)
    const downloads = Array.from({ length: limits.resourceStreams }, () => f.call('/v1/resources/active', undefined, token))
    try {
      await full.promise
      expect((await f.call('/v1/resources/queued', undefined, token)).status).toBe(204)
      expect((await f.call('/v1/device', undefined, token)).status).toBe(200)
    }
    finally {
      release.resolve()
      await Promise.all(downloads)
    }
  })

  it('limits relay traffic by authenticated device, separating full-size attachment transfers and anonymous pairing', async () => {
    let received = 0
    const f = await fixture(async (request, response) => {
      if (request.url !== '/v1/uploads/file' || request.method !== 'PUT')
        return false
      for await (const part of request) received += part.length
      response.writeHead(204).end()
      return true
    })
    const { viaRelay, close } = await relayFixture(f)
    try {
      const first = pairedDevice(f)
      const second = pairedDevice(f)
      for (let i = 0; i < limits.pairingRequestsPerMinute; i++)
        expect((await viaRelay('/v1/pairing/pin', { pin: '00000000' })).status).toBe(400)
      expect((await viaRelay('/v1/pairing/pin', { pin: '00000000' })).status).toBe(429)
      for (let i = 0; i < limits.requestsPerMinute; i++)
        expect((await viaRelay('/v1/device', undefined, first)).status).toBe(200)
      expect((await viaRelay('/v1/device', undefined, first)).status).toBe(429)
      expect((await viaRelay('/v1/device', undefined, second)).status).toBe(200)
      const chunk = Buffer.alloc(limits.uploadChunkBytes)
      for (let i = 0; i < limits.uploadBytes / chunk.length; i++)
        expect((await viaRelay('/v1/uploads/file', chunk, first)).status).toBe(204)
      expect(received).toBe(limits.uploadBytes)
    }
    finally { close() }
  }, 30_000)

  it('reports only live RPC routes per device across overlapping connections and listener changes', async () => {
    const f = await fixture()
    const relay = await relayFixture(f)
    const phone = pairedDevice(f)
    const tablet = pairedDevice(f)
    const phoneId = f.auth.authenticate(phone).deviceId
    const tabletId = f.auth.authenticate(tablet).deviceId
    const viaRelay = { channel: 'relay', node: 'relay.example.test' }
    async function open(origin: string, token: string) {
      const socket = new WebSocket(`${origin.replace('https:', 'wss:')}/v1/rpc`, { ca: f.tls.certificate, headers: { Authorization: `Bearer ${token}` } })
      await once(socket, 'open')
      return socket
    }
    try {
      expect((await relay.viaRelay('/v1/device', undefined, phone)).status).toBe(200)
      expect(f.server.deviceRoutes().size).toBe(0)
      const first = await open(f.endpoint, phone)
      await open(f.endpoint, phone)
      await open(relay.origin, tablet)
      expect(f.server.deviceRoutes()).toEqual(new Map([[phoneId, [{ channel: 'lan' }]], [tabletId, [viaRelay]]]))
      first.close()
      await once(first, 'close')
      const tunnel = await open(relay.origin, phone)
      expect(f.server.deviceRoutes().get(phoneId)).toEqual([{ channel: 'lan' }, viaRelay])
      await f.server.unlisten('127.0.0.1')
      await expect.poll(() => f.server.deviceRoutes().get(phoneId)).toEqual([viaRelay])
      const tailscale = await f.server.listen('127.0.0.1', 0, 'tailscale')
      await open(tailscale, phone)
      tunnel.close()
      await expect.poll(() => f.server.deviceRoutes().get(phoneId)).toEqual([{ channel: 'tailscale' }])
      f.auth.revoke(phoneId)
      expect(f.server.deviceRoutes()).toEqual(new Map([[tabletId, [viaRelay]]]))
      const next = await relayFixture(f, 'other.relay.example.test')
      try {
        const other = pairedDevice(f)
        await open(next.origin, other)
        expect(f.server.deviceRoutes().get(f.auth.authenticate(other).deviceId)).toEqual([{ channel: 'relay', node: 'other.relay.example.test' }])
        expect(f.server.deviceRoutes().get(tabletId)).toEqual([viaRelay])
      }
      finally { next.close() }
    }
    finally { relay.close() }
  })

  it('returns 429 rather than an authorization failure when the WebSocket slot limit is reached', async () => {
    const f = await fixture()
    const token = pairedDevice(f)
    const connect = () => new WebSocket(`${f.endpoint.replace('https:', 'wss:')}/v1/rpc`, { ca: f.tls.certificate, headers: { Authorization: `Bearer ${token}` } })
    const sockets = Array.from({ length: limits.connectionsPerDevice }, connect)
    await Promise.all(sockets.map(socket => once(socket, 'open')))
    const extra = connect()
    const [, response] = await once(extra, 'unexpected-response')
    response.resume()
    expect(response.statusCode).toBe(429)
    expect((await f.call('/v1/device', undefined, token)).status).toBe(200)
    for (const socket of sockets) socket.terminate()
  })

  it('uses one authenticated HTTPS/WSS identity, activates only after confirm and closes revoked connections', async () => {
    const f = await fixture()
    const qr = f.auth.issue(f.endpoint, f.tls.spkiPin)
    const { serviceId, profileId, issuerInstanceId, ticketId, ticketSecret } = qr
    const context = { serviceId, profileId, issuerInstanceId, ticketId, ticketSecret }
    await expect(f.call('/v1/pairing/prepare', { ...context, deviceName: 'Wrong pin' }, undefined, `sha256/${'B'.repeat(43)}=`)).rejects.toThrow('PIN_MISMATCH')
    expect(f.database.prepare('SELECT count(*) AS n FROM pairing_attempts').get()!.n).toBe(0)
    expect((await f.call('/v1/pairing/redeem')).status).toBe(400)
    const prepared = await f.call('/v1/pairing/prepare', { ...context, deviceName: 'Native fixture' })
    expect(prepared.status).toBe(200)
    const redeemed = await f.call('/v1/pairing/redeem', { ...context, attemptId: prepared.body.attemptId, recoverySecret: prepared.body.recoverySecret })
    const bearer = deviceBearer(redeemed.body)
    expect((await f.call('/v1/device', undefined, bearer)).status).toBe(401)
    const profile = { platform: 'android', manufacturer: 'Example', model: 'Test Phone', osVersion: '15', appVersion: '0.1.0-beta.1' }
    expect((await f.call('/v1/device/profile', profile, bearer)).status).toBe(401)
    expect((await f.call('/v1/pairing/confirm', {}, bearer)).body.state).toBe('active')
    expect(f.auth.list()[0]).not.toHaveProperty('profile')
    expect((await f.call('/v1/device/profile', { ...profile, serialNumber: 'not-collected' }, bearer)).status).toBe(400)
    expect((await f.call('/v1/device/profile', profile, bearer)).status).toBe(204)
    expect(f.auth.list()[0]).toMatchObject({ deviceId: redeemed.body.deviceId, name: 'Native fixture', profile })
    expect((await f.call('/v1/device', undefined, bearer)).body).not.toHaveProperty('profile')
    const socket = new WebSocket(`${f.endpoint.replace('https:', 'wss:')}/v1/rpc`, { ca: f.tls.certificate, headers: { Authorization: `Bearer ${bearer}` } })
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve)
      socket.once('error', reject)
    })
    const receive = () => new Promise<any>((resolve, reject) => {
      socket.once('message', data => resolve(JSON.parse(data.toString())))
      socket.once('error', reject)
    })
    let response = receive()
    socket.send(JSON.stringify({ jsonrpc: '2.0', id: 'before', method: 'conversations.list', params: {} }))
    expect(await response).toMatchObject({ error: { code: 'NOT_INITIALIZED' } })
    response = receive()
    socket.send(JSON.stringify({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocol: { major: 1, minMinor: 1, maxMinor: 1 }, client: { kind: 'desktop', version: 'fixture' }, supportedContentKinds: [], supportedReviewKinds: [] } }))
    expect(await response).toMatchObject({ result: { deviceId: redeemed.body.deviceId, profileId: 'profile' } })
    response = receive()
    socket.send(JSON.stringify({ jsonrpc: '2.0', id: 'list', method: 'conversations.list', params: {} }))
    expect(await response).toMatchObject({ result: { items: [], nextCursor: null } })
    const closed = new Promise<void>(resolve => socket.once('close', () => resolve()))
    f.auth.revoke(redeemed.body.deviceId)
    await closed
    expect((await f.call('/v1/device', undefined, bearer)).status).toBe(401)
    expect((await f.call('/v1/device/profile', { ...profile, appVersion: '0.2.0' }, bearer)).status).toBe(401)
    expect(f.auth.list()[0]?.profile).toEqual(profile)
    expect((await f.call('/v1/device?token=forbidden', undefined, bearer)).status).toBe(400)
  })
})
