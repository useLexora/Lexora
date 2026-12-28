import type { Api, Model } from '@earendil-works/pi-ai'
import { describe, expect, it } from 'vitest'
import { createProviderCredentialStatus } from '../../providers/ProviderCredentialStatus'
import { ProviderExecutionModelResolver } from '../../providers/ProviderExecutionModelResolver'
import { resolveWebSearchModel } from '../resolveWebSearchModel'

const selection = { providerId: 'search-instance', modelId: 'family:search' }
const model = { provider: selection.providerId, id: selection.modelId, api: 'openai-responses' } as Model<Api>

describe('independent web search model resolution', () => {
  it('rechecks the exact instance, credentials and model on each use, including after recovery', async () => {
    const state = { providerId: selection.providerId, enabled: true, createdAt: '', updatedAt: '' }
    let authenticated = true
    let enabled = true
    const models = new ProviderExecutionModelResolver({
      states: { findByProviderId: id => id === state.providerId ? state : null },
      credentialStatus: createProviderCredentialStatus({ list: async () => authenticated ? [{ providerId: state.providerId, type: 'api_key' }] : [] }),
      modelCatalog: {
        isEnabledAvailable: (providerId, modelId) => enabled && providerId === model.provider && modelId === model.id,
        resolve: () => model,
      },
      builtins: { findById: () => null, listSources: () => new Map() },
      metadata: { getModels: () => [] },
    })
    expect(await resolveWebSearchModel(models, selection)).toBe(model)
    expect(await resolveWebSearchModel(models, { ...selection, providerId: 'removed' })).toBeUndefined()
    expect(await resolveWebSearchModel(models, { ...selection, modelId: 'removed' })).toBeUndefined()
    state.enabled = false
    expect(await resolveWebSearchModel(models, selection)).toBeUndefined()
    state.enabled = true
    enabled = false
    expect(await resolveWebSearchModel(models, selection)).toBeUndefined()
    enabled = true
    authenticated = false
    expect(await resolveWebSearchModel(models, selection)).toBeUndefined()
    authenticated = true
    expect(await resolveWebSearchModel(models, selection)).toBe(model)
  })

  it('fails closed on substitutions and never propagates credential errors', async () => {
    for (const alternate of [{ ...model, provider: 'current' }, { ...model, id: 'other' }])
      expect(await resolveWebSearchModel({ resolveAvailable: async () => alternate }, selection)).toBeUndefined()
    const failed = { resolveAvailable: async () => Promise.reject(new Error('fixture-private-credential')) }
    expect(await resolveWebSearchModel(failed, selection)).toBeUndefined()
  })
})
