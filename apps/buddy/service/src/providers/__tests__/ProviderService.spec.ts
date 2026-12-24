import type {
  Api,
  CredentialInfo,
  Model,
  Provider,
} from '@earendil-works/pi-ai'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import type { DatabaseSync } from 'node:sqlite'
import type { HostCredentialStore } from '../HostCredentialStore'
import type { ProviderModelDefinition, ProviderModelDiscovery } from '../ProviderModelDiscovery'
import type { ProviderServiceOptions } from '../ProviderService'
import type { ProviderCommit } from '../ProviderState'
import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai'
import { afterEach, describe, expect, it } from 'vitest'
import { providersRpc } from '../../../../shared/providers/providerApi'
import { openBuddyDatabase } from '../../storage/database'

import { createProviderRepository } from '../../storage/providerRepository'
import { AuthInteractionService } from '../AuthInteractionService'
import { HostCredentialStoreError } from '../HostCredentialStore'
import { supportsModelPdfInput } from '../modelCapabilities'
import { createProviderCredentialStatus } from '../ProviderCredentialStatus'
import { ProviderService } from '../ProviderService'

const databasePaths: string[] = []

afterEach(async () => {
  await Promise.all(databasePaths.splice(0).map(path => rm(path, { force: true, recursive: true })))
})

describe('providerService', () => {
  it('keeps same-name models, headers and live run counts scoped to each provider between reads', async () => {
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    const providers = createProviderRepository(database)
    const active: { provider: string, model: string }[] = []
    const service = createProviderServiceForTest({ authInteractions: new AuthInteractionService(), modelRuntime: new FakeModelRuntime(), providers, getActiveRuns: () => active })
    try {
      for (const id of ['first', 'second']) {
        await service.createCustomProvider({
          id,
          displayName: id,
          baseUrl: `https://${id}.example.test/v1`,
          api: id === 'first' ? 'openai-responses' : 'openai-completions',
          requestHeaders: [{ name: 'x-fixture', value: id }],
          models: [{ id: 'shared', input: ['text'], reasoning: false, contextWindow: 32000, maxTokens: 4000 }],
        })
      }
      await service.setModelEnabled('second', 'shared', false)
      active.push({ provider: 'first', model: 'shared' }, { provider: 'first', model: 'shared' })
      expect(await service.listModels()).toMatchObject([
        { providerId: 'first', id: 'shared', api: 'openai-responses', enabled: true },
        { providerId: 'second', id: 'shared', api: 'openai-completions', enabled: false },
      ])
      expect(await service.listProviders()).toMatchObject([
        { id: 'first', activeRunCount: 2, enabledModelCount: 1, modelCount: 1, requestHeaders: [{ name: 'x-fixture', value: 'first' }] },
        { id: 'second', activeRunCount: 0, enabledModelCount: 0, modelCount: 1, requestHeaders: [{ name: 'x-fixture', value: 'second' }] },
      ])
      active.length = 0
      providers.states.setRequestHeaders('first', [])
      await service.setModelEnabled('second', 'shared', true)
      expect(await service.listProviders()).toMatchObject([
        { id: 'first', activeRunCount: 0, requestHeaders: [] },
        { id: 'second', enabledModelCount: 1, requestHeaders: [{ name: 'x-fixture', value: 'second' }] },
      ])
    }
    finally {
      await service.dispose()
      database.close()
    }
  })

  it('merges image and speech capabilities without losing disabled local models', async () => {
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    const service = createProviderServiceForTest({ authInteractions: new AuthInteractionService(), modelRuntime: new FakeModelRuntime(), providers: createProviderRepository(database) })
    const plugin = { id: 'fixture.local', name: 'Local models', managementPage: true }
    const common = { providerId: 'plugin:fixture.local', available: true, plugin }
    try {
      service.setCapabilityModels([{ ...common, modelId: 'voice', kind: 'speech.synthesize' }])
      service.setCapabilityModels([{ ...common, modelId: 'image', title: 'Local image', kind: 'image.generate' }], 'images')
      expect(await service.listModels()).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'voice', type: 'speech', available: true }),
        expect.objectContaining({ id: 'image', displayName: 'Local image', type: 'image-generation', api: 'plugin-image', available: true }),
      ]))
      await service.setModelEnabled(common.providerId, 'image', false)
      service.setCapabilityModels([{ ...common, modelId: 'voice', kind: 'speech.synthesize', available: false }])
      expect(service.isPluginModelEnabled(plugin.id, 'image')).toBe(false)
      expect(service.isPluginModelEnabled(plugin.id, 'undiscovered')).toBe(true)
      expect(await service.listProviders()).toMatchObject([{ id: common.providerId, modelCount: 2, enabledModelCount: 0 }])
      service.setCapabilityModels([], 'images')
      expect(await service.listModels()).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'image', enabled: false, available: false })]))
      service.setCapabilityModels([{ ...common, modelId: 'image', kind: 'image.generate' }], 'images')
      expect(service.isPluginModelEnabled(plugin.id, 'image')).toBe(false)
    }
    finally {
      await service.dispose()
      database.close()
    }
  })

  it('resolves authentication types from current healthy observations without mixing provider instances', async () => {
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    let snapshot: HostCredentialStore['snapshot'] = {
      revision: 2,
      availability: 'known',
      providers: [
        { providerId: 'builtin-personal', revision: 1, presence: 'present', type: 'oauth' },
        { providerId: 'builtin-work', revision: 2, presence: 'present', type: 'api_key' },
      ],
    }
    const service = createProviderServiceForTest({
      authInteractions: new AuthInteractionService(),
      modelRuntime: new FakeModelRuntime(),
      providers: createProviderRepository(database),
      credentials: {
        get snapshot() { return snapshot },
        onDidChange: () => ({ dispose() {} }),
        dispose: async () => {},
      },
    })
    try {
      expect(service.getCredentialMetadata('openai')).toBeNull()
      expect(service.getCredentialMetadata('builtin-personal')).toEqual({ type: 'oauth', revision: 1 })
      expect(service.getCredentialMetadata('builtin-work')).toEqual({ type: 'api_key', revision: 2 })
      snapshot = { ...snapshot, availability: 'unknown' }
      expect(service.getCredentialMetadata('builtin-work')).toBeNull()
      snapshot = { ...snapshot, availability: 'known', providers: [
        { providerId: 'builtin-work', revision: 3, presence: 'present', type: 'oauth' },
      ] }
      expect(service.getCredentialMetadata('builtin-work')).toEqual({ type: 'oauth', revision: 3 })
      expect(service.getCredentialMetadata('builtin-personal')).toBeNull()
      snapshot = { ...snapshot, providers: [
        { providerId: 'builtin-work', revision: 4, presence: 'unknown', type: null },
      ] }
      expect(service.getCredentialMetadata('builtin-work')).toBeNull()
    }
    finally {
      await service.dispose()
      database.close()
    }
  })

  it('publishes committed configuration even when catalog application fails', async () => {
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    const runtime = new FakeModelRuntime()
    const repository = createProviderRepository(database)
    const service = createProviderServiceForTest({ authInteractions: new AuthInteractionService(), modelRuntime: runtime, providers: repository })
    const commits: ProviderCommit[] = []
    const stages: string[] = []
    service.onDidCommit(event => commits.push(event))
    service.onDidApplyCatalog(event => stages.push(event.stage))
    runtime.registerProvider = () => {
      throw new Error('fixture application failure')
    }
    try {
      await expect(service.createCustomProvider({ api: 'openai-completions', baseUrl: 'https://fixture.invalid/v1', displayName: 'Fixture', enabled: false, id: 'fixture', models: [] })).rejects.toThrow('fixture application failure')
      expect(repository.configs.findById('fixture')).toMatchObject({ displayName: 'Fixture' })
      expect(commits).toHaveLength(1)
      expect(commits[0]?.providers).toEqual([{ providerId: 'fixture', kind: 'added', executionChanged: true, enabled: false }])
      expect(stages).toEqual(['started', 'failed'])
      expect(JSON.stringify(commits)).not.toContain('https://fixture.invalid')
    }
    finally {
      await service.dispose()
      database.close()
    }
  })

  it('separates display changes, effective capabilities and semantic no-ops', async () => {
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    const runtime = new FakeModelRuntime()
    const service = createProviderServiceForTest({ authInteractions: new AuthInteractionService(), modelRuntime: runtime, providers: createProviderRepository(database) })
    try {
      await service.createCustomProvider({ api: 'openai-completions', baseUrl: 'https://fixture.invalid/v1', displayName: 'Fixture', enabled: false, id: 'fixture', models: [{ id: 'model', name: 'Model', input: ['text'], reasoning: false, contextWindow: 32000, maxTokens: 4000 }] })
      const commits: ProviderCommit[] = []
      service.onDidCommit(event => commits.push(event))
      await service.renameProvider('fixture', 'Renamed')
      expect(commits[0]?.providers[0]?.executionChanged).toBe(false)
      expect(commits[0]?.models).toEqual([])
      const before = service.snapshot
      await service.renameProvider('fixture', 'Renamed')
      expect(service.snapshot.revision).toBe(before.revision)
      await service.setModelCapabilities('fixture', 'model', { image: true })
      expect(commits.at(-1)?.models[0]?.facets).toContain('execution')
      expect(service.snapshot.catalogRevision).toBeGreaterThan(before.catalogRevision)
      expect(before.models[0]?.capabilities).not.toContain('image')
    }
    finally {
      await service.dispose()
      database.close()
    }
  })

  it('rejects late discovery after its provider has been removed', async () => {
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    const runtime = new FakeModelRuntime()
    const discovered = Promise.withResolvers<readonly ProviderModelDefinition[]>()
    const started = Promise.withResolvers<void>()
    const service = createProviderServiceForTest({ authInteractions: new AuthInteractionService(), modelRuntime: runtime, providers: createProviderRepository(database), modelDiscovery: createTestModelDiscovery(() => {
      started.resolve()
      return discovered.promise
    }) })
    try {
      await service.createCustomProvider({ api: 'openai-completions', baseUrl: 'https://fixture.invalid/v1', displayName: 'Fixture', enabled: false, id: 'fixture', models: [] })
      const pending = service.syncModels('fixture')
      const rejected = expect(pending).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })
      await started.promise
      await service.removeProvider('fixture')
      discovered.resolve([])
      await rejected
      expect(service.snapshot.providers).toEqual([])
      expect(service.snapshot.models).toEqual([])
    }
    finally {
      await service.dispose()
      database.close()
    }
  })

  it('protects provider identity and stored configuration while validating custom input', async () => {
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    try {
      const runtime = new FakeModelRuntime()
      runtime.providers = [provider('xiaomi')]
      const repository = createProviderRepository(database)
      const service = createProviderServiceForTest({ authInteractions: new AuthInteractionService(), modelRuntime: runtime, providers: repository })
      const input = { api: 'openai-completions' as const, baseUrl: 'http://proxy.example.test/v1', displayName: 'xiaomi', enabled: false, id: 'custom-xiaomi', models: [] }
      await expect(service.createCustomProvider({ ...input, id: 'xiaomi' })).rejects.toMatchObject({ code: 'PROVIDER_ID_CONFLICT' })
      expect(repository.configs.findById('xiaomi')).toBeNull()
      await service.createCustomProvider(input)
      const original = repository.configs.findById(input.id)
      await expect(service.createCustomProvider({ ...input, baseUrl: 'https://other.example.test/v1', displayName: 'replacement' })).rejects.toMatchObject({ code: 'PROVIDER_ID_CONFLICT' })
      expect(repository.configs.findById(input.id)).toEqual(original)
      await expect(service.createCustomProvider({ ...input, id: 'custom-another' })).resolves.toMatchObject({ id: 'custom-another', displayName: 'xiaomi' })
      await expect(service.upsertCustomProvider({ ...input, displayName: 'renamed' })).resolves.toMatchObject({ displayName: 'renamed' })
      await expect(service.upsertCustomProvider({ ...input, id: 'unsafe', apiKey: 'sk-test-secret' } as never))
        .rejects
        .toMatchObject({ code: 'VALIDATION_FAILED' })
      await expect(service.upsertCustomProvider({
        ...input,
        id: 'untrusted-metadata',
        models: [{ catalogProviderId: 'openai', id: 'model-1', input: ['text'], reasoning: false }],
      } as never)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    }
    finally {
      database.close()
    }
  })

  it('distinguishes unknown accounts, whole-store failure and absence without changing saved selections', async () => {
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    const repository = createProviderRepository(database)
    const runtime = new FakeModelRuntime()
    const ids = ['subscription', 'legacy', 'missing']
    runtime.providers = ids.map(provider)
    runtime.models = ids.map(id => model(id, 'saved'))
    const healthy: CredentialInfo[] = [{ providerId: 'legacy', type: 'api_key' }, { providerId: 'subscription', type: 'oauth' }]
    runtime.credentials = healthy
    let unreadableProviderDigests: string[] = []
    const credentialStatus = createProviderCredentialStatus({ list: () => runtime.listCredentials(), scan: async () => ({ providers: await runtime.listCredentials(), unreadableProviderDigests }) })
    const service = createProviderServiceForTest({ authInteractions: new AuthInteractionService(), modelRuntime: runtime, providers: repository, credentialStatus })
    const saved = () => ({ legacyModels: repository.models.list('legacy'), toggles: repository.models.list().map(({ providerId, modelId, enabled }) => ({ providerId, modelId, enabled })), states: repository.states.list(), defaultModel: repository.defaultModel.find() })
    const list = async () => providersRpc.list.response.parse(await service.listProviders())
    try {
      for (const id of ids)
        repository.states.upsert({ providerId: id, enabled: true, createdAt: 'fixture', updatedAt: 'fixture' })
      await service.initializeProviders()
      await service.setModelEnabled('legacy', 'saved', true)
      await service.setDefaultModel({ providerId: 'legacy', modelId: 'saved', reasoning: null })
      const before = saved()
      const getAvailable = runtime.getAvailable.bind(runtime)
      runtime.getAvailable = async (id) => {
        if (id === 'legacy')
          throw new Error('fixture model auth failure', { cause: new HostCredentialStoreError('CREDENTIAL_STORE_FAILURE') })
        return getAvailable(id)
      }
      await service.initializeProviders()
      expect(saved()).toEqual(before)
      runtime.getAvailable = getAvailable
      runtime.credentials = healthy.filter(item => item.type === 'oauth')
      unreadableProviderDigests = [createHash('sha256').update('legacy').digest('hex')]
      await service.initializeProviders()
      expect(await list()).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'legacy', credentialUnavailable: true, status: 'unavailable', syncUnavailableReason: 'credential_unavailable', enabled: true }),
        expect.objectContaining({ id: 'subscription', credentialUnavailable: false, status: 'available', storedCredentialType: 'oauth', setupComplete: true }),
        expect.objectContaining({ id: 'missing', credentialUnavailable: false, status: 'authentication_required' }),
      ]))
      await expect(service.setProviderEnabled('legacy', true)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })
      expect(saved()).toEqual(before)
      const modelsBeforeStoreFailure = repository.models.list()
      runtime.credentialsError = new HostCredentialStoreError('CREDENTIAL_STORE_FAILURE')
      await service.initializeProviders()
      expect((await list()).every(item => item.credentialUnavailable && item.status === 'unavailable')).toBe(true)
      expect(repository.models.list()).toEqual(modelsBeforeStoreFailure)
      expect(saved()).toEqual(before)
      runtime.credentialsError = new TypeError('fixture malformed response')
      await expect(list()).rejects.toThrow('fixture malformed response')
      runtime.credentialsError = null
      runtime.credentials = healthy
      unreadableProviderDigests = []
      expect(await list()).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'legacy', credentialUnavailable: false, status: 'available', enabled: true })]))
      expect(saved()).toEqual(before)
    }
    finally {
      await service.dispose()
      database.close()
    }
  })

  it('requires a currently authenticated and available provider before resolving a run model', async () => {
    const runtime = new FakeModelRuntime()
    runtime.providers = [{
      auth: { apiKey: {} },
      baseUrl: 'https://api.anthropic.com',
      id: 'anthropic',
      name: 'Anthropic',
    } as Provider]
    runtime.models = [model('anthropic', 'model-1')]
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    const service = createProviderServiceForTest({
      authInteractions: new AuthInteractionService(),
      modelRuntime: runtime,
      providers: createProviderRepository(database),
    })

    await restoreLegacyProvider(service, database, 'anthropic')
    await service.setModelEnabled('anthropic', 'model-1', true)
    const selection = {
      contextWindow: null,
      maxTokens: null,
      modelId: 'model-1',
      providerId: 'anthropic',
    }
    await expect(service.executionModels.resolveAvailable(selection)).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    })
    runtime.credentials = [{ providerId: 'anthropic', type: 'api_key' } as CredentialInfo]
    await service.setProviderEnabled('anthropic', true)
    await expect(service.executionModels.resolveAvailable(selection)).resolves.toMatchObject(runtime.models[0]!)
    runtime.credentials = []
    await expect(service.executionModels.resolveAvailable(selection)).rejects.toMatchObject({
      code: 'AUTHENTICATION_REQUIRED',
    })
    runtime.credentialsError = new HostCredentialStoreError('CREDENTIAL_STORE_UNAVAILABLE')
    await expect(service.executionModels.resolveAvailable(selection)).rejects.toMatchObject({
      code: 'CREDENTIAL_STORE_UNAVAILABLE',
    })
    await expect(service.listProviders()).resolves.toEqual([
      expect.objectContaining({ id: 'anthropic', status: 'unavailable' }),
    ])
    runtime.credentialsError = new HostCredentialStoreError('CREDENTIAL_STORE_FAILURE')
    await expect(service.listProviders()).resolves.toEqual([
      expect.objectContaining({ id: 'anthropic', status: 'unavailable' }),
    ])
    runtime.credentialsError = null
    runtime.credentials = [{ providerId: 'anthropic', type: 'api_key' } as CredentialInfo]
    await expect(service.executionModels.resolveAvailable({
      ...selection,
      contextWindow: 64_000,
      maxTokens: 8_000,
    })).resolves.toMatchObject({ contextWindow: 64_000, maxTokens: 8_000 })
    await expect(service.executionModels.resolveAvailable({
      ...selection,
      contextWindow: 64_000,
    })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    await expect(service.executionModels.resolveAvailable({
      ...selection,
      providerId: 'missing',
    })).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    })
    database.close()
  })

  it('keeps source parameters, user overrides, and source-update acknowledgement separate', async () => {
    const runtime = new FakeModelRuntime()
    runtime.providers = [provider('anthropic')]
    runtime.models = [model('anthropic', 'claude')]
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    const service = createProviderServiceForTest({
      authInteractions: new AuthInteractionService(),
      modelRuntime: runtime,
      providers: createProviderRepository(database),
    })

    await restoreLegacyProvider(service, database, 'anthropic')
    await expect(service.setModelParametersOverride('anthropic', 'claude', {
      contextWindow: 8_000,
      maxTokens: 16_000,
    })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    expect(await service.listModels('anthropic')).toEqual([
      expect.objectContaining({ hasParameterOverride: false }),
    ])
    await service.setModelParametersOverride('anthropic', 'claude', {
      contextWindow: 200_000,
      maxTokens: 32_000,
    })
    expect(await service.listModels('anthropic')).toEqual([
      expect.objectContaining({
        contextWindow: 200_000,
        hasParameterOverride: true,
        maxTokens: 32_000,
        sourceContextWindow: 128_000,
        sourceMaxTokens: 16_384,
        sourceParametersUpdated: false,
      }),
    ])
    expect(service.executionModels.resolve({
      contextWindow: null,
      maxTokens: null,
      modelId: 'claude',
      providerId: 'anthropic',
    })).toMatchObject({
      contextWindow: 200_000,
      maxTokens: 32_000,
    })

    runtime.models = [{
      ...runtime.models[0]!,
      contextWindow: 256_000,
      maxTokens: 64_000,
    }]
    await service.initializeProviders()
    expect(await service.listModels('anthropic')).toEqual([
      expect.objectContaining({
        contextWindow: 200_000,
        maxTokens: 32_000,
        sourceContextWindow: 256_000,
        sourceMaxTokens: 64_000,
        sourceParametersUpdated: true,
      }),
    ])

    await service.acknowledgeModelSourceUpdate('anthropic', 'claude')
    expect(await service.listModels('anthropic')).toEqual([
      expect.objectContaining({
        contextWindow: 200_000,
        hasParameterOverride: true,
        sourceParametersUpdated: false,
      }),
    ])

    await service.restoreModelSourceParameters('anthropic', 'claude')
    expect(await service.listModels('anthropic')).toEqual([
      expect.objectContaining({
        contextWindow: 256_000,
        hasParameterOverride: false,
        maxTokens: 64_000,
        sourceParametersUpdated: false,
      }),
    ])
    database.close()
  })

  it('enriches service-discovered models from a unique snapshot match without replacing user state', async () => {
    const runtime = new FakeModelRuntime()
    runtime.providers = [provider('openai')]
    runtime.models = [{
      ...model('openai', 'reasoner'),
      input: ['text', 'image'],
      reasoning: true,
      thinkingLevelMap: { max: null, xhigh: 'xhigh' },
    }]
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    const service = createProviderServiceForTest({
      authInteractions: new AuthInteractionService(),
      modelDiscovery: createTestModelDiscovery(() => Promise.resolve([{ id: 'reasoner' }])),
      modelRuntime: runtime,
      providers: createProviderRepository(database),
    })

    await service.upsertCustomProvider({
      api: 'openai-responses',
      baseUrl: 'https://api.openai.test/v1',
      displayName: 'OpenAI proxy',
      enabled: false,
      id: 'openai-proxy',
      models: [],
    })
    await service.syncModels('openai-proxy')
    expect(await service.listModels('openai-proxy')).toEqual([
      expect.objectContaining({
        capabilities: ['text', 'image', 'reasoning'],
        catalogMatch: 'matched',
        source: 'synced',
        sourceContextWindow: 128_000,
      }),
    ])
    database.exec(`
      UPDATE provider_model_states
      SET catalog_provider_id = NULL,
          source_fingerprint = '',
          thinking_level_map_json = NULL
      WHERE provider_id = 'openai-proxy' AND model_id = 'reasoner'
    `)
    await service.refreshModelSnapshot()
    const migratedMetadata = database.prepare(`
      SELECT catalog_provider_id, source_fingerprint, thinking_level_map_json
      FROM provider_model_states
      WHERE provider_id = 'openai-proxy' AND model_id = 'reasoner'
    `).get() as {
      catalog_provider_id: string | null
      source_fingerprint: string
      thinking_level_map_json: string | null
    }
    expect(migratedMetadata.catalog_provider_id).toBe('openai')
    expect(migratedMetadata.source_fingerprint).not.toBe('')
    expect(JSON.parse(migratedMetadata.thinking_level_map_json!)).toEqual({
      max: null,
      xhigh: 'xhigh',
    })
    await service.setModelEnabled('openai-proxy', 'reasoner', true)
    await service.setModelParametersOverride('openai-proxy', 'reasoner', {
      contextWindow: 96_000,
      maxTokens: 12_000,
    })

    runtime.models = [{
      ...runtime.models[0]!,
      contextWindow: 256_000,
      maxTokens: 32_000,
      thinkingLevelMap: { high: 'high', max: 'max' },
    }]
    await service.refreshModelSnapshot()

    expect(await service.listModels('openai-proxy')).toEqual([
      expect.objectContaining({
        catalogMatch: 'matched',
        contextWindow: 96_000,
        enabled: true,
        maxTokens: 12_000,
        sourceContextWindow: 256_000,
        sourceMaxTokens: 32_000,
        sourceParametersUpdated: true,
      }),
    ])
    database.close()
  })

  it('retains unanimous capabilities when token limits conflict and preserves overrides across reconciliation', async () => {
    const runtime = new FakeModelRuntime()
    runtime.providers = [provider('first'), provider('second')]
    runtime.models = [
      { ...model('first', 'shared'), input: ['text', 'image'], contextWindow: 256_000 },
      { ...model('second', 'shared'), input: ['text', 'image'], contextWindow: 512_000 },
    ]
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    const options = {
      authInteractions: new AuthInteractionService(),
      modelDiscovery: createTestModelDiscovery(() => Promise.resolve([{ id: 'relay/shared' }])),
      modelRuntime: runtime,
      providers: createProviderRepository(database),
    }
    const service = createProviderServiceForTest(options)
    try {
      await service.upsertCustomProvider({ id: 'relay', displayName: 'Relay', api: 'openai-completions', baseUrl: 'https://relay.example.test/v1' })
      await service.syncModels('relay')
      expect((await service.listModels('relay'))[0]).toMatchObject({
        id: 'relay/shared',
        catalogMatch: 'ambiguous',
        metadataKnown: true,
        capabilities: ['text', 'image'],
        sourceContextWindow: 128_000,
        catalog: { source: null },
      })
      await service.setModelEnabled('relay', 'relay/shared', true)
      await service.setModelCapabilities('relay', 'relay/shared', { image: false })
      await service.setModelParametersOverride('relay', 'relay/shared', { contextWindow: 64_000, maxTokens: 4_000 })
      await service.refreshModelSnapshot()
      await service.dispose()
      const restored = createProviderServiceForTest(options)
      try {
        await restored.initializeProviders()
        expect((await restored.listModels('relay'))[0]).toMatchObject({
          catalogMatch: 'ambiguous',
          enabled: true,
          capabilities: ['text'],
          sourceCapabilities: { image: true },
          contextWindow: 64_000,
          maxTokens: 4_000,
        })
        await restored.setModelCapabilities('relay', 'relay/shared', null)
        expect((await restored.listModels('relay'))[0]?.capabilities).toEqual(['text', 'image'])
        runtime.models[1] = { ...runtime.models[1]!, input: ['text'] }
        await restored.refreshModelSnapshot()
        expect((await restored.listModels('relay'))[0]).toMatchObject({
          catalogMatch: 'ambiguous',
          metadataKnown: false,
          capabilities: ['text'],
          contextWindow: 64_000,
          maxTokens: 4_000,
        })
      }
      finally {
        await restored.dispose()
      }
    }
    finally {
      await service.dispose()
      database.close()
    }
  })

  it('persists a chosen metadata source without changing the route or user overrides and retains it when missing', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lexora-buddy-catalog-selection-'))
    databasePaths.push(directory)
    const databasePath = join(directory, 'buddy.sqlite3')
    const database = openBuddyDatabase({ databasePath })
    const runtime = new FakeModelRuntime()
    runtime.providers = [provider('first'), provider('second')]
    runtime.models = [
      model('first', 'shared'),
      { ...model('second', 'shared'), input: ['text', 'image'], reasoning: true, contextWindow: 256_000 },
    ]
    const options = {
      authInteractions: new AuthInteractionService(),
      modelDiscovery: createTestModelDiscovery(() => Promise.resolve([{ id: 'shared' }])),
      modelRuntime: runtime,
    }
    const service = createProviderServiceForTest({ ...options, providers: createProviderRepository(database) })
    await service.upsertCustomProvider({
      id: 'relay',
      displayName: 'Relay',
      api: 'openai-responses',
      baseUrl: 'https://relay.example.test/v1',
    })
    await service.syncModels('relay')
    expect((await service.listModels('relay'))[0]).toMatchObject({ catalogMatch: 'ambiguous', metadataKnown: false })
    await service.setModelEnabled('relay', 'shared', true)
    await service.setModelParametersOverride('relay', 'shared', { contextWindow: 96_000, maxTokens: 12_000 })
    const selection = { providerId: 'second', modelId: 'shared' }
    await service.setModelCatalogSource('relay', 'shared', selection)
    expect((await service.listModels('relay'))[0]).toMatchObject({
      catalog: { selection, source: selection },
      catalogMatch: 'matched',
      metadataKnown: true,
      enabled: true,
      contextWindow: 96_000,
      maxTokens: 12_000,
      sourceContextWindow: 256_000,
      capabilities: ['text', 'image', 'reasoning'],
    })
    runtime.models.push(model('relay', 'shared'))
    expect(service.executionModels.resolve({ providerId: 'relay', modelId: 'shared', contextWindow: null, maxTokens: null })).toMatchObject({
      id: 'shared',
      provider: 'relay',
      api: 'openai-responses',
      baseUrl: 'https://relay.example.test/v1',
    })
    await expect(service.setModelCatalogSource('relay', 'shared', { providerId: 'first', modelId: 'other' }))
      .rejects
      .toMatchObject({ code: 'VALIDATION_FAILED' })
    database.close()

    const reopened = openBuddyDatabase({ databasePath })
    const restored = createProviderServiceForTest({ ...options, providers: createProviderRepository(reopened) })
    runtime.models = runtime.models.filter(model => model.provider !== 'second')
    await restored.initializeProviders()
    expect((await restored.listModels('relay'))[0]).toMatchObject({
      catalog: { selection, source: selection },
      catalogMatch: 'unmatched',
      metadataKnown: true,
      enabled: true,
      contextWindow: 96_000,
      maxTokens: 12_000,
      sourceContextWindow: 256_000,
      capabilities: ['text', 'image', 'reasoning'],
    })
    await restored.setModelCatalogSource('relay', 'shared', null)
    expect((await restored.listModels('relay'))[0]).toMatchObject({
      catalog: { selection: null, source: { providerId: 'first' } },
      catalogMatch: 'matched',
      contextWindow: 96_000,
      maxTokens: 12_000,
    })
    reopened.close()
  })

  it('preserves full and sparse capability overrides across sync and restart while untouched fields follow the source', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lexora-buddy-capabilities-'))
    databasePaths.push(directory)
    const databasePath = join(directory, 'buddy.sqlite3')
    let database = openBuddyDatabase({ databasePath })
    const runtime = new FakeModelRuntime()
    runtime.providers = [provider('origin')]
    runtime.models = [model('origin', 'shared')]
    const options = {
      authInteractions: new AuthInteractionService(),
      modelDiscovery: createTestModelDiscovery(() => Promise.resolve([{ id: 'shared' }])),
      modelRuntime: runtime,
    }
    let service = createProviderServiceForTest({ ...options, providers: createProviderRepository(database) })
    try {
      await service.upsertCustomProvider({ id: 'relay', displayName: 'Relay', api: 'openai-responses', baseUrl: 'https://relay.example.test/v1' })
      await service.syncModels('relay')
      const capabilities = { image: true, pdf: true, reasoningOptions: ['high', 'max'] as const }
      runtime.models.push({ ...model('relay', 'shared'), baseUrl: 'https://relay.example.test/v1' })
      await service.setModelCapabilities('relay', 'shared', { ...capabilities, reasoningOptions: [...capabilities.reasoningOptions] })
      await service.setModelParametersOverride('relay', 'shared', { contextWindow: 64_000, maxTokens: 8_000 })
      await service.syncModels('relay')
      await service.refreshModelSnapshot()
      expect((await service.listModels('relay'))[0]).toMatchObject({
        capabilities: ['text', 'image', 'pdf', 'reasoning'],
        capabilityOverrides: capabilities,
        contextWindow: 64_000,
        maxTokens: 8_000,
      })
      await service.dispose()
      database.close()

      database = openBuddyDatabase({ databasePath })
      service = createProviderServiceForTest({ ...options, providers: createProviderRepository(database) })
      await service.initializeProviders()
      const selection = { providerId: 'relay', modelId: 'shared', contextWindow: null, maxTokens: null }
      const effective = service.executionModels.resolve(selection)
      expect(supportsModelPdfInput(effective)).toBe(true)
      expect(effective.input).toEqual(['text', 'image'])
      expect(getSupportedThinkingLevels(effective)).toEqual(['high', 'max'])
      await service.setModelCapabilities('relay', 'shared', null)
      const defaults = service.executionModels.resolve(selection)
      expect(supportsModelPdfInput(defaults)).toBe(false)
      expect(defaults.input).toEqual(['text'])
      expect(defaults.reasoning).toBe(false)
      expect(defaults.contextWindow).toBe(64_000)
      expect(defaults.maxTokens).toBe(8_000)
      expect((await service.listModels('relay'))[0]?.capabilityOverrides).toBeNull()

      await service.setModelCapabilities('relay', 'shared', { image: true })
      runtime.models[0] = { ...runtime.models[0]!, reasoning: true, thinkingLevelMap: { off: 'none', low: 'low', max: 'max' } }
      await service.refreshModelSnapshot()
      expect((await service.listModels('relay'))[0]).toMatchObject({
        capabilityOverrides: { image: true },
        capabilities: ['text', 'image', 'reasoning'],
        reasoningOptions: getSupportedThinkingLevels(runtime.models[0]),
      })
      await service.dispose()
      database.close()

      database = openBuddyDatabase({ databasePath })
      service = createProviderServiceForTest({ ...options, providers: createProviderRepository(database) })
      await service.initializeProviders()
      expect((await service.listModels('relay'))[0]?.capabilityOverrides).toEqual({ image: true })
      await service.setModelCapabilities('relay', 'shared', { reasoningOptions: ['high'] })
      runtime.models[0] = { ...runtime.models[0]!, input: ['text', 'image'] }
      await service.refreshModelSnapshot()
      expect((await service.listModels('relay'))[0]).toMatchObject({
        capabilityOverrides: { reasoningOptions: ['high'] },
        capabilities: ['text', 'image', 'reasoning'],
        reasoningOptions: ['high'],
      })
      expect((await service.setModelCapabilities('relay', 'shared', {})).capabilityOverrides).toBeNull()
    }
    finally {
      await service.dispose()
      database.close()
    }
  })

  it('separates disabling, clearing local authentication, and removing a provider while protecting active runs', async () => {
    const runtime = new FakeModelRuntime()
    runtime.providers = [provider('anthropic')]
    runtime.models = [model('anthropic', 'claude')]
    runtime.credentials = [{ providerId: 'anthropic', type: 'api_key' } as CredentialInfo]
    let activeRuns: Array<{ model: string, provider: string }> = [{
      model: 'claude',
      provider: 'anthropic',
    }]
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    const service = createProviderServiceForTest({
      authInteractions: new AuthInteractionService(),
      getActiveRuns: () => activeRuns,
      modelRuntime: runtime,
      providers: createProviderRepository(database),
    })
    await restoreLegacyProvider(service, database, 'anthropic')
    await service.setModelEnabled('anthropic', 'claude', true)
    await service.setProviderEnabled('anthropic', true)

    await expect(service.setProviderEnabled('anthropic', false)).rejects.toMatchObject({
      code: 'PROVIDER_HAS_ACTIVE_RUNS',
    })
    await expect(service.setModelEnabled('anthropic', 'claude', false)).rejects.toMatchObject({
      code: 'PROVIDER_HAS_ACTIVE_RUNS',
    })
    await expect(service.setModelCapabilities('anthropic', 'claude', { image: true, reasoningOptions: ['high'] })).rejects.toMatchObject({
      code: 'PROVIDER_HAS_ACTIVE_RUNS',
    })
    await expect(service.logout('anthropic')).rejects.toMatchObject({
      code: 'PROVIDER_HAS_ACTIVE_RUNS',
    })
    await expect(service.clearCredential('anthropic')).rejects.toMatchObject({
      code: 'PROVIDER_HAS_ACTIVE_RUNS',
    })
    await expect(service.removeProvider('anthropic')).rejects.toMatchObject({
      code: 'PROVIDER_HAS_ACTIVE_RUNS',
    })
    expect(runtime.credentials).toHaveLength(1)

    activeRuns = []
    await service.setModelEnabled('anthropic', 'claude', false)
    expect(await service.listProviders()).toEqual([
      expect.objectContaining({ id: 'anthropic', enabledModelCount: 0, setupComplete: true }),
    ])

    await service.clearCredential('anthropic')
    expect(runtime.credentials).toEqual([])
    expect(await service.listProviders()).toEqual([
      expect.objectContaining({ added: true, setupComplete: false }),
    ])
    await service.removeProvider('anthropic')
    expect(await service.listProviders()).toEqual([])
    expect(service.listBuiltinPresets()).toContainEqual(expect.objectContaining({ id: 'anthropic' }))
    database.close()
  })

  it('enables models in one batch commit and rejects invalid batches without partial writes', async () => {
    const runtime = new FakeModelRuntime()
    runtime.providers = [provider('anthropic')]
    runtime.models = [
      model('anthropic', 'alpha'),
      model('anthropic', 'beta'),
      model('anthropic', 'gamma'),
    ]
    runtime.credentials = [{ providerId: 'anthropic', type: 'api_key' } as CredentialInfo]
    let activeRuns: Array<{ model: string, provider: string }> = []
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    const service = createProviderServiceForTest({
      authInteractions: new AuthInteractionService(),
      getActiveRuns: () => activeRuns,
      modelRuntime: runtime,
      providers: createProviderRepository(database),
    })
    await restoreLegacyProvider(service, database, 'anthropic')
    const commits: ProviderCommit[] = []
    service.onDidCommit(event => commits.push(event))
    try {
      await service.setModelsEnabled('anthropic', ['alpha', 'beta'], true)
      expect(commits).toHaveLength(1)
      expect(commits[0]?.models.map(entry => entry.modelId).sort()).toEqual(['alpha', 'beta'])
      expect((await service.listModels('anthropic')).filter(entry => entry.enabled).map(entry => entry.id)).toEqual(['alpha', 'beta'])

      await expect(service.setModelsEnabled('anthropic', ['gamma', 'missing'], true)).rejects.toMatchObject({
        code: 'PROVIDER_UNAVAILABLE',
      })
      expect(commits).toHaveLength(1)
      expect((await service.listModels('anthropic')).filter(entry => entry.enabled).map(entry => entry.id)).toEqual(['alpha', 'beta'])

      activeRuns = [{ model: 'alpha', provider: 'anthropic' }]
      await expect(service.setModelsEnabled('anthropic', ['alpha', 'beta'], false)).rejects.toMatchObject({
        code: 'PROVIDER_HAS_ACTIVE_RUNS',
      })
      expect(commits).toHaveLength(1)
      expect((await service.listModels('anthropic')).filter(entry => entry.enabled).map(entry => entry.id)).toEqual(['alpha', 'beta'])

      activeRuns = []
      await service.setModelsEnabled('anthropic', ['alpha', 'beta', 'gamma'], false)
      expect(commits).toHaveLength(2)
      expect((await service.listModels('anthropic')).filter(entry => entry.enabled)).toEqual([])
    }
    finally {
      await service.dispose()
      database.close()
    }
  })

  it.each([
    {
      failure: 'the second model write',
      sql: `
        CREATE TRIGGER fail_batch BEFORE UPDATE ON provider_model_states
        WHEN OLD.provider_id = 'anthropic' AND OLD.model_id = 'beta' AND NEW.enabled = 0
        BEGIN SELECT RAISE(ABORT, 'fixture batch failure'); END;
      `,
    },
    {
      failure: 'the matching default deletion',
      sql: `
        CREATE TRIGGER fail_batch BEFORE DELETE ON default_model_setting
        WHEN OLD.provider_id = 'anthropic' AND OLD.model_id = 'alpha'
        BEGIN SELECT RAISE(ABORT, 'fixture batch failure'); END;
      `,
    },
  ])('rolls back every model and the default when SQLite rejects $failure without publishing', async ({ sql }) => {
    const directory = mkdtempSync(join(tmpdir(), 'lexora-buddy-batch-rollback-'))
    databasePaths.push(directory)
    const databasePath = join(directory, 'buddy.sqlite3')
    const database = openBuddyDatabase({ databasePath })
    const observerDatabase = openBuddyDatabase({ databasePath })
    const runtime = new FakeModelRuntime()
    runtime.providers = [provider('anthropic')]
    runtime.models = [model('anthropic', 'alpha'), model('anthropic', 'beta')]
    runtime.credentials = [{ providerId: 'anthropic', type: 'api_key' } as CredentialInfo]
    const repository = createProviderRepository(database)
    const service = createProviderServiceForTest({
      authInteractions: new AuthInteractionService(),
      modelRuntime: runtime,
      providers: repository,
    })
    try {
      await restoreLegacyProvider(service, database, 'anthropic')
      await service.setModelsEnabled('anthropic', ['alpha', 'beta'], true)
      await service.setProviderEnabled('anthropic', true)
      await service.setDefaultModel({ providerId: 'anthropic', modelId: 'alpha', reasoning: null })
      const beforeModels = database.prepare('SELECT * FROM provider_model_states ORDER BY provider_id, model_id').all()
      const beforeDefault = database.prepare('SELECT * FROM default_model_setting').all()
      const beforeSnapshot = service.snapshot
      const commits: ProviderCommit[] = []
      const observedModels: unknown[] = []
      const observedDefaults: unknown[] = []
      service.onDidCommit((event) => {
        commits.push(event)
        observedModels.push(observerDatabase.prepare('SELECT model_id, enabled FROM provider_model_states ORDER BY model_id').all())
        observedDefaults.push(observerDatabase.prepare('SELECT * FROM default_model_setting').all())
      })
      database.exec(sql)

      await expect(service.setModelsEnabled('anthropic', ['alpha', 'beta'], false)).rejects.toThrow('fixture batch failure')

      expect(database.prepare('SELECT * FROM provider_model_states ORDER BY provider_id, model_id').all()).toEqual(beforeModels)
      expect(database.prepare('SELECT * FROM default_model_setting').all()).toEqual(beforeDefault)
      expect(await service.getDefaultModel()).toEqual({ providerId: 'anthropic', modelId: 'alpha', reasoning: null })
      expect(service.snapshot).toEqual(beforeSnapshot)
      expect(commits).toEqual([])
      expect(observedModels).toEqual([])
      expect(observedDefaults).toEqual([])

      database.exec('DROP TRIGGER fail_batch')
      const updated = await service.setModelsEnabled('anthropic', ['alpha', 'beta', 'alpha'], false)

      expect(updated.map(entry => ({ id: entry.id, enabled: entry.enabled }))).toEqual([
        { id: 'alpha', enabled: false },
        { id: 'beta', enabled: false },
      ])
      expect(commits).toHaveLength(1)
      expect(commits[0]).toMatchObject({
        defaultModelChanged: true,
        defaultModel: null,
        models: [
          { modelId: 'alpha', current: { enabled: false } },
          { modelId: 'beta', current: { enabled: false } },
        ],
      })
      expect(observedModels).toEqual([[
        { model_id: 'alpha', enabled: 0 },
        { model_id: 'beta', enabled: 0 },
      ]])
      expect(observedDefaults).toEqual([[]])
      expect(repository.defaultModel.find()).toBeNull()
      expect(await service.getDefaultModel()).toBeNull()
    }
    finally {
      await service.dispose()
      observerDatabase.close()
      database.close()
    }
  })

  it('rejects connection edits, manual models and discovery while custom provider runs are active', async () => {
    const runtime = new FakeModelRuntime()
    let activeRuns: Array<{ model: string, provider: string }> = []
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    const service = createProviderServiceForTest({
      authInteractions: new AuthInteractionService(),
      getActiveRuns: () => activeRuns,
      modelRuntime: runtime,
      providers: createProviderRepository(database),
    })
    await service.upsertCustomProvider({
      api: 'openai-responses',
      baseUrl: 'https://old.example.test/v1',
      displayName: 'Custom provider',
      enabled: false,
      id: 'custom-provider',
      models: [],
    })
    activeRuns = [{ model: 'model-1', provider: 'custom-provider' }]

    await expect(service.upsertCustomProvider({
      api: 'openai-completions',
      baseUrl: 'https://new.example.test/v1',
      displayName: 'Changed provider',
      enabled: false,
      id: 'custom-provider',
      models: [],
    })).rejects.toMatchObject({ code: 'PROVIDER_HAS_ACTIVE_RUNS' })
    await expect(service.upsertManualModel('custom-provider', {
      id: 'manual-model',
      input: ['text'],
      reasoning: false,
    })).rejects.toMatchObject({ code: 'PROVIDER_HAS_ACTIVE_RUNS' })
    await expect(service.syncModels('custom-provider'))
      .rejects
      .toMatchObject({ code: 'PROVIDER_HAS_ACTIVE_RUNS' })
    expect(await service.listModels('custom-provider')).toEqual([])
    await expect(service.listProviders()).resolves.toEqual([
      expect.objectContaining({
        api: 'openai-responses',
        baseUrl: 'https://old.example.test/v1',
      }),
    ])

    activeRuns = []
    await expect(service.upsertCustomProvider({
      api: 'openai-completions',
      baseUrl: 'https://new.example.test/v1',
      displayName: 'Changed provider',
      enabled: false,
      id: 'custom-provider',
      models: [],
    })).resolves.toMatchObject({
      api: 'openai-completions',
      baseUrl: 'https://new.example.test/v1',
    })
    database.close()
  })

  it('syncs supported custom model catalogs while preserving manual overrides and explains unsupported APIs', async () => {
    const runtime = new FakeModelRuntime()
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    const service = createProviderServiceForTest({
      authInteractions: new AuthInteractionService(),
      modelRuntime: runtime,
      providers: createProviderRepository(database),
      modelDiscovery: createTestModelDiscovery(async ({ providerId }) => providerId === 'openai-proxy'
        ? [{ id: 'manual-model', name: 'Remote name' }, { id: 'remote-model' }]
        : []),
    })
    await service.upsertCustomProvider({
      api: 'openai-responses',
      baseUrl: 'https://openai.example.test/v1',
      displayName: 'OpenAI Proxy',
      enabled: false,
      id: 'openai-proxy',
      models: [],
    })
    await service.upsertManualModel('openai-proxy', {
      id: 'manual-model',
      input: ['text'],
      name: 'Manual name',
      reasoning: false,
    })
    await service.setModelEnabled('openai-proxy', 'manual-model', false)
    await service.upsertManualModel('openai-proxy', {
      id: 'manual-model',
      input: ['text'],
      name: 'Updated manual name',
      reasoning: false,
    })
    expect(await service.listModels('openai-proxy')).toContainEqual(expect.objectContaining({
      displayName: 'Updated manual name',
      enabled: false,
      id: 'manual-model',
    }))
    await service.setModelEnabled('openai-proxy', 'manual-model', true)
    await service.syncModels('openai-proxy')
    expect(await service.listModels('openai-proxy')).toEqual([
      expect.objectContaining({ displayName: 'Updated manual name', enabled: true, source: 'manual' }),
      expect.objectContaining({ id: 'remote-model', enabled: false, source: 'synced' }),
    ])

    await service.upsertCustomProvider({
      api: 'anthropic-messages',
      baseUrl: 'https://anthropic.example.test',
      displayName: 'Anthropic Proxy',
      enabled: false,
      id: 'anthropic-proxy',
      models: [],
    })
    expect(await service.listProviders()).toContainEqual(expect.objectContaining({
      canSyncModels: false,
      id: 'anthropic-proxy',
      syncUnavailableReason: 'unsupported_api',
    }))
    await expect(service.syncModels('anthropic-proxy')).rejects.toMatchObject({
      code: 'MODEL_SYNC_UNSUPPORTED',
    })
    database.close()
  })

  it('retains missing synced models and their default until explicitly removed', async () => {
    const runtime = new FakeModelRuntime()
    let definitions = [{ id: 'current-model' }, { id: 'retired-model' }]
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    const service = createProviderServiceForTest({
      authInteractions: new AuthInteractionService(),
      modelRuntime: runtime,
      providers: createProviderRepository(database),
      modelDiscovery: createTestModelDiscovery(async () => definitions),
    })
    await service.upsertCustomProvider({
      api: 'openai-completions',
      baseUrl: 'https://relay.example.test/v1',
      displayName: 'Relay',
      enabled: true,
      id: 'relay',
      models: [],
    })
    runtime.credentials = [{ providerId: 'relay', type: 'api_key' } as CredentialInfo]
    runtime.models = [model('relay', 'retired-model')]
    await service.syncModels('relay')
    await service.setModelEnabled('relay', 'retired-model', true)
    await service.setDefaultModel({ modelId: 'retired-model', providerId: 'relay', reasoning: null })

    definitions = [{ id: 'current-model' }]
    await service.syncModels('relay')
    expect(await service.listModels('relay')).toEqual([
      expect.objectContaining({ available: true, id: 'current-model' }),
      expect.objectContaining({ available: false, id: 'retired-model' }),
    ])

    await expect(service.removeModel('relay', 'current-model')).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    })
    expect(await service.getDefaultModel()).toMatchObject({ modelId: 'retired-model' })

    await service.removeModel('relay', 'retired-model')
    expect(await service.listModels('relay')).toEqual([
      expect.objectContaining({ id: 'current-model' }),
    ])
    expect(await service.getDefaultModel()).toBeNull()
    await expect(service.removeModel('relay', 'retired-model')).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    })
    database.close()
  })
})

type ProviderServiceTestOptions
  = Omit<ProviderServiceOptions, 'credentialStatus' | 'modelDiscovery' | 'modelRuntime'>
    & {
      credentialStatus?: ProviderServiceOptions['credentialStatus']
      modelDiscovery?: ProviderModelDiscovery
      modelRuntime: FakeModelRuntime
    }

function createProviderServiceForTest(options: ProviderServiceTestOptions): ProviderService {
  const {
    modelDiscovery = createTestModelDiscovery(),
    modelRuntime,
    ...serviceOptions
  } = options
  const providerIds = modelRuntime.getProviders().map(provider => provider.id)
  const status = async () => ({ checkedAt: null, errorCount: 0, generatedAt: null, lastAttemptAt: null, modelCount: modelRuntime.models.length, providerCount: providerIds.length, source: 'builtin' as const, updatedAt: null })
  return new ProviderService({
    ...serviceOptions,
    modelSnapshot: serviceOptions.modelSnapshot ?? {
      initialize: async () => {},
      getModels: providerId => modelRuntime.getModels(providerId).filter(model => providerIds.includes(model.provider)),
      getProviders: () => modelRuntime.getProviders().filter(provider => providerIds.includes(provider.id)),
      getStatus: status,
      refresh: status,
    },
    credentialStatus: options.credentialStatus ?? createProviderCredentialStatus({
      list: () => modelRuntime.listCredentials(),
    }),
    modelDiscovery,
    modelRuntime,
  })
}

function createTestModelDiscovery(
  discover: (...args: Parameters<ProviderModelDiscovery['discover']>) => Promise<readonly ProviderModelDefinition[]> = () => Promise.resolve([]),
): ProviderModelDiscovery {
  return {
    discover: async input => ({ models: await discover(input), complete: true }),
    supports: api => api === 'openai-completions' || api === 'openai-responses',
  }
}

function provider(id: string): Provider {
  return {
    auth: { apiKey: {} },
    baseUrl: `https://api.${id}.test`,
    id,
    name: id,
  } as Provider
}

function model(providerId: string, id: string): Model<Api> {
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
  } as Model<Api>
}

async function restoreLegacyProvider(service: ProviderService, database: DatabaseSync, providerId: string) {
  const now = new Date().toISOString()
  createProviderRepository(database).states.upsert({ providerId, enabled: false, createdAt: now, updatedAt: now })
  await service.initializeProviders()
}

class FakeModelRuntime {
  registerNativeProvider(provider: Provider): void {
    this.providers.push(provider)
  }

  credentialsError: Error | null = null
  credentials: CredentialInfo[] = []
  providers: Provider[] = []
  models: Model<Api>[] = []

  refresh(): Promise<Awaited<ReturnType<ModelRuntime['refresh']>>> {
    return Promise.resolve({ aborted: false, errors: new Map() })
  }

  getModels(providerId?: string): readonly Model<Api>[] {
    return providerId ? this.models.filter(model => model.provider === providerId) : this.models
  }

  async getAvailable(providerId?: string): Promise<readonly Model<Api>[]> {
    return this.getModels(providerId)
  }

  getProvider(providerId: string): Provider | undefined {
    return this.providers.find(provider => provider.id === providerId)
  }

  getProviders(): readonly Provider[] {
    return this.providers.map(provider => ({ ...provider, getModels: () => this.getModels(provider.id) }))
  }

  listCredentials(): Promise<readonly CredentialInfo[]> {
    if (this.credentialsError)
      return Promise.reject(this.credentialsError)
    return Promise.resolve(this.credentials)
  }

  async login(): Promise<never> {
    throw new Error('Unexpected login')
  }

  logout(providerId: string): Promise<void> {
    this.credentials = this.credentials.filter(credential => credential.providerId !== providerId)
    return Promise.resolve()
  }

  registerProvider(): void {}

  unregisterProvider(): void {}
}
