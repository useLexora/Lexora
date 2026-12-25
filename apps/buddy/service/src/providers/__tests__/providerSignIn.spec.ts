import type { AuthInteraction, OAuthCredential } from '@earendil-works/pi-ai'
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { InMemoryCredentialStore } from '@earendil-works/pi-ai'
import { builtinProviders } from '@earendil-works/pi-ai/providers/all'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NativeModelRuntime } from '../nativeModelRuntime'
import { login, refresh } from '../oauth/protocol'
import { fetchRadiusModels } from '../radiusCatalog'

const network = globalThis.fetch
const token = { access_token: 'access', refresh_token: 'fresh', expires_in: 3600 }
const chat = { ...token, scope: 'openid chatgpt.tokens.use.direct', id_token: 'identity' }
const claims = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'account' } })).toString('base64url')
const codex = { ...token, access_token: `header.${claims}.signature` }
const code = { user_code: 'XXXX', device_code: 'opaque', verification_uri: 'https://example.test/verify', interval: 1, expires_in: 900 }
const copilot = { token: 'tid=test;proxy-ep=proxy.business.githubcopilot.com;exp=test', expires_at: Date.now() / 1000 + 3600 }
const catalog = { data: [
  { id: 'allowed', model_picker_enabled: true },
  { id: 'denied', model_picker_enabled: true, policy: { state: 'disabled' } },
  { id: 'classifier', capabilities: { type: 'decisions' } },
  { id: 'not-a-chat', model_picker_enabled: true, capabilities: { supports: { tool_calls: false } } },
] }

function responses(...replies: unknown[]) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    if (!replies.length)
      throw new Error('Unexpected OAuth request')
    const value = replies.shift()
    return value instanceof Response ? value : Response.json(value)
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

function runtime() {
  const store = new InMemoryCredentialStore()
  return { store, native: new NativeModelRuntime(store) }
}

const options = { getDeviceId: randomUUID, agentName: 'Lexora' }
function input(answer: string) {
  return {
    prompt: vi.fn(async () => answer),
    notify: vi.fn(),
    signal: new AbortController().signal,
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('desktop sign-in', () => {
  for (const provider of builtinProviders().filter(p => p.auth.oauth)) {
    it(`derives ${provider.id} request credentials like the previous host`, async () => {
      const { native, store } = runtime()
      const grant: OAuthCredential = {
        type: 'oauth',
        access: provider.id === 'github-copilot' ? copilot.token : 'access',
        refresh: 'refresh',
        expires: Date.now() + 3600_000,
      }
      await store.modify(provider.id, async () => grant)
      const expected = await provider.auth.oauth!.toAuth(grant)
      expect((await native.getAuth(provider.id))?.auth).toEqual(expected)
    })
  }

  it.each([
    { id: 'openai', method: 'browser', exchange: chat },
    { id: 'openai-codex', method: 'browser', exchange: codex },
    { id: 'anthropic', method: 'copy_code', exchange: token },
    { id: 'anthropic', method: 'browser', exchange: token },
    { id: 'radius', method: 'browser', exchange: token },
    { id: 'openrouter', method: 'browser', exchange: { key: 'key' } },
  ])('exchanges $id $method authorization codes with a fresh PKCE challenge', async ({ id, method, exchange }) => {
    const { native, store } = runtime()
    const fetch = id === 'radius' ? responses({ authorizationEndpoint: 'https://example.test/authorize' }, exchange) : responses(exchange)
    let url!: URL
    const interaction: AuthInteraction = {
      notify(event) {
        if (event.type === 'auth_url')
          url = new URL(event.url)
      },
      async prompt(prompt) {
        if (prompt.type === 'select')
          return method
        const state = url.searchParams.get('state')
        if (method === 'copy_code')
          return `code#${state}`
        const callback = new URL(url.searchParams.get('redirect_uri') ?? url.searchParams.get('callback_url')!)
        callback.searchParams.set('code', 'code')
        if (state)
          callback.searchParams.set('state', state)
        if (id === 'openai')
          callback.searchParams.set('client_id', 'issued')
        return callback.href
      },
    }
    await native.login(id, 'oauth', interaction, options)
    const request = fetch.mock.calls.at(-1)![1]!
    expect(request.redirect).toBe('error')
    const data = request.body instanceof URLSearchParams ? Object.fromEntries(request.body) : JSON.parse(String(request.body))
    expect(data.code).toBe('code')
    expect(createHash('sha256').update(data.code_verifier).digest('base64url')).toBe(url.searchParams.get('code_challenge'))
    expect(data.code_verifier).not.toBe(url.searchParams.get('state'))
    expect(await store.read(id)).toMatchObject({ type: 'oauth', access: 'key' in exchange ? exchange.key : exchange.access_token })
    if (id === 'openai') {
      expect(await store.read(id)).toMatchObject({ clientId: 'issued' })
      expect(url.searchParams.get('agent_name_hint')).toBe('Lexora')
    }
    if (id === 'openai-codex')
      expect(await store.read(id)).toMatchObject({ accountId: 'account' })
  })

  it('accepts a real loopback callback after a stray request and closes the manual prompt', async () => {
    const fetch = responses({ key: 'result' })
    const interaction = input('')
    let callback!: URL
    let prompt!: AbortSignal
    let networkCheck!: Promise<void>
    const result = login('openrouter', {
      ...interaction,
      async prompt(value) {
        prompt = value.signal!
        return new Promise<string>(() => {})
      },
      notify(event) {
        if (event.type !== 'auth_url')
          return
        callback = new URL(new URL(event.url).searchParams.get('callback_url')!)
        networkCheck = (async () => {
          const stray = await network(new URL('/wrong?code=other', callback))
          expect(stray.status).toBe(400)
          callback.searchParams.set('code', 'local')
          const reply = await network(callback)
          expect(reply.status).toBe(200)
        })()
      },
    })
    await expect(result).resolves.toMatchObject({ access: 'result' })
    await networkCheck
    expect(prompt.aborted).toBe(true)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('rejects a mismatched state before sending the authorization code', async () => {
    const fetch = responses()
    const { native, store } = runtime()
    const interaction = input('copy_code')
    interaction.prompt.mockResolvedValueOnce('copy_code').mockResolvedValueOnce('code#wrong')
    await expect(native.login('anthropic', 'oauth', interaction)).rejects.toThrow('state')
    expect(fetch).not.toHaveBeenCalled()
    expect(await store.list()).toEqual([])
  })

  it.each([
    { id: 'openai-codex', method: 'device_code', replies: [{ user_code: 'XXXX', device_auth_id: 'auth', interval: '1' }, { authorization_code: 'code', code_verifier: 'verifier' }, codex], access: codex.access_token },
    { id: 'github-copilot', method: '', replies: [code, token, copilot, catalog], access: copilot.token },
    { id: 'meta', method: '', replies: [code, token, { api_key: 'key' }], access: 'key' },
    { id: 'xai', method: '', replies: [code, token], access: token.access_token },
    { id: 'kimi-coding', method: '', replies: [code, token], access: token.access_token },
    { id: 'radius', method: 'device-code', replies: [code, token], access: token.access_token },
  ])('stores $id credentials after device verification', async ({ id, method, replies, access }) => {
    const { native, store } = runtime()
    const fetch = responses(...replies)
    const interaction = input(method)
    await native.login(id, 'oauth', interaction)
    expect(await store.read(id)).toMatchObject({ type: 'oauth', access })
    expect(interaction.notify).toHaveBeenCalledWith(expect.objectContaining({ type: 'device_code', userCode: 'XXXX' }))
    if (id === 'github-copilot') {
      expect(fetch.mock.calls.at(-1)![0]).toBe('https://api.business.githubcopilot.com/models')
      expect(await store.read(id)).toMatchObject({ availableModelIds: ['allowed'], availableClassifierModelIds: ['classifier'] })
    }
  })

  it.each([
    { id: 'openai', replies: [chat], access: 'access' },
    { id: 'openai-codex', replies: [codex], access: codex.access_token },
    { id: 'github-copilot', replies: [copilot, catalog], access: copilot.token },
    { id: 'anthropic', replies: [token], access: 'access' },
    { id: 'xai', replies: [{ access_token: 'access' }], access: 'access' },
    { id: 'kimi-coding', replies: [token], access: 'access' },
    { id: 'meta', replies: [{ api_key: 'key' }], access: 'key' },
    { id: 'openrouter', replies: [], access: 'old' },
    { id: 'radius', replies: [token], access: 'access' },
  ])('renews $id using the stored refresh grant', async ({ id, replies, access }) => {
    const fetch = responses(...replies)
    const expired: OAuthCredential = { type: 'oauth', access: 'old', refresh: 'renew', expires: 0, clientId: 'client' }
    const renewed = await refresh(id, expired, new AbortController().signal)
    expect(renewed.access).toBe(access)
    if (id !== 'openrouter')
      expect(renewed.expires).toBeGreaterThan(Date.now())
    if (id === 'xai' || id === 'meta')
      expect(renewed.refresh).toBe('renew')
    for (const [, request] of fetch.mock.calls)
      expect(request?.redirect).toBe('error')
  })

  it('rejects a failed refresh without disclosing its response or overwriting credentials', async () => {
    const { native, store } = runtime()
    const old: OAuthCredential = { type: 'oauth', access: 'old', refresh: 'renew', expires: 0, clientId: 'client' }
    await store.modify('openai', async () => old)
    responses({ ...chat, scope: 'openid' })
    await expect(native.getAuth('openai')).rejects.toThrow('scope')
    expect(await store.read('openai')).toEqual(old)
    responses(Response.json({ error: 'private' }, { status: 403 }))
    await expect(native.getAuth('openai')).rejects.toThrow(/^OAuth request failed \(HTTP 403\)$/)
    expect(await store.read('openai')).toEqual(old)
  })

  it('blocks unsafe device verification URLs and malformed Copilot proxy hosts', async () => {
    const fetch = responses({ ...code, verification_uri: 'http://example.test' })
    await expect(login('xai', input(''))).rejects.toThrow('Untrusted')
    expect(fetch).toHaveBeenCalledTimes(1)
    responses({ ...copilot, token: 'proxy-ep=proxy.example.test' })
    await expect(refresh('github-copilot', { type: 'oauth', access: 'old', refresh: 'renew', expires: 0 }, new AbortController().signal)).rejects.toThrow('proxy')
  })

  it('normalizes mixed Radius models and drops unsupported image modalities', async () => {
    const entry = { id: 'sample', name: 'sample', contextWindow: 100, input: ['text'], cost: {} }
    const fetch = responses({
      baseUrl: 'https://radius.pi.dev',
      models: [{ ...entry, reasoning: false, maxTokens: 8 }, {}],
      decision: [entry],
      images: [{ ...entry, output: ['other', 'image'] }],
    })
    const result = await fetchRadiusModels('token', new AbortController().signal)
    expect(fetch.mock.calls[0]![1]!.headers).toBeInstanceOf(Headers)
    expect(result.map(row => row.api)).toEqual(['pi-messages', 'pi-decision', 'pi-image'])
    expect(result[2]).toMatchObject({ output: ['image'] })
  })

  it('does not send an account key to the public catalog and converts per-token prices only for permitted chat models', async () => {
    const { native, store } = runtime()
    const selected = native.getModels('openrouter')[0]!
    const data = [{
      id: selected.id,
      context_length: 0,
      pricing: {
        prompt: '0.000001',
        completion: '-1',
        overrides: [{ min_prompt_tokens: 2000, completion: '0.000002' }, { min_prompt_tokens: 9, utc_start: 10 }],
      },
    }]
    await store.modify('openrouter', async () => ({ type: 'api_key', key: 'test' }))
    const fetch = responses([], { data })
    const result = await native.refresh({ providers: ['openrouter'], allowNetwork: true })
    expect(result.errors.size).toBe(0)
    expect(new Headers(fetch.mock.calls[0]![1]!.headers).has('authorization')).toBe(false)
    expect(new Headers(fetch.mock.calls[1]![1]!.headers).get('authorization')).toBe('Bearer test')
    const rows = native.getModels('openrouter')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: selected.id,
      contextWindow: selected.contextWindow,
      cost: { input: 1, output: 0, tiers: [{ inputTokensAbove: 2000, input: 1, output: 2 }] },
    })
  })

  it('rejects foreign OpenAI callback addresses even if the code is present', async () => {
    const fetch = responses()
    const { native, store } = runtime()
    await expect(native.login('openai', 'oauth', input('https://example.test/auth/callback?code=code'), options)).rejects.toThrow('address')
    expect(await store.list()).toEqual([])
    expect(fetch).not.toHaveBeenCalled()
  })

  it('cancels device polling after the first pending grant', async () => {
    const controller = new AbortController()
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(code))
      .mockImplementationOnce(async () => {
        setTimeout(() => controller.abort(), 10)
        return Response.json({ error: 'authorization_pending' })
      })
    vi.stubGlobal('fetch', fetch)
    await expect(login('radius', { ...input('device-code'), signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})
