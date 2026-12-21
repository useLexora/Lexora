import type { RuntimeRequestHandler } from '../../../../shared/runtime/rpcPeer'
import type { RelaySession } from '../RelayHost'
import { X509Certificate } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:https'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openBuddyMigrationCandidate } from '../../storage/database'
import * as addresses from '../privateNetworkAddress'
import { PrivateNetworkController } from '../PrivateNetworkController'
import { loginRelay, logoutRelay, relayPost } from '../RelayHost'

const relay = vi.hoisted(() => ({
  origin: 'https://cloud.uselexora.app' as const,
  login: 'fixture',
  token: 'a'.repeat(43),
  hosts: new Set<object>(),
}))
vi.mock('../RelayHost', async (importOriginal) => {
  const original = await importOriginal<typeof import('../RelayHost')>()
  return {
    ...original,
    loginRelay: vi.fn(async () => session()),
    logoutRelay: vi.fn(async () => {}),
    relayPost: vi.fn(async () => null),
    RelayHost: class {
      constructor() { relay.hosts.add(this) }
      status() { return { state: 'online', tunnels: 1 } }
      close() { relay.hosts.delete(this) }
    },
  }
})

function session(): RelaySession {
  return { origin: relay.origin, login: relay.login, token: relay.token, expiresAt: new Date(Date.now() + 60_000).toISOString() }
}

async function signIn(controller: PrivateNetworkController) {
  await controller.relayLogin()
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
    expect(vi.mocked(relayPost).mock.calls[0]?.slice(0, 3)).toEqual(['/v1/relay/pairings', { serviceId, profileId, ticketId, expiresAt, spkiPin }, relay.token])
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
    expect(vi.mocked(relayPost).mock.calls[1]?.slice(0, 3)).toEqual(['/v1/relay/pairings/cancel', { ticketId }, relay.token])
    const off = { ...all, relay: false }
    expect(await controller.configure({ enabled: true, channels: off })).toMatchObject({ endpoint: direct.endpoint, relay: { state: 'paused' } })
    expect(relay.hosts.size).toBe(0)
    expect(stored.get('relay:profile')).toMatchObject({ token: relay.token })
    const next = await restart()
    expect(next.status()).toMatchObject({ channels: off, relay: { state: 'paused' } })
    expect(relay.hosts.size).toBe(0)
    expect(await next.configure({ enabled: true, channels: all })).toMatchObject({ relay: { state: 'online' }, spkiPin })
    const online = await next.issuePairing()
    await next.relayLogout()
    expect(next.status()).toMatchObject({ channels: off, relay: null, spkiPin, endpoint: direct.endpoint })
    expect(stored.get('relay:profile')).toBeNull()
    expect(relay.hosts.size).toBe(0)
    expect(vi.mocked(relayPost).mock.calls.at(-1)?.slice(0, 3)).toEqual(['/v1/relay/pairings/cancel', { ticketId: online.ticketId }, relay.token])
    await expect(connectionInfo(direct.endpoint!)).resolves.toBe(200)
  })

  it('does not block a direct QR while Cloud discovery is unavailable and stops all channels on disable', async () => {
    const { controller } = fixture()
    const { endpoint } = await controller.configure({ enabled: true, port: await freePort(), bindAddress: '127.0.0.1' })
    await signIn(controller)
    const pending = Promise.withResolvers<never>()
    vi.mocked(relayPost).mockReturnValueOnce(pending.promise)
    const qr = await controller.issuePairing()
    expect(qr).toMatchObject({ version: 3, endpoint, relayOrigin: relay.origin })
    const replacement = await controller.issuePairing()
    expect(() => controller.auth.pairingPin(qr.ticketId)).toThrow('PAIRING_UNAVAILABLE')
    const disabled = await controller.configure({ enabled: false })
    pending.reject(new Error('UNAVAILABLE'))
    expect(disabled).toMatchObject({ state: 'disabled', endpoint: null, relay: { state: 'paused' }, channels: { relay: true } })
    expect(relay.hosts.size).toBe(0)
    expect(() => controller.auth.pairingPin(replacement.ticketId)).toThrow('PAIRING_UNAVAILABLE')
    await controller.close()
    expect(vi.mocked(relayPost).mock.calls.map(([path, input]) => [path, (input as { ticketId: string }).ticketId])).toEqual([
      ['/v1/relay/pairings', qr.ticketId],
      ['/v1/relay/pairings/cancel', qr.ticketId],
    ])
  })

  it.each(['https://cloud.example.org', 'https://cloud.uselexora.app:8443'])('requires new authorization instead of using a session from %s', async (origin) => {
    const { controller, stored, database } = fixture()
    database.exec('UPDATE private_network_state SET enabled = 1, lan_enabled = 0, tailscale_enabled = 0, relay_enabled = 1')
    const old = { ...session(), origin, token: 'x'.repeat(43) }
    stored.set('relay:profile', old)
    await controller.restore()
    expect(controller.status()).toMatchObject({ relay: null, relayAuthorization: 'required', channels: { relay: false } })
    await expect(controller.issuePairing()).rejects.toThrow('PAIRING_UNAVAILABLE')
    expect(relay.hosts.size).toBe(0)
    await signIn(controller)
    expect(stored.get('relay:profile')).toMatchObject({ origin: relay.origin, token: relay.token })
    expect(await controller.issuePairing()).toMatchObject({ version: 3, relayOrigin: relay.origin })
    expect(vi.mocked(relayPost).mock.calls.every(([, , token]) => token !== old.token)).toBe(true)
    expect(logoutRelay).not.toHaveBeenCalledWith(old)
  })

  it('keeps settings available during authorization and rejects duplicate and late attempts', async () => {
    const { controller, stored } = fixture()
    const channels = { lan: false, tailscale: false, relay: false }
    await controller.configure({ enabled: true, channels })
    const late = Promise.withResolvers<RelaySession>()
    vi.mocked(loginRelay).mockReturnValueOnce(late.promise)
    await controller.relayLogin()
    expect(controller.status()).toMatchObject({ relay: null, relayAuthorization: 'pending' })
    await expect(controller.relayLogin()).rejects.toThrow('INVALID_REQUEST')
    const port = await freePort()
    expect(await controller.configure({ enabled: true, channels, port })).toMatchObject({ port, relayAuthorization: 'pending' })
    await controller.cancelRelayLogin()
    expect(vi.mocked(loginRelay).mock.calls[0]![1].aborted).toBe(true)
    expect(controller.status().relayAuthorization).toBeNull()
    await signIn(controller)
    const stale = { ...session(), login: 'stale', token: 'z'.repeat(43) }
    late.resolve(stale)
    await vi.waitFor(() => expect(logoutRelay).toHaveBeenCalledWith(stale))
    expect(stored.get('relay:profile')).toMatchObject({ login: relay.login, token: relay.token })
    expect(controller.status().relay).toEqual({ login: relay.login, state: 'online', tunnels: 1 })
    expect(relay.hosts.size).toBe(1)
  })

  it('restores the prior credential when canceled during the vault write', async () => {
    const { controller, secrets, stored } = fixture()
    const expired = { ...session(), expiresAt: new Date(0).toISOString() }
    stored.set('relay:profile', expired)
    await controller.restore()
    await controller.configure({ enabled: true, channels: { lan: false, tailscale: false, relay: false } })
    const writing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    vi.spyOn(secrets, 'write').mockImplementationOnce(async (key, value) => {
      writing.resolve()
      await release.promise
      stored.set(key, value)
    })
    await controller.relayLogin()
    await writing.promise
    const canceled = controller.cancelRelayLogin()
    release.resolve()
    await canceled
    expect(stored.get('relay:profile')).toEqual(expired)
    expect(controller.status()).toMatchObject({ relayAuthorization: null, relay: { state: 'expired' }, channels: { relay: false } })
    expect(relay.hosts.size).toBe(0)
  })

  it('aborts after five minutes, on disable and on shutdown without waiting for the browser', async () => {
    const { controller, stored } = fixture()
    await controller.configure({ enabled: true, channels: { lan: false, tailscale: false, relay: false } })
    vi.useFakeTimers()
    const waitForAbort = (_open: unknown, signal: AbortSignal) => new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    vi.mocked(loginRelay).mockImplementationOnce(waitForAbort).mockImplementationOnce(waitForAbort).mockImplementationOnce(waitForAbort)
    await controller.relayLogin()
    await vi.advanceTimersByTimeAsync(299_999)
    expect(controller.status().relayAuthorization).toBe('pending')
    await vi.advanceTimersByTimeAsync(1)
    expect(controller.status().relayAuthorization).toBe('timeout')
    await controller.relayLogin()
    expect(await controller.configure({ enabled: false })).toMatchObject({ relay: null, relayAuthorization: null })
    await controller.configure({ enabled: true })
    await controller.relayLogin()
    await controller.close()
    expect(vi.mocked(loginRelay).mock.calls.map(([, signal]) => signal.aborted)).toEqual([true, true, true])
    expect(stored.has('relay:profile')).toBe(false)
  })

  it('reports denial and failure without exposing provider errors and permits retry', async () => {
    const { controller } = fixture()
    await controller.configure({ enabled: true, channels: { lan: false, tailscale: false, relay: false } })
    vi.mocked(loginRelay).mockRejectedValueOnce(new Error('RELAY_LOGIN_DENIED')).mockRejectedValueOnce(new Error('private details'))
    await controller.relayLogin()
    await vi.waitFor(() => expect(controller.status().relayAuthorization).toBe('denied'))
    await controller.relayLogin()
    await vi.waitFor(() => expect(controller.status().relayAuthorization).toBe('failed'))
    expect(JSON.stringify(controller.status())).not.toContain('private details')
    await signIn(controller)
    expect(controller.status().relayAuthorization).toBeNull()
  })

  it('does not expose relay secrets or require an active account for direct connections', async () => {
    vi.spyOn(addresses, 'selectPrivateNetworkAddresses').mockReturnValue({ lan: '127.0.0.1', tailscale: null })
    const port = await freePort()
    const { controller, stored } = fixture({ address: '127.0.0.1', port })
    const origin = 'https://cloud.uselexora.app'
    stored.set('relay:profile', { origin, login: 'fixture', token: 'a'.repeat(43), expiresAt: new Date(0).toISOString() })
    await controller.restore()
    const { relay, endpoint, spkiPin } = controller.status()
    expect(relay).toEqual({ login: 'fixture', state: 'expired', tunnels: 0 })
    expect(spkiPin).toMatch(/^sha256\//)
    await expect(connectionInfo(endpoint!)).resolves.toBe(200)
    await controller.configure({ enabled: false })
    expect(await controller.configure({ enabled: true })).toMatchObject({ state: 'listening', endpoint, spkiPin, relay })
    await signIn(controller)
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
