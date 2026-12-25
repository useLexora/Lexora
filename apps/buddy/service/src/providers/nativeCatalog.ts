import type { AnyModel, Api, Model, OAuthAuth, Provider, ProviderHeaders } from '../agent/contracts/ai'
import { loadBinding } from '../agent/native/binding'

interface Registry {
  register: (provider: string, ids: string[]) => void
  resolve: (provider: string, id: string) => number | null
  remove: (provider: string) => void
}

export interface ProviderBinding {
  NativeProviderCatalog: new () => Registry
  builtinManifest: () => string
  builtinModels: (id: string) => string
  azureUrl: (baseUrl: string) => string
  credentialRoute: (kind: string, key: boolean, oauth: boolean, expires: number, now: number, minimum: number) => 'api_key' | 'oauth' | 'refresh' | 'unavailable'
}

export interface Preset {
  id: string
  name: string
  baseUrl?: string
  headers?: ProviderHeaders
  apiKey?: string
  oauth?: Pick<OAuthAuth, 'name' | 'isSubscription'>
  chat: boolean
  generatedAt: number
}

let presets: ReadonlyMap<string, Preset> | undefined

export function builtinPresets() {
  if (!presets) {
    const descriptors: Preset[] = JSON.parse(loadBinding().builtinManifest())
    presets = new Map(descriptors.map(item => [item.id, item]))
  }
  return presets
}

export function builtinModels(provider: string): AnyModel[] {
  return JSON.parse(loadBinding().builtinModels(provider))
}

export function isChatModel(model: AnyModel): model is Model<Api> {
  return !model.type || model.type === 'chat'
}

// Preserve host object identity and callbacks. The Rust index contains only
// provider-scoped IDs and positions, never credentials or serialized closures.
export class NativeCatalog {
  readonly #index = new (loadBinding().NativeProviderCatalog)()
  readonly #rows = new Map<string, readonly Model<Api>[]>()

  publish(provider: Provider) {
    const rows = provider.getModels()
    if (rows.some(model => model.provider !== provider.id || !isChatModel(model)))
      throw new Error('Mismatched provider model')
    this.#index.register(provider.id, rows.map(model => model.id))
    this.#rows.set(provider.id, rows)
    return rows
  }

  read(provider: Provider) {
    return this.#rows.get(provider.id) ?? this.publish(provider)
  }

  resolve(provider: Provider, id: string) {
    const rows = this.read(provider)
    const index = this.#index.resolve(provider.id, id)
    return index == null ? undefined : rows[index]
  }

  remove(id: string) {
    this.#index.remove(id)
    this.#rows.delete(id)
  }
}
