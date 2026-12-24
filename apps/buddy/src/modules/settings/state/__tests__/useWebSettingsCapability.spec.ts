import type { WebSettingsSnapshot } from '@buddy-shared/network/webProtocol'
import { DEFAULT_WEB_SETTINGS } from '@buddy-shared/network/webProtocol'
import { formatLocalChatPublicError } from '@buddy-shared/runtime/localChatError'
import { describe, expect, it } from 'vitest'
import { shallowRef } from 'vue'
import { useWebSettingsCapability } from '../useWebSettingsCapability'

function fixture() {
  let state: WebSettingsSnapshot = { settings: structuredClone(DEFAULT_WEB_SETTINGS), tavilyKeyConfigured: false }
  let saveGate: Promise<void> = Promise.resolve()
  const capability = useWebSettingsCapability({
    language: shallowRef('zh-CN'),
    api: {
      onChanged: () => () => {},
      revealCredential: async () => 'fixture-only-key',
      read: async () => structuredClone(state),
      save: async (settings) => {
        const input = structuredClone(settings)
        await saveGate
        state = { ...state, settings: input }
        return structuredClone(state)
      },
      saveCredential: async (key) => {
        state = { ...state, tavilyKeyConfigured: Boolean(key) }
        return structuredClone(state)
      },
    },
  })
  return {
    capability,
    gate: (promise: Promise<void>) => { saveGate = promise },
    state: () => state,
  }
}

describe('web settings UI state', () => {
  it('keeps the model across order, source and fetch changes, and only clears it explicitly', async () => {
    const { capability, state } = fixture()
    await capability.load()
    await capability.setSearchEnabled('native', false)
    const selection = { providerId: 'search-service', modelId: 'family:search' }
    const option = { ...selection, displayName: 'Search', headers: { authorization: 'fixture-only-key' } }
    expect(await capability.setSearchModel(option)).toBe(true)
    expect(state().settings.searchModel).toStrictEqual(selection)
    expect(state().settings.search.find(source => source.provider === 'native')?.enabled).toBe(false)
    await capability.reorderSearch('native', 'google', 'after')
    await capability.setSearchEnabled('google', false)
    await capability.setFetchEnabled('render', false)
    await capability.load()
    expect(capability.snapshot.value?.settings.searchModel).toEqual(selection)
    expect(await capability.setSearchModel(undefined)).toBe(true)
    expect(state().settings).not.toHaveProperty('searchModel')
    expect(state().settings.fetch.render).toBe(false)
  })

  it('restores the previous model and explains rejected native search choices', async () => {
    const { capability, gate } = fixture()
    await capability.load()
    const selection = { providerId: 'search-service', modelId: 'first' }
    await capability.setSearchModel(selection)
    gate(Promise.reject(new Error(formatLocalChatPublicError({ code: 'PROVIDER_UNAVAILABLE', retryable: false }))))
    expect(await capability.setSearchModel({ ...selection, modelId: 'unsupported' })).toBe(false)
    expect(capability.snapshot.value?.settings.searchModel).toEqual(selection)
    expect(capability.error.value).toContain('不支持原生搜索')
  })

  it('immediately reorders, persists plain IPC data and preserves subsequent toggles', async () => {
    const { capability, gate, state } = fixture()
    await capability.load()
    const pending = Promise.withResolvers<void>()
    gate(pending.promise)
    const saving = capability.reorderSearch('native', 'brave', 'after')
    expect(capability.searchSources.value.map(source => source.provider)).toEqual(['google', 'bing', 'duckduckgo', 'brave', 'native'])
    expect(capability.busy.value).toBe(true)
    expect(state().settings.search[0]?.provider).toBe('native')
    pending.resolve()
    expect(await saving).toBe(true)
    expect(state().settings.search.at(-1)).toEqual({ provider: 'native', enabled: true })
    expect(await capability.setSearchEnabled('native', false)).toBe(true)
    expect(state().settings.search.at(-1)).toEqual({ provider: 'native', enabled: false })
    await capability.load()
    expect(capability.searchSources.value.at(-1)).toEqual({ provider: 'native', enabled: false })
  })
  it('rolls back failed saves and can persist a later retry', async () => {
    const { capability, gate } = fixture()
    await capability.load()
    const pending = Promise.withResolvers<void>()
    gate(pending.promise)
    const saving = capability.reorderSearch('bing', 'native', 'before')
    expect(capability.searchSources.value[0]?.provider).toBe('bing')
    pending.reject(new Error('fixture save failure'))
    expect(await saving).toBe(false)
    expect(capability.searchSources.value[0]?.provider).toBe('native')
    expect(capability.error.value).toBeTruthy()
    gate(Promise.resolve())
    expect(await capability.reorderSearch('bing', 'native', 'before')).toBe(true)
    expect(capability.error.value).toBeNull()
  })
  it('refreshes a committed permission disable even when the credential write rejects', async () => {
    let changed = () => {}
    let state: WebSettingsSnapshot = { settings: structuredClone(DEFAULT_WEB_SETTINGS), tavilyKeyConfigured: true }
    state.settings.fetch.remote = true
    const capability = useWebSettingsCapability({ language: shallowRef('zh-CN'), api: {
      onChanged: (listener) => {
        changed = listener

        return () => {
          changed = () => {}
        }
      },
      revealCredential: async () => 'fixture-only-key',
      read: async () => structuredClone(state),
      save: async settings => ({ settings, tavilyKeyConfigured: true }),
      saveCredential: async () => {
        state = { ...state, settings: { ...state.settings, fetch: { ...state.settings.fetch, remote: false } } }
        changed()
        throw new Error('credential write failed')
      },
    } })
    await capability.load()
    expect(capability.snapshot.value?.settings.fetch.remote).toBe(true)
    expect(await capability.saveCredential(null)).toBe(false)
    expect(capability.snapshot.value?.settings.fetch.remote).toBe(false)
    expect(capability.error.value).toBeTruthy()
    capability.dispose()
  })

  it('reveals credentialed sources without enabling them or remote extraction', async () => {
    const { capability } = fixture()
    await capability.load()
    expect(capability.searchSources.value.some(source => source.provider === 'tavily')).toBe(false)
    await capability.saveCredential('fixture-only-key')
    expect(capability.searchSources.value.find(source => source.provider === 'tavily')).toEqual({ provider: 'tavily', enabled: false })
    expect(capability.snapshot.value?.settings.fetch.remote).toBe(false)
    await capability.saveCredential(null)
    expect(capability.searchSources.value.some(source => source.provider === 'tavily')).toBe(false)
  })
})
