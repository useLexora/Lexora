import type { RuntimeRequestHandler } from '../../../../shared/runtime/rpcPeer'
import type { CloudSession } from '../cloudSession'
import { X509Certificate } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:https'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { deviceBearer } from '../../../../shared/privateNetwork/pairing'
import { openBuddyMigrationCandidate } from '../../storage/database'
import { cloudPost, getCloudAccount, loginCloud, logoutCloud } from '../cloudSession'
import * as addresses from '../privateNetworkAddress'
import { PrivateNetworkController } from '../PrivateNetworkController'

const relay = vi.hoisted(() => ({
  origin: 'https://cloud.uselexora.app' as const,
  login: 'fixture',
  token: 'a'.repeat(43),
  hosts: new Set<object>(),
  expire: () => {},
}))
vi.mock('../cloudSession', async (importOriginal) => {
  const original = await importOriginal<typeof import('../cloudSession')>()
  return {
    ...original,
    loginCloud: vi.fn(async () => session()),
    logoutCloud: vi.fn(async () => {}),
    getCloudAccount: vi.fn(async ({ login, expiresAt }: CloudSession) => ({ login, expiresAt, relayPaused: false })),
    cloudPost: vi.fn(async () => null),
  }
})
vi.mock('../RelayHost', () => ({
  RelayHost: class {
    paused = false

    constructor(_session: CloudSession, _identity: object, _accept: unknown, expire: () => void) {
      relay.hosts.add(this)
      relay.expire = expire
    }

    status() { return this.paused ? { state: 'paused', tunnels: 0 } : { state: 'online', tunnels: 1 } }
    pause() { this.paused = true }
    close() { relay.hosts.delete(this) }
  },
}))

function session(): CloudSession {
  return { origin: relay.origin, login: relay.login, token: relay.token, expiresAt: new Date(Date.now() + 60_000).toISOString() }
}

async function signIn(controller: PrivateNetworkController) {
  await controller.cloudLogin()
  await vi.waitFor(() => expect(controller.status().cloudAccount).not.toBeNull())
  expect(controller.status()).toMatchObject({ cloudAuthorization: null, channels: { relay: false }, relay: null })
}

async function enableRelay(controller: PrivateNetworkController) {
  const { enabled, channels } = controller.status()
  await controller.configure({ enabled, channels: { ...channels, relay: true } })
  await vi.waitFor(() => expect(controller.status().relay?.state).toBe('online'))
}

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  relay.hosts.clear()
})
function fixture(legacy?: { address: string, port: number }) {
  const directory = mkdtempSync(join(tmpdir(), 'lexora-network-controller-'))
  const database = openBuddyMigrationCandidate({ databasePath: join(directory, 'buddy.sqlite3') })
  database.exec('UPDATE storage_profile SET authority = \'sqlite\', migration_state = \'ready\'')
  if (legacy)
    database.prepare('UPDATE private_network_state SET enabled = 1, bind_address = ?, port = ?').run(legacy.address, legacy.port)
  const stored = new Map<string, unknown>()
  const secrets = {
    read: async (id: string) => stored.get(id) ?? null,
    write: async (id: string, value: unknown) => { stored.set(id, structuredClone(value)) },
  }
  const start = (serviceInstanceId: string) => new PrivateNetworkController({
    database,
    serviceId: 'service',
    profileId: 'profile',
    serviceInstanceId,
    openExternal: async () => { throw new Error('Unexpected browser launch') },
    secrets,
    connect: () => { throw new Error('Unexpected product connection') },
  })
  let controller = start('instance')
  const restart = async () => {
    await controller.close()
    controller = start('next')
    await controller.restore()
    return controller
  }
  cleanup.push(async () => {
    await controller.close()
    database.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return { controller, database, stored, secrets, restart }
}
async function freePort() {
  const server = createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('Missing port')
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return address.port
}
function connectionInfo(endpoint: string) {
  return new Promise<number>((resolve, reject) => {
    const req = request(`${endpoint}/v1/connection-info`, { agent: false, rejectUnauthorized: false }, (response) => {
      const certificate = new X509Certificate((response.socket as import('node:tls').TLSSocket).getPeerCertificate().raw)
      if (!certificate.checkIP(new URL(endpoint).hostname.replace(/^\[|\]$/g, ''))) {
        reject(new Error('Certificate does not cover the listener'))
        return
      }
      response.resume()
      resolve(response.statusCode!)
    })
    req.on('error', reject)
    req.end()
  })
}

describe('desktop Cloud accounts', () => {
  it('signs in without incoming access, keeps direct access off, and restores only this profile', async () => {
    const { controller, stored, restart } = fixture()
    const other = { ...session(), login: 'another', token: 'b'.repeat(43) }
    stored.set('cloud:other', other)
    const initial = controller.status()
    await expect(controller.configure({ enabled: true, channels: { ...initial.channels, relay: true } })).rejects.toThrow('INVALID_REQUEST')
    await signIn(controller)
    const signedIn = controller.status()
    expect(signedIn).toEqual({ ...initial, cloudAccount: { login: relay.login, expiresAt: expect.any(String) } })
    expect(JSON.stringify(signedIn)).not.toContain(relay.token)
    expect(relay.hosts.size).toBe(0)
    await expect(controller.cloudLogin()).rejects.toThrow('INVALID_REQUEST')
    const current = await restart()
    expect(current.status()).toEqual(signedIn)
    await current.configure({ enabled: false, channels: { ...signedIn.channels, relay: true } })
    expect(current.status()).toMatchObject({ enabled: false, channels: { relay: true }, relay: null })
    expect(relay.hosts.size).toBe(0)
    await expect(current.cloudLogout()).resolves.toEqual({ confirmed: true })
    expect(current.status()).toMatchObject({ enabled: false, cloudAccount: null, channels: { relay: false } })
    expect(stored.get('cloud:profile')).toBeNull()
    expect(stored.get('cloud:other')).toEqual(other)
  })

  it.each(['NULL', '1', '0'])('only restores relay with an explicit opt-in: %s', async (preference) => {
    const { controller, stored, database } = fixture()
    const existing = session()
    stored.set('cloud:profile', existing)
    database.exec(`UPDATE private_network_state SET enabled = 1, lan_enabled = 0, tailscale_enabled = 0, relay_enabled = ${preference}`)
    await controller.restore()
    const enabled = preference === '1'
    expect(controller.status()).toMatchObject({ cloudAccount: { login: existing.login }, channels: { relay: enabled }, relay: enabled ? { state: 'online' } : null })
    expect(relay.hosts.size).toBe(Number(enabled))
    expect(stored.get('cloud:profile')).toEqual(existing)
  })

  it('keeps a paused or unreachable account, expires on 401 and never re-enables relay on reauthorization', async () => {
    const { controller, stored } = fixture()
    const { endpoint, spkiPin } = await controller.configure({ enabled: true, port: await freePort(), bindAddress: '127.0.0.1' })
    await signIn(controller)
    const existing = controller.status().cloudAccount!
    vi.mocked(getCloudAccount).mockResolvedValueOnce({ ...existing, relayPaused: true }).mockRejectedValueOnce(new Error('CLOUD_UNAVAILABLE'))
    await controller.refreshCloudAccount()
    await controller.refreshCloudAccount()
    expect(controller.status().cloudAccount).toEqual(existing)
    expect(stored.get('cloud:profile')).toMatchObject({ token: relay.token })
    await enableRelay(controller)
    vi.mocked(getCloudAccount).mockRejectedValueOnce(new Error('CLOUD_UNAUTHORIZED'))
    await controller.refreshCloudAccount()
    expect(controller.status()).toMatchObject({ cloudAccount: null, cloudAuthorization: 'required', channels: { relay: false }, endpoint, spkiPin })
    expect(stored.get('cloud:profile')).toBeNull()
    expect(relay.hosts.size).toBe(0)
    await signIn(controller)
    await expect(connectionInfo(endpoint!)).resolves.toBe(200)
  })

  it.each([false, true])('stops offering relay pairing immediately on a Cloud pause, with direct access %s', async (lan) => {
    const { controller, stored } = fixture()
    await controller.configure({ enabled: true, port: await freePort(), bindAddress: '127.0.0.1', channels: { lan, tailscale: false, relay: false } })
    await signIn(controller)
    await enableRelay(controller)
    const previous = controller.status()
    const qr = await controller.issuePairing()
    expect(qr.version).toBe(3)
    vi.mocked(getCloudAccount).mockResolvedValueOnce({ ...previous.cloudAccount!, relayPaused: true })
    await controller.refreshCloudAccount()
    expect(controller.status()).toMatchObject({
      cloudAccount: previous.cloudAccount,
      channels: previous.channels,
      state: lan ? 'listening' : 'unavailable',
      relay: { state: 'paused', tunnels: 0 },
    })
    expect(stored.get('cloud:profile')).toMatchObject({ token: relay.token })
    expect(() => controller.auth.pairingPin(qr.ticketId)).toThrow('PAIRING_UNAVAILABLE')
    if (lan)
      expect(await controller.issuePairing()).toMatchObject({ version: 1, endpoint: previous.endpoint })
    else
      await expect(controller.issuePairing()).rejects.toThrow('PAIRING_UNAVAILABLE')
  })

  it('preserves a paired device and direct listener across offline logout, restart and a new login', async () => {
    const { controller, restart } = fixture()
    vi.spyOn(addresses, 'selectPrivateNetworkAddresses').mockReturnValue({ lan: '127.0.0.1', tailscale: null })
    const { endpoint, spkiPin } = await controller.configure({ enabled: true, port: await freePort() })
    const { serviceId, profileId, issuerInstanceId, ticketId, ticketSecret } = await controller.issuePairing()
    const context = { serviceId, profileId, issuerInstanceId, ticketId, ticketSecret }
    const { attemptId, recoverySecret } = controller.auth.prepare({ ...context, deviceName: 'Phone' })
    const bearer = deviceBearer(controller.auth.redeem({ ...context, attemptId, recoverySecret }))
    controller.auth.confirm(bearer)
    const device = controller.auth.authenticate(bearer)
    await signIn(controller)
    await enableRelay(controller)
    vi.mocked(logoutCloud).mockRejectedValueOnce(new Error('CLOUD_UNAVAILABLE'))
    await expect(controller.cloudLogout()).resolves.toEqual({ confirmed: false })
    expect(controller.status()).toMatchObject({ enabled: true, endpoint, spkiPin, cloudAccount: null, channels: { relay: false } })
    expect(controller.auth.authenticate(bearer)).toEqual(device)
    await expect(connectionInfo(endpoint!)).resolves.toBe(200)
    const current = await restart()
    expect(current.status()).toMatchObject({ cloudAccount: null, endpoint, spkiPin })
    await signIn(current)
    expect(current.auth.authenticate(bearer)).toEqual(device)
  })

  it.each(['logout', '401', 'expiry'])('rejects a PIN-exchanged relay QR on direct prepare and redeem immediately after %s', async (reason) => {
    const { controller, database } = fixture()
    await controller.configure({ enabled: true, port: await freePort(), bindAddress: '127.0.0.1' })
    await signIn(controller)
    await enableRelay(controller)
    const qr = await controller.issuePairing()
    expect(qr).toMatchObject({ version: 3, endpoint: controller.status().endpoint })
    const { serviceId, profileId, issuerInstanceId, ticketId, ticketSecret } = controller.auth.exchangePin(controller.auth.pairingPin(qr.ticketId), true)
    const context = { serviceId, profileId, issuerInstanceId, ticketId, ticketSecret }
    const prepare = { ...context, deviceName: 'Phone' }
    const { attemptId, recoverySecret } = controller.auth.prepare(prepare, true)
    if (reason === 'logout') {
      await controller.cloudLogout()
    }
    else if (reason === '401') {
      vi.mocked(getCloudAccount).mockRejectedValueOnce(new Error('CLOUD_UNAUTHORIZED'))
      await controller.refreshCloudAccount()
    }
    else {
      relay.expire()
      await vi.waitFor(() => expect(controller.status().cloudAccount).toBeNull())
    }
    expect(() => controller.auth.prepare(prepare)).toThrow('PAIRING_UNAVAILABLE')
    expect(() => controller.auth.redeem({ ...context, attemptId, recoverySecret })).toThrow('PAIRING_UNAVAILABLE')
    expect(database.prepare('SELECT state FROM pairing_tickets WHERE id = ?').get(ticketId)?.state).toBe('cancelled')
  })

  it('keeps a direct-only PIN and a completed v3 pairing across Cloud account changes', async () => {
    const { controller, restart } = fixture()
    vi.spyOn(addresses, 'selectPrivateNetworkAddresses').mockReturnValue({ lan: '127.0.0.1', tailscale: null })
    await controller.configure({ enabled: true, port: await freePort() })
    await signIn(controller)
    await enableRelay(controller)
    const { serviceId, profileId, issuerInstanceId, ticketId, ticketSecret } = await controller.issuePairing()
    const context = { serviceId, profileId, issuerInstanceId, ticketId, ticketSecret }
    const { attemptId, recoverySecret } = controller.auth.prepare({ ...context, deviceName: 'Phone' }, true)
    const bearer = deviceBearer(controller.auth.redeem({ ...context, attemptId, recoverySecret }, true))
    controller.auth.confirm(bearer, true)
    const device = controller.auth.authenticate(bearer)
    await controller.configure({ enabled: true, channels: { ...controller.status().channels, relay: false } })
    const direct = await controller.issuePairing()
    expect(direct.version).toBe(1)
    const pin = controller.auth.pairingPin(direct.ticketId)
    await controller.cloudLogout()
    vi.mocked(loginCloud).mockResolvedValueOnce({ ...session(), login: 'different', token: 'n'.repeat(43) })
    await signIn(controller)
    expect(controller.auth.exchangePin(pin)).toEqual(direct)
    const current = await restart()
    expect(current.auth.authenticate(bearer)).toEqual(device)
  })

  it.each(['revoked', 'paused'])('ignores a late %s response or relay expiry for a signed-out account after switching', async (result) => {
    const { controller, stored } = fixture()
    await controller.configure({ enabled: true, channels: { lan: false, tailscale: false, relay: false } })
    await signIn(controller)
    await enableRelay(controller)
    const expire = relay.expire
    const existing = controller.status().cloudAccount!
    const verification = Promise.withResolvers<Awaited<ReturnType<typeof getCloudAccount>>>()
    vi.mocked(getCloudAccount).mockReturnValueOnce(verification.promise)
    const first = controller.refreshCloudAccount()
    const duplicate = controller.refreshCloudAccount()
    await controller.cloudLogout()
    const next = { ...session(), login: 'different', token: 'n'.repeat(43) }
    vi.mocked(loginCloud).mockResolvedValueOnce(next)
    await signIn(controller)
    await enableRelay(controller)
    expire()
    if (result === 'paused')
      verification.resolve({ ...existing, relayPaused: true })
    else
      verification.reject(new Error('CLOUD_UNAUTHORIZED'))
    await Promise.all([first, duplicate])
    expect(getCloudAccount).toHaveBeenCalledTimes(1)
    expect(controller.status()).toMatchObject({ cloudAccount: { login: next.login }, relay: { state: 'online' } })
    expect(stored.get('cloud:profile')).toEqual(next)
    relay.expire()
    await vi.waitFor(() => expect(controller.status()).toMatchObject({ cloudAccount: null, cloudAuthorization: 'required', relay: null }))
  })
})

describe('mobile connection configuration', () => {
  it('filters LAN and Tailscale independently, preserving preferences and the TLS key across restarts', async () => {
    vi.spyOn(addresses, 'selectPrivateNetworkAddresses').mockReturnValue({ lan: '127.0.0.1', tailscale: '::1' })
    const f = fixture()
    const { controller } = f
    const port = await freePort()
    const lan = `https://127.0.0.1:${port}`
    const tailscale = `https://[::1]:${port}`
    const initial = await controller.configure({ enabled: true, port })
    expect(initial).toMatchObject({ channels: { lan: true, tailscale: true, relay: false }, endpoints: { lan, tailscale }, endpoint: lan })
    const dual = await controller.issuePairing()
    expect(dual).toMatchObject({ version: 2, endpoint: lan, alternateEndpoint: tailscale })
    expect(dual).not.toHaveProperty('relayOrigin')
    const vpnOnly = { lan: false, tailscale: true, relay: false }
    expect(await controller.configure({ enabled: true, channels: vpnOnly })).toMatchObject({ channels: vpnOnly, endpoints: { lan: null, tailscale }, endpoint: tailscale })
    expect(() => controller.auth.pairingPin(dual.ticketId)).toThrow('PAIRING_UNAVAILABLE')
    await expect(connectionInfo(lan)).rejects.toMatchObject({ code: 'ECONNREFUSED' })
    await expect(connectionInfo(tailscale)).resolves.toBe(200)
    const current = await f.restart()
    expect(current.status()).toMatchObject({ channels: vpnOnly, endpoint: tailscale, port, spkiPin: initial.spkiPin })
    expect(await current.issuePairing()).toMatchObject({ version: 1, endpoint: tailscale })
    const lanOnly = { lan: true, tailscale: false, relay: false }
    expect(await current.configure({ enabled: true, channels: lanOnly })).toMatchObject({ endpoint: lan, endpoints: { lan, tailscale: null } })
    await expect(connectionInfo(tailscale)).rejects.toMatchObject({ code: 'ECONNREFUSED' })
    await current.configure({ enabled: false })
    expect(await current.configure({ enabled: true })).toMatchObject({ channels: lanOnly, endpoint: lan, spkiPin: initial.spkiPin })
    expect(relay.hosts.size).toBe(0)
  })

  it('pairs via relay alone, advertises only public discovery metadata and does not recycle the tunnel on direct rebinds', async () => {
    vi.spyOn(addresses, 'selectPrivateNetworkAddresses').mockReturnValue({ lan: '127.0.0.1', tailscale: '::1' })
    const { controller, stored, restart } = fixture()
    const handlers = new Map<string, RuntimeRequestHandler>()
    controller.register({ onRequest: (name, handler) => {
      handlers.set(name, handler)
      return () => handlers.delete(name)
    } })
    const paused = { lan: false, tailscale: false, relay: false }
    const onlyRelay = { ...paused, relay: true }
    const port = await freePort()
    await controller.configure({ enabled: true, channels: paused, port })
    await expect(controller.issuePairing()).rejects.toThrow('PAIRING_UNAVAILABLE')
    await signIn(controller)
    await enableRelay(controller)
    const [host] = relay.hosts
    expect(host).toBeDefined()
    expect(controller.status()).toMatchObject({ channels: onlyRelay, endpoint: null, endpoints: { lan: null, tailscale: null }, state: 'listening', errorCode: null })
    const qr = await controller.issuePairing()
    expect(qr).toMatchObject({ version: 3, relayOrigin: relay.origin })
    expect(qr).not.toHaveProperty('endpoint')
    expect(qr).not.toHaveProperty('alternateEndpoint')
    const { serviceId, profileId, ticketId, expiresAt, spkiPin } = qr
    const pin = await handlers.get('privateNetwork.pairingPin')!({ ticketId })
    expect(pin).toEqual({ pin: expect.stringMatching(/^\d{8}$/) })
    expect(vi.mocked(cloudPost).mock.calls[0]?.slice(0, 3)).toEqual(['/v1/relay/pairings', { serviceId, profileId, ticketId, expiresAt, spkiPin }, relay.token])
    await handlers.get('privateNetwork.cancelPairing')!({ ticketId })
    expect(() => controller.auth.pairingPin(ticketId)).toThrow('PAIRING_UNAVAILABLE')
    const all = { lan: true, tailscale: true, relay: true }
    const dual = await controller.configure({ enabled: true, channels: all })
    expect(dual.spkiPin).toBe(spkiPin)
    expect(await controller.issuePairing()).toMatchObject({ version: 3, relayOrigin: relay.origin, endpoint: dual.endpoints.lan, alternateEndpoint: dual.endpoints.tailscale })
    const direct = await controller.configure({ enabled: true, bindAddress: '127.0.0.1', port: await freePort() })
    expect(direct).toMatchObject({ channels: all, spkiPin })
    expect(relay.hosts.size).toBe(1)
    expect(relay.hosts.has(host!)).toBe(true)
    await expect(connectionInfo(direct.endpoint!)).resolves.toBe(200)
    expect(vi.mocked(cloudPost).mock.calls[1]?.slice(0, 3)).toEqual(['/v1/relay/pairings/cancel', { ticketId }, relay.token])
    const off = { ...all, relay: false }
    expect(await controller.configure({ enabled: true, channels: off })).toMatchObject({ endpoint: direct.endpoint, relay: null, cloudAccount: { login: relay.login } })
    expect(relay.hosts.size).toBe(0)
    expect(stored.get('cloud:profile')).toMatchObject({ token: relay.token })
    const next = await restart()
    expect(next.status()).toMatchObject({ channels: off, relay: null, cloudAccount: { login: relay.login } })
    expect(relay.hosts.size).toBe(0)
    expect(await next.configure({ enabled: true, channels: all })).toMatchObject({ relay: { state: 'online' }, spkiPin })
    const online = await next.issuePairing()
    await next.cloudLogout()
    expect(next.status()).toMatchObject({ channels: off, cloudAccount: null, relay: null, spkiPin, endpoint: direct.endpoint })
    expect(stored.get('cloud:profile')).toBeNull()
    expect(relay.hosts.size).toBe(0)
    expect(vi.mocked(cloudPost).mock.calls.at(-1)?.slice(0, 3)).toEqual(['/v1/relay/pairings/cancel', { ticketId: online.ticketId }, relay.token])
    await expect(connectionInfo(direct.endpoint!)).resolves.toBe(200)
  })

  it('does not block a direct QR while Cloud discovery is unavailable and stops all channels on disable', async () => {
    const { controller } = fixture()
    const { endpoint } = await controller.configure({ enabled: true, port: await freePort(), bindAddress: '127.0.0.1' })
    await signIn(controller)
    await enableRelay(controller)
    const pending = Promise.withResolvers<never>()
    vi.mocked(cloudPost).mockReturnValueOnce(pending.promise)
    const qr = await controller.issuePairing()
    expect(qr).toMatchObject({ version: 3, endpoint, relayOrigin: relay.origin })
    const replacement = await controller.issuePairing()
    expect(() => controller.auth.pairingPin(qr.ticketId)).toThrow('PAIRING_UNAVAILABLE')
    const disabled = await controller.configure({ enabled: false })
    pending.reject(new Error('UNAVAILABLE'))
    expect(disabled).toMatchObject({ state: 'disabled', endpoint: null, relay: null, cloudAccount: { login: relay.login }, channels: { relay: true } })
    expect(relay.hosts.size).toBe(0)
    expect(() => controller.auth.pairingPin(replacement.ticketId)).toThrow('PAIRING_UNAVAILABLE')
    await controller.close()
    expect(vi.mocked(cloudPost).mock.calls.map(([path, input]) => [path, (input as { ticketId: string }).ticketId])).toEqual([
      ['/v1/relay/pairings', qr.ticketId],
      ['/v1/relay/pairings/cancel', qr.ticketId],
    ])
  })

  it.each(['https://cloud.example.org', 'https://cloud.uselexora.app:8443'])('requires new authorization instead of using a session from %s', async (origin) => {
    const { controller, stored, database } = fixture()
    database.exec('UPDATE private_network_state SET enabled = 1, lan_enabled = 0, tailscale_enabled = 0, relay_enabled = 1')
    const old = { ...session(), origin, token: 'x'.repeat(43) }
    stored.set('cloud:profile', old)
    await controller.restore()
    expect(controller.status()).toMatchObject({ relay: null, cloudAuthorization: 'required', channels: { relay: false } })
    await expect(controller.issuePairing()).rejects.toThrow('PAIRING_UNAVAILABLE')
    expect(relay.hosts.size).toBe(0)
    await signIn(controller)
    expect(stored.get('cloud:profile')).toMatchObject({ origin: relay.origin, token: relay.token })
    await enableRelay(controller)
    expect(await controller.issuePairing()).toMatchObject({ version: 3, relayOrigin: relay.origin })
    expect(vi.mocked(cloudPost).mock.calls.every(([, , token]) => token !== old.token)).toBe(true)
    expect(logoutCloud).not.toHaveBeenCalledWith(old)
  })

  it('keeps settings available during authorization and rejects duplicate and late attempts', async () => {
    const { controller, stored } = fixture()
    const channels = { lan: false, tailscale: false, relay: false }
    await controller.configure({ enabled: true, channels })
    const late = Promise.withResolvers<CloudSession>()
    vi.mocked(loginCloud).mockReturnValueOnce(late.promise)
    await controller.cloudLogin()
    expect(controller.status()).toMatchObject({ relay: null, cloudAuthorization: 'pending' })
    await expect(controller.cloudLogin()).rejects.toThrow('INVALID_REQUEST')
    const port = await freePort()
    expect(await controller.configure({ enabled: true, channels, port })).toMatchObject({ port, cloudAuthorization: 'pending' })
    await controller.cancelCloudLogin()
    expect(vi.mocked(loginCloud).mock.calls[0]![1].aborted).toBe(true)
    expect(controller.status().cloudAuthorization).toBeNull()
    await signIn(controller)
    const stale = { ...session(), login: 'stale', token: 'z'.repeat(43) }
    late.resolve(stale)
    await vi.waitFor(() => expect(logoutCloud).toHaveBeenCalledWith(stale))
    expect(stored.get('cloud:profile')).toMatchObject({ login: relay.login, token: relay.token })
    expect(controller.status().cloudAccount?.login).toBe(relay.login)
    expect(relay.hosts.size).toBe(0)
  })

  it('restores the prior credential when canceled during the vault write', async () => {
    const { controller, secrets, stored } = fixture()
    const expired = { ...session(), expiresAt: new Date(0).toISOString() }
    stored.set('cloud:profile', expired)
    await controller.restore()
    await controller.configure({ enabled: true, channels: { lan: false, tailscale: false, relay: false } })
    const writing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    vi.spyOn(secrets, 'write').mockImplementationOnce(async (key, value) => {
      writing.resolve()
      await release.promise
      stored.set(key, value)
    })
    await controller.cloudLogin()
    await writing.promise
    const canceled = controller.cancelCloudLogin()
    release.resolve()
    await canceled
    expect(stored.get('cloud:profile')).toEqual(expired)
    expect(controller.status()).toMatchObject({ cloudAuthorization: 'required', cloudAccount: null, channels: { relay: false } })
    expect(relay.hosts.size).toBe(0)
  })

  it('aborts on timeout, explicit cancellation and shutdown, but not when inbound access is disabled', async () => {
    const { controller, stored } = fixture()
    await controller.configure({ enabled: true, channels: { lan: false, tailscale: false, relay: false } })
    vi.useFakeTimers()
    const waitForAbort = (_open: unknown, signal: AbortSignal) => new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    vi.mocked(loginCloud).mockImplementationOnce(waitForAbort).mockImplementationOnce(waitForAbort).mockImplementationOnce(waitForAbort)
    await controller.cloudLogin()
    await vi.advanceTimersByTimeAsync(299_999)
    expect(controller.status().cloudAuthorization).toBe('pending')
    await vi.advanceTimersByTimeAsync(1)
    expect(controller.status().cloudAuthorization).toBe('timeout')
    await controller.cloudLogin()
    expect(await controller.configure({ enabled: false })).toMatchObject({ relay: null, cloudAuthorization: 'pending' })
    expect(vi.mocked(loginCloud).mock.calls.at(-1)![1].aborted).toBe(false)
    await controller.cancelCloudLogin()
    await controller.cloudLogin()
    await controller.close()
    expect(vi.mocked(loginCloud).mock.calls.map(([, signal]) => signal.aborted)).toEqual([true, true, true])
    expect(stored.has('cloud:profile')).toBe(false)
  })

  it('reports denial and failure without exposing provider errors and permits retry', async () => {
    const { controller } = fixture()
    await controller.configure({ enabled: true, channels: { lan: false, tailscale: false, relay: false } })
    vi.mocked(loginCloud).mockRejectedValueOnce(new Error('CLOUD_LOGIN_DENIED')).mockRejectedValueOnce(new Error('private details'))
    await controller.cloudLogin()
    await vi.waitFor(() => expect(controller.status().cloudAuthorization).toBe('denied'))
    await controller.cloudLogin()
    await vi.waitFor(() => expect(controller.status().cloudAuthorization).toBe('failed'))
    expect(JSON.stringify(controller.status())).not.toContain('private details')
    await signIn(controller)
    expect(controller.status().cloudAuthorization).toBeNull()
  })

  it('does not expose relay secrets or require an active account for direct connections', async () => {
    vi.spyOn(addresses, 'selectPrivateNetworkAddresses').mockReturnValue({ lan: '127.0.0.1', tailscale: null })
    const port = await freePort()
    const { controller, stored } = fixture({ address: '127.0.0.1', port })
    const origin = 'https://cloud.uselexora.app'
    stored.set('cloud:profile', { origin, login: 'fixture', token: 'a'.repeat(43), expiresAt: new Date(0).toISOString() })
    await controller.restore()
    const { endpoint, spkiPin } = controller.status()
    expect(controller.status()).toMatchObject({ cloudAuthorization: 'required', cloudAccount: null, relay: null })
    expect(spkiPin).toMatch(/^sha256\//)
    await expect(connectionInfo(endpoint!)).resolves.toBe(200)
    await controller.configure({ enabled: false })
    expect(await controller.configure({ enabled: true })).toMatchObject({ state: 'listening', endpoint, spkiPin, relay: null })
    const ticket = await controller.issuePairing()
    await signIn(controller)
    expect(controller.auth.pairingPin(ticket.ticketId)).toHaveProperty('pin')
    await enableRelay(controller)
    expect(controller.status()).toMatchObject({ endpoint, spkiPin, relay: { state: 'online' }, channels: { relay: true } })
    await expect(connectionInfo(endpoint!)).resolves.toBe(200)
  })

  it('starts without a supplied address and keeps its TLS identity after disabling and reenabling', async () => {
    vi.spyOn(addresses, 'selectPrivateNetworkAddresses').mockReturnValue({ lan: '127.0.0.1', tailscale: null })
    const { controller } = fixture()
    const port = await freePort()
    const listening = await controller.configure({ enabled: true, port })
    expect(listening).toMatchObject({ enabled: true, state: 'listening', bindAddress: null, endpoint: `https://127.0.0.1:${port}`, errorCode: null })
    expect(listening.spkiPin).toMatch(/^sha256\//)
    expect(await controller.configure({ enabled: false })).toMatchObject({ enabled: false, state: 'disabled', endpoint: null })
    expect(await controller.configure({ enabled: true })).toMatchObject({ state: 'listening', spkiPin: listening.spkiPin, port })
    await expect(controller.configure({ enabled: true, bindAddress: '0.0.0.0' })).rejects.toThrow('INVALID_REQUEST')
    expect(controller.status()).toMatchObject({ state: 'listening', spkiPin: listening.spkiPin })
  })
  it('preserves explicit bindings and keeps the existing certificate identity when switching to automatic addresses', async () => {
    vi.spyOn(addresses, 'selectPrivateNetworkAddresses').mockReturnValue({ lan: '127.0.0.1', tailscale: '::1' })
    const { controller } = fixture()
    const port = await freePort()
    const first = await controller.configure({ enabled: true, bindAddress: '127.0.0.1', port })
    const lan = `https://127.0.0.1:${port}`
    const vpn = `https://[::1]:${port}`
    await expect(connectionInfo(lan)).resolves.toBe(200)
    await expect(connectionInfo(vpn)).rejects.toMatchObject({ code: 'ECONNREFUSED' })
    expect(await controller.configure({ enabled: true, bindAddress: '' })).toMatchObject({ bindAddress: null, endpoint: lan, spkiPin: first.spkiPin })
    await expect(connectionInfo(vpn)).resolves.toBe(200)
    await expect(connectionInfo(lan)).resolves.toBe(200)
  })

  it('restores a legacy saved address as an automatic preference and preserves its port', async () => {
    const selection = vi.spyOn(addresses, 'selectPrivateNetworkAddresses').mockReturnValue({ lan: '127.0.0.1', tailscale: '::1' })
    const port = await freePort()
    const { controller } = fixture({ address: '127.0.0.1', port })
    await controller.restore()
    expect(selection).toHaveBeenCalledWith(undefined, '127.0.0.1')
    expect(controller.status()).toMatchObject({ state: 'listening', bindAddress: null, port })
    await expect(connectionInfo(`https://127.0.0.1:${port}`)).resolves.toBe(200)
    await expect(connectionInfo(`https://[::1]:${port}`)).resolves.toBe(200)
  })

  it('reports missing networks without opening a listener and can retry when a private network appears', async () => {
    const selection = vi.spyOn(addresses, 'selectPrivateNetworkAddresses').mockReturnValue({ lan: null, tailscale: null })
    const { controller } = fixture()
    expect(await controller.configure({ enabled: true })).toMatchObject({ state: 'unavailable', bindAddress: null, port: 19443, endpoint: null, errorCode: 'ADDRESS_UNAVAILABLE' })
    expect(controller.auth.list()).toEqual([])
    await controller.configure({ enabled: false })
    selection.mockReturnValue({ lan: '127.0.0.1', tailscale: null })
    expect(await controller.configure({ enabled: true, port: await freePort() })).toMatchObject({ state: 'listening', errorCode: null })
  })
})
