import type { DatabaseSync } from 'node:sqlite'
import type { z } from 'zod'
import type { PrivateNetworkStatus } from '../../../shared/privateNetwork/management'
import type { RuntimePlatform } from '../platform/RuntimePlatform'
import type { RuntimeRequestRegistrar } from '../rpc/runtimeRequest'
import type { CloudSession } from './cloudSession'
import type { AuthenticatedDevice } from './DeviceAuthorizationService'
import type { DirectAddresses } from './privateNetworkAddress'
import type { PrivateNetworkServerOptions } from './PrivateNetworkServer'
import { privateNetworkManagement, privateNetworkStatusSchema } from '../../../shared/privateNetwork/management'
import { PrivateNetworkError } from '../../../shared/privateNetwork/pairing'
import { registerRuntimeRequest } from '../rpc/runtimeRequest'
import { withTransaction } from '../storage/transaction'
import { cloudPost, cloudSessionSchema, getCloudAccount, loginCloud, logoutCloud } from './cloudSession'
import { DeviceAuthorizationService } from './DeviceAuthorizationService'
import { explicitPrivateNetworkAddress, selectPrivateNetworkAddresses } from './privateNetworkAddress'
import { PrivateNetworkServer } from './PrivateNetworkServer'
import { isPrivateNetworkAddress, loadPrivateNetworkTlsIdentity } from './PrivateNetworkTlsIdentity'
import { RelayHost } from './RelayHost'

interface PrivateNetworkControllerOptions {
  database: DatabaseSync
  serviceId: string
  profileId: string
  serviceInstanceId: string
  secrets: RuntimePlatform['privateNetworkSecrets']
  openExternal: RuntimePlatform['openExternal']
  connect: PrivateNetworkServerOptions['connect']
  bytes?: PrivateNetworkServerOptions['bytes']
}
export class PrivateNetworkController {
  readonly auth: DeviceAuthorizationService
  readonly #options: PrivateNetworkControllerOptions
  #server: PrivateNetworkServer | null = null
  #relay: RelayHost | null = null
  #session: CloudSession | null = null
  #verification?: { session: CloudSession, pending: Promise<void> }
  #login?: AbortController
  #loginIssue: Exclude<PrivateNetworkStatus['cloudAuthorization'], 'pending'> = null
  #addresses: DirectAddresses = { lan: null, tailscale: null }
  #discovery?: { ticketId: string, session: CloudSession, started: boolean }
  #cloud = Promise.resolve()
  readonly #preferredAddress: string | null
  #bindAddress: string | null = null
  #refreshTimer: ReturnType<typeof setTimeout> | undefined
  #error: PrivateNetworkStatus['errorCode'] = null
  #pending = Promise.resolve()
  #closed = false

  constructor(options: PrivateNetworkControllerOptions) {
    this.#options = options
    this.#preferredAddress = options.database.prepare('SELECT bind_address FROM private_network_state WHERE id = 1').get()!.bind_address as string | null
    this.auth = new DeviceAuthorizationService(options)
    this.auth.onDidClosePin(({ ticketId }) => {
      if (this.#discovery?.ticketId !== ticketId)
        return
      const { session, started } = this.#discovery
      this.#discovery = undefined
      if (started)
        this.#postPairing(session, '/v1/relay/pairings/cancel', { ticketId })
    })
  }

  status(): PrivateNetworkStatus {
    const stored = this.#options.database.prepare('SELECT * FROM private_network_state WHERE id = 1').get()!
    const enabled = stored.enabled === 1
    const endpoints = this.#endpoints()
    const endpoint = endpoints.lan ?? endpoints.tailscale
    const session = this.#activeSession()
    const channels = {
      lan: stored.lan_enabled === 1,
      tailscale: stored.tailscale_enabled === 1,
      relay: !!session && stored.relay_enabled === 1,
    }
    const relay = channels.relay ? this.#relay?.status() ?? null : null
    const available = !!endpoint || (channels.relay && relay?.state === 'online')
    return privateNetworkStatusSchema.parse({
      enabled,
      channels,
      state: !enabled ? 'disabled' : available ? 'listening' : 'unavailable',
      bindAddress: this.#bindAddress,
      port: stored.port,
      endpoint,
      endpoints,
      spkiPin: stored.tls_pin,
      errorCode: this.#error,
      cloudAccount: session ? { login: session.login, expiresAt: session.expiresAt } : null,
      cloudAuthorization: this.#login ? 'pending' : this.#loginIssue ?? (this.#session && !session ? 'required' : null),
      relay,
    })
  }

  async restore(): Promise<void> {
    await this.#serialize(async () => {
      const { secrets, profileId } = this.#options
      const saved = await secrets?.read(`cloud:${profileId}`).catch(() => null)
      this.#session = cloudSessionSchema.safeParse(saved).data ?? null
      if (saved && !this.#session)
        this.#loginIssue = 'required'
      const status = this.status()
      if (status.enabled)
        await this.#listen(status)
    })
  }

  configure(input: z.infer<typeof privateNetworkManagement.configure.input>) {
    return this.#serialize(async () => {
      const previous = this.status()
      const address = input.bindAddress === '' ? null : input.bindAddress ?? previous.bindAddress
      const port = input.port ?? previous.port ?? 19443
      if (address !== null && !isPrivateNetworkAddress(address))
        throw new PrivateNetworkError('INVALID_REQUEST')
      const channels = input.channels ?? previous.channels
      if (channels.relay && !previous.cloudAccount)
        throw new PrivateNetworkError('INVALID_REQUEST')
      const { database } = this.#options
      withTransaction(database, () => {
        database.prepare(`
          UPDATE private_network_state SET enabled = ?, port = ?, lan_enabled = ?, tailscale_enabled = ?, relay_enabled = ? WHERE id = 1
        `).run(Number(input.enabled), port, Number(channels.lan), Number(channels.tailscale), Number(channels.relay))
        this.auth.cancelTicket()
      })
      this.#bindAddress = address
      if (input.enabled)
        await this.#listen(this.status(), { rebind: port !== previous.port })
      else
        await this.#stopListener()
      return this.status()
    })
  }

  cloudLogin() {
    return this.#serialize(async () => {
      const { secrets } = this.#options
      if (this.#closed || !secrets || this.#login || this.#activeSession())
        throw new PrivateNetworkError('INVALID_REQUEST')
      const login = new AbortController()
      this.#login = login
      this.#loginIssue = null
      void this.#finishLogin(login, secrets).catch((error) => {
        if (this.#login === login && !login.signal.aborted)
          this.#endLogin(error instanceof Error && error.message === 'CLOUD_LOGIN_DENIED' ? 'denied' : 'failed')
      })
      return { ok: true as const }
    })
  }

  cancelCloudLogin() {
    const login = this.#login
    login?.abort()
    return this.#serialize(async () => {
      if (this.#login === login)
        this.#endLogin(null)
      return { ok: true as const }
    })
  }

  async cloudLogout() {
    this.#login?.abort()
    const session = await this.#serialize(async () => {
      const { secrets, profileId } = this.#options
      this.#endLogin(null)
      const current = this.#session
      if (current && secrets) {
        this.#disableRelay()
        await secrets.write(`cloud:${profileId}`, null)
        this.#session = null
      }
      return current
    })
    if (!session)
      return { confirmed: true }
    await this.#cloud
    try {
      await logoutCloud(session)
      return { confirmed: true }
    }
    catch {
      return { confirmed: false }
    }
  }

  async refreshCloudAccount() {
    const session = this.#activeSession()
    if (session && !this.#closed) {
      if (this.#verification?.session !== session) {
        const pending = this.#verifySession(session).finally(() => {
          if (this.#verification?.session === session)
            this.#verification = undefined
        })
        this.#verification = { session, pending }
      }
      await this.#verification.pending
    }
    return { ok: true as const }
  }

  resetIdentity() {
    return this.#serialize(async () => {
      this.auth.revokeAll()
      await this.#stopListener()
      if (this.status().enabled) {
        await this.#listen(this.status(), { reset: true })
      }
      else {
        const { database, profileId, secrets } = this.#options
        if (!secrets)
          throw new PrivateNetworkError('TLS_IDENTITY_UNAVAILABLE')
        await loadPrivateNetworkTlsIdentity({ database, profileId, secrets, addresses: [this.status().bindAddress ?? '127.0.0.1'], reset: true })
      }
      return this.status()
    })
  }

  issuePairing() {
    return this.#serialize(async () => {
      const status = this.status()
      const relay = status.channels.relay && status.relay?.state === 'online' ? this.#session : null
      if (status.state !== 'listening' || !status.spkiPin)
        throw new PrivateNetworkError('PAIRING_UNAVAILABLE')
      const [endpoint, alternate] = addressList(status.endpoints)
      const qr = this.auth.issue(endpoint, status.spkiPin, alternate, !!relay)
      if (relay) {
        const { serviceId, profileId, spkiPin, expiresAt, ticketId } = qr
        this.#discovery = { ticketId, session: relay, started: false }
        this.#postPairing(relay, '/v1/relay/pairings', { serviceId, profileId, spkiPin, expiresAt, ticketId })
      }
      return qr
    })
  }

  register(rpc: RuntimeRequestRegistrar): void {
    registerRuntimeRequest(rpc, privateNetworkManagement.status, () => this.status())
    registerRuntimeRequest(rpc, privateNetworkManagement.configure, input => this.configure(input))
    registerRuntimeRequest(rpc, privateNetworkManagement.cloudLogin, () => this.cloudLogin())
    registerRuntimeRequest(rpc, privateNetworkManagement.cancelCloudLogin, () => this.cancelCloudLogin())
    registerRuntimeRequest(rpc, privateNetworkManagement.cloudLogout, () => this.cloudLogout())
    registerRuntimeRequest(rpc, privateNetworkManagement.refreshCloudAccount, () => this.refreshCloudAccount())
    registerRuntimeRequest(rpc, privateNetworkManagement.issuePairing, () => this.issuePairing())
    registerRuntimeRequest(rpc, privateNetworkManagement.pairingPin, input => this.#serialize(async () => this.auth.pairingPin(input.ticketId)))
    registerRuntimeRequest(rpc, privateNetworkManagement.cancelPairing, input => this.#serialize(async () => {
      this.auth.cancelTicket(input.ticketId)
      return { ok: true as const }
    }))
    registerRuntimeRequest(rpc, privateNetworkManagement.devices, () => {
      const devices = this.auth.list()
      const routes = this.#server?.deviceRoutes()
      return devices.map(device => ({ ...device, routes: routes?.get(device.deviceId) ?? [] }))
    })
    registerRuntimeRequest(rpc, privateNetworkManagement.revoke, (input) => {
      this.auth.revoke(input.deviceId)
      return { ok: true as const }
    })
    registerRuntimeRequest(rpc, privateNetworkManagement.resetIdentity, () => this.resetIdentity())
  }

  async close(): Promise<void> {
    if (this.#closed)
      return
    this.#closed = true
    this.#endLogin(null)
    await this.#pending
    try {
      this.auth.cancelTicket()
    }
    finally {
      await this.#stopListener()
      await this.#cloud
    }
  }

  #activeSession() {
    return this.#session && Date.parse(this.#session.expiresAt) > Date.now() ? this.#session : null
  }

  async #verifySession(session: CloudSession) {
    let account
    try {
      account = await getCloudAccount(session)
    }
    catch (error) {
      if (error instanceof Error && error.message === 'CLOUD_UNAUTHORIZED')
        await this.#expireSession(session)
      return
    }
    if (account.login !== session.login || Date.parse(account.expiresAt) <= Date.now())
      return this.#expireSession(session)
    if (account.relayPaused && !this.#closed) {
      await this.#serialize(async () => {
        if (this.#session !== session)
          return
        this.#relay?.pause()
        this.auth.cancelPendingRelayTicket()
      })
    }
  }

  #expireSession(session: CloudSession) {
    return this.#serialize(async () => {
      if (this.#session !== session)
        return
      this.#disableRelay()
      this.#session = null
      this.#loginIssue = 'required'
      await this.#options.secrets?.write(`cloud:${this.#options.profileId}`, null)
    }).catch(() => {})
  }

  #endLogin(issue: Exclude<PrivateNetworkStatus['cloudAuthorization'], 'pending'>) {
    this.#login?.abort()
    this.#login = undefined
    this.#loginIssue = issue
  }

  async #finishLogin(login: AbortController, secrets: NonNullable<RuntimePlatform['privateNetworkSecrets']>) {
    const timeout = setTimeout(() => {
      if (this.#login === login)
        this.#endLogin('timeout')
    }, 300_000).unref()
    const session = await loginCloud(this.#options.openExternal, login.signal).finally(() => clearTimeout(timeout))
    try {
      await this.#serialize(async () => {
        login.signal.throwIfAborted()
        const key = `cloud:${this.#options.profileId}`
        this.#disableRelay()
        await secrets.write(key, session)
        if (login.signal.aborted) {
          await secrets.write(key, this.#session).catch(() => {})
          login.signal.throwIfAborted()
        }
        this.#session = session
        this.#login = undefined
        this.#loginIssue = null
      })
    }
    catch (error) {
      if (this.#session !== session)
        void logoutCloud(session).catch(() => {})
      throw error
    }
  }

  #postPairing(session: CloudSession, path: '/v1/relay/pairings' | '/v1/relay/pairings/cancel', input: { ticketId: string, [key: string]: string }) {
    this.#cloud = this.#cloud.then(async () => {
      if (path === '/v1/relay/pairings') {
        if (this.#discovery?.ticketId !== input.ticketId)
          return
        this.#discovery.started = true
      }
      await cloudPost(path, input, session.token, AbortSignal.timeout(2500))
    }).catch(async (error) => {
      if (error instanceof Error && error.message === 'CLOUD_UNAUTHORIZED')
        await this.#expireSession(session)
    })
  }

  #disableRelay() {
    const { database } = this.#options
    withTransaction(database, () => {
      database.prepare('UPDATE private_network_state SET relay_enabled = 0 WHERE id = 1').run()
      this.auth.cancelPendingRelayTicket()
    })
    this.#stopRelay()
  }

  #endpoints(): DirectAddresses {
    const { lan, tailscale } = this.#addresses
    return {
      lan: lan ? this.#server?.endpoint(lan) ?? null : null,
      tailscale: tailscale ? this.#server?.endpoint(tailscale) ?? null : null,
    }
  }

  async #listen(status: PrivateNetworkStatus, { reset = false, rebind = false } = {}) {
    const { database, profileId, serviceId, secrets, connect, bytes } = this.#options
    if (!secrets) {
      this.#error = 'CREDENTIAL_STORE_UNAVAILABLE'
      return
    }
    clearTimeout(this.#refreshTimer)
    const direct = status.channels.lan || status.channels.tailscale
    if (direct && !status.bindAddress && !this.#closed) {
      this.#refreshTimer = setTimeout(() => {
        void this.#serialize(async () => {
          const current = this.status()
          if (current.enabled && !current.bindAddress)
            await this.#listen(current)
        }).catch(() => {})
      }, 5000).unref()
    }
    const relay = status.channels.relay ? this.#activeSession() : null
    if (!relay)
      this.#stopRelay()
    try {
      const selected = status.bindAddress ? explicitPrivateNetworkAddress(status.bindAddress) : direct ? selectPrivateNetworkAddresses(undefined, this.#preferredAddress) : null
      const previous = addressList(this.#addresses)
      this.#addresses = {
        lan: status.channels.lan ? selected?.lan ?? null : null,
        tailscale: status.channels.tailscale ? selected?.tailscale ?? null : null,
      }
      const addresses = addressList(this.#addresses)
      const removed = previous.filter(address => rebind || !addresses.includes(address))
      await Promise.all(removed.map(address => this.#server?.unlisten(address)))
      if (!addresses.length && !relay) {
        this.#error = direct ? 'ADDRESS_UNAVAILABLE' : null
        if (reset)
          await loadPrivateNetworkTlsIdentity({ database, profileId, secrets, addresses: ['127.0.0.1'], reset })
        return
      }
      const missing = addresses.filter(address => !this.#server?.endpoint(address))
      if (!missing.length && (!relay || this.#relay)) {
        this.#error = null
        return
      }
      const tls = await loadPrivateNetworkTlsIdentity({ database, profileId, secrets, addresses: relay ? [...addresses, '127.0.0.1'] : addresses, reset })
      this.#server ??= new PrivateNetworkServer({ tls, auth: this.auth, identity: { serviceId, profileId }, connect, bytes, endpoints: () => addressList(this.#endpoints()) })
      this.#server.updateTls(tls)
      if (relay && !this.#relay && !this.#closed) {
        const server = this.#server
        this.#relay = new RelayHost(relay, { serviceId, profileId }, (socket, node) => server.acceptRelay(socket, node), () => this.#expireSession(relay))
      }
      const results = await Promise.allSettled(missing.map(address => this.#server!.listen(
        address,
        status.port ?? 19443,
        address === this.#addresses.tailscale ? 'tailscale' : 'lan',
      )))
      this.#error = !addresses.length || addressList(this.#endpoints()).length ? null : listenerError(results.find(result => result.status === 'rejected')?.reason)
    }
    catch (error) {
      this.#error = listenerError(error)
    }
  }

  #stopRelay() {
    this.#relay?.close()
    this.#relay = null
  }

  async #stopListener() {
    clearTimeout(this.#refreshTimer)
    this.#stopRelay()
    const server = this.#server
    this.#server = null
    this.#addresses = { lan: null, tailscale: null }
    this.#error = null
    await server?.close()
  }

  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#closed)
      return Promise.reject(new PrivateNetworkError('PAIRING_UNAVAILABLE'))
    const result = this.#pending.catch(() => {}).then(operation)
    this.#pending = result.then(() => {}, () => {})
    return result
  }
}

export type PrivateNetworkConnectionFactory = (identity: AuthenticatedDevice, transport: Parameters<PrivateNetworkServerOptions['connect']>[1]) => ReturnType<PrivateNetworkServerOptions['connect']>

function addressList({ lan, tailscale }: DirectAddresses): string[] {
  return [lan, tailscale].filter((address): address is string => !!address)
}

function listenerError(error: unknown): NonNullable<PrivateNetworkStatus['errorCode']> {
  const code = (error as { code?: string } | undefined)?.code
  if (code === 'EADDRINUSE')
    return 'ADDRESS_IN_USE'
  if (code === 'EADDRNOTAVAIL')
    return 'ADDRESS_UNAVAILABLE'
  if (code?.startsWith('CREDENTIAL_'))
    return 'CREDENTIAL_STORE_UNAVAILABLE'
  return code === 'TLS_IDENTITY_UNAVAILABLE' ? code : 'LISTEN_FAILED'
}
