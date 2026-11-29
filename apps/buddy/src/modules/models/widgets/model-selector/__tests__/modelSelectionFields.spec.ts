// @vitest-environment jsdom
import type { LocalRuntimeModelOption } from '@buddy-shared/providers/providerApi'
import type { PinnedModelRef } from '../../../model/modelSelection'
import { afterEach, describe, expect, it } from 'vitest'
import { createApp, h, nextTick, shallowReactive } from 'vue'
import DesktopModelSelectionFields from '../DesktopModelSelectionFields.vue'

const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach(cleanup => cleanup()))

describe('shared model and reasoning fields', () => {
  it('follows the assistant until a model is pinned and keeps an unset effort unset', async () => {
    const props = mountFields('preserve')
    await nextTick()
    expect(props.root.textContent).toContain('运行模型')
    expect(props.root.textContent).toContain('跟随对话助手')
    expect(props.root.querySelector('button[aria-label="跟随对话助手"]')).toBeNull()

    await selectModel(props.root, 'Example model')
    expect(props.state.modelValue).toEqual({ providerId: 'provider', modelId: 'example', reasoning: null })
    expect(props.root.textContent).toContain('Example model · Example')
    expect(props.root.textContent).toContain('Medium')

    await selectReasoning(props.root, 'High')
    expect(props.state.modelValue?.reasoning).toBe('high')

    props.root.querySelector<HTMLButtonElement>('button[aria-label="跟随对话助手"]')!.click()
    await nextTick()
    expect(props.state.modelValue).toBeNull()
    expect(props.root.textContent).toContain('跟随对话助手')
  })

  it('resolves a concrete effort for buddy settings and ignores changes while disabled', async () => {
    const props = mountFields('resolve')
    await nextTick()
    await selectModel(props.root, 'Example model')
    expect(props.state.modelValue).toEqual({ providerId: 'provider', modelId: 'example', reasoning: 'medium' })

    props.state.disabled = true
    await nextTick()
    props.root.querySelector<HTMLButtonElement>('button[aria-label="使用应用默认模型"]')!.click()
    await nextTick()
    expect(props.state.modelValue?.reasoning).toBe('medium')
    expect(props.root.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"], button[aria-expanded]')?.disabled).toBe(true)
  })
})

function mountFields(reasoningPolicy: 'preserve' | 'resolve') {
  const state = shallowReactive({
    disabled: false,
    emptyLabel: reasoningPolicy === 'preserve' ? '跟随对话助手' : '使用应用默认模型',
    language: 'zh-CN' as const,
    modelLabel: reasoningPolicy === 'preserve' ? '运行模型' : '默认模型',
    modelValue: null as PinnedModelRef | null,
    models: [model()] as ReadonlyArray<LocalRuntimeModelOption>,
    providers: [{ id: 'provider', displayName: 'Example' }],
    reasoningPolicy,
  })
  const root = document.createElement('div')
  root.className = 'buddy-app'
  document.body.append(root)
  const app = createApp({
    setup: () => () => h(DesktopModelSelectionFields, {
      ...state,
      'onUpdate:modelValue': (value: PinnedModelRef | null) => {
        state.modelValue = value
      },
    }),
  })
  app.mount(root)
  cleanups.push(() => {
    app.unmount()
    root.remove()
  })
  return { root, state }
}

async function selectModel(root: HTMLElement, name: string) {
  root.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click()
  await nextTick()
  const option = [...root.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
    .find(item => item.textContent?.includes(name))
  option?.click()
  await nextTick()
}

async function selectReasoning(root: HTMLElement, name: string) {
  const trigger = [...root.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')]
    .find(item => item.textContent?.includes('Medium') || item.textContent?.includes('High'))
  trigger?.click()
  await nextTick()
  const option = [...root.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
    .find(item => item.textContent?.includes(name))
  option?.click()
  await nextTick()
}

function model(): LocalRuntimeModelOption {
  return {
    api: 'openai-completions',
    available: true,
    type: 'chat',
    sourceType: 'chat',
    typeOverride: null,
    catalogMatch: 'not_applicable',
    catalog: { source: null, selection: null, candidates: [] },
    metadataKnown: true,
    capabilities: ['text'],
    fileInputMimeTypes: [],
    capabilityOverrides: null,
    sourceCapabilities: { image: false, reasoningOptions: ['off', 'medium', 'high'] },
    contextWindow: 4096,
    displayName: 'Example model',
    enabled: true,
    hasParameterOverride: false,
    lastSeenAt: null,
    maxTokens: 1024,
    modelId: 'example',
    overrideContextWindow: null,
    overrideMaxTokens: null,
    providerId: 'provider',
    reasoningOptions: ['off', 'medium', 'high'],
    serviceTiers: [],
    source: 'builtin',
    sourceContextWindow: 4096,
    sourceMaxTokens: 1024,
    sourceParametersUpdated: false,
  }
}
