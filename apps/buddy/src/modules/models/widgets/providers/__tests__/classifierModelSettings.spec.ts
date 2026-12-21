// @vitest-environment jsdom
import type { LocalProvider, LocalRuntimeModelOption } from '@buddy-shared/providers/providerApi'
import type { ModelParameterActions } from '../typing'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { ModelProvidersStore } from '@/modules/models/state/typing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef } from 'vue'
import DesktopManualModelForm from '../DesktopManualModelForm.vue'
import DesktopModelDetailDialog from '../DesktopModelDetailDialog.vue'
import DesktopProviderDetail from '../DesktopProviderDetail.vue'

vi.mock('naive-ui', async (importOriginal) => {
  const { defineComponent, h } = await import('vue')
  return {
    ...await importOriginal<typeof import('naive-ui')>(),
    NSelect: defineComponent({
      name: 'NSelect',
      props: {
        options: { type: Array, default: () => [] },
        value: { type: [String, Number, null], default: null },
        disabled: Boolean,
        placeholder: String,
      },
      emits: ['update:value'],
      setup(props, { emit, attrs }) {
        return () => h('div', { ...attrs, class: 'mock-n-select' }, (props.options as { label: string, value: string }[]).map(option => h('button', {
          'type': 'button',
          'class': 'mock-n-select__option',
          'disabled': props.disabled,
          'data-value': option.value,
          'data-selected': option.value === props.value ? 'true' : 'false',
          'onClick': () => {
            if (!props.disabled)
              emit('update:value', option.value)
          },
        }, option.label)))
      },
    }),
  }
})

const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach(cleanup => cleanup()))

describe('classifier model settings', () => {
  it('offers the decision type only when the provider supports it, and submits image input without chat parameters', async () => {
    const blocked = await mountForm({ allowChat: false })
    expect(optionLabels(blocked)).toEqual(['语音转写', '语音合成'])

    const saved = vi.fn()
    const form = await mountForm({ allowChat: false, allowClassifier: true, onSave: saved })
    expect(optionLabels(form)).toEqual(['语音转写', '语音合成', '决策'])
    setInput(form, 'model-id', 'typesafe/jev-1.13')
    option(form, '决策').click()
    await nextTick()
    expect(form.textContent).toContain('支持图片输入')
    expect(form.textContent).not.toContain('支持推理')
    expect(form.textContent).not.toContain('上下文窗口')
    clickButton(form, '添加模型')
    await nextTick()
    expect(saved).toHaveBeenCalledExactlyOnceWith({
      type: 'classifier',
      id: 'typesafe/jev-1.13',
      input: ['text'],
      reasoning: false,
    })

    const imaged = vi.fn()
    const imageForm = await mountForm({ allowClassifier: true, onSave: imaged })
    expect(optionLabels(imageForm)).toEqual(['对话', '语音转写', '语音合成', '图像生成', '决策'])
    setInput(imageForm, 'model-id', 'jev')
    option(imageForm, '决策').click()
    await nextTick()
    imageForm.querySelector<HTMLElement>('.n-checkbox')?.click()
    await nextTick()
    clickButton(imageForm, '添加模型')
    await nextTick()
    expect(imaged).toHaveBeenCalledExactlyOnceWith({
      type: 'classifier',
      id: 'jev',
      input: ['text', 'image'],
      reasoning: false,
    })
  })

  it('shows classifier purpose, input modalities, and availability, and keeps the type when it is already a decision model', async () => {
    const chat = await mountDetail(model({
      providerId: 'relay',
      modelId: 'chat',
      displayName: 'Chat',
      type: 'chat',
    }))
    expect(optionLabels(document.body)).toEqual(['跟随来源 · 对话', '对话', '语音转写', '语音合成', '图像生成'])
    expect(document.body.querySelector('[data-testid="classifier-model-info"]')).toBeNull()
    chat.unmount()

    const allowed = await mountDetail(model({
      providerId: 'openrouter',
      modelId: 'chat',
      displayName: 'Chat',
      type: 'chat',
    }), { allowClassifier: true })
    expect(optionLabels(document.body)).toContain('决策')
    allowed.unmount()

    const image = await mountDetail(model({
      providerId: 'openrouter',
      modelId: 'typesafe/jev-1.13',
      displayName: 'Jev',
      type: 'classifier',
      capabilities: ['image-input'],
      sourceCapabilities: { image: false, reasoningOptions: ['off'] },
    }))
    const info = document.body.querySelector('[data-testid="classifier-model-info"]')
    expect(optionLabels(document.body)).toContain('决策')
    expect(info?.textContent).toContain('用于 CodeMode 分类、打分与是非判断。')
    expect(info?.textContent).toContain('支持的输入：文本、图片')
    expect(info?.textContent).toContain('可用状态：可用')
    expect(document.body.textContent).not.toContain('上下文窗口')
    image.unmount()

    const textOnly = await mountDetail(model({
      providerId: 'opencode',
      modelId: 'jev-1.13',
      displayName: 'Jev',
      type: 'classifier',
      available: false,
    }), { language: 'en-US' })
    const english = document.body.querySelector('[data-testid="classifier-model-info"]')
    expect(english?.textContent).toContain('Used in CodeMode for classification, scoring, and yes/no decisions.')
    expect(english?.textContent).toContain('Supported input: Text')
    expect(english?.textContent).not.toContain('Image')
    expect(english?.textContent).toContain('Availability: Unavailable')
    textOnly.unmount()
  })

  it('edits image input for a decision model from its manage dialog', async () => {
    const saved = vi.fn(async () => true)
    const actions = parameterActions()
    actions.saveCapabilities = saved
    await mountDetail(model({
      providerId: 'relay',
      modelId: 'jev-1.13.0',
      displayName: 'jev-1.13.0',
      type: 'classifier',
    }), { actions })
    const panel = document.body.querySelector('[data-testid="classifier-image-capability"]')
    expect(panel?.textContent).toContain('原生输入能力')
    expect(panel?.textContent).toContain('图片 · 已关闭')
    panel?.querySelector<HTMLButtonElement>('[aria-label="编辑"]')?.click()
    await nextTick()
    panel?.querySelector<HTMLElement>('.n-checkbox')?.click()
    await nextTick()
    clickButton(panel ?? document.body, '保存')
    await nextTick()
    expect(saved).toHaveBeenCalledExactlyOnceWith({ image: true })

    saved.mockClear()
    const overridden = await mountDetail(model({
      providerId: 'relay',
      modelId: 'jev-1.13.0',
      displayName: 'jev-1.13.0',
      type: 'classifier',
      capabilityOverrides: { image: true },
      capabilities: ['text', 'image'],
    }), { actions })
    const enabled = [...document.body.querySelectorAll('[data-testid="classifier-image-capability"]')].at(-1)
    expect(enabled?.textContent).toContain('图片 · 已开启')
    enabled?.querySelector<HTMLButtonElement>('button')?.click()
    await nextTick()
    expect(saved).toHaveBeenCalledExactlyOnceWith(null)
    overridden.unmount()
  })

  it('filters by decision models and shows an image-input indicator only for classifiers that accept images', async () => {
    const root = await mountProvider({
      supportsClassifierModels: true,
      models: [
        model({ providerId: 'openrouter', modelId: 'jev', displayName: 'Jev', type: 'classifier', sourceCapabilities: { image: true, reasoningOptions: ['off'] } }),
        model({ providerId: 'openrouter', modelId: 'clef', displayName: 'Clef', type: 'classifier' }),
        model({ providerId: 'openrouter', modelId: 'chat', displayName: 'Chat', type: 'chat', capabilities: ['text', 'image'], sourceCapabilities: { image: true, reasoningOptions: ['off'] } }),
      ],
    })
    const tabs = [...root.querySelectorAll('.desktop-segmented-control [role="button"]')].map(tab => tab.textContent?.trim())
    const rowByName = (name: string) => [...root.querySelectorAll('.desktop-provider-detail__model-row')].find(row => row.querySelector('strong')?.textContent?.trim() === name)
    expect(tabs).toContain('决策')
    expect(rowByName('Jev')?.querySelector('[data-testid="classifier-image-input"]')?.textContent).toContain('支持图片输入')
    expect(rowByName('Clef')?.querySelector('[data-testid="classifier-image-input"]')).toBeNull()
    expect(rowByName('Chat')?.querySelector('[data-testid="classifier-image-input"]')).toBeNull()
    expect(rowByName('Jev')?.textContent).not.toContain('上下文')
    expect(root.querySelectorAll('[data-testid="classifier-image-input"]')).toHaveLength(1)

    root.querySelector<HTMLButtonElement>('.desktop-provider-detail__add-model')?.click()
    await nextTick()
    const manual = document.body.querySelector('.desktop-manual-model-dialog')
    expect(optionLabels(manual ?? document.body)).toEqual(['语音转写', '语音合成', '决策'])
    clickButton(root, '管理', 'Jev')
    await nextTick()
    const detail = document.body.querySelector('.desktop-model-detail-dialog')
    expect(detail?.textContent).toContain('用于 CodeMode 分类、打分与是非判断。')
    expect(optionLabels(detail ?? document.body)).toContain('决策')

    const custom = await mountProvider({
      supportsClassifierModels: false,
      custom: true,
      models: [
        model({ providerId: 'openrouter', modelId: 'chat', displayName: 'Chat', type: 'chat' }),
        model({ providerId: 'openrouter', modelId: 'jev', displayName: 'Jev', type: 'classifier', sourceType: 'classifier' }),
      ],
    })
    custom.querySelector<HTMLButtonElement>('.desktop-provider-detail__add-model')?.click()
    await nextTick()
    const customManual = [...document.body.querySelectorAll('.desktop-manual-model-dialog')].at(-1)
    expect(optionLabels(customManual ?? document.body)).toEqual(['对话', '语音转写', '语音合成', '图像生成'])
    clickButton(custom, '管理', 'Chat')
    await nextTick()
    const chatDetail = [...document.body.querySelectorAll('.desktop-model-detail-dialog')].at(-1)
    expect(optionLabels(chatDetail ?? document.body)).not.toContain('决策')
    clickButton(custom, '管理', 'Jev')
    await nextTick()
    const classifierDetail = [...document.body.querySelectorAll('.desktop-model-detail-dialog')].at(-1)
    expect(optionLabels(classifierDetail ?? document.body)).toContain('决策')
  })
})

async function mountForm(options: { allowChat?: boolean, allowClassifier?: boolean, onSave?: (model: unknown) => void }) {
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({
    setup: () => () => h(DesktopManualModelForm, {
      allowChat: options.allowChat,
      allowClassifier: options.allowClassifier,
      language: 'zh-CN',
      saving: false,
      onSave: options.onSave ?? (() => {}),
    }),
  })
  app.mount(root)
  cleanups.push(() => {
    app.unmount()
    root.remove()
  })
  await nextTick()
  return root
}

async function mountDetail(value: LocalRuntimeModelOption, options: { actions?: ModelParameterActions, allowClassifier?: boolean, language?: BuddyLocale } = {}) {
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({
    setup: () => () => h(DesktopModelDetailDialog, {
      actions: options.actions ?? parameterActions(),
      allowClassifier: options.allowClassifier,
      disabled: false,
      language: options.language ?? 'zh-CN',
      model: value,
      saving: false,
      show: true,
    }),
  })
  app.mount(root)
  const cleanup = () => {
    app.unmount()
    root.remove()
  }
  cleanups.push(cleanup)
  await nextTick()
  return {
    root,
    unmount: () => {
      const index = cleanups.indexOf(cleanup)
      if (index >= 0)
        cleanups.splice(index, 1)
      cleanup()
    },
  }
}

async function mountProvider(options: { supportsClassifierModels: boolean, custom?: boolean, models: LocalRuntimeModelOption[] }) {
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({
    setup: () => () => h(DesktopProviderDetail, {
      providerId: 'openrouter',
      providerSettings: providerStore(options),
    }),
  })
  app.mount(root)
  cleanups.push(() => {
    app.unmount()
    root.remove()
  })
  await nextTick()
  return root
}

function optionLabels(root: ParentNode): string[] {
  return [...root.querySelectorAll('.mock-n-select__option')].map(option => option.textContent ?? '')
}

function option(root: ParentNode, label: string): HTMLButtonElement {
  const match = [...root.querySelectorAll<HTMLButtonElement>('.mock-n-select__option')].find(item => item.textContent === label)
  if (!match)
    throw new Error(`Missing option ${label}`)
  return match
}

function setInput(root: ParentNode, placeholder: string, value: string) {
  const input = root.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)
  if (!input)
    throw new Error(`Missing input ${placeholder}`)
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function clickButton(root: ParentNode, label: string, near?: string) {
  const match = [...root.querySelectorAll<HTMLButtonElement>('button')].find((button) => {
    if (button.textContent?.trim() !== label)
      return false
    return near ? button.closest('.desktop-provider-detail__model-row')?.textContent?.includes(near) === true : true
  })
  if (!match)
    throw new Error(`Missing button ${label}`)
  match.click()
}

function parameterActions(): ModelParameterActions {
  const succeed = vi.fn(async () => true)
  return {
    acknowledgeSourceUpdate: succeed,
    restoreParameters: succeed,
    saveCapabilities: succeed,
    saveManualModel: succeed,
    saveParameters: succeed,
    saveType: succeed,
    selectCatalogSource: succeed,
  }
}

function providerStore(options: { supportsClassifierModels: boolean, custom?: boolean, models: LocalRuntimeModelOption[] }): ModelProvidersStore {
  const succeed = async () => true
  const provider: LocalProvider = {
    activeRunCount: 0,
    added: true,
    api: null,
    authTypes: ['api_key'],
    authentication: 'api_key',
    baseUrl: null,
    builtinProviderId: 'openrouter',
    canSyncModels: true,
    custom: options.custom ?? false,
    description: null,
    displayName: 'OpenRouter',
    enabled: true,
    enabledModelCount: options.models.length,
    id: 'openrouter',
    modelCount: options.models.length,
    requestHeaders: [],
    setupComplete: true,
    status: 'available',
    storedCredentialType: 'api_key',
    supportsClassifierModels: options.supportsClassifierModels,
    syncUnavailableReason: null,
  }
  return {
    authChallenge: shallowRef(null),
    builtinPresets: shallowRef([]),
    isAuthenticating: shallowRef(false),
    isLoadingModelCatalog: shallowRef(false),
    language: shallowRef<BuddyLocale>('zh-CN'),
    mutatingProviderId: shallowRef(null),
    providers: shallowRef([provider]),
    registeredModels: shallowRef(options.models),
    syncingProviderId: shallowRef(null),
    acknowledgeModelSourceUpdate: succeed,
    clearModelProviderError: () => {},
    clearProviderCredential: succeed,
    loginProvider: succeed,
    removeModel: succeed,
    renameProvider: succeed,
    restoreModelSourceParameters: succeed,
    setModelCapabilities: succeed,
    setModelCatalogSource: succeed,
    setModelParameters: succeed,
    setModelType: succeed,
    setProviderModelEnabled: succeed,
    syncProviderModels: succeed,
    upsertCustomProvider: succeed,
    upsertManualModel: succeed,
  } as unknown as ModelProvidersStore
}

function model(overrides: Partial<LocalRuntimeModelOption> & Pick<LocalRuntimeModelOption, 'providerId' | 'modelId' | 'displayName' | 'type'>): LocalRuntimeModelOption {
  const nonChat = overrides.type !== 'chat'
  return {
    api: 'openai-completions',
    available: true,
    capabilities: ['text'],
    capabilityOverrides: null,
    catalog: { source: null, selection: null, candidates: [] },
    catalogMatch: 'not_applicable',
    contextWindow: nonChat ? null : 4096,
    enabled: true,
    fileInputMimeTypes: [],
    hasParameterOverride: false,
    lastSeenAt: null,
    maxTokens: nonChat ? null : 1024,
    metadataKnown: true,
    overrideContextWindow: null,
    overrideMaxTokens: null,
    reasoningOptions: [],
    serviceTiers: [],
    source: 'builtin',
    sourceCapabilities: { image: false, reasoningOptions: ['off'] },
    sourceContextWindow: nonChat ? null : 4096,
    sourceMaxTokens: nonChat ? null : 1024,
    sourceParametersUpdated: false,
    sourceType: overrides.type,
    typeOverride: null,
    ...overrides,
  }
}
