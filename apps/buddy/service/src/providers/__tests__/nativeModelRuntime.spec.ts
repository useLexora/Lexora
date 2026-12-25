import type { AuthInteraction, OAuthCredential, Provider } from '@earendil-works/pi-ai'
import { InMemoryCredentialStore } from '@earendil-works/pi-ai'
import { builtinProviders } from '@earendil-works/pi-ai/providers/all'
import { describe, expect, it, vi } from 'vitest'
import { normalizeContext } from '../../agent/native/messages'
import { createProviderModelRuntime } from '../createProviderModelRuntime'
import { NativeModelRuntime } from '../nativeModelRuntime'
import { prepareNativeRequest } from '../nativeProviderRequest'
import { ProviderRequestHeaders } from '../ProviderRequestHeaders'

const model = {
  id: 'a',
  name: 'Test',
  input: ['text' as const],
  maxTokens: 16,
  contextWindow: 128,
  reasoning: false,
  cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0 },
}

const input = { name: 'test', baseUrl: 'https://example.test', models: [model], api: 'openai-completions' }
const context = { messages: [{ role: 'user' as const, content: 'hello', timestamp: 1 }] }
const data = 'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
const textReply = () => new Response(data, { headers: { 'content-type': 'text/event-stream' } })

function runtime() {
  const store = new InMemoryCredentialStore()
  const runtime = new NativeModelRuntime(store)
  const registration = createProviderModelRuntime(runtime, new ProviderRequestHeaders({ getRequestHeaders: () => [] } as never))
  return { store, runtime, registration }
}

describe('native model runtime', () => {
  it('resolves the complete pinned catalog by provider without importing executable definitions in production', () => {
    const { runtime: native } = runtime()
    const reference = builtinProviders()
    expect(native.getProviders().map(p => p.id)).toEqual(reference.map(p => p.id))
    for (const source of reference) {
      expect(native.getModels(source.id)).toEqual(source.getModels())
      expect(native.getProvider(source.id)?.getAllModels?.()).toEqual(source.getAllModels?.() ?? source.getModels())
      for (const row of source.getModels())
        expect(native.getModel(source.id, row.id)?.api).toBe(row.api)
    }
  })

  it('publishes only valid model registrations and isolates independent accounts', () => {
    const { registration, runtime: native } = runtime()
    registration.registerProvider('a', input)
    registration.registerProvider('b', { ...input, baseUrl: 'https://second.test' })
    expect(native.getModel('a', 'a')).toMatchObject({ provider: 'a', baseUrl: input.baseUrl })
    expect(() => registration.registerProvider('a', { ...input, models: [model, model] })).toThrow('duplicate')
    expect(native.getModel('a', 'a')).toMatchObject({ provider: 'a', baseUrl: input.baseUrl })
    registration.unregisterProvider('a')
    expect(native.getModel('a', 'a')).toBeUndefined()
    expect(native.getModel('b', 'a')?.baseUrl).toBe('https://second.test')
  })

  it('uses the host credential on demand and supports explicitly anonymous models without forwarding stale credentials', async () => {
    const { store, runtime: native, registration } = runtime()
    const headers: Headers[] = []
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      headers.push(new Headers(init?.headers))
      return textReply()
    }
    registration.registerProvider('test', input)
    await store.modify('test', async () => ({ type: 'api_key', key: 'fixture' }))
    const start = () => native.completeSimple(native.getModel('test', 'a')!, context, { fetch })
    expect(await start()).toMatchObject({ stopReason: 'stop' })
    registration.registerProvider('test', { ...input, authentication: 'none' })
    expect(await start()).toMatchObject({ stopReason: 'stop' })
    expect(headers[0]!.get('authorization')).toBe('Bearer fixture')
    expect(headers[1]!.has('authorization')).toBe(false)
    await native.logout('test')
    registration.registerProvider('test', input)
    expect(await start()).toMatchObject({ stopReason: 'error' })
    expect(headers).toHaveLength(2)
  })

  it('preserves the credential rotation after a cancelled waiter, rechecking expiry under the store lock', async () => {
    const { store, runtime: native } = runtime()
    const oauth: OAuthCredential = { type: 'oauth', refresh: 'old', access: 'expired', expires: 1 }
    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const refresh = vi.fn(async () => {
      started.resolve()
      await gate.promise
      return { ...oauth, refresh: 'next', access: 'new', expires: Date.now() + 3600_000 }
    })
    const original = native.getProvider('openai')!
    const auth: Provider['auth'] = { oauth: { ...original.auth.oauth!, refresh, toAuth: async value => ({ apiKey: value.access }) } }
    native.registerNativeProvider({ ...original, auth })
    await store.modify('openai', async () => oauth)
    const controller = new AbortController()
    const result = native.getAuth('openai', { signal: controller.signal })
    await started.promise
    const concurrent = native.getAuth('openai')
    controller.abort()
    try {
      await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    }
    finally {
      gate.resolve()
    }
    await expect(concurrent).resolves.toMatchObject({ auth: { apiKey: 'new' } })
    await native.settleCredentialWrites()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(await store.read('openai')).toMatchObject({ access: 'new', refresh: 'next' })
  })

  it('rejects a cancelled OAuth login without storing tokens', async () => {
    const { runtime: native, store } = runtime()
    const signal = AbortSignal.abort()
    const interaction: AuthInteraction = { signal, prompt: vi.fn(), notify: vi.fn() }
    await expect(native.login('openai-codex', 'oauth', interaction)).rejects.toMatchObject({ name: 'AbortError' })
    expect(await store.list()).toEqual([])
    expect(interaction.prompt).not.toHaveBeenCalled()
  })

  it('uses the Azure regional endpoint and scoped deployment aliases', async () => {
    const { runtime: native } = runtime()
    const target = native.getModels('azure').find(row => row.api === 'openai-completions')!
    const result = await prepareNativeRequest(target, normalizeContext(context), { env: {
      AZURE_OPENAI_DEPLOYMENT_NAME_MAP: `${target.id}=old,${target.id}=deploy`,
      AZURE_OPENAI_BASE_URL: 'https://west.openai.azure.com/openai/v1/responses?api-version=2025',
    } })
    expect(result.model.baseUrl).toBe('https://west.openai.azure.com/openai/v1')
    expect(result.deployment).toBe('deploy')
    expect(result.fields.azureDeploymentName).toBe('deploy')
  })
})
