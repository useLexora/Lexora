import type { ProviderAuthInteraction } from '../../agent/contracts/ai'
import type { Fields } from './transport'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { https, required } from './transport'

export interface BrowserFlow {
  endpoint: string
  redirect: string
  params?: Fields
  manualOnly?: boolean
  dynamicPortFallback?: boolean
  requireFullUrl?: boolean
  randomPath?: boolean
}

function randomValue() {
  return randomBytes(32).toString('base64url')
}

export async function authorizeBrowser(input: ProviderAuthInteraction, flow: BrowserFlow) {
  const verifier = randomValue()
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const state = randomValue()
  const redirect = new URL(flow.redirect)
  const prompt = new AbortController()
  const signal = AbortSignal.any([input.signal, prompt.signal, AbortSignal.timeout(300_000)])
  signal.throwIfAborted()
  const done = Promise.withResolvers<URLSearchParams>()
  function validate(url: URL) {
    if (url.origin !== redirect.origin || url.pathname !== redirect.pathname || url.username || url.password)
      throw new Error('Unexpected OAuth callback address')
    const params = url.searchParams
    if (!flow.randomPath && (params.getAll('state').length !== 1 || params.get('state') !== state))
      throw new Error('OAuth state mismatch')
    if (params.has('error') || !params.get('code') || params.getAll('code').length !== 1)
      throw new Error('Missing OAuth authorization code')
    return params
  }
  function manual(value: string) {
    const raw = value.trim()
    if (flow.requireFullUrl || URL.canParse(raw)) {
      if (!URL.canParse(raw))
        throw new Error('A complete OAuth callback URL is required')
      return validate(new URL(raw))
    }
    if (raw.startsWith('code=') || raw.startsWith('?code=')) {
      const url = new URL(redirect)
      url.search = raw
      return validate(url)
    }
    // A code pasted by the user is bound to the original verifier by PKCE.
    const [code, echoed] = raw.split('#')
    if (echoed !== undefined && echoed !== state)
      throw new Error('OAuth state mismatch')
    return new URLSearchParams({ code: required(code, 'code') })
  }

  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    try {
      if (req.method !== 'GET' || req.headers.host !== redirect.host || !req.url?.startsWith('/'))
        throw new Error('Invalid callback request')
      const params = validate(new URL(req.url, redirect))
      res.end('Authorization received. Return to Lexora.')
      done.resolve(params)
    }
    catch {
      // An unrelated request (including a browser prefetch) cannot consume the callback.
      res.writeHead(400).end('Invalid OAuth callback.')
    }
  })
  const cancel = () => done.reject(signal.reason)
  try {
    if (!flow.manualOnly) {
      const listen = (port: number) => {
        server.listen(port, '127.0.0.1')
        return once(server, 'listening', { signal })
      }
      try {
        await listen(Number(redirect.port))
      }
      catch (error) {
        if (!flow.dynamicPortFallback || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE')
          throw error
        await listen(0)
      }
      const address = server.address()
      if (!address || typeof address === 'string')
        throw new Error('Cannot open OAuth callback port')
      redirect.port = String(address.port)
    }
    const target = new URL(https(flow.endpoint))
    const params: Fields = flow.randomPath
      ? { callback_url: redirect.href }
      : { ...flow.params, state, redirect_uri: redirect.href, response_type: 'code' }
    target.search = new URLSearchParams({ ...params, code_challenge: challenge, code_challenge_method: 'S256' }).toString()
    input.notify({ type: 'auth_url', url: target.href })
    signal.throwIfAborted()
    signal.addEventListener('abort', cancel, { once: true })
    const pasted = input.prompt({
      type: 'manual_code',
      message: flow.manualOnly ? 'Paste the authorization code' : 'Continue in your browser or paste the redirect URL',
      placeholder: flow.manualOnly ? 'code#state' : redirect.href,
      signal,
    }).then(manual)
    const result = await Promise.race([done.promise, pasted])
    return { verifier, state, redirect: redirect.href, code: required(result.get('code'), 'code'), client: result.get('client_id') }
  }
  finally {
    signal.removeEventListener('abort', cancel)
    prompt.abort()
    server.close()
    server.closeAllConnections()
  }
}
