import type { Buffer } from 'node:buffer'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { randomBytes, randomInt } from 'node:crypto'
import { createServer } from 'node:http'
import process from 'node:process'

export interface PreviewRequest {
  method: 'GET' | 'HEAD'
  path: string
  accept: 'text/css' | 'text/html' | '*/*'
}

interface PreviewResponse {
  status: number
  type: string
  body: Buffer
}

type Load = (request: PreviewRequest, signal: AbortSignal) => Promise<PreviewResponse>

function validPath(path: string) {
  if (!/^\/[\x21-\x7E]{0,4095}$/.test(path) || /[\\#]/.test(path))
    return false
  try {
    const pathname = path.split('?', 1)[0]!
    const decoded = decodeURIComponent(pathname)
    return !/%(?:2f|5c)/i.test(pathname) && !decoded.startsWith('//') && !decoded.includes('\\')
      && !decoded.split('/').some(segment => segment === '.' || segment === '..')
      && !/\p{Cc}/u.test(decodeURIComponent(path))
  }
  catch { return false }
}

export function createPreviewBridge(load: Load, signal: AbortSignal, revoke: () => void) {
  // Cookie 不按端口隔离；macOS 默认只有 127.0.0.1 可绑定，因此预览页面使用不透明源。
  const opaque = process.platform === 'darwin'
  const host = opaque ? '127.0.0.1' : `127.${randomInt(1, 255)}.${randomInt(256)}.${randomInt(1, 255)}`
  const prefix = `/${randomBytes(24).toString('hex')}/`
  const ready = Promise.withResolvers<string>()
  let authority = ''
  let pending = 0

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const { method, headers, url = '' } = request
    const origin = `http://${authority}`
    const ownPage = headers.referer?.startsWith(origin + prefix)
    const scoped = url.startsWith(prefix)
    const path = scoped ? url.slice(prefix.length - 1) : url
    response.setHeader('Connection', 'close')
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('Referrer-Policy', 'same-origin')
    if (signal.aborted || !authority || !request.socket.remoteAddress?.startsWith('127.') || headers.host !== authority
      || (method !== 'GET' && method !== 'HEAD') || headers.upgrade || headers['service-worker'] || headers['transfer-encoding']
      || (headers['content-length'] && headers['content-length'] !== '0') || !validPath(path)
      || (headers.origin && headers.origin !== origin && !(opaque && headers.origin === 'null' && scoped))
      || (headers['sec-fetch-site'] === 'cross-site' && !(opaque && scoped && headers['sec-fetch-mode'] !== 'navigate'))
      || (!scoped && !ownPage)) {
      response.writeHead(403).end()
      return
    }
    if (headers.origin === 'null')
      response.setHeader('Access-Control-Allow-Origin', 'null')
    if (!scoped) {
      response.writeHead(307, { Location: prefix + path.slice(1) }).end()
      return
    }
    if (pending >= 8) {
      response.writeHead(429).end()
      return
    }
    const client = new AbortController()
    response.once('close', () => client.abort())
    pending++
    try {
      const destination = headers['sec-fetch-dest']
      const accept = destination === 'style' ? 'text/css' : destination === 'document' ? 'text/html' : '*/*'
      const result = await load({ method, path, accept }, client.signal)
      if (client.signal.aborted || signal.aborted)
        return
      if (result.status >= 300 && result.status < 400) {
        response.writeHead(502).end()
        return
      }
      response.writeHead(result.status, {
        'Content-Type': result.type,
        'Content-Security-Policy': `sandbox allow-scripts${opaque ? '' : ' allow-same-origin'}; default-src 'self' data: blob:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; worker-src 'none'; frame-src 'none'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'none'`,
        'Cross-Origin-Opener-Policy': 'same-origin',
        'X-Content-Type-Options': 'nosniff',
      }).end(result.body)
    }
    catch {
      if (!signal.aborted && !response.destroyed && !response.headersSent)
        response.writeHead(502).end()
    }
    finally { pending-- }
  }

  const server = createServer({ headersTimeout: 5000, requestTimeout: 15_000 }, (request, response) => {
    void handle(request, response).catch(() => response.destroy())
  })
  server.maxConnections = 16
  server.setTimeout(30_000)
  server.on('upgrade', (_, socket) => socket.destroy())
  server.on('connect', (_, socket) => socket.destroy())
  server.on('checkContinue', (_, response) => response.writeHead(417).end())
  server.on('error', () => {
    ready.reject(new Error('PREVIEW_LISTEN_FAILED'))
    revoke()
  })
  server.listen({ host, port: 0, exclusive: true }, () => {
    const address = server.address()
    if (!address || typeof address === 'string' || address.address !== host) {
      ready.reject(new Error('PREVIEW_LISTEN_FAILED'))
      revoke()
      return
    }
    authority = `${host}:${address.port}`
    ready.resolve(`http://${authority}${prefix}`)
  })
  return {
    ready: ready.promise,
    async close() {
      await ready.promise.catch(() => {})
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    },
  }
}
