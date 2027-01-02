import type { LexoraDesktopApi } from '@buddy-electron/shared/desktopApi'
import type { LocalDefaultModel, LocalProvider, LocalRuntimeModelOption } from '@buddy-shared/providers/providerApi'

import { buddyComposerDraftSchema } from '@buddy-shared/conversation/composerDraft'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, shallowRef } from 'vue'
import { useModelProvidersStore } from '@/modules/models'
import { useChatDrafts } from '../useChatDrafts'
import { useTaskModelSelection } from '../useTaskModelSelection'

beforeEach(() => {
  vi.stubGlobal('localStorage', createMemoryStorage())
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('useTaskModelSelection', () => {
  it('keeps a selected model draft sendable after the Runtime schema confirms its save', async () => {
    const api = {
      getDefaultModel: async () => ({ providerId: 'anthropic', modelId: 'model-1', reasoning: null }),
      list: async () => [provider('anthropic', true, 'available')],
      listBuiltinPresets: async () => [],
      listModels: async () => [model('anthropic'), { ...model('anthropic'), modelId: 'model-2' }],
      onChanged: () => () => {},
      onAuthChallenge: () => () => {},
      setDefaultModel: async (value: unknown) => value,
    } as unknown as LexoraDesktopApi['localChat']['providers']
    const catalog = useModelProvidersStore({ api, language: shallowRef('zh-CN') })
    await catalog.loadModelCatalog()
    const selection = useTaskModelSelection(catalog)
    const drafts = useChatDrafts({ onChange: vi.fn(), targetKey: computed(() => 'global') })
    await selection.selectModel('anthropic:model-2')
    drafts.setModelSelection(selection.currentSelection())
    const submitted = drafts.snapshot('global')
    const remote = buddyComposerDraftSchema.parse({
      content: submitted.content,
      draftId: submitted.draftId,
      executionConfig: {
        approvalPolicy: submitted.approvalPolicy,
        executionProfile: submitted.executionProfile,
      },
      modelSelection: submitted.modelSelection,
      revision: 1,
      scope: { kind: 'global' },
      updatedAt: '2026-09-08T00:00:00.000Z',
    })

    drafts.confirmSave(submitted, remote)
    expect(drafts.isPersisted(drafts.snapshot('global'))).toBe(true)

    await selection.selectModel('anthropic:model-1')
    drafts.setModelSelection(selection.currentSelection())
    drafts.confirmSave(submitted, remote)
    expect(drafts.isPersisted(drafts.snapshot('global'))).toBe(false)
    expect(drafts.modelSelection.value?.modelId).toBe('model-1')
    selection.dispose()
    catalog.dispose()
  })

  it('follows application defaults until the task has an explicit selection', async () => {
    const api = {
      getDefaultModel: async () => ({ providerId: 'anthropic', modelId: 'model-1', reasoning: null }),
      list: async () => [provider('anthropic', true, 'available')],
      listBuiltinPresets: async () => [],
      listModels: async () => [model('anthropic'), { ...model('anthropic'), modelId: 'model-2' }],
      onChanged: () => () => {},
      onAuthChallenge: () => () => {},
      setDefaultModel: async (value: unknown) => value,
    } as unknown as LexoraDesktopApi['localChat']['providers']
    const catalog = useModelProvidersStore({ api, language: shallowRef('zh-CN') })
    await catalog.loadModelCatalog()
    const first = useTaskModelSelection(catalog)
    const second = useTaskModelSelection(catalog)
    const pinned = useTaskModelSelection(catalog)
    pinned.restoreConversationModelSelection({ providerId: 'anthropic', modelId: 'model-1', reasoning: null, serviceTier: null })

    await first.selectModel('anthropic:model-2')
    expect(first.selectedModelId.value).toBe('anthropic:model-2')
    expect(second.selectedModelId.value).toBe('anthropic:model-2')
    expect(pinned.selectedModelId.value).toBe('anthropic:model-1')
    expect(catalog.defaultModelId.value).toBe('anthropic:model-2')

    second.selectDefaultModel()
    expect(second.selectedModelId.value).toBe('anthropic:model-2')
    first.dispose()
    second.dispose()
    pinned.dispose()
    catalog.dispose()
  })

  it('persists each chat model and reasoning selection as the next conversation default', async () => {
    const models = [
      {
        ...model('anthropic'),
        capabilities: ['text', 'reasoning'],
        reasoningOptions: ['off', 'low', 'medium', 'high'],
      },
      {
        ...model('anthropic'),
        capabilities: ['text', 'reasoning'],
        displayName: 'Claude B',
        modelId: 'claude-b',
        reasoningOptions: ['off', 'low', 'medium', 'high'],
      },
    ]
    const setDefaultModel = vi.fn(async (value: {
      modelId: string
      providerId: string
      reasoning: string | null
    } | null) => value)
    const api = {
      getDefaultModel: async () => ({
        modelId: 'model-1',
        providerId: 'anthropic',
        reasoning: 'high',
      }),
      list: async () => [provider('anthropic', true, 'available')],
      listBuiltinPresets: async () => [],
      listModels: async () => models,
      onChanged: () => () => {},
      onAuthChallenge: () => () => {},
      setDefaultModel,
    } as unknown as LexoraDesktopApi['localChat']['providers']
    const catalog = useModelProvidersStore({ api, language: shallowRef('zh-CN') })
    const selection = useTaskModelSelection(catalog)

    await catalog.loadModelCatalog()
    expect(catalog.defaultModelId.value).toBe('anthropic:model-1')
    expect(catalog.defaultEffort.value).toBe('high')
    expect(selection.selectedModelId.value).toBe('anthropic:model-1')
    expect(selection.selectedEffort.value).toBe('high')

    await selection.selectModel('anthropic:claude-b')
    expect(selection.selectedModelId.value).toBe('anthropic:claude-b')
    expect(selection.selectedEffort.value).toBe('medium')
    expect(setDefaultModel).toHaveBeenCalledWith({
      modelId: 'claude-b',
      providerId: 'anthropic',
      reasoning: 'medium',
    })
    expect(catalog.defaultModelId.value).toBe('anthropic:claude-b')

    await selection.setSelectedEffort('off')
    expect(setDefaultModel).toHaveBeenLastCalledWith({
      modelId: 'claude-b',
      providerId: 'anthropic',
      reasoning: 'off',
    })
    expect(catalog.defaultEffort.value).toBe('off')

    selection.restoreConversationModelSelection({
      modelId: 'model-1',
      providerId: 'anthropic',
      reasoning: 'high',
      serviceTier: null,
    })
    expect(selection.selectedModelId.value).toBe('anthropic:model-1')
    expect(selection.selectedEffort.value).toBe('high')
    expect(catalog.defaultModelId.value).toBe('anthropic:claude-b')
    expect(catalog.defaultEffort.value).toBe('off')

    selection.selectDefaultModel()
    expect(selection.selectedModelId.value).toBe('anthropic:claude-b')
    expect(selection.selectedEffort.value).toBe('off')
    selection.dispose()
    catalog.dispose()
  })

  it('remembers manually selected effort independently per provider and model, including off', async () => {
    const { catalog, selection } = await createReasoningCatalog()

    await selection.selectModel('anthropic:claude-a')
    await selection.setSelectedEffort('high')

    await selection.selectModel('anthropic:claude-b')
    expect(selection.selectedEffort.value).toBe('medium')
    await selection.setSelectedEffort('off')

    await selection.selectModel('openrouter:claude-a')
    expect(selection.selectedEffort.value).toBe('low')
    await selection.setSelectedEffort('max')

    await selection.selectModel('anthropic:claude-a')
    expect(selection.selectedEffort.value).toBe('high')
    await selection.selectModel('anthropic:claude-b')
    expect(selection.selectedEffort.value).toBe('off')
    await selection.selectModel('openrouter:claude-a')
    expect(selection.selectedEffort.value).toBe('max')

    selection.dispose()
    catalog.dispose()
  })

  it('only remembers supported manual choices, ignoring restored conversations and fallback values', async () => {
    const { catalog, selection } = await createReasoningCatalog()
    await selection.selectModel('anthropic:claude-a')
    expect(localStorage.length).toBe(0)
    await selection.setSelectedEffort('high')
    selection.restoreConversationModelSelection({ providerId: 'anthropic', modelId: 'claude-a', reasoning: 'low', serviceTier: null })
    expect(selection.selectedEffort.value).toBe('low')
    await selection.setSelectedEffort(null)
    await selection.setSelectedEffort('max')
    await selection.selectModel('anthropic:claude-a')
    expect(selection.selectedEffort.value).toBe('high')
    selection.dispose()
    catalog.dispose()
  })

  it('restores remembered effort after rebuilding the catalog and selection', async () => {
    const first = await createReasoningCatalog()
    const selection = first.selection
    await selection.selectModel('anthropic:claude-a')
    await selection.setSelectedEffort('high')
    await selection.selectModel('anthropic:claude-b')
    await selection.setSelectedEffort('off')
    expect(first.state.defaultModel).toEqual({
      modelId: 'claude-b',
      providerId: 'anthropic',
      reasoning: 'off',
    })
    selection.dispose()
    first.catalog.dispose()

    const second = await createReasoningCatalog({ defaultModel: first.state.defaultModel })
    expect(second.selection.selectedModelId.value).toBe('anthropic:claude-b')
    expect(second.selection.selectedEffort.value).toBe('off')

    await second.selection.selectModel('anthropic:claude-a')
    expect(second.selection.selectedEffort.value).toBe('high')
    await second.selection.selectModel('anthropic:claude-b')
    expect(second.selection.selectedEffort.value).toBe('off')

    second.selection.dispose()
    second.catalog.dispose()
  })

  it('falls back when a saved effort is no longer supported or storage fails', async () => {
    const storage = localStorage
    const { catalog, selection } = await createReasoningCatalog()
    await selection.selectModel('openrouter:claude-a')
    await selection.setSelectedEffort('max')
    storage.setItem(storage.key(0)!, 'high')
    await selection.selectModel('openrouter:claude-a')
    expect(selection.selectedEffort.value).toBe('low')

    vi.spyOn(storage, 'getItem').mockImplementation(() => {
      throw new Error('read failed')
    })
    await selection.selectModel('anthropic:claude-b')
    expect(selection.selectedEffort.value).toBe('medium')

    vi.spyOn(storage, 'setItem').mockImplementation(() => {
      throw new Error('write failed')
    })
    await expect(selection.setSelectedEffort('off')).resolves.toBe(true)
    expect(selection.selectedEffort.value).toBe('off')

    selection.dispose()
    catalog.dispose()
  })
})

function provider(
  id: string,
  enabled: boolean,
  status: LocalProvider['status'],
): LocalProvider {
  return {
    activeRunCount: 0,
    authentication: 'api_key',
    requestHeaders: [],
    added: true,
    api: null,
    authTypes: ['api_key'],
    baseUrl: null,
    builtinProviderId: id,
    canSyncModels: true,
    custom: false,
    description: null,
    displayName: id,
    enabled,
    enabledModelCount: enabled && status === 'available' ? 1 : 0,
    id,
    modelCount: 1,
    setupComplete: enabled && status === 'available',
    status,
    storedCredentialType: null,
    syncUnavailableReason: null,
  }
}

function model(providerId: string): LocalRuntimeModelOption {
  return {
    available: true,
    type: 'chat',
    sourceType: 'chat',
    typeOverride: null,
    catalogMatch: 'not_applicable',
    catalog: { source: null, selection: null, candidates: [] },
    metadataKnown: true,
    capabilityOverrides: null,
    fileInputMimeTypes: [],
    sourceCapabilities: { image: false, reasoningOptions: ['off'] },
    api: 'openai-completions',
    capabilities: ['text'],
    contextWindow: 4096,
    displayName: providerId,
    enabled: true,
    hasParameterOverride: false,
    lastSeenAt: '2026-08-19T00:00:00.000Z',
    maxTokens: 1024,
    modelId: 'model-1',
    overrideContextWindow: null,
    overrideMaxTokens: null,
    providerId,
    reasoningOptions: [],
    serviceTiers: [],
    source: 'builtin',
    sourceContextWindow: 4096,
    sourceMaxTokens: 1024,
    sourceParametersUpdated: false,
  }
}

function createMemoryStorage(): Storage {
  const values = new Map<string, string>()
  return {
    get length() {
      return values.size
    },
    clear: () => values.clear(),
    getItem: key => values.get(key) ?? null,
    key: index => [...values.keys()][index] ?? null,
    removeItem: (key) => {
      values.delete(key)
    },
    setItem: (key, value) => {
      values.set(key, value)
    },
  }
}

function reasoningModel(
  providerId: string,
  modelId: string,
  reasoningOptions: LocalRuntimeModelOption['reasoningOptions'],
): LocalRuntimeModelOption {
  return {
    ...model(providerId),
    capabilities: ['text', 'reasoning'],
    displayName: `${providerId}:${modelId}`,
    modelId,
    reasoningOptions: [...reasoningOptions],
  }
}

async function createReasoningCatalog(options: { defaultModel?: LocalDefaultModel | null } = {}) {
  const state: { defaultModel: LocalDefaultModel | null } = {
    defaultModel: options.defaultModel === undefined
      ? { modelId: 'claude-a', providerId: 'anthropic', reasoning: 'medium' }
      : options.defaultModel,
  }
  const api = {
    getDefaultModel: async () => state.defaultModel,
    list: async () => [
      provider('anthropic', true, 'available'),
      provider('openrouter', true, 'available'),
    ],
    listBuiltinPresets: async () => [],
    listModels: async () => [
      reasoningModel('anthropic', 'claude-a', ['off', 'low', 'medium', 'high']),
      reasoningModel('anthropic', 'claude-b', ['off', 'medium']),
      reasoningModel('openrouter', 'claude-a', ['off', 'low', 'max']),
    ],
    onChanged: () => () => {},
    onAuthChallenge: () => () => {},
    setDefaultModel: async (value: LocalDefaultModel | null) => {
      state.defaultModel = value
      return value
    },
  } as unknown as LexoraDesktopApi['localChat']['providers']
  const catalog = useModelProvidersStore({ api, language: shallowRef('zh-CN') })
  await catalog.loadModelCatalog()
  return {
    catalog,
    selection: useTaskModelSelection(catalog),
    state,
  }
}
