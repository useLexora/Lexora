import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Server } from 'node:https'
import type { Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import type { DeviceRoute } from '../../../shared/privateNetwork/management'
import type { ProductConnection } from '../productProtocol/ProductConnection'
import type { AuthenticatedDevice, DeviceAuthorizationService } from './DeviceAuthorizationService'
import type { DirectAddresses } from './privateNetworkAddress'
import type { PrivateNetworkTlsIdentity } from './PrivateNetworkTlsIdentity'
import { Buffer } from 'node:buffer'
import { createServer } from 'node:https'
import { WebSocket, WebSocketServer } from 'ws'
import { z } from 'zod'
import { PRIVATE_NETWORK_LIMITS as limits } from '../../../shared/privateNetwork/limits'
import { pairingConfirmSchema, privateNetworkEndpointsSchema, PrivateNetworkError, privateNetworkErrorSchema } from '../../../shared/privateNetwork/pairing'
import { PRODUCT_PROTOCOL_VERSION } from '../../../shared/productProtocol/identity'
import { PRODUCT_LIMITS } from '../../../shared/productProtocol/limits'
import { RelayPairingDenied } from './DeviceAuthorizationService'
import { isPrivateNetworkAddress } from './PrivateNetworkTlsIdentity'

const downloadRequests = limits.resourceStreams + limits.resourceQueueSize
const maxSockets = limits.httpRequests + downloadRequests + limits.connections

interface ConnectionTransport {
  send: (frame: string) => boolean
  close: () => void
}
export interface PrivateNetworkServerOptions {
  auth: DeviceAuthorizationService
  identity: { serviceId: string, profileId: string }
  tls: PrivateNetworkTlsIdentity
  endpoints?: () => string[]
  connect: (identity: AuthenticatedDevice, transport: ConnectionTransport) => ProductConnection
  bytes?: (request: IncomingMessage, response: ServerResponse, identity: AuthenticatedDevice) => Promise<boolean>
}

export class PrivateNetworkServer {
  readonly #options: PrivateNetworkServerOptions
  readonly #listeners = new Map<string, { server: Server, endpoint: string }>()
  readonly #sockets = new Map<Socket, string>()
  #tls: PrivateNetworkTlsIdentity
  #relayServer?: { node: string, server: Server }
  readonly #websocket = new WebSocketServer({ noServer: true, maxPayload: PRODUCT_LIMITS.frameBytes, perMessageDeflate: false, clientTracking: false })
  readonly #connections = new Map<WebSocket, { identity: AuthenticatedDevice, product: ProductConnection, route: DeviceRoute }>()
  readonly #requests = new Map<ServerResponse, string>()
  readonly #rates = new Map<string, { start: number, count: number }>()
  readonly #unsubscribe: { dispose: () => void }
  readonly #expiration: ReturnType<typeof setInterval>
  #inFlight = 0
  #downloads = 0
  #closed = false

  constructor(options: PrivateNetworkServerOptions) {
    this.#options = options
    this.#tls = options.tls
    this.#unsubscribe = options.auth.onDidInvalidate(({ deviceId }) => {
      for (const [socket, connection] of this.#connections) {
        if (connection.identity.deviceId === deviceId)
          socket.terminate()
      }
      for (const [response, owner] of this.#requests) {
        if (owner === deviceId)
          response.destroy()
      }
    })
    this.#expiration = setInterval(() => {
      try {
        options.auth.sweep()
      }
      catch {
        for (const socket of this.#connections.keys()) socket.terminate()
        for (const response of this.#requests.keys()) response.destroy()
      }
    }, 1000)
    this.#expiration.unref()
  }

  updateTls(tls: PrivateNetworkTlsIdentity): void {
    if (this.#tls === tls)
      return
    for (const { server } of this.#listeners.values())
      server.setSecureContext({ key: tls.privateKey, cert: tls.certificate, minVersion: 'TLSv1.2' })
    this.#relayServer?.server.setSecureContext({ key: tls.privateKey, cert: tls.certificate, minVersion: 'TLSv1.2' })
    this.#tls = tls
  }

  acceptRelay(socket: Duplex, node: string): void {
    if (this.#closed) {
      socket.destroy()
      return
    }
    if (this.#relayServer?.node !== node)
      this.#relayServer = { node, server: this.#createServer('relay', { channel: 'relay', node }) }
    this.#relayServer.server.emit('connection', socket)
  }

  endpoint(address: string): string | undefined {
    return this.#listeners.get(address)?.endpoint
  }

  deviceRoutes(): Map<string, DeviceRoute[]> {
    const routes = new Map<string, DeviceRoute[]>()
    for (const [socket, { identity, route }] of this.#connections) {
      if (socket.readyState !== WebSocket.OPEN)
        continue
      const current = routes.get(identity.deviceId) ?? []
      if (!current.some(item => item.channel === route.channel))
        current.push(route)
      routes.set(identity.deviceId, current)
    }
    return routes
  }

  #createServer(address: string, route: DeviceRoute): Server {
    const viaRelay = route.channel === 'relay'
    const server = createServer({ key: this.#tls.privateKey, cert: this.#tls.certificate, minVersion: 'TLSv1.2', maxHeaderSize: limits.requestBytes, requestTimeout: limits.requestTimeoutMs, headersTimeout: limits.requestTimeoutMs, keepAliveTimeout: 5000 }, (request, response) => {
      response.setHeader('Cache-Control', 'no-store')
      response.setHeader('X-Content-Type-Options', 'nosniff')
      response.setHeader('Content-Security-Policy', 'default-src \'none\'; sandbox')
      void this.#handle(request, response, viaRelay).catch(error => this.#failure(response, error))
    })
    server.maxConnections = maxSockets
    server.on('connection', (socket) => {
      if (this.#sockets.size >= maxSockets) {
        socket.destroy()
        return
      }
      this.#sockets.set(socket, address)
      socket.once('close', () => this.#sockets.delete(socket))
    })
    server.on('upgrade', (request, socket, head) => {
      try {
        if (this.#closed || request.url !== '/v1/rpc' || request.method !== 'GET') {
          this.#rate(request, viaRelay)
          throw new PrivateNetworkError('INVALID_REQUEST')
        }
        const { identity } = this.#authenticate(request, viaRelay)
        if (this.#connections.size >= limits.connections || [...this.#connections.values()].filter(item => item.identity.deviceId === identity.deviceId).length >= limits.connectionsPerDevice)
          throw new PrivateNetworkError('LIMIT_EXCEEDED')
        this.#websocket.handleUpgrade(request, socket, head, websocket => this.#connected(websocket, identity, route))
      }
      catch (error) {
        const code = error instanceof PrivateNetworkError ? error.code : 'STORAGE_UNAVAILABLE'
        const status = code === 'LIMIT_EXCEEDED' ? '429 Too Many Requests' : code === 'NOT_AUTHORIZED' ? '401 Unauthorized' : code === 'INVALID_REQUEST' ? '400 Bad Request' : '503 Service Unavailable'
        socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
      }
    })
    return server
  }

  async listen(address: string, port: number, channel: keyof DirectAddresses): Promise<string> {
    if (!isPrivateNetworkAddress(address) || !Number.isInteger(port) || port < 0 || port > 65535 || this.#closed || this.#listeners.has(address))
      throw new PrivateNetworkError('INVALID_REQUEST')
    const server = this.#createServer(address, { channel })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, address, () => {
        server.off('error', reject)
        resolve()
      })
    })
    const actual = server.address()
    if (!actual || typeof actual === 'string')
      throw new PrivateNetworkError('INVALID_REQUEST')
    const endpoint = new URL(`https://${actual.family === 'IPv6' ? `[${actual.address}]` : actual.address}:${actual.port}`).origin
    this.#listeners.set(address, { server, endpoint })
    return endpoint
  }

  async unlisten(address: string): Promise<void> {
    const listener = this.#listeners.get(address)
    if (!listener)
      return
    this.#listeners.delete(address)
    const finished = new Promise<void>(resolve => listener.server.close(() => resolve()))
    for (const [socket, host] of this.#sockets) {
      if (host === address)
        socket.destroy()
    }
    await finished
  }

  async close(): Promise<void> {
    if (this.#closed)
      return
    this.#closed = true
    clearInterval(this.#expiration)
    this.#unsubscribe.dispose()
    for (const [socket, connection] of this.#connections) {
      connection.product.close()
      socket.terminate()
    }
    for (const response of this.#requests.keys()) response.destroy()
    this.#websocket.close()
    for (const [socket, address] of this.#sockets) {
      if (address === 'relay')
        socket.destroy()
    }
    await Promise.all([...this.#listeners.keys()].map(address => this.unlisten(address)))
  }

  #connected(socket: WebSocket, identity: AuthenticatedDevice, route: DeviceRoute) {
    try {
      this.#options.auth.assertCurrent(identity)
      const product = this.#options.connect(identity, {
        send: (frame) => {
          try {
            this.#options.auth.assertCurrent(identity)
          }
          catch {
            socket.terminate()
            return false
          }
          if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount + Buffer.byteLength(frame) > PRODUCT_LIMITS.connectionBytes) {
            socket.terminate()
            return false
          }
          socket.send(frame, (error) => {
            if (error)
              socket.terminate()
          })
          return true
        },
        close: () => socket.terminate(),
      })
      this.#connections.set(socket, { identity, product, route })
      socket.on('message', (data, binary) => {
        if (binary) {
          socket.terminate()
          return
        }
        void product.receive(data.toString()).catch(() => socket.terminate())
      })
      socket.on('error', () => socket.terminate())
      socket.once('close', () => {
        product.close()
        this.#connections.delete(socket)
      })
    }
    catch { socket.terminate() }
  }

  async #handle(request: IncomingMessage, response: ServerResponse, viaRelay: boolean) {
    const route = request.url ?? ''
    const download = route.startsWith('/v1/resources/') && (request.method === 'GET' || request.method === 'HEAD')
    if (this.#closed || (download ? this.#downloads >= downloadRequests : this.#inFlight >= limits.httpRequests))
      throw new PrivateNetworkError('LIMIT_EXCEEDED')
    if (download)
      this.#downloads++
    else this.#inFlight++
    try {
      if (route.includes('?') || route.includes('#')) {
        this.#rate(request, viaRelay)
        throw new PrivateNetworkError('INVALID_REQUEST')
      }
      if (route === '/v1/connection-info' && (request.method === 'GET' || request.method === 'HEAD')) {
        this.#rate(request, viaRelay)
        if (viaRelay) {
          response.writeHead(403).end()
          return
        }
        this.#json(response, { ...this.#options.identity, protocol: PRODUCT_PROTOCOL_VERSION, pairingVersion: 1 }, request.method === 'HEAD')
        return
      }
      if (route.startsWith('/v1/pairing/')) {
        this.#rate(request, viaRelay)
        if (request.method !== 'POST')
          throw new PrivateNetworkError('INVALID_REQUEST')
        const input = await readJson(request)
        let result: unknown
        switch (route) {
          case '/v1/pairing/pin':
            result = this.#options.auth.exchangePin(input, viaRelay)
            break
          case '/v1/pairing/prepare':
            result = this.#options.auth.prepare(input, viaRelay)
            break
          case '/v1/pairing/redeem':
            result = this.#options.auth.redeem(input, viaRelay)
            break
          case '/v1/pairing/recover':
            result = this.#options.auth.recover(input, viaRelay)
            break
          case '/v1/pairing/confirm':
            pairingConfirmSchema.parse(input)
            result = this.#options.auth.confirm(bearer(request), viaRelay)
            break
          default: throw new PrivateNetworkError('INVALID_REQUEST')
        }
        this.#json(response, result)
        return
      }
      const { identity, token } = this.#authenticate(request, viaRelay)
      this.#requests.set(response, identity.deviceId)
      if (route === '/v1/device' && request.method === 'GET') {
        this.#json(response, this.#options.auth.state(token))
      }
      else if (route === '/v1/device/endpoints' && request.method === 'GET' && this.#options.endpoints) {
        this.#json(response, privateNetworkEndpointsSchema.parse({ endpoints: this.#options.endpoints() }))
      }
      else if (route === '/v1/device/profile' && request.method === 'POST') {
        this.#options.auth.reportProfile(identity, await readJson(request))
        response.writeHead(204).end()
      }
      else if (['/v1/device/renew', '/v1/device/logout'].includes(route) && request.method === 'POST') {
        pairingConfirmSchema.parse(await readJson(request))
        if (route.endsWith('/renew')) {
          this.#json(response, this.#options.auth.renew(token))
        }
        else {
          this.#requests.delete(response)
          this.#options.auth.revoke(identity.deviceId)
          this.#json(response, { revoked: true })
        }
      }
      else if (!await this.#options.bytes?.(request, response, identity)) {
        throw new PrivateNetworkError('INVALID_REQUEST')
      }
    }
    finally {
      this.#requests.delete(response)
      if (download)
        this.#downloads--
      else this.#inFlight--
    }
  }

  #authenticate(request: IncomingMessage, viaRelay: boolean) {
    let identity: AuthenticatedDevice
    let token: string
    try {
      token = bearer(request)
      identity = this.#options.auth.authenticate(token)
    }
    catch (error) {
      this.#rate(request, viaRelay)
      throw error
    }
    this.#rate(request, viaRelay, identity)
    return { token, identity }
  }

  #rate(request: IncomingMessage, viaRelay: boolean, identity?: AuthenticatedDevice) {
    const route = request.url ?? ''
    const transfer = identity && (route.startsWith('/v1/uploads/') || route.startsWith('/v1/resources/'))
    const pairing = route.startsWith('/v1/pairing/')
    const limit = transfer ? limits.transferRequestsPerMinute : pairing ? limits.pairingRequestsPerMinute : limits.requestsPerMinute
    const key = identity
      ? `${transfer ? 'transfer' : 'device'}:${identity.deviceId}`
      : `${pairing ? 'pairing' : 'anonymous'}:${viaRelay ? 'relay' : request.socket.remoteAddress ?? 'unknown'}`
    const now = Date.now()
    for (const [address, entry] of this.#rates) {
      if (now - entry.start >= 60_000)
        this.#rates.delete(address)
    }
    let entry = this.#rates.get(key)
    if (!entry) {
      if (!identity && this.#rates.size >= 256)
        throw new PrivateNetworkError('LIMIT_EXCEEDED')
      entry = { start: now, count: 0 }
      this.#rates.set(key, entry)
    }
    if (++entry.count > limit)
      throw new PrivateNetworkError('LIMIT_EXCEEDED')
  }

  #json(response: ServerResponse, value: unknown, head = false) {
    if (response.destroyed)
      return
    response.setHeader('Content-Type', 'application/json; charset=utf-8')
    response.end(head ? undefined : JSON.stringify(value))
  }

  #failure(response: ServerResponse, error: unknown) {
    if (response.destroyed)
      return
    if (response.headersSent) {
      response.destroy()
      return
    }
    const safe = privateNetworkErrorSchema.shape.error.safeParse(error && typeof error === 'object' && 'code' in error ? error.code : undefined)
    const code = safe.success ? safe.data : error instanceof z.ZodError ? 'INVALID_REQUEST' : 'STORAGE_UNAVAILABLE'
    response.statusCode = error instanceof RelayPairingDenied ? 403 : code === 'NOT_AUTHORIZED' ? 401 : code === 'LIMIT_EXCEEDED' ? 429 : code === 'STORAGE_UNAVAILABLE' ? 503 : code === 'VERSION_CHANGED' ? 412 : code === 'RANGE_INVALID' ? 416 : code === 'UPLOAD_CONFLICT' ? 409 : code === 'RESOURCE_UNAVAILABLE' ? 404 : 400
    this.#json(response, { error: code })
  }
}

function bearer(request: IncomingMessage): string {
  const authorization = request.headers.authorization
  if (typeof authorization !== 'string' || !/^Bearer [\w.-]{1,256}$/.test(authorization))
    throw new PrivateNetworkError('NOT_AUTHORIZED')
  return authorization.slice(7)
}
async function readJson(request: IncomingMessage): Promise<unknown> {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json' || Number(request.headers['content-length'] ?? 0) > limits.requestBytes)
    throw new PrivateNetworkError('INVALID_REQUEST')
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const part of request) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part)
    bytes += chunk.byteLength
    if (bytes > limits.requestBytes)
      throw new PrivateNetworkError('LIMIT_EXCEEDED')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  }
  catch { throw new PrivateNetworkError('INVALID_REQUEST') }
}
