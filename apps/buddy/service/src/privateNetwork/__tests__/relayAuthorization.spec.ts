import { createHash } from 'node:crypto'
import { request } from 'node:http'
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from 'undici'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { privateNetworkManagement } from '../../../../shared/privateNetwork/management'
import { getCloudAccount, loginCloud } from '../cloudSession'
import { isTrustedRelayOrigin, resolveRelayOrigins } from '../relayOrigins'

const original = getGlobalDispatcher()
const origin = 'https://cloud.uselexora.app'
const code = 'c'.repeat(43)
let cloud: MockAgent
let controller: AbortController

beforeEach(() => {
  controller = new AbortController()
  cloud = new MockAgent()
  cloud.disableNetConnect()
  setGlobalDispatcher(cloud)
})

afterEach(async () => {
  controller.abort()
  setGlobalDispatcher(original)
  await cloud.close()
})

async function start() {
  const browser = Promise.withResolvers<URL>()
  const result = loginCloud(async url => browser.resolve(new URL(url)), controller.signal)
  void result.catch(browser.reject)
  const url = await browser.promise
  const redirect = new URL(url.searchParams.get('redirect_uri')!)
  const state = url.searchParams.get('state')!
  return { url, redirect, state, result }
}

function callback(redirect: URL, query: string, { host = redirect.host, path = redirect.pathname, method = 'GET' } = {}) {
  return new Promise<number>((resolve, reject) => {
    const req = request(redirect, { agent: false, path: `${path}?${query}`, method, headers: { host } }, (response) => {
      response.resume()
      response.on('end', () => resolve(response.statusCode!))
    })
    req.on('error', reject)
    req.end()
  })
}

describe('relay environments', () => {
  it('keeps the production pair separate from development defaults and overrides', () => {
    expect(resolveRelayOrigins()).toEqual({ cloud: origin, relay: 'https://relay.uselexora.app' })
    expect(resolveRelayOrigins({})).toEqual({ cloud: 'http://127.0.0.1:9080', relay: 'https://127.0.0.1:8443' })
    expect(resolveRelayOrigins({ LEXORA_CLOUD_ORIGIN: 'http://127.0.0.1:3301', LEXORA_RELAY_ORIGIN: 'https://relay.example.org' }))
      .toEqual({ cloud: 'http://127.0.0.1:3301', relay: 'https://relay.example.org' })
  })

  it('pins development tickets to the exact relay unless the official primary is configured', () => {
    const primary = 'https://relay.uselexora.app'
    const node = 'https://eu-west-1.relay.uselexora.app'
    for (const environment of [resolveRelayOrigins({}), resolveRelayOrigins({ LEXORA_RELAY_ORIGIN: 'https://relay.example.org' }), resolveRelayOrigins({ LEXORA_RELAY_ORIGIN: node })]) {
      expect(isTrustedRelayOrigin(environment.relay, environment)).toBe(true)
      expect(isTrustedRelayOrigin(`${environment.relay}/`, environment)).toBe(false)
      expect(isTrustedRelayOrigin(primary, environment)).toBe(false)
      expect(isTrustedRelayOrigin('https://other.relay.uselexora.app', environment)).toBe(false)
    }
    expect(isTrustedRelayOrigin(node, resolveRelayOrigins({ LEXORA_RELAY_ORIGIN: primary }))).toBe(true)
  })

  it.each(['http://cloud.example.org', 'https://u@example.org', 'https://example.org:0', 'https://example.org/authorize', 'https://example.org?q=1', 'https://example.org#x', ''])('rejects invalid development origin %s', (value) => {
    expect(() => resolveRelayOrigins({ LEXORA_CLOUD_ORIGIN: value })).toThrow()
    expect(() => resolveRelayOrigins({ LEXORA_RELAY_ORIGIN: value })).toThrow()
  })
})

describe('desktop Cloud authorization', () => {
  it('uses an ephemeral loopback URI, validates the callback, then exchanges a single code with the matching PKCE verifier', async () => {
    const session = { login: 'fixture', token: 't'.repeat(43), expiresAt: new Date(Date.now() + 60_000).toISOString() }
    let exchange: Record<string, string> | undefined
    cloud.get(origin).intercept({ path: '/v1/auth/exchange', method: 'POST', headers: { 'content-type': 'application/json' } }).reply(200, ({ body }) => {
      exchange = JSON.parse(String(body))
      return session
    })
    const { url, redirect, state, result } = await start()
    expect(`${url.origin}${url.pathname}`).toBe(`${origin}/v1/auth/authorize`)
    expect(redirect.href).toBe(`http://127.0.0.1:${redirect.port}/relay/callback`)
    expect(Number(redirect.port)).toBeGreaterThanOrEqual(1024)
    expect(Number(redirect.port)).toBeLessThanOrEqual(65535)
    expect(state).toMatch(/^[\w-]{43}$/)
    const valid = `code=${code}&state=${state}`
    for (const options of [{ host: 'localhost' }, { host: '127.0.0.1:1' }, { path: '/other' }, { path: '/other/../relay/callback' }, { method: 'POST' }])
      expect(await callback(redirect, valid, options)).toBe(400)
    for (const query of [`?${valid}`, `${valid}&`, `code=${code}`, `code=${code}&state=wrong`, `code=short&state=${state}`, `error=other&state=${state}`, `${valid}&state=${state}`, `${valid}&code=${code}`, `${valid}&error=access_denied`, `${valid}&other=1`])
      expect(await callback(redirect, query)).toBe(400)
    expect(exchange).toBeUndefined()
    expect(await callback(redirect, valid)).toBe(200)
    expect(await result).toEqual({ ...session, origin })
    expect(exchange).toEqual({ client_id: 'desktop', platform: expect.stringMatching(/^(?:Linux|Windows|macOS)$/), code, redirect_uri: redirect.href, code_verifier: expect.stringMatching(/^[\w-]{43}$/) })
    const verifier = exchange!.code_verifier!
    expect(verifier).not.toBe(state)
    expect([...url.searchParams]).toEqual([
      ['client_id', 'desktop'],
      ['redirect_uri', redirect.href],
      ['state', state],
      ['code_challenge', createHash('sha256').update(verifier, 'ascii').digest('base64url')],
      ['code_challenge_method', 'S256'],
    ])
    await expect(callback(redirect, valid)).rejects.toMatchObject({ code: 'ECONNREFUSED' })
  })

  it('closes the listener on denial or local cancellation and rejects callbacks from a previous attempt', async () => {
    const first = await start()
    expect(await callback(first.redirect, `error=access_denied&state=${first.state}`)).toBe(200)
    await expect(first.result).rejects.toThrow('CLOUD_LOGIN_DENIED')
    await expect(callback(first.redirect, `code=${code}&state=${first.state}`)).rejects.toMatchObject({ code: 'ECONNREFUSED' })
    const second = await start()
    expect(second.state).not.toBe(first.state)
    expect(await callback(second.redirect, `code=${code}&state=${first.state}`)).toBe(400)
    controller.abort()
    await expect(second.result).rejects.toMatchObject({ name: 'AbortError' })
    await expect(callback(second.redirect, `code=${code}&state=${second.state}`)).rejects.toMatchObject({ code: 'ECONNREFUSED' })
  })

  it('closes the listener even if the browser fails or does not finish opening', async () => {
    let redirect: URL | undefined
    await expect(loginCloud(async (url) => {
      redirect = new URL(new URL(url).searchParams.get('redirect_uri')!)
      throw new Error('No browser')
    }, controller.signal)).rejects.toThrow('No browser')
    await expect(callback(redirect!, '')).rejects.toMatchObject({ code: 'ECONNREFUSED' })
    const browser = Promise.withResolvers<void>()
    const result = loginCloud(async () => {
      controller.abort()
      await browser.promise
    }, controller.signal)
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    browser.resolve()
  })

  it('checks an existing app session using an empty POST without exposing the token in the account', async () => {
    const session = { origin, login: 'fixture', token: 't'.repeat(43), expiresAt: new Date(Date.now() + 60_000).toISOString() }
    const account = { login: session.login, expiresAt: session.expiresAt, relayPaused: true }
    const request = { path: '/v1/auth/me', method: 'POST', body: '{}', headers: { authorization: `Bearer ${session.token}` } }
    cloud.get(origin).intercept(request).reply(200, account)
    await expect(getCloudAccount(session)).resolves.toEqual(account)
    cloud.get(origin).intercept(request).reply(401)
    await expect(getCloudAccount(session)).rejects.toThrow('CLOUD_UNAUTHORIZED')
  })

  it('does not accept the legacy address or credential fields over management IPC', () => {
    const { input } = privateNetworkManagement.cloudLogin
    expect(input.parse({})).toEqual({})
    for (const field of ['origin', 'login', 'password', 'invitation', 'code_verifier', 'token'])
      expect(input.safeParse({ [field]: 'fixture' }).success).toBe(false)
  })
})
