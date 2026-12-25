import type { ApiKeyAuth, ApiKeyCredential, AuthCheck, AuthInteraction, AuthOperationOptions, AuthResult, AuthType, Credential, CredentialStore, LoginOptions, ModelAuth, OAuthAuth, OAuthCredential, Provider, ProviderAuth, ProviderAuthInteraction } from '@earendil-works/pi-ai'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import type { Preset } from './nativeCatalog'
import { loadBinding } from '../agent/native/binding'

const oauth = () => import('./oauth/protocol')

async function enterKey(id: string, name: string, input: ProviderAuthInteraction): Promise<ApiKeyCredential> {
  const ask = (message: string, secret = false) => {
    input.signal.throwIfAborted()
    return input.prompt({ message, type: secret ? 'secret' : 'text' })
  }
  const select = (message: string, options: Array<[string, string]>) => input.prompt({
    type: 'select',
    message,
    options: options.map(([id, label]) => ({ id, label })),
  })
  if (id === 'google-vertex') {
    const method = await select('Select Google Vertex AI authentication method:', [
      ['api-key', 'Google Cloud API key'],
      ['adc', 'Application Default Credentials'],
      ['service-account', 'Service account credentials file'],
    ])
    if (method === 'api-key')
      return { type: 'api_key', key: await ask('Enter Google Cloud API key', true) }
    if (method !== 'adc' && method !== 'service-account')
      throw new Error('Unknown Vertex authentication method')
    const env = {
      GOOGLE_CLOUD_PROJECT: await ask('Enter Google Cloud project ID'),
      GOOGLE_CLOUD_LOCATION: await ask('Enter Google Cloud location'),
      ...method === 'service-account' ? { GOOGLE_APPLICATION_CREDENTIALS: await ask('Enter service account credentials file path') } : {},
    }
    return { type: 'api_key', env }
  }
  if (id === 'amazon-bedrock') {
    const method = await select('Select Amazon Bedrock authentication method:', [
      ['bearer-token', 'Bearer token'],
      ['aws-profile', 'AWS profile'],
      ['credential-chain', 'Existing AWS credential chain'],
    ])
    if (method === 'bearer-token')
      return { type: 'api_key', key: await ask('Enter Amazon Bedrock bearer token', true) }
    if (method === 'aws-profile')
      return { type: 'api_key', env: { AWS_PROFILE: await ask('Enter AWS profile name') } }
    if (method !== 'credential-chain')
      throw new Error('Unknown Amazon Bedrock authentication method')
    await ask('Configure AWS credentials, then press Enter to continue')
    return { type: 'api_key' }
  }
  const key = await ask(`Enter ${name}`, true)
  if (id === 'cloudflare-ai-gateway' || id === 'cloudflare-workers-ai') {
    const env = {
      CLOUDFLARE_ACCOUNT_ID: await ask('Enter Cloudflare account ID'),
      ...id === 'cloudflare-ai-gateway' ? { CLOUDFLARE_GATEWAY_ID: await ask('Enter Cloudflare AI Gateway ID') } : {},
    }
    return { type: 'api_key', key, env }
  }
  return { type: 'api_key', key }
}

export function keyAuth(name: string, builtin?: string): ApiKeyAuth {
  return {
    name,
    login: input => enterKey(builtin ?? '', name, input),
    async resolve({ credential, signal }) {
      signal.throwIfAborted()
      if (!credential)
        return
      const { key, env } = credential
      if (builtin === 'cloudflare-ai-gateway' || builtin === 'cloudflare-workers-ai') {
        if (!key || !env?.CLOUDFLARE_ACCOUNT_ID || (builtin === 'cloudflare-ai-gateway' && !env.CLOUDFLARE_GATEWAY_ID))
          return
        if (builtin === 'cloudflare-ai-gateway') {
          return {
            auth: { headers: { 'cf-aig-authorization': `Bearer ${key}`, 'Authorization': null, 'x-api-key': null } },
            env,
            source: 'stored credential',
          }
        }
      }
      const adc = builtin === 'google-vertex' && (env?.GOOGLE_CLOUD_PROJECT || env?.GCLOUD_PROJECT) && env.GOOGLE_CLOUD_LOCATION
      if (key || adc || builtin === 'amazon-bedrock')
        return { auth: key ? { apiKey: key } : {}, env, source: 'stored credential' }
    },
  }
}

export function presetAuth(preset: Preset): ProviderAuth {
  return {
    apiKey: preset.apiKey ? keyAuth(preset.apiKey, preset.id) : undefined,
    oauth: preset.oauth && {
      ...preset.oauth,
      login: async (input, options) => (await oauth()).login(preset.id, input, options),
      refresh: async (credential, signal) => (await oauth()).refresh(preset.id, credential, signal),
      toAuth: async credential => (await oauth()).toAuth(preset.id, credential),
    },
  }
}

type Overrides = NonNullable<Parameters<ModelRuntime['getAuth']>[1]>

// A desktop account cannot inherit another provider's environment or files.
const isolatedContext = {
  env: async () => undefined,
  fileExists: async () => false,
}

export class NativeCredentials {
  readonly #overrides = new Map<string, ApiKeyCredential>()
  readonly #store?: CredentialStore
  readonly #pending = new Set<Promise<unknown>>()

  constructor(store?: CredentialStore) {
    this.#store = store
  }

  async read(id: string, options?: AuthOperationOptions) {
    options?.signal?.throwIfAborted()
    return this.#overrides.get(id) ?? this.#store?.read(id, options)
  }

  setKey(id: string, key: string) {
    this.#overrides.set(id, { type: 'api_key', key })
  }

  async login(provider: Provider, type: AuthType, interaction: AuthInteraction, options?: LoginOptions): Promise<Credential> {
    if (!this.#store)
      throw new Error('Missing credential store')
    const signal = interaction.signal ?? new AbortController().signal
    signal.throwIfAborted()
    const input = { signal, prompt: interaction.prompt.bind(interaction), notify: interaction.notify.bind(interaction) }
    const credential = type === 'oauth'
      ? await provider.auth.oauth?.login(input, options)
      : await provider.auth.apiKey?.login?.(input)
    signal.throwIfAborted()
    if (!credential)
      throw new Error('Unsupported provider login')
    await this.#store.modify(provider.id, async () => credential, { signal })
    this.#overrides.delete(provider.id)
    return credential
  }

  async logout(id: string, options?: AuthOperationOptions) {
    await this.#store?.delete(id, options)
    this.#overrides.delete(id)
  }

  async settle() {
    await Promise.allSettled([...this.#pending])
  }

  async check(provider: Provider, options?: AuthOperationOptions): Promise<AuthCheck | undefined> {
    const credential = await this.read(provider.id, options)
    if (credential?.type === 'oauth')
      return provider.auth.oauth ? { type: 'oauth' } : undefined
    const api = provider.auth.apiKey
    if (!api)
      return
    const input = { ctx: isolatedContext, signal: options?.signal ?? new AbortController().signal, credential }
    if (api.check)
      return api.check(input)
    const resolved = await api.resolve(input)
    return resolved && { type: 'api_key', source: resolved.source }
  }

  async resolve(provider: Provider, options: Overrides = {}): Promise<AuthResult | undefined> {
    const signal = options.signal ?? new AbortController().signal
    signal.throwIfAborted()
    const credential: Credential | undefined = options.apiKey !== undefined && provider.auth.apiKey
      ? { type: 'api_key', key: options.apiKey, env: options.env }
      : await this.read(provider.id, { signal })
    signal.throwIfAborted()
    const { oauth, apiKey } = provider.auth
    const minimum = options.minOAuthValidityMs ?? 0
    const route = (item?: Credential) => loadBinding().credentialRoute(
      item?.type ?? '',
      !!apiKey,
      !!oauth,
      item?.type === 'oauth' ? item.expires : 0,
      Date.now(),
      minimum,
    )
    const decision = route(credential)
    if (decision === 'api_key' && apiKey && credential?.type !== 'oauth') {
      const ctx = options.env ? { ...isolatedContext, env: async (name: string) => options.env?.[name] } : isolatedContext
      const value = credential && options.env ? { ...credential, env: { ...credential.env, ...options.env } } : credential
      return apiKey.resolve({ credential: value, ctx, signal })
    }
    if (decision === 'unavailable' || !oauth || credential?.type !== 'oauth')
      return
    let current = credential
    if (decision === 'refresh') {
      // The platform serializes modify per account. Re-read under its lock,
      // and preserve a rotated token even if the original turn is cancelled.
      const refreshed = await this.#renew(provider.id, signal, oauth, value => route(value) === 'refresh')
      signal.throwIfAborted()
      if (refreshed?.type !== 'oauth')
        return
      if (options.minOAuthValidityMs !== undefined && route(refreshed) === 'refresh')
        throw new Error('OAuth credential expires too soon')
      current = refreshed
    }
    const auth: ModelAuth = await oauth.toAuth(current)
    return { auth, source: 'OAuth' }
  }

  async #renew(id: string, signal: AbortSignal, oauth: OAuthAuth, expired: (value: OAuthCredential) => boolean) {
    if (!this.#store)
      throw new Error('Missing credential store')
    const waiting = new AbortController()
    const abort = () => waiting.abort(signal.reason)
    signal.throwIfAborted()
    signal.addEventListener('abort', abort, { once: true })
    const write = this.#store.modify(id, async (current) => {
      signal.removeEventListener('abort', abort)
      signal.throwIfAborted()
      if (current?.type === 'oauth' && expired(current))
        return oauth.refresh(current, AbortSignal.timeout(30_000))
    }, { signal: waiting.signal })
    this.#pending.add(write)
    const release = () => {
      signal.removeEventListener('abort', abort)
      this.#pending.delete(write)
    }
    void write.then(release, release)
    // Abort the caller's wait without discarding a rotated refresh token.
    const cancelled = Promise.withResolvers<never>()
    const stop = () => cancelled.reject(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
    try {
      signal.throwIfAborted()
      return await Promise.race([write, cancelled.promise])
    }
    finally {
      signal.removeEventListener('abort', stop)
    }
  }
}
