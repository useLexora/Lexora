import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { privateNetworkSecretSchema } from '../../../shared/privateNetwork/pairing'
import { relayOrigins } from './relayOrigins'

const callbackPath = '/relay/callback'

export async function requestRelayAuthorization(openExternal: (url: string) => Promise<void>, signal: AbortSignal) {
  signal.throwIfAborted()
  const state = randomBytes(32).toString('base64url')
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url')
  const callback = Promise.withResolvers<{ code: string, redirect_uri: string }>()
  let redirect: URL | undefined
  let consumed = false
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/plain; charset=utf-8')
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('Referrer-Policy', 'no-referrer')
    response.setHeader('Connection', 'close')
    const target = request.url ?? ''
    const validHost = request.headersDistinct.host?.length === 1 && request.headers.host === redirect?.host
    if (!redirect || !validHost || !target.startsWith(`${callbackPath}?`) || consumed || signal.aborted || request.method !== 'GET') {
      response.writeHead(400).end('Invalid authorization callback')
      return
    }
    const query = target.slice(callbackPath.length + 1)
    const params = new URLSearchParams(query)
    const code = privateNetworkSecretSchema.safeParse(params.get('code')).data
    const denied = params.get('error') === 'access_denied'
    if (params.size !== 2 || params.toString() !== query || params.get('state') !== state || (!code && !denied)) {
      response.writeHead(400).end('Invalid authorization callback')
      return
    }
    consumed = true
    if (code) {
      response.end('授权已收到，请返回 Lexora 查看登录结果。')
      callback.resolve({ code, redirect_uri: redirect.href })
    }
    else {
      response.end('已取消授权，可以关闭此页面。')
      callback.reject(new Error('RELAY_LOGIN_DENIED'))
    }
  })
  const abort = () => callback.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  server.on('error', callback.reject)
  try {
    server.listen({ host: '127.0.0.1', port: 0, signal }, () => {
      const address = server.address()
      if (!address || typeof address === 'string' || address.port < 1024 || address.port > 65535 || signal.aborted) {
        callback.reject(new Error('RELAY_CALLBACK_UNAVAILABLE'))
        return
      }
      redirect = new URL(`http://127.0.0.1:${address.port}${callbackPath}`)
      const url = new URL('/v1/auth/authorize', relayOrigins.cloud)
      url.search = new URLSearchParams({
        client_id: 'desktop',
        redirect_uri: redirect.href,
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }).toString()
      void Promise.resolve().then(() => openExternal(url.href)).catch(callback.reject)
    })
    const result = await callback.promise
    signal.throwIfAborted()
    return { client_id: 'desktop', ...result, code_verifier: verifier }
  }
  finally {
    signal.removeEventListener('abort', abort)
    server.close()
    server.closeAllConnections()
  }
}
