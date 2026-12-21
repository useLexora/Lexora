import type { AnyModel, Api, ClassifierApi, ClassifierModel, CredentialInfo, Model, Provider } from '@earendil-works/pi-ai'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import type { DatabaseSync } from 'node:sqlite'
import type { ProviderModelRuntime } from '../ProviderService'
import { isModelType } from '@earendil-works/pi-ai'
import { afterEach, describe, expect, it } from 'vitest'
import { openBuddyDatabase } from '../../storage/database'
import { createProviderRepository } from '../../storage/providerRepository'
import { createProviderResolutionRepository } from '../../storage/providerResolutionRepository'
import { AuthInteractionService } from '../AuthInteractionService'
import { createProviderCredentialStatus } from '../ProviderCredentialStatus'
import { ProviderService } from '../ProviderService'

const databases: DatabaseSync[] = []
afterEach(() => databases.splice(0).forEach(database => database.close()))

describe('chat model availability', () => {
  it('accepts only an enabled chat model that resolves, and rejects other types, disabled models, and missing credentials', async () => {
    const runtime = new ChatRuntime()
    runtime.providers = [provider('openrouter', true)]
    runtime.models = [chat('openrouter', 'router-chat')]
    runtime.allModels = [...runtime.models, classifier('openrouter', 'jev', ['text'])]
    runtime.credentials = [{ providerId: 'openrouter', type: 'api_key' } as CredentialInfo]
    const database = openDatabase()
    const service = createService(runtime, database)
    await restore(service, database, ['openrouter'])
    const chatSelection = { providerId: 'openrouter', modelId: 'router-chat' }
    const classifierSelection = { providerId: 'openrouter', modelId: 'jev' }

    expect(service.isChatModelAvailable(chatSelection)).toBe(false)
    expect(service.executionModels.isChatModelAvailable(chatSelection)).toBe(false)
    await service.setModelEnabled('openrouter', 'router-chat', true)
    expect(service.isChatModelAvailable(chatSelection)).toBe(false)
    await expect(resolveSession(service, chatSelection)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })

    await service.setProviderEnabled('openrouter', true)
    expect(service.isChatModelAvailable(chatSelection)).toBe(true)
    expect(service.executionModels.isChatModelAvailable(chatSelection)).toBe(true)
    await expect(resolveSession(service, chatSelection)).resolves.toMatchObject({
      model: expect.objectContaining({ id: 'router-chat', provider: 'openrouter' }),
    })

    expect(service.isChatModelAvailable(classifierSelection)).toBe(false)
    await service.setModelEnabled('openrouter', 'jev', true)
    expect(service.isChatModelAvailable(classifierSelection)).toBe(false)
    await expect(resolveSession(service, classifierSelection)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })

    for (const type of ['classifier', 'image-generation', 'speech'] as const) {
      await service.setModelType('openrouter', 'router-chat', type)
      expect(service.getModelType('openrouter', 'router-chat')).toBe(type)
      expect(service.isChatModelAvailable(chatSelection)).toBe(false)
      await expect(resolveSession(service, chatSelection)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })
    }
    await service.setModelType('openrouter', 'router-chat', 'chat')
    expect(service.isChatModelAvailable(chatSelection)).toBe(true)
    await expect(resolveSession(service, chatSelection)).resolves.toMatchObject({
      model: expect.objectContaining({ id: 'router-chat' }),
    })

    await service.setModelEnabled('openrouter', 'router-chat', false)
    expect(service.isChatModelAvailable(chatSelection)).toBe(false)
    await expect(resolveSession(service, chatSelection)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })

    await service.setModelEnabled('openrouter', 'router-chat', true)
    await service.setProviderEnabled('openrouter', false)
    expect(service.isChatModelAvailable(chatSelection)).toBe(false)
    await expect(resolveSession(service, chatSelection)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })

    await service.setProviderEnabled('openrouter', true)
    runtime.models = runtime.models.filter(model => model.id !== 'router-chat')
    expect(service.isChatModelAvailable(chatSelection)).toBe(false)
    await expect(resolveSession(service, chatSelection)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })
    runtime.models.push(chat('openrouter', 'router-chat'))
    expect(service.isChatModelAvailable(chatSelection)).toBe(true)

    await service.clearCredential('openrouter')
    expect(service.isChatModelAvailable(chatSelection)).toBe(true)
    await expect(resolveSession(service, chatSelection)).rejects.toMatchObject({ code: 'AUTHENTICATION_REQUIRED' })
  })

  it('accepts an enabled custom provider chat model once it is registered on the runtime', async () => {
    const runtime = new ChatRuntime()
    const database = openDatabase()
    const service = createService(runtime, database)
    await service.upsertCustomProvider({
      api: 'openai-responses',
      authentication: 'none',
      baseUrl: 'https://relay.example.test/v1',
      displayName: 'Relay',
      enabled: true,
      id: 'relay',
      models: [{ id: 'relay-chat', input: ['text'], reasoning: false }],
    })
    const selection = { providerId: 'relay', modelId: 'relay-chat' }

    expect(service.isChatModelAvailable(selection)).toBe(true)
    expect(service.executionModels.isChatModelAvailable(selection)).toBe(true)
    await expect(resolveSession(service, selection)).resolves.toMatchObject({
      model: expect.objectContaining({ id: 'relay-chat', provider: 'relay' }),
    })

    await service.upsertManualModel('relay', { id: 'relay-image', type: 'image-generation', input: ['text'], reasoning: false })
    expect(service.isChatModelAvailable({ providerId: 'relay', modelId: 'relay-image' })).toBe(false)
    await expect(resolveSession(service, { providerId: 'relay', modelId: 'relay-image' })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })

    await service.setModelEnabled('relay', 'relay-chat', false)
    expect(service.isChatModelAvailable(selection)).toBe(false)
    await expect(resolveSession(service, selection)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })

    await service.setModelEnabled('relay', 'relay-chat', true)
    await service.setProviderEnabled('relay', false)
    expect(service.isChatModelAvailable(selection)).toBe(false)
    await expect(resolveSession(service, selection)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })
  })
})

function resolveSession(service: ProviderService, selection: { providerId: string, modelId: string }) {
  return service.executionModels.resolveSession({ ...selection, contextWindow: null, maxTokens: null })
}

function openDatabase(): DatabaseSync {
  const database = openBuddyDatabase({ databasePath: ':memory:' })
  databases.push(database)
  return database
}

function createService(runtime: ChatRuntime, database: DatabaseSync): ProviderService {
  const status = async () => ({
    checkedAt: null,
    errorCount: 0,
    generatedAt: null,
    lastAttemptAt: null,
    modelCount: 0,
    providerCount: 0,
    source: 'builtin' as const,
    updatedAt: null,
  })
  return new ProviderService({
    authInteractions: new AuthInteractionService(),
    credentialStatus: createProviderCredentialStatus({ list: () => runtime.listCredentials() }),
    modelDiscovery: { supports: () => false, discover: async () => ({ models: [], complete: true }) },
    modelRuntime: runtime,
    modelSnapshot: {
      initialize: async () => {},
      getModels: () => [],
      getProviders: () => [],
      getStatus: status,
      refresh: status,
    },
    providers: createProviderRepository(database),
    resolutionRepository: createProviderResolutionRepository(database),
    sessionRuntime: runtime as unknown as ModelRuntime,
  })
}

async function restore(service: ProviderService, database: DatabaseSync, providerIds: readonly string[]) {
  const now = new Date().toISOString()
  const states = createProviderRepository(database).states
  for (const providerId of providerIds)
    states.upsert({ providerId, enabled: false, createdAt: now, updatedAt: now })
  await service.initializeProviders()
}

function provider(id: string, classify = false): Provider {
  return {
    auth: { apiKey: {} },
    baseUrl: `https://api.${id}.test`,
    classify: classify ? async () => { throw new Error('classify should not run') } : undefined,
    id,
    name: id,
  } as Provider
}

function chat(providerId: string, id: string): Model<Api> {
  return {
    api: 'openai-responses',
    baseUrl: `https://api.${providerId}.test`,
    contextWindow: 128_000,
    cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0 },
    id,
    input: ['text'],
    maxTokens: 16_384,
    name: id,
    provider: providerId,
    reasoning: false,
  }
}

function classifier(providerId: string, id: string, input: Array<'text' | 'image'>): ClassifierModel<ClassifierApi> {
  return {
    type: 'classifier',
    api: 'typesafe-system-one',
    baseUrl: `https://api.${providerId}.test`,
    contextWindow: 8_000,
    cost: { cacheRead: 0, cacheWrite: 0, input: 1, output: 2 },
    id,
    input,
    name: id,
    provider: providerId,
  } as ClassifierModel<ClassifierApi>
}

class ChatRuntime implements ProviderModelRuntime {
  credentials: CredentialInfo[] = []
  providers: Provider[] = []
  models: Model<Api>[] = []
  allModels: AnyModel[] = []

  registerNativeProvider(provider: Provider): void {
    this.providers.push(provider)
  }

  refresh(): Promise<Awaited<ReturnType<ModelRuntime['refresh']>>> {
    return Promise.resolve({ aborted: false, errors: new Map() })
  }

  getModels(providerId?: string): readonly Model<Api>[] {
    return providerId ? this.models.filter(model => model.provider === providerId) : this.models
  }

  async getAvailable(providerId?: string): Promise<readonly Model<Api>[]> {
    return this.getModels(providerId)
  }

  getAllModels(providerId?: string): readonly AnyModel[] {
    return providerId ? this.allModels.filter(model => model.provider === providerId) : this.allModels
  }

  async getAllAvailable(providerId?: string): Promise<readonly AnyModel[]> {
    return this.getAllModels(providerId)
  }

  getModelOfType<TType extends 'chat' | 'image' | 'classifier'>(type: TType, providerId: string, modelId: string) {
    const model = this.allModels.find(item => item.provider === providerId && item.id === modelId)
    return model && isModelType(model, type) ? model : undefined
  }

  getProvider(providerId: string): Provider | undefined {
    return this.providers.find(provider => provider.id === providerId)
  }

  getProviders(): readonly Provider[] {
    return this.providers.map(provider => ({
      ...provider,
      getModels: () => this.getModels(provider.id),
      getAllModels: () => this.getAllModels(provider.id),
    }))
  }

  listCredentials(): Promise<readonly CredentialInfo[]> {
    return Promise.resolve(this.credentials)
  }

  async login(): Promise<never> {
    throw new Error('Unexpected login')
  }

  logout(providerId: string): Promise<void> {
    this.credentials = this.credentials.filter(credential => credential.providerId !== providerId)
    return Promise.resolve()
  }

  registerProvider(providerId: string, config: Parameters<ProviderModelRuntime['registerProvider']>[1]): void {
    this.models = this.models.filter(model => model.provider !== providerId)
    this.allModels = this.allModels.filter(model => model.provider !== providerId)
    const registered = config.models.map(model => ({
      ...model,
      api: config.api,
      baseUrl: config.baseUrl,
      provider: providerId,
    })) as Model<Api>[]
    this.models.push(...registered)
    this.allModels.push(...registered)
    if (!this.providers.some(item => item.id === providerId))
      this.providers.push(provider(providerId))
  }

  unregisterProvider(providerId: string): void {
    this.providers = this.providers.filter(item => item.id !== providerId)
    this.models = this.models.filter(model => model.provider !== providerId)
    this.allModels = this.allModels.filter(model => model.provider !== providerId)
  }
}
