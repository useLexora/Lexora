import type { AnyModel, Api, AuthOperationOptions, CredentialStore, Model, ModelsRefreshOptions, ModelsRefreshResult, Provider, ProviderHeaders } from '@earendil-works/pi-ai'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import type { ProviderRegistration } from './ProviderModelCatalog'
import { normalizeContext } from '../agent/native/messages'
import { lazyStream } from '../agent/native/stream'
import { createBuiltin, ModelStore } from './nativeBuiltin'
import { builtinPresets, NativeCatalog } from './nativeCatalog'
import { streamNative } from './nativeChatProvider'
import { keyAuth, NativeCredentials } from './nativeCredentials'

export type BuddyModelRuntime = Pick<ModelRuntime, 'streamSimple' | 'completeSimple' | 'getAuth' | 'checkAuth' | 'getModels' | 'getProvider' | 'getModel' | 'getAvailable' | 'getAvailableSnapshot' | 'hasConfiguredAuth' | 'isUsingOAuth'>

function mergeHeaders(...sources: (ProviderHeaders | undefined)[]) {
  const values = new Map<string, [string, string | null]>()
  for (const source of sources) {
    if (!source)
      continue
    for (const [key, value] of Object.entries(source))
      values.set(key.toLowerCase(), [key, value])
  }
  return values.size ? Object.fromEntries(values.values()) : undefined
}

export class NativeModelRuntime implements BuddyModelRuntime {
  readonly #catalog = new NativeCatalog()
  readonly #providers = new Map<string, Provider>()
  readonly #credentials: NativeCredentials
  readonly #store: ModelStore
  readonly #available = new Map<string, readonly Model<Api>[]>()
  readonly #configured = new Map<string, 'api_key' | 'oauth'>()

  constructor(credentials?: CredentialStore, modelsStorePath?: string) {
    this.#credentials = new NativeCredentials(credentials)
    this.#store = new ModelStore(modelsStorePath)
    for (const id of builtinPresets().keys())
      this.#providers.set(id, createBuiltin(id)!)
  }

  getProviders() {
    return [...this.#providers.values()]
  }

  getProvider(id: string) {
    return this.#providers.get(id)
  }

  getModels(id?: string): readonly Model<Api>[] {
    if (id === undefined)
      return this.getProviders().flatMap(provider => this.#catalog.read(provider))
    const provider = this.#providers.get(id)
    return provider ? this.#catalog.read(provider) : []
  }

  getModel(id: string, model: string) {
    const provider = this.#providers.get(id)
    return provider && this.#catalog.resolve(provider, model)
  }

  registerProvider(id: string, { api, baseUrl, name, models }: ProviderRegistration) {
    const rows = models.map(model => ({ ...model, provider: id, api, baseUrl }))
    this.registerNativeProvider({
      id,
      baseUrl,
      name,
      auth: { apiKey: keyAuth(`${name} API key`) },
      getModels: () => rows,
      getAllModels: () => rows,
      stream: streamNative,
      streamSimple: streamNative,
    })
  }

  registerNativeProvider(provider: Provider) {
    this.#catalog.publish(provider)
    this.#providers.set(provider.id, provider)
    this.#available.delete(provider.id)
    this.#configured.delete(provider.id)
  }

  unregisterProvider(id: string) {
    this.#catalog.remove(id)
    this.#available.delete(id)
    this.#configured.delete(id)
    this.#providers.delete(id)
  }

  getAvailableSnapshot(): readonly Model<Api>[] {
    return [...this.#available.values()].flat()
  }

  async checkAuth(id: string, options?: AuthOperationOptions) {
    const provider = this.#providers.get(id)
    if (!provider)
      return
    const checked = await this.#credentials.check(provider, options)
    if (provider !== this.#providers.get(id))
      return
    if (checked)
      this.#configured.set(id, checked.type)
    else
      this.#configured.delete(id)
    return checked
  }

  async getAvailable(id?: string, options?: AuthOperationOptions): Promise<readonly Model<Api>[]> {
    if (id === undefined) {
      const result: Model<Api>[] = []
      for (const key of this.#providers.keys())
        result.push(...await this.getAvailable(key, options))
      return result
    }
    const provider = this.#providers.get(id)
    if (!provider || !await this.checkAuth(id, options)) {
      this.#available.delete(id)
      return []
    }
    const filter = provider.filterModels
    const rows = filter ? filter(this.getModels(id), await this.#credentials.read(id, options)) : this.getModels(id)
    if (provider !== this.#providers.get(id))
      return []
    this.#available.set(id, rows)
    return rows
  }

  hasConfiguredAuth(id: string) {
    return this.#configured.has(id)
  }

  isUsingOAuth(id: string) {
    return this.#configured.get(id) === 'oauth'
  }

  async getAuth(target: string | AnyModel, options?: Parameters<ModelRuntime['getAuth']>[1]) {
    const id = typeof target === 'string' ? target : target.provider
    const provider = this.#providers.get(id)
    if (!provider)
      return
    const resolution = await this.#credentials.resolve(provider, options)
    if (!resolution || provider !== this.#providers.get(id))
      return
    const headers = mergeHeaders(provider.headers, resolution.auth.headers, typeof target === 'string' ? undefined : target.headers)
    return { ...resolution, auth: { ...resolution.auth, headers } }
  }

  streamSimple(...[model, context, options]: Parameters<ModelRuntime['streamSimple']>) {
    const provider = this.#providers.get(model.provider)
    return lazyStream(model, async () => {
      if (!provider)
        throw new Error('Unknown provider')
      const resolved = await this.getAuth(model, options)
      if (!resolved)
        throw new Error('Provider is not configured')
      const { transformHeaders, ...rest } = options ?? {}
      const { auth, env } = resolved
      const headers = mergeHeaders(auth.headers, rest.headers)
      const target = auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model
      const prepared = transformHeaders ? await transformHeaders(headers ?? {}) : headers
      options?.signal?.throwIfAborted()
      if (provider !== this.#providers.get(model.provider))
        throw new Error('Provider changed during request setup')
      return provider.streamSimple(target, normalizeContext(context), {
        ...rest,
        apiKey: rest.apiKey ?? auth.apiKey,
        env: env || rest.env ? { ...env, ...rest.env } : undefined,
        headers: prepared,
      })
    }, undefined, options?.signal)
  }

  async completeSimple(...args: Parameters<ModelRuntime['completeSimple']>) {
    const stream = this.streamSimple(...args)
    for await (const event of stream) {
      if (event.type === 'done' || event.type === 'error')
        break
    }
    return stream.result()
  }

  async setRuntimeApiKey(id: string, key: string) {
    this.#credentials.setKey(id, key)
    await this.getAvailable(id)
  }

  async login(...[id, type, interaction, options]: Parameters<ModelRuntime['login']>) {
    const provider = this.#providers.get(id)
    if (!provider)
      throw new Error('Unknown provider')
    const credential = await this.#credentials.login(provider, type, interaction, options)
    this.#configured.set(id, credential.type)
    return credential
  }

  async logout(id: string, options?: AuthOperationOptions) {
    await this.#credentials.logout(id, options)
    this.#configured.delete(id)
    this.#available.delete(id)
  }

  settleCredentialWrites() {
    return this.#credentials.settle()
  }

  async refresh(options: ModelsRefreshOptions = {}): Promise<ModelsRefreshResult> {
    const errors = new Map<string, Error>()
    const signal = options.signal ?? new AbortController().signal
    for (const id of options.providers ?? this.#providers.keys()) {
      if (signal.aborted)
        break
      const provider = this.#providers.get(id)
      if (!provider?.refreshModels)
        continue
      const current = () => !signal.aborted && provider === this.#providers.get(id)
      try {
        const entry = await this.#store.read(id)
        const credential = await this.#credentials.read(id, { signal })
        if (!current())
          continue
        await provider.refreshModels({
          signal,
          allowNetwork: options.allowNetwork === true,
          force: options.force,
          stored: entry,
          credential,
          baseUrl: provider.baseUrl,
          publish: async ({ persist, update }) => {
            if (!current())
              return false
            if (persist !== undefined)
              await this.#store.save(id, persist)
            if (!current())
              return false
            if (update) {
              update()
              this.#catalog.publish(provider)
              this.#available.delete(id)
            }
            return true
          },
        })
      }
      catch (error) {
        errors.set(id, error instanceof Error ? error : new Error('Failed to update provider models'))
      }
    }
    return { errors, aborted: signal.aborted }
  }
}
