// @vitest-environment jsdom
import type { LexoraConfig } from '@buddy-electron/shared/desktopApi'
import type { LocalProvider, LocalRuntimeModelOption } from '@buddy-shared/providers/providerApi'
import type { CodemodeMode } from '@buddy-shared/runtime/runtimePreferences'
import type { ModelProvidersStore } from '@/modules/models/state/typing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef } from 'vue'
import DesktopCodemodeSettings from '../DesktopCodemodeSettings.vue'

const feedback = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn(), success: vi.fn(), warning: vi.fn() }))
vi.mock('naive-ui', async (importOriginal) => {
  const { defineComponent, h } = await import('vue')
  return {
    ...await importOriginal<typeof import('naive-ui')>(),
    useMessage: () => feedback,
    NPopover: defineComponent({
      name: 'NPopover',
      props: {
        show: Boolean,
        disabled: Boolean,
      },
      emits: ['update:show'],
      setup(props, { slots }) {
        return () => h('div', {
          'class': 'mock-n-popover',
          'data-disabled': props.disabled ? 'true' : 'false',
        }, [
          slots.trigger?.(),
          props.disabled ? null : slots.default?.(),
        ])
      },
    }),
  }
})

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup())
  feedback.error.mockClear()
})

describe('codemode decision model setting', () => {
  it('hides the decision model when CodeMode is off and shows it for on and only', async () => {
    const off = await mount({ codemode: 'off' })
    expect(off.root.querySelector('[data-testid="codemode-setting"]')).not.toBeNull()
    expect(off.root.querySelector('[data-testid="codemode-classifier-model-setting"]')).toBeNull()

    const on = await mount({ codemode: 'on' })
    expect(on.root.querySelector('[data-testid="codemode-classifier-model-setting"]')).not.toBeNull()
    const only = await mount({ codemode: 'only' })
    expect(only.root.querySelector('[data-testid="codemode-classifier-model-setting"]')).not.toBeNull()
  })

  it('defaults to disabled and lists only enabled available classifier models in the two-pane model picker', async () => {
    const { root } = await mount({
      providerSettings: catalog([
        provider({ id: 'openrouter', displayName: 'OpenRouter' }),
        provider({ id: 'closed', displayName: 'Closed', enabled: false }),
      ], [
        model({ providerId: 'openrouter', modelId: 'typesafe/jev-1.13', displayName: 'Jev 1.13', type: 'classifier', capabilities: ['text', 'image'], sourceCapabilities: { image: true, reasoningOptions: ['off'] } }),
        model({ providerId: 'openrouter', modelId: 'clef', displayName: 'Clef', type: 'classifier' }),
        model({ providerId: 'openrouter', modelId: 'paused', displayName: 'Paused', type: 'classifier', enabled: false }),
        model({ providerId: 'openrouter', modelId: 'missing', displayName: 'Missing', type: 'classifier', available: false }),
        model({ providerId: 'openrouter', modelId: 'chat', displayName: 'Chatty', type: 'chat' }),
        model({ providerId: 'closed', modelId: 'secret', displayName: 'Secret', type: 'classifier' }),
      ]),
    })
    const row = classifierRow(root)
    expect(triggerButton(row).textContent?.trim()).toBe('未启用（不开放）')
    expect(triggerButton(row).disabled).toBe(false)
    expect(clearButton(row)).toBeNull()
    expect(providerLabels(row)).toEqual(['OpenRouter'])
    expect(modelLabels(row)).toEqual([
      'Jev 1.13 · 支持图片',
      'Clef',
    ])
    expect(root.querySelector('[data-testid="codemode-classifier-empty"]')).toBeNull()
    expect(root.querySelector('[data-testid="codemode-classifier-unavailable"]')).toBeNull()
  })

  it('saves a classifier whose model id contains a slash and clears back to null', async () => {
    const { root, updateSettings } = await mount({
      providerSettings: catalog([
        provider({ id: 'openrouter', displayName: 'OpenRouter' }),
      ], [
        model({ providerId: 'openrouter', modelId: 'typesafe/jev-1.13', displayName: 'Jev 1.13', type: 'classifier' }),
      ]),
    })
    const row = classifierRow(root)
    modelOption(row, 'Jev 1.13').click()
    await nextTick()
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({
      runtime: { codemodeClassifierModel: { providerId: 'openrouter', modelId: 'typesafe/jev-1.13' } },
    })

    updateSettings.mockClear()
    const selected = await mount({
      classifier: { providerId: 'openrouter', modelId: 'typesafe/jev-1.13' },
      providerSettings: catalog([
        provider({ id: 'openrouter', displayName: 'OpenRouter' }),
      ], [
        model({ providerId: 'openrouter', modelId: 'typesafe/jev-1.13', displayName: 'Jev 1.13', type: 'classifier' }),
      ]),
    })
    const selectedRow = classifierRow(selected.root)
    expect(triggerButton(selectedRow).textContent?.trim()).toBe('Jev 1.13 · OpenRouter')
    expect(modelOption(selectedRow, 'Jev 1.13').getAttribute('aria-checked')).toBe('true')
    clearButton(selectedRow)?.click()
    await nextTick()
    expect(selected.updateSettings).toHaveBeenCalledExactlyOnceWith({
      runtime: { codemodeClassifierModel: null },
    })
  })

  it('keeps an unavailable selection visible, explains that classification is off, and still allows clearing', async () => {
    const { root, updateSettings } = await mount({
      classifier: { providerId: 'openrouter', modelId: 'typesafe/jev-1.13' },
      providerSettings: catalog([
        provider({ id: 'openrouter', displayName: 'OpenRouter' }),
      ], [
        model({ providerId: 'openrouter', modelId: 'typesafe/jev-1.13', displayName: 'Jev 1.13', type: 'classifier', available: false }),
        model({ providerId: 'openrouter', modelId: 'clef', displayName: 'Clef', type: 'classifier' }),
      ]),
    })
    const row = classifierRow(root)
    expect(triggerButton(row).textContent?.trim()).toBe('typesafe/jev-1.13 · OpenRouter（不可用）')
    expect(row.querySelector('[data-testid="codemode-classifier-unavailable"]')?.textContent).toContain('当前已选模型不可用，CodeMode 决策能力已停用，请重新选择或清空。')
    expect(modelLabels(row)).toEqual(['Clef'])
    clearButton(row)?.click()
    await nextTick()
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ runtime: { codemodeClassifierModel: null } })
    expect(row.querySelector('a')).toBeNull()
    expect(row.textContent).not.toContain('前往模型设置')
    expect(row.textContent).not.toContain('模型设置')
  })

  it('does not render a models settings link and stays quiet while the catalog is missing or loading', async () => {
    const ready = await mount({ providerSettings: catalog([], []) })
    const readyRow = classifierRow(ready.root)
    expect(readyRow.querySelector('a')).toBeNull()
    expect(readyRow.textContent).not.toContain('前往模型设置')
    expect(readyRow.textContent).not.toContain('Go to Models')
    expect(ready.root.querySelector('[data-testid="codemode-classifier-empty"]')?.textContent).toContain('暂无可用的已启用决策模型')
    expect(readyRow.querySelector('.desktop-model-picker__empty')?.textContent).toContain('暂无可用的已启用决策模型')

    const loading = await mount({
      classifier: { providerId: 'openrouter', modelId: 'jev' },
      providerSettings: catalog([], [], true),
    })
    const loadingRow = classifierRow(loading.root)
    expect(triggerButton(loadingRow).disabled).toBe(true)
    expect(triggerButton(loadingRow).textContent).not.toContain('不可用')
    expect(loading.root.querySelector('[data-testid="codemode-classifier-unavailable"]')).toBeNull()
    expect(loading.root.querySelector('[data-testid="codemode-classifier-empty"]')).toBeNull()

    const missing = await mount({ classifier: { providerId: 'openrouter', modelId: 'jev' } })
    const missingRow = classifierRow(missing.root)
    expect(triggerButton(missingRow).disabled).toBe(true)
    expect(missing.root.querySelector('[data-testid="codemode-classifier-unavailable"]')).toBeNull()
    expect(missing.root.querySelector('a')).toBeNull()

    const failed = await mount({
      classifier: { providerId: 'openrouter', modelId: 'jev' },
      providerSettings: catalog(
        [provider({ id: 'openrouter', displayName: 'OpenRouter' })],
        [model({ providerId: 'openrouter', modelId: 'jev', displayName: 'Jev', type: 'classifier' })],
        false,
        'Service unavailable',
      ),
    })
    expect(triggerButton(classifierRow(failed.root)).disabled).toBe(true)
    expect(failed.root.querySelector('[data-testid="codemode-classifier-unavailable"]')).toBeNull()
    expect(failed.root.querySelector('[data-testid="codemode-classifier-empty"]')).toBeNull()

    const unauthenticated = await mount({
      classifier: { providerId: 'openrouter', modelId: 'jev' },
      providerSettings: catalog(
        [provider({ id: 'openrouter', displayName: 'OpenRouter', status: 'authentication_required' })],
        [model({ providerId: 'openrouter', modelId: 'jev', displayName: 'Jev', type: 'classifier' })],
      ),
    })
    const unauthRow = classifierRow(unauthenticated.root)
    expect(modelLabels(unauthRow)).toEqual([])
    expect(triggerButton(unauthRow).textContent?.trim()).toBe('jev · OpenRouter（不可用）')
    expect(unauthenticated.root.querySelector('[data-testid="codemode-classifier-unavailable"]')?.textContent).toContain('不可用')
  })

  it('uses the English decision-model copy', async () => {
    const { root } = await mount({
      language: 'en-US',
      providerSettings: catalog([
        provider({ id: 'openrouter', displayName: 'OpenRouter' }),
      ], [
        model({ providerId: 'openrouter', modelId: 'jev', displayName: 'Jev', type: 'classifier', sourceCapabilities: { image: true, reasoningOptions: ['off'] } }),
      ]),
    })
    const row = classifierRow(root)
    expect(triggerButton(row).textContent?.trim()).toBe('Disabled (not exposed)')
    expect(modelLabels(row)).toEqual(['Jev · Image'])
    expect(root.textContent).toContain('Decision model')
  })
})

describe('codemode text model setting', () => {
  it('hides the text model when CodeMode is off and shows it directly under the decision model', async () => {
    const off = await mount({ codemode: 'off' })
    expect(off.root.querySelector('[data-testid="codemode-setting"]')).not.toBeNull()
    expect(off.root.querySelector('[data-testid="codemode-text-model-setting"]')).toBeNull()

    const on = await mount({ codemode: 'on' })
    const onRow = textRow(on.root)
    expect(onRow).not.toBeNull()
    expect(on.root.querySelector('[data-testid="codemode-classifier-model-setting"]')?.nextElementSibling).toBe(onRow)
    expect(onRow.querySelectorAll('.plugin-model-setting')).toHaveLength(1)
    expect(onRow.querySelector('a')).toBeNull()
    expect(onRow.textContent).not.toContain('前往模型设置')
    expect(onRow.textContent).not.toContain('模型设置')

    const only = await mount({ codemode: 'only' })
    expect(only.root.querySelector('[data-testid="codemode-text-model-setting"]')).not.toBeNull()
  })

  it('defaults to disabled and lists only enabled available chat models grouped by provider', async () => {
    const { root } = await mount({
      providerSettings: catalog([
        provider({ id: 'openrouter', displayName: 'OpenRouter' }),
        provider({ id: 'closed', displayName: 'Closed', enabled: false }),
        provider({ id: 'locked', displayName: 'Locked', status: 'authentication_required' }),
        provider({ id: 'down', displayName: 'Down', status: 'unavailable' }),
      ], [
        model({ providerId: 'openrouter', modelId: 'openai/gpt-4.1', displayName: 'GPT-4.1', type: 'chat', capabilities: ['text', 'image'], sourceCapabilities: { image: true, reasoningOptions: ['off'] } }),
        model({ providerId: 'openrouter', modelId: 'mini', displayName: 'Mini', type: 'chat' }),
        model({ providerId: 'openrouter', modelId: 'paused', displayName: 'Paused', type: 'chat', enabled: false }),
        model({ providerId: 'openrouter', modelId: 'missing', displayName: 'Missing', type: 'chat', available: false }),
        model({ providerId: 'openrouter', modelId: 'jev', displayName: 'Jev', type: 'classifier' }),
        model({ providerId: 'openrouter', modelId: 'img', displayName: 'Painter', type: 'image-generation' }),
        model({ providerId: 'closed', modelId: 'secret', displayName: 'Secret', type: 'chat' }),
        model({ providerId: 'locked', modelId: 'unauth', displayName: 'Unauth', type: 'chat' }),
        model({ providerId: 'down', modelId: 'offline', displayName: 'Offline', type: 'chat' }),
      ]),
    })
    const row = textRow(root)
    expect(triggerButton(row).textContent?.trim()).toBe('未启用（不开放）')
    expect(triggerButton(row).disabled).toBe(false)
    expect(providerLabels(row)).toEqual(['OpenRouter'])
    expect(modelLabels(row)).toEqual([
      'GPT-4.1',
      'Mini',
    ])
    expect(row.querySelector('[data-testid="codemode-text-empty"]')).toBeNull()
    expect(row.querySelector('[data-testid="codemode-text-unavailable"]')).toBeNull()
  })

  it('saves a chat model whose model id contains a slash and clears back to null', async () => {
    const { root, updateSettings } = await mount({
      providerSettings: catalog([
        provider({ id: 'openrouter', displayName: 'OpenRouter' }),
      ], [
        model({ providerId: 'openrouter', modelId: 'openai/gpt-4.1-mini', displayName: 'GPT-4.1 Mini', type: 'chat' }),
      ]),
    })
    const row = textRow(root)
    modelOption(row, 'GPT-4.1 Mini').click()
    await nextTick()
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({
      runtime: { codemodeTextModel: { providerId: 'openrouter', modelId: 'openai/gpt-4.1-mini' } },
    })

    updateSettings.mockClear()
    const selected = await mount({
      textModel: { providerId: 'openrouter', modelId: 'openai/gpt-4.1-mini' },
      providerSettings: catalog([
        provider({ id: 'openrouter', displayName: 'OpenRouter' }),
      ], [
        model({ providerId: 'openrouter', modelId: 'openai/gpt-4.1-mini', displayName: 'GPT-4.1 Mini', type: 'chat' }),
      ]),
    })
    const selectedRow = textRow(selected.root)
    expect(triggerButton(selectedRow).textContent?.trim()).toBe('GPT-4.1 Mini · OpenRouter')
    expect(modelOption(selectedRow, 'GPT-4.1 Mini').getAttribute('aria-checked')).toBe('true')
    clearButton(selectedRow)?.click()
    await nextTick()
    expect(selected.updateSettings).toHaveBeenCalledExactlyOnceWith({
      runtime: { codemodeTextModel: null },
    })
  })

  it('keeps an unavailable text model visible, warns that text processing is off, and still allows clearing', async () => {
    const { root, updateSettings } = await mount({
      textModel: { providerId: 'openrouter', modelId: 'openai/gpt-4.1-mini' },
      providerSettings: catalog([
        provider({ id: 'openrouter', displayName: 'OpenRouter' }),
      ], [
        model({ providerId: 'openrouter', modelId: 'openai/gpt-4.1-mini', displayName: 'GPT-4.1 Mini', type: 'chat', available: false }),
        model({ providerId: 'openrouter', modelId: 'mini', displayName: 'Mini', type: 'chat' }),
      ]),
    })
    const row = textRow(root)
    expect(triggerButton(row).textContent?.trim()).toBe('openai/gpt-4.1-mini · OpenRouter（不可用）')
    expect(row.querySelector('[data-testid="codemode-text-unavailable"]')?.textContent).toContain('当前已选模型不可用，CodeMode 文本处理能力已停用，请重新选择或清空。')
    expect(modelLabels(row)).toEqual(['Mini'])
    clearButton(row)?.click()
    await nextTick()
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ runtime: { codemodeTextModel: null } })
    expect(row.querySelector('a')).toBeNull()
    expect(row.textContent).not.toContain('前往模型设置')
    expect(row.textContent).not.toContain('模型设置')
  })

  it('handles empty, loading, missing, errored, and unauthenticated catalogs cleanly without thinking controls or links', async () => {
    const ready = await mount({ providerSettings: catalog([], []) })
    const readyRow = textRow(ready.root)
    expect(readyRow.querySelectorAll('.plugin-model-setting')).toHaveLength(1)
    expect(readyRow.querySelector('a')).toBeNull()
    expect(readyRow.textContent).not.toContain('前往模型设置')
    expect(readyRow.textContent).not.toContain('Go to Models')
    expect(readyRow.querySelector('[data-testid="codemode-text-empty"]')?.textContent).toContain('暂无可用的已启用聊天模型')
    expect(readyRow.querySelector('.desktop-model-picker__empty')?.textContent).toContain('暂无可用的已启用聊天模型')

    const loading = await mount({
      textModel: { providerId: 'openrouter', modelId: 'gpt' },
      providerSettings: catalog([], [], true),
    })
    const loadingRow = textRow(loading.root)
    expect(triggerButton(loadingRow).disabled).toBe(true)
    expect(loadingRow.querySelector('[data-testid="codemode-text-unavailable"]')).toBeNull()
    expect(loadingRow.querySelector('[data-testid="codemode-text-empty"]')).toBeNull()

    const missing = await mount({ textModel: { providerId: 'openrouter', modelId: 'gpt' } })
    const missingRow = textRow(missing.root)
    expect(triggerButton(missingRow).disabled).toBe(true)
    expect(missingRow.querySelector('[data-testid="codemode-text-unavailable"]')).toBeNull()
    expect(missingRow.querySelector('a')).toBeNull()

    const failed = await mount({
      textModel: { providerId: 'openrouter', modelId: 'gpt' },
      providerSettings: catalog(
        [provider({ id: 'openrouter', displayName: 'OpenRouter' })],
        [model({ providerId: 'openrouter', modelId: 'gpt', displayName: 'GPT', type: 'chat' })],
        false,
        'Service unavailable',
      ),
    })
    const failedRow = textRow(failed.root)
    expect(triggerButton(failedRow).disabled).toBe(true)
    expect(failedRow.querySelector('[data-testid="codemode-text-unavailable"]')).toBeNull()
    expect(failedRow.querySelector('[data-testid="codemode-text-empty"]')).toBeNull()

    const unauthenticated = await mount({
      textModel: { providerId: 'openrouter', modelId: 'gpt' },
      providerSettings: catalog(
        [provider({ id: 'openrouter', displayName: 'OpenRouter', status: 'authentication_required' })],
        [model({ providerId: 'openrouter', modelId: 'gpt', displayName: 'GPT', type: 'chat' })],
      ),
    })
    const unauthRow = textRow(unauthenticated.root)
    expect(modelLabels(unauthRow)).toEqual([])
    expect(triggerButton(unauthRow).textContent?.trim()).toBe('gpt · OpenRouter（不可用）')
    expect(unauthRow.querySelector('[data-testid="codemode-text-unavailable"]')?.textContent).toContain('不可用')
  })

  it('uses the English text-model copy', async () => {
    const { root } = await mount({
      language: 'en-US',
      providerSettings: catalog([
        provider({ id: 'openrouter', displayName: 'OpenRouter' }),
      ], [
        model({ providerId: 'openrouter', modelId: 'gpt', displayName: 'GPT', type: 'chat' }),
      ]),
    })
    const row = textRow(root)
    expect(triggerButton(row).textContent?.trim()).toBe('Disabled (not exposed)')
    expect(modelLabels(row)).toEqual(['GPT'])
    expect(row.textContent).toContain('Text model (LLM)')
    expect(row.textContent).toContain('thinking disabled by default')

    const empty = await mount({ language: 'en-US', providerSettings: catalog([], []) })
    expect(empty.root.querySelector('[data-testid="codemode-text-empty"]')?.textContent).toContain('No enabled chat models are available')

    const unavailable = await mount({
      language: 'en-US',
      textModel: { providerId: 'openrouter', modelId: 'gpt' },
      providerSettings: catalog(
        [provider({ id: 'openrouter', displayName: 'OpenRouter' })],
        [model({ providerId: 'openrouter', modelId: 'gpt', displayName: 'GPT', type: 'chat', available: false })],
      ),
    })
    expect(triggerButton(textRow(unavailable.root)).textContent?.trim()).toBe('gpt · OpenRouter (Unavailable)')
    expect(unavailable.root.querySelector('[data-testid="codemode-text-unavailable"]')?.textContent).toContain('The selected model is unavailable. CodeMode text processing is disabled until you choose another model or clear it.')
  })
})

describe('codemode shared model request concurrency setting', () => {
  it('shows only when CodeMode is active and at least one CodeMode model is configured, defaulting to 4', async () => {
    const none = await mount({ codemode: 'on' })
    expect(none.root.querySelector('[data-testid="codemode-model-concurrency-setting"]')).toBeNull()

    const off = await mount({
      codemode: 'off',
      classifier: { providerId: 'openrouter', modelId: 'jev' },
    })
    expect(off.root.querySelector('[data-testid="codemode-model-concurrency-setting"]')).toBeNull()

    const withClassifier = await mount({
      codemode: 'on',
      classifier: { providerId: 'openrouter', modelId: 'jev' },
      modelConcurrency: 4,
    })
    const classifierConcurrencyRow = withClassifier.root.querySelector('[data-testid="codemode-model-concurrency-setting"]')!
    expect(classifierConcurrencyRow).not.toBeNull()
    expect(classifierConcurrencyRow.textContent).toContain('模型请求并发')
    expect(classifierConcurrencyRow.querySelector<HTMLInputElement>('input')?.value).toBe('4')

    const withText = await mount({
      codemode: 'only',
      textModel: { providerId: 'openrouter', modelId: 'gpt' },
      modelConcurrency: 8,
      language: 'en-US',
    })
    const textConcurrencyRow = withText.root.querySelector('[data-testid="codemode-model-concurrency-setting"]')!
    expect(textConcurrencyRow).not.toBeNull()
    expect(textConcurrencyRow.textContent).toContain('Model request concurrency')
    expect(textConcurrencyRow.querySelector<HTMLInputElement>('input')?.value).toBe('8')
  })
})

async function mount(options: {
  codemode?: CodemodeMode
  classifier?: { providerId: string, modelId: string } | null
  textModel?: { providerId: string, modelId: string } | null
  modelConcurrency?: number
  providerSettings?: ModelProvidersStore
  language?: 'zh-CN' | 'en-US'
} = {}) {
  const updateSettings = vi.fn(async () => true)
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({
    setup: () => () => h(DesktopCodemodeSettings, {
      config: runtimeConfig(options.codemode ?? 'on', options.classifier ?? null, options.textModel ?? null, options.modelConcurrency ?? 4),
      error: null,
      language: options.language ?? 'zh-CN',
      updateSettings,
      ...(options.providerSettings ? { providerSettings: options.providerSettings } : {}),
    }),
  })
  app.mount(root)
  cleanups.push(() => {
    app.unmount()
    root.remove()
  })
  await nextTick()
  return { root, updateSettings }
}

function classifierRow(root: ParentNode): HTMLElement {
  const row = root.querySelector<HTMLElement>('[data-testid="codemode-classifier-model-setting"]')
  if (!row)
    throw new Error('Missing classifier model setting')
  return row
}

function textRow(root: ParentNode): HTMLElement {
  const row = root.querySelector<HTMLElement>('[data-testid="codemode-text-model-setting"]')
  if (!row)
    throw new Error('Missing text model setting')
  return row
}

function triggerButton(row: ParentNode): HTMLButtonElement {
  const button = row.querySelector<HTMLButtonElement>('.plugin-model-setting__select')
  if (!button)
    throw new Error('Missing model picker trigger button')
  return button
}

function clearButton(row: ParentNode): HTMLButtonElement | null {
  return [...row.querySelectorAll<HTMLButtonElement>('.plugin-model-setting > button')].find(
    button => !button.classList.contains('plugin-model-setting__select'),
  ) ?? null
}

function providerLabels(row: ParentNode): string[] {
  return [...row.querySelectorAll('.desktop-model-picker__provider span')].map(el => el.textContent?.trim() ?? '')
}

function modelLabels(row: ParentNode): string[] {
  return [...row.querySelectorAll('.desktop-model-picker__model strong')].map(el => el.textContent?.trim() ?? '')
}

function modelOption(row: ParentNode, label: string): HTMLButtonElement {
  const match = [...row.querySelectorAll<HTMLButtonElement>('.desktop-model-picker__model')].find(
    option => option.querySelector('strong')?.textContent?.trim() === label,
  )
  if (!match)
    throw new Error(`Missing model option ${label}`)
  return match
}

function runtimeConfig(codemode: CodemodeMode, codemodeClassifierModel: { providerId: string, modelId: string } | null, codemodeTextModel: { providerId: string, modelId: string } | null = null, codemodeModelConcurrency = 4): LexoraConfig {
  return {
    runtime: {
      cacheWarming: 'off',
      codemode,
      codemodeOverflow: 'wait',
      codemodeWorkerLimit: 8,
      codemodeClassifierModel,
      codemodeTextModel,
      codemodeModelConcurrency,
      modelRetryLimit: 3,
    },
  } as LexoraConfig
}

function catalog(providers: LocalProvider[], models: LocalRuntimeModelOption[], loading = false, error: string | null = null): ModelProvidersStore {
  return {
    providers: shallowRef(providers),
    registeredModels: shallowRef(models),
    isLoadingModelCatalog: shallowRef(loading),
    modelProviderError: shallowRef(error),
  } as unknown as ModelProvidersStore
}

function provider(overrides: Partial<LocalProvider> & Pick<LocalProvider, 'id' | 'displayName'>): LocalProvider {
  return {
    activeRunCount: 0,
    added: true,
    api: null,
    authTypes: ['api_key'],
    authentication: 'api_key',
    baseUrl: null,
    builtinProviderId: overrides.id,
    canSyncModels: true,
    custom: false,
    description: null,
    enabled: true,
    enabledModelCount: 1,
    modelCount: 1,
    requestHeaders: [],
    setupComplete: true,
    status: 'available',
    storedCredentialType: 'api_key',
    supportsClassifierModels: true,
    syncUnavailableReason: null,
    ...overrides,
  }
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
