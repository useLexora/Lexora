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

describe('classifier models', () => {
  it('syncs builtin classifier models beside chat models and preserves image input, cost, and the enabled toggle', async () => {
    const runtime = new ClassifierRuntime()
    runtime.providers = [provider('openrouter', true), provider('anthropic')]
    runtime.models = [chat('openrouter', 'router-chat'), chat('openrouter', 'shared'), chat('anthropic', 'claude')]
    runtime.allModels = [
      ...runtime.models,
      classifier('openrouter', 'shared', ['text', 'image']),
      classifier('openrouter', 'jev', ['text', 'image']),
      classifier('openrouter', 'clef', ['text']),
    ]
    runtime.credentials = [
      { providerId: 'openrouter', type: 'api_key' } as CredentialInfo,
      { providerId: 'anthropic', type: 'api_key' } as CredentialInfo,
    ]
    const database = openDatabase()
    const service = createService(runtime, database)
    await restore(service, database, ['openrouter', 'anthropic'])

    const repository = createProviderRepository(database)
    expect(repository.models.find('openrouter', 'shared')).toMatchObject({ type: 'chat', sourceContextWindow: 128_000, sourceMaxTokens: 16_384 })
    expect(repository.models.find('openrouter', 'jev')).toMatchObject({
      type: 'classifier',
      source: 'builtin',
      api: 'typesafe-system-one',
      displayName: 'jev',
      input: ['text', 'image'],
      reasoning: false,
      cost: { cacheRead: 0, cacheWrite: 0, input: 1, output: 2 },
      compat: { imageInput: 'assets' },
      sourceContextWindow: null,
      sourceMaxTokens: null,
      enabled: false,
      available: true,
    })
    expect(await service.listModels('openrouter')).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'router-chat', type: 'chat', contextWindow: 128_000 }),
      expect.objectContaining({ id: 'shared', type: 'chat' }),
      expect.objectContaining({
        id: 'jev',
        type: 'classifier',
        sourceType: 'classifier',
        api: 'typesafe-system-one',
        enabled: false,
        available: true,
        capabilities: ['text', 'image'],
        sourceCapabilities: expect.objectContaining({ image: true }),
        contextWindow: null,
        maxTokens: null,
        hasParameterOverride: false,
      }),
      expect.objectContaining({
        id: 'clef',
        type: 'classifier',
        capabilities: ['text'],
        sourceCapabilities: expect.objectContaining({ image: false }),
        contextWindow: null,
        maxTokens: null,
      }),
    ]))
    expect(await service.listProviders()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'openrouter', supportsClassifierModels: true }),
      expect.objectContaining({ id: 'anthropic', supportsClassifierModels: false }),
    ]))

    await service.setModelEnabled('openrouter', 'jev', true)
    runtime.allModels = runtime.allModels.map(model => model.id === 'jev' ? { ...model, cost: { ...model.cost, output: 9 } } : model)
    await service.initializeProviders()
    expect(repository.models.find('openrouter', 'jev')).toMatchObject({
      enabled: true,
      cost: { output: 9 },
      input: ['text', 'image'],
    })

    runtime.allModels = runtime.allModels.filter(model => model.id !== 'clef')
    await service.initializeProviders()
    expect(repository.models.find('openrouter', 'clef')).toMatchObject({ type: 'classifier', enabled: false, available: false })
    expect(repository.models.find('openrouter', 'jev')).toMatchObject({ enabled: true, available: true })
    expect(await service.listModels('openrouter')).toContainEqual(expect.objectContaining({ id: 'clef', available: false }))
  })

  it('keeps OpenAI OAuth classifier models unavailable and rejects classifier creation until an API key is used', async () => {
    const runtime = new ClassifierRuntime()
    for (const id of ['openai', 'openai-codex'] as const) {
      runtime.providers.push(provider(id, true))
      runtime.models.push(chat(id, `${id}-chat`))
      runtime.allModels.push(classifier(id, `${id}-decider`, ['text']))
      runtime.credentials.push({ providerId: id, type: 'oauth' } as CredentialInfo)
    }
    const database = openDatabase()
    const service = createService(runtime, database)
    await restore(service, database, ['openai', 'openai-codex'])

    for (const id of ['openai', 'openai-codex'] as const) {
      expect(await service.listProviders()).toContainEqual(expect.objectContaining({
        id,
        supportsClassifierModels: true,
      }))
      expect(createProviderRepository(database).models.find(id, `${id}-decider`)).toMatchObject({
        type: 'classifier',
        available: true,
      })
      expect(await service.listModels(id)).toContainEqual(expect.objectContaining({
        id: `${id}-decider`,
        type: 'classifier',
        available: false,
        contextWindow: null,
        maxTokens: null,
      }))
      await expect(service.setModelEnabled(id, `${id}-decider`, true)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })
      await expect(service.upsertManualModel(id, { id: 'manual-decider', type: 'classifier', input: ['text'], reasoning: false }))
        .rejects
        .toMatchObject({ code: 'VALIDATION_FAILED' })
      await expect(service.setModelType(id, `${id}-chat`, 'classifier')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    }

    runtime.credentials = runtime.credentials.map(credential => ({ ...credential, type: 'api_key' as const }))
    expect(await service.listModels('openai')).toContainEqual(expect.objectContaining({ id: 'openai-decider', available: true }))
    await expect(service.setModelEnabled('openai', 'openai-decider', true)).resolves.toMatchObject({ enabled: true, available: true })
  })

  it('rejects classifier manual models and type overrides unless the builtin provider supports them', async () => {
    const runtime = new ClassifierRuntime()
    runtime.providers = [provider('openrouter', true), provider('anthropic')]
    runtime.models = [chat('openrouter', 'router-chat'), chat('anthropic', 'claude')]
    runtime.allModels = [...runtime.models, classifier('openrouter', 'jev', ['text'])]
    runtime.credentials = [
      { providerId: 'openrouter', type: 'api_key' } as CredentialInfo,
      { providerId: 'anthropic', type: 'api_key' } as CredentialInfo,
    ]
    const database = openDatabase()
    const service = createService(runtime, database)
    await restore(service, database, ['openrouter', 'anthropic'])
    await service.upsertCustomProvider({
      api: 'openai-responses',
      baseUrl: 'https://relay.example.test/v1',
      displayName: 'Relay',
      enabled: false,
      id: 'relay',
      models: [],
    })

    expect(await service.listProviders()).toContainEqual(expect.objectContaining({ id: 'relay', supportsClassifierModels: false }))
    await expect(service.upsertManualModel('relay', { id: 'manual-decider', type: 'classifier', input: ['text'], reasoning: false }))
      .rejects
      .toMatchObject({ code: 'VALIDATION_FAILED' })
    await expect(service.upsertManualModel('anthropic', { id: 'manual-decider', type: 'classifier', input: ['text'], reasoning: false }))
      .rejects
      .toMatchObject({ code: 'VALIDATION_FAILED' })
    await expect(service.setModelType('anthropic', 'claude', 'classifier')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })

    await expect(service.upsertManualModel('openrouter', {
      id: 'manual-decider',
      type: 'classifier',
      input: ['text', 'image'],
      name: 'Manual decider',
      reasoning: false,
    })).resolves.toMatchObject({
      id: 'manual-decider',
      type: 'classifier',
      source: 'manual',
      enabled: true,
      available: true,
      capabilities: ['text', 'image'],
      contextWindow: null,
      maxTokens: null,
      hasParameterOverride: false,
    })
    await expect(service.setModelType('openrouter', 'router-chat', 'classifier')).resolves.toMatchObject({
      id: 'router-chat',
      type: 'classifier',
      contextWindow: null,
      maxTokens: null,
      hasParameterOverride: false,
    })
  })

  it('resolves a classifier only while its provider, model, runtime entry, and credentials stay enabled', async () => {
    const runtime = new ClassifierRuntime()
    runtime.providers = [provider('openrouter', true)]
    runtime.models = [chat('openrouter', 'router-chat')]
    runtime.allModels = [...runtime.models, classifier('openrouter', 'jev', ['text', 'image'])]
    runtime.credentials = [{ providerId: 'openrouter', type: 'api_key' } as CredentialInfo]
    const database = openDatabase()
    const service = createService(runtime, database)
    await restore(service, database, ['openrouter'])
    const selection = { providerId: 'openrouter', modelId: 'jev' }

    expect(service.listEnabledClassifierModels()).toEqual([])
    expect(service.isClassifierModelAvailable(selection)).toBe(false)
    await expect(service.resolveClassifierSession(selection)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })

    await service.setModelEnabled('openrouter', 'jev', true)
    await service.setProviderEnabled('openrouter', true)
    expect(service.isClassifierModelAvailable(selection)).toBe(true)
    await expect(service.resolveClassifierModel(selection)).resolves.toMatchObject({ id: 'jev', type: 'classifier', input: ['text', 'image'] })
    await expect(service.resolveClassifierSession(selection)).resolves.toMatchObject({
      displayName: 'jev',
      input: ['text', 'image'],
      model: expect.objectContaining({ id: 'jev', provider: 'openrouter' }),
    })
    expect(service.executionModels.listEnabledClassifierModels()).toEqual([{
      providerId: 'openrouter',
      modelId: 'jev',
      displayName: 'jev',
      input: ['text', 'image'],
    }])

    await service.setModelEnabled('openrouter', 'jev', false)
    expect(service.isClassifierModelAvailable(selection)).toBe(false)
    await expect(service.resolveClassifierSession(selection)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })

    await service.setModelEnabled('openrouter', 'jev', true)
    await service.setProviderEnabled('openrouter', false)
    expect(service.isClassifierModelAvailable(selection)).toBe(false)
    await expect(service.resolveClassifierModel(selection)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })

    await service.setProviderEnabled('openrouter', true)
    runtime.allModels = runtime.allModels.filter(model => model.id !== 'jev')
    expect(service.isClassifierModelAvailable(selection)).toBe(false)
    await expect(service.resolveClassifierSession(selection)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })

    runtime.allModels.push(classifier('openrouter', 'jev', ['text', 'image']))
    expect(service.isClassifierModelAvailable(selection)).toBe(true)
    await service.clearCredential('openrouter')
    await service.listModels('openrouter')
    expect(service.isClassifierModelAvailable(selection)).toBe(false)
    expect(service.listEnabledClassifierModels()).toEqual([])
    await expect(service.resolveClassifierSession(selection)).rejects.toMatchObject({ code: 'AUTHENTICATION_REQUIRED' })
  })

  it('lists builtin classifier-only TypeSafe preset and supports custom typesafe-system-one relays end-to-end', async () => {
    const runtime = new ClassifierRuntime()
    runtime.providers.push({ ...provider('typesafe', true), name: 'TypeSafe' })
    runtime.allModels.push(classifier('typesafe', 'jev-latest', ['text', 'image']))
    const database = openDatabase()
    const service = createService(runtime, database, {
      supports: api => api === 'openai-completions' || api === 'openai-responses' || api === 'typesafe-system-one',
      discover: async () => ({
        complete: true,
        models: [
          { id: 'jev-latest', name: 'jev-latest' },
          { id: 'jev-1.14.0', name: 'jev-1.14.0' },
        ],
      }),
    })
    await service.initializeProviders()

    expect(service.listBuiltinPresets()).toContainEqual(expect.objectContaining({
      id: 'typesafe',
      displayName: 'TypeSafe',
    }))

    await service.upsertCustomProvider({
      api: 'typesafe-system-one',
      baseUrl: 'https://relay.example/v1',
      displayName: 'Relay Jev',
      enabled: true,
      id: 'relay-jev',
      models: [],
    })
    runtime.credentials.push({ providerId: 'relay-jev', type: 'api_key' })

    expect(await service.listProviders()).toContainEqual(expect.objectContaining({
      id: 'relay-jev',
      api: 'typesafe-system-one',
      canSyncModels: true,
      supportsClassifierModels: true,
    }))

    const synced = await service.syncModels('relay-jev')
    expect(synced).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'jev-latest', type: 'classifier', api: 'typesafe-system-one', enabled: false, available: true }),
      expect.objectContaining({ id: 'jev-1.14.0', type: 'classifier', api: 'typesafe-system-one', enabled: false, available: true }),
    ]))

    await expect(service.upsertManualModel('relay-jev', { id: 'bad-chat', type: 'chat' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    await expect(service.setModelType('relay-jev', 'jev-latest', 'chat')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })

    await service.setModelEnabled('relay-jev', 'jev-latest', true)
    expect(service.isClassifierModelAvailable({ providerId: 'relay-jev', modelId: 'jev-latest' })).toBe(true)
    await expect(service.resolveClassifierSession({ providerId: 'relay-jev', modelId: 'jev-latest' })).resolves.toMatchObject({
      displayName: 'jev-latest',
      input: ['text'],
      model: expect.objectContaining({
        id: 'jev-latest',
        provider: 'relay-jev',
        api: 'typesafe-system-one',
        baseUrl: 'https://relay.example/v1',
        type: 'classifier',
        input: ['text'],
      }),
    })

    const withImage = await service.setModelCapabilities('xycai-jev', 'jev-latest', { image: true })
    expect(withImage).toMatchObject({
      capabilities: ['text', 'image'],
      capabilityOverrides: { image: true },
      sourceCapabilities: expect.objectContaining({ image: false }),
    })
    expect(runtime.getModelOfType('classifier', 'xycai-jev', 'jev-latest')?.input).toEqual(['text', 'image'])
    await expect(service.resolveClassifierSession({ providerId: 'xycai-jev', modelId: 'jev-latest' })).resolves.toMatchObject({
      input: ['text', 'image'],
      model: expect.objectContaining({ input: ['text', 'image'] }),
    })
    await expect(service.setModelCapabilities('xycai-jev', 'jev-latest', { pdf: true })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })

    const restored = await service.setModelCapabilities('xycai-jev', 'jev-latest', null)
    expect(restored).toMatchObject({
      capabilities: ['text'],
      capabilityOverrides: null,
      sourceCapabilities: expect.objectContaining({ image: false }),
    })
    expect(runtime.getModelOfType('classifier', 'xycai-jev', 'jev-latest')?.input).toEqual(['text'])
  })
})

function openDatabase(): DatabaseSync {
  const database = openBuddyDatabase({ databasePath: ':memory:' })
  databases.push(database)
  return database
}

function createService(
  runtime: ClassifierRuntime,
  database: DatabaseSync,
  modelDiscovery: { supports: (api: string) => boolean, discover: () => Promise<{ models: Array<{ id: string, name?: string }>, complete: boolean }> } = {
    supports: () => false,
    discover: async () => ({ models: [], complete: true }),
  },
): ProviderService {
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
    modelDiscovery,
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
    auth: { apiKey: {}, oauth: id === 'openai' || id === 'openai-codex' ? {} : undefined },
    baseUrl: `https://api.${id}.test`,
    classify: classify ? async () => { throw new Error('classify should not run in catalog sync') } : undefined,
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
    compat: { imageInput: 'assets' },
    contextWindow: 8_000,
    cost: { cacheRead: 0, cacheWrite: 0, input: 1, output: 2 },
    id,
    input,
    name: id,
    provider: providerId,
  } as ClassifierModel<ClassifierApi>
}

class ClassifierRuntime implements ProviderModelRuntime {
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
    this.providers = [
      ...this.providers.filter(item => item.id !== providerId),
      provider(providerId, config.api === 'typesafe-system-one'),
    ]
    this.allModels = [
      ...this.allModels.filter(item => item.provider !== providerId),
      ...(config.classifierModels ?? []),
    ]
  }

  unregisterProvider(): void {}
}
