// @vitest-environment jsdom
import type { LocalBuiltinProviderPreset, LocalCustomProviderModel, LocalProvider, LocalRuntimeModelOption } from '@buddy-shared/providers/providerApi'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { ModelProvidersStore } from '@/modules/models/state/typing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, effectScope, h, nextTick, shallowReactive, shallowRef } from 'vue'
import { translateBuddy } from '@/i18n/buddyI18n'
import { useProviderSetupWizard } from '@/modules/models/state/useProviderSetupWizard'
import OnboardingModelStep from '@/modules/onboarding/widgets/OnboardingModelStep.vue'
import { resolveProviderIcon } from '@/shared/ui/icon/providerIcons'
import DesktopModelsSettings from '../DesktopModelsSettings.vue'
import DesktopProviderAddDialog from '../DesktopProviderAddDialog.vue'
import DesktopProviderDetail from '../DesktopProviderDetail.vue'
import { useProviderDetail } from '../useProviderDetail'

const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach(cleanup => cleanup()))

describe('provider settings prop reactivity', () => {
  it.each(['settings', 'detail', 'wizard'] as const)('%s follows catalog refill, replacement props and locale changes', async (surface) => {
    const first = createStore('Alpha')
    first.providers.value = []
    first.builtinPresets.value = []
    first.registeredModels.value = []
    const current = shallowRef<ModelProvidersStore>(first)
    const root = document.createElement('div')
    document.body.append(root)
    const app = createApp({
      setup() {
        return () => surface === 'settings'
          ? h(DesktopModelsSettings, { providerSettings: current.value })
          : surface === 'detail'
            ? h(DesktopProviderDetail, { providerId: 'service', providerSettings: current.value })
            : h(DesktopProviderAddDialog, { show: true, resumeProviderId: null, providerSettings: current.value })
      },
    })
    app.mount(root)
    cleanups.push(() => {
      app.unmount()
      root.remove()
    })
    await nextTick()
    expect(document.body.textContent).not.toContain('Alpha')
    first.providers.value = [provider('Alpha')]
    first.builtinPresets.value = [provider('Alpha')]
    first.registeredModels.value = [model('Alpha')]
    await nextTick()
    expect(document.body.textContent).toContain('Alpha')

    const second = createStore('Beta', 'en-US')
    current.value = second
    await nextTick()
    expect(document.body.textContent).toContain('Beta')
    expect(document.body.textContent).not.toContain('Alpha')
    const heading = surface === 'detail' ? 'desktop.providers.models' : 'desktop.providers.addService'
    expect(document.body.textContent).toContain(translateBuddy('en-US', heading))
    first.providers.value = [provider('Stale store')]
    first.registeredModels.value = [model('Stale store')]
    second.providers.value = [provider('Gamma')]
    second.builtinPresets.value = [provider('Gamma')]
    second.registeredModels.value = [model('Gamma')]
    second.language.value = 'zh-CN'
    await nextTick()
    expect(document.body.textContent).toContain('Gamma')
    expect(document.body.textContent).not.toContain('Stale store')
    expect(document.body.textContent).toContain(translateBuddy('zh-CN', heading))
  })

  it('keeps provider logos paired with their names when the add dialog is filtered', async () => {
    const store = createStore('OpenAI')
    store.builtinPresets.value = [
      { ...provider('OpenAI'), id: 'openai' },
      { ...provider('DeepSeek'), id: 'deepseek' },
      { ...provider('Radius'), id: 'radius' },
    ]
    const root = document.createElement('div')
    document.body.append(root)
    const app = createApp({
      setup: () => () => h(DesktopProviderAddDialog, { show: true, resumeProviderId: null, providerSettings: store }),
    })
    app.mount(root)
    cleanups.push(() => {
      app.unmount()
      root.remove()
    })
    await nextTick()

    const rows = () => [...document.body.querySelectorAll('.desktop-provider-add-dialog__provider-row')]
    expect(rows()).toHaveLength(3)
    expect(rows()[0]?.querySelector('.provider-icon__brand')?.getAttribute('style')).toContain(resolveProviderIcon('openai'))
    expect(rows()[1]?.querySelector('.provider-icon__brand')?.getAttribute('style')).toContain(resolveProviderIcon('deepseek'))
    expect(rows()[2]?.querySelector('svg.provider-icon__fallback')).not.toBeNull()
    expect(rows().every(row => row.querySelector('button')?.textContent?.trim())).toBe(true)

    const search = document.body.querySelector('.desktop-provider-add-dialog__catalog input') as HTMLInputElement
    search.value = 'Deep'
    search.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(rows()).toHaveLength(1)
    expect(rows()[0]?.textContent).toContain('DeepSeek')
    expect(rows()[0]?.querySelector('.provider-icon__brand')?.getAttribute('style')).toContain(resolveProviderIcon('deepseek'))

    search.value = 'no-such-provider'
    search.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(rows()).toHaveLength(0)
    expect(document.body.querySelector('.desktop-provider-add-dialog .n-empty')).not.toBeNull()
  })

  it('filters wizard models by name and id and resets the query when reopened', async () => {
    const store = createStore('Alpha')
    store.providers.value = [{ ...provider('Alpha'), modelCount: 4 }]
    store.registeredModels.value = [
      { ...model('Alpha One'), modelId: 'alpha-one' },
      { ...model('Beta Two'), modelId: 'beta-two' },
      { ...model('Gamma Three'), modelId: 'gamma-three' },
      { ...model('Other Provider'), modelId: 'other', providerId: 'other' },
    ]
    const show = shallowRef(true)
    const root = document.createElement('div')
    document.body.append(root)
    const app = createApp({
      setup: () => () => h(DesktopProviderAddDialog, {
        'onUpdate:show': (visible: boolean) => {
          show.value = visible
        },
        'providerSettings': store,
        'resumeProviderId': 'service',
        'show': show.value,
      }),
    })
    app.mount(root)
    cleanups.push(() => {
      app.unmount()
      root.remove()
    })
    await nextTick()

    const searchInput = document.body.querySelector('.desktop-provider-add-dialog__model-toolbar input') as HTMLInputElement
    expect(searchInput).not.toBeNull()
    expect(document.body.querySelectorAll('.desktop-provider-add-dialog__model-row')).toHaveLength(3)

    for (const [query, expected] of [['Beta', 'Beta Two'], ['BETA-TWO', 'Beta Two'], ['Gamma', 'Gamma Three']] as const) {
      searchInput.value = query
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
      await nextTick()
      const matchedRows = [...document.body.querySelectorAll('.desktop-provider-add-dialog__model-row')]
      expect(matchedRows).toHaveLength(1)
      expect(matchedRows[0]?.textContent).toContain(expected)
    }

    searchInput.value = 'no-such-model'
    searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(document.body.querySelectorAll('.desktop-provider-add-dialog__model-row')).toHaveLength(0)
    expect(document.body.querySelector('.desktop-provider-add-dialog__models [role="status"]')?.textContent)
      .toContain(translateBuddy('zh-CN', 'desktop.chat.noMatchingModels'))

    searchInput.value = ''
    searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(document.body.querySelectorAll('.desktop-provider-add-dialog__model-row')).toHaveLength(3)

    searchInput.value = 'Alpha'
    searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(document.body.querySelectorAll('.desktop-provider-add-dialog__model-row')).toHaveLength(1)
    show.value = false
    await nextTick()
    show.value = true
    await nextTick()
    const reopenedSearch = document.body.querySelector('.desktop-provider-add-dialog__model-toolbar input') as HTMLInputElement
    expect(reopenedSearch.value).toBe('')
    expect(document.body.querySelectorAll('.desktop-provider-add-dialog__model-row')).toHaveLength(3)
  })

  it('can clear a partial selection directly and then enable all available model types', async () => {
    const store = createStore('Alpha')
    store.providers.value = [{ ...provider('Alpha'), modelCount: 4 }]
    store.registeredModels.value = [
      { ...model('Alpha'), modelId: 'alpha', enabled: true },
      { ...model('Beta'), modelId: 'beta', enabled: false },
      { ...model('Gamma'), modelId: 'gamma', enabled: true, type: 'speech' },
      { ...model('Delta'), modelId: 'delta', enabled: true, available: false },
      { ...model('Other provider'), modelId: 'other', providerId: 'other', enabled: true },
    ]
    const calls: Array<{ enabled: boolean, modelIds: string[], providerId: string }> = []
    store.setProviderModelsEnabled = async (providerId, modelIds, enabled) => {
      calls.push({ enabled, modelIds: [...modelIds], providerId })
      const selected = new Set(modelIds)
      store.registeredModels.value = store.registeredModels.value.map(item => (
        item.providerId === providerId && selected.has(item.modelId)
          ? { ...item, enabled }
          : item
      ))
      return true
    }
    const root = document.createElement('div')
    document.body.append(root)
    const app = createApp({
      setup: () => () => h(DesktopProviderAddDialog, { show: true, resumeProviderId: 'service', providerSettings: store }),
    })
    app.mount(root)
    cleanups.push(() => {
      app.unmount()
      root.remove()
    })
    await nextTick()

    const buttons = [...document.body.querySelectorAll<HTMLButtonElement>('.desktop-provider-add-dialog__models button')]
    const selectAll = buttons.find(button => button.textContent?.trim() === translateBuddy('zh-CN', 'desktop.providers.selectAllModels'))!
    const clearAll = buttons.find(button => button.textContent?.trim() === translateBuddy('zh-CN', 'desktop.providers.clearModelSelection'))!
    expect(selectAll.disabled).toBe(false)
    expect(clearAll.disabled).toBe(false)

    clearAll.click()
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0]).toEqual({ enabled: false, modelIds: ['alpha', 'gamma'], providerId: 'service' })
    expect(store.registeredModels.value.filter(item => item.enabled).map(item => item.modelId)).toEqual(['delta', 'other'])
    await nextTick()
    expect(selectAll.disabled).toBe(false)
    expect(clearAll.disabled).toBe(true)

    selectAll.click()
    await vi.waitFor(() => expect(calls).toHaveLength(2))
    expect(calls[1]).toEqual({ enabled: true, modelIds: ['alpha', 'beta', 'gamma'], providerId: 'service' })
    expect(store.registeredModels.value.filter(item => item.enabled).map(item => item.modelId)).toEqual(['alpha', 'beta', 'gamma', 'delta', 'other'])
    await nextTick()
    expect(selectAll.disabled).toBe(true)
    expect(clearAll.disabled).toBe(false)
  })

  it('scopes both bulk actions to the search result and disables them without available matches', async () => {
    const store = createStore('Alpha')
    store.providers.value = [{ ...provider('Alpha'), modelCount: 3 }]
    store.registeredModels.value = [
      { ...model('Alpha'), modelId: 'alpha', enabled: true },
      { ...model('Beta Two'), modelId: 'beta', enabled: false },
      { ...model('Gamma'), modelId: 'gamma', enabled: true, available: false },
    ]
    const calls: Array<{ enabled: boolean, modelIds: string[], providerId: string }> = []
    store.setProviderModelsEnabled = async (providerId, modelIds, enabled) => {
      calls.push({ enabled, modelIds: [...modelIds], providerId })
      const selected = new Set(modelIds)
      store.registeredModels.value = store.registeredModels.value.map(item => (
        item.providerId === providerId && selected.has(item.modelId)
          ? { ...item, enabled }
          : item
      ))
      return true
    }
    const root = document.createElement('div')
    document.body.append(root)
    const app = createApp({
      setup: () => () => h(DesktopProviderAddDialog, { show: true, resumeProviderId: 'service', providerSettings: store }),
    })
    app.mount(root)
    cleanups.push(() => {
      app.unmount()
      root.remove()
    })
    await nextTick()

    const searchInput = document.body.querySelector('.desktop-provider-add-dialog__model-toolbar input') as HTMLInputElement
    searchInput.value = 'Beta'
    searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    const buttons = [...document.body.querySelectorAll<HTMLButtonElement>('.desktop-provider-add-dialog__models button')]
    const selectAll = buttons.find(button => button.textContent?.trim() === translateBuddy('zh-CN', 'desktop.providers.selectAllModels'))!
    const clearAll = buttons.find(button => button.textContent?.trim() === translateBuddy('zh-CN', 'desktop.providers.clearModelSelection'))!
    selectAll.click()
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0]).toEqual({ enabled: true, modelIds: ['beta'], providerId: 'service' })
    expect(store.registeredModels.value.filter(item => item.enabled).map(item => item.modelId)).toEqual(['alpha', 'beta', 'gamma'])
    await nextTick()
    clearAll.click()
    await vi.waitFor(() => expect(calls).toHaveLength(2))
    expect(calls[1]).toEqual({ enabled: false, modelIds: ['beta'], providerId: 'service' })
    expect(store.registeredModels.value.filter(item => item.enabled).map(item => item.modelId)).toEqual(['alpha', 'gamma'])

    for (const query of ['Gamma', 'no matches']) {
      searchInput.value = query
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
      await nextTick()
      expect(selectAll.disabled).toBe(true)
      expect(clearAll.disabled).toBe(true)
    }
  })

  it('locks both bulk actions and switches until a failed request completes without changing the selection', async () => {
    const pending = deferred<boolean>()
    const mutatingProviderId = shallowRef<string | null>(null)
    const store = {
      ...createStore('Alpha'),
      mutatingProviderId,
      async setProviderModelsEnabled(providerId: string) {
        mutatingProviderId.value = providerId
        try {
          return await pending.promise
        }
        finally {
          mutatingProviderId.value = null
        }
      },
    }
    store.registeredModels.value = [
      { ...model('Alpha'), modelId: 'alpha', enabled: true },
      { ...model('Beta'), modelId: 'beta', enabled: false },
    ]
    const root = document.createElement('div')
    document.body.append(root)
    const app = createApp({
      setup: () => () => h(DesktopProviderAddDialog, { show: true, resumeProviderId: 'service', providerSettings: store }),
    })
    app.mount(root)
    cleanups.push(() => {
      app.unmount()
      root.remove()
    })
    await nextTick()

    const buttons = [...document.body.querySelectorAll<HTMLButtonElement>('.desktop-provider-add-dialog__models button')]
    const clearAll = buttons.find(button => button.textContent?.trim() === translateBuddy('zh-CN', 'desktop.providers.clearModelSelection'))!
    clearAll.click()
    await nextTick()
    expect(buttons.every(button => button.disabled)).toBe(true)
    buttons.forEach(button => button.click())
    await nextTick()
    expect(store.registeredModels.value.map(item => item.enabled)).toEqual([true, false])

    pending.resolve(false)
    await vi.waitFor(() => expect(buttons.every(button => !button.disabled)).toBe(true))
    expect(store.registeredModels.value.map(item => item.enabled)).toEqual([true, false])
    const modelSwitch = document.body.querySelector<HTMLButtonElement>('.desktop-provider-add-dialog__models .n-switch')!
    modelSwitch.click()
    await vi.waitFor(() => expect(store.registeredModels.value.map(item => item.enabled)).toEqual([false, false]))
  })

  it('saves model parameters and provider connections through the replacement store', async () => {
    const first = createStore('Alpha')
    const second = createStore('Beta')
    const props = shallowReactive({ providerSettings: first })
    const scope = effectScope()
    cleanups.push(() => scope.stop())
    const detail = scope.run(() => useProviderDetail(() => props.providerSettings, () => 'service'))!
    detail.openModelDetail('model')
    props.providerSettings = second
    detail.openModelDetail('model')
    await detail.modelActions.value!.saveParameters({ contextWindow: 8192, maxTokens: 2048 })
    expect(first.registeredModels.value[0]?.maxTokens).toBe(1024)
    expect(second.registeredModels.value[0]?.maxTokens).toBe(2048)
    await detail.connectionActions.save({ api: 'openai-completions', baseUrl: 'https://example.com/v1', displayName: 'Updated', enabled: true, id: 'service', models: [] })
    expect(first.providers.value[0]?.displayName).toBe('Alpha')
    expect(second.providers.value[0]?.displayName).toBe('Updated')
  })

  it('ignores old manual saves after store replacement while allowing the new form to finish', async () => {
    const firstSave = deferred<boolean>()
    const secondSave = deferred<boolean>()
    const first = createStore('Alpha')
    const second = createStore('Beta')
    first.upsertManualModel = () => firstSave.promise
    second.upsertManualModel = () => secondSave.promise
    const props = shallowReactive({ providerSettings: first })
    const scope = effectScope()
    cleanups.push(() => scope.stop())
    const detail = scope.run(() => useProviderDetail(() => props.providerSettings, () => 'service'))!
    detail.openManualModelDialog()
    const oldRequest = detail.saveManualModel(manualModel())
    props.providerSettings = second
    detail.openManualModelDialog()
    const newRequest = detail.saveManualModel(manualModel())
    firstSave.resolve(true)
    await oldRequest
    expect(detail.showManualModelDialog.value).toBe(true)
    expect(detail.savingManualModel.value).toBe(true)
    secondSave.resolve(true)
    await newRequest
    expect(detail.showManualModelDialog.value).toBe(false)
    expect(detail.savingManualModel.value).toBe(false)
  })

  it('surfaces an unavailable model through its info icon and clears it from the row', async () => {
    const store = createStore('Alpha')
    store.registeredModels.value = [{
      ...model('Retired'),
      available: false,
      enabled: false,
      modelId: 'retired-model',
    }]
    const cleared: Array<[string, string]> = []
    store.removeModel = async (providerId, modelId) => {
      cleared.push([providerId, modelId])
      store.registeredModels.value = []
      return true
    }
    const root = document.createElement('div')
    document.body.append(root)
    const app = createApp({
      setup: () => () => h(DesktopProviderDetail, { providerId: 'service', providerSettings: store }),
    })
    app.mount(root)
    cleanups.push(() => {
      app.unmount()
      root.remove()
    })
    await nextTick()

    const row = root.querySelector('.desktop-provider-detail__model-row')
    expect(row?.querySelector('.desktop-provider-detail__warning')).toBeNull()
    expect(row?.querySelector('.n-switch')).toBeNull()
    expect(row?.textContent).not.toContain(translateBuddy('zh-CN', 'desktop.providers.manage'))
    const availabilityIcon = row?.querySelector('.desktop-provider-detail__model-availability')
    expect(availabilityIcon).not.toBeNull()
    availabilityIcon?.dispatchEvent(new MouseEvent('mouseenter'))
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(document.body.textContent).toContain(translateBuddy('zh-CN', 'desktop.providers.modelUnavailableHint'))

    const clearButton = row?.querySelector<HTMLButtonElement>('[aria-label="清理不可用模型"]')
    expect(clearButton).not.toBeNull()
    clearButton?.click()
    await nextTick()
    expect(cleared).toEqual([['service', 'retired-model']])
    expect(root.querySelector('.desktop-provider-detail__model-row')).toBeNull()
  })

  it('keeps manage and enable controls on available models', async () => {
    const store = createStore('Alpha')
    const root = document.createElement('div')
    document.body.append(root)
    const app = createApp({
      setup: () => () => h(DesktopProviderDetail, { providerId: 'service', providerSettings: store }),
    })
    app.mount(root)
    cleanups.push(() => {
      app.unmount()
      root.remove()
    })
    await nextTick()

    const row = root.querySelector('.desktop-provider-detail__model-row')
    expect(row?.querySelector('.n-switch')).not.toBeNull()
    expect(row?.textContent).toContain(translateBuddy('zh-CN', 'desktop.providers.manage'))
    expect(row?.querySelector('.desktop-provider-detail__model-availability')).toBeNull()
  })

  it('keeps manage button and switch while showing warning icon when provider has no enabled models', async () => {
    const store = createStore('Alpha')
    store.providers.value = [{
      ...provider('Alpha'),
      enabled: false,
      enabledModelCount: 0,
      modelCount: 0,
      setupComplete: true,
      storedCredentialType: 'api_key',
    }]
    const root = document.createElement('div')
    document.body.append(root)
    const app = createApp({
      setup: () => () => h(DesktopModelsSettings, { providerSettings: store }),
    })
    app.mount(root)
    cleanups.push(() => {
      app.unmount()
      root.remove()
    })
    await nextTick()

    const row = root.querySelector('.desktop-models-settings__provider-row')
    expect(row?.textContent).toContain(translateBuddy('zh-CN', 'desktop.providers.manage'))
    expect(row?.textContent).not.toContain(translateBuddy('zh-CN', 'desktop.providers.continueSetup'))
    expect(row?.textContent).not.toContain(translateBuddy('zh-CN', 'common.delete'))

    const availabilityIcon = row?.querySelector('.desktop-models-settings__provider-availability')
    expect(availabilityIcon).not.toBeNull()
    expect(availabilityIcon?.getAttribute('aria-label')).toBe(
      translateBuddy('zh-CN', 'desktop.providers.noEnabledAvailableModelsHint'),
    )

    const switchEl = row?.querySelector('.n-switch')
    expect(switchEl).not.toBeNull()
    expect(switchEl?.classList.contains('n-switch--disabled')).toBe(true)
  })

  it.each(['settings', 'onboarding'] as const)('keeps unreadable credentials distinct from incomplete setup in %s', async (surface) => {
    const store = createStore('Configured')
    const incomplete = { ...provider('New'), setupComplete: false, storedCredentialType: null }
    store.providers.value = [
      { ...incomplete, id: 'locked', displayName: 'Existing', credentialUnavailable: true },
      incomplete,
      { ...provider('Ready'), id: 'ready' },
    ]
    const manage = vi.fn()
    const root = document.createElement('div')
    const app = createApp({ setup: () => () => surface === 'settings'
      ? h(DesktopModelsSettings, { providerSettings: store, onManageProvider: manage })
      : h(OnboardingModelStep, { providers: store }) })
    app.mount(root)
    cleanups.push(() => app.unmount())
    await nextTick()

    const [locked, pending, ready] = root.querySelectorAll('article')
    expect(locked?.textContent).toContain('凭据暂不可读取')
    expect(locked?.textContent).not.toMatch(/继续配置|删除/)
    expect(locked?.querySelector('[role="switch"]')).toBeNull()
    expect(pending?.textContent).toContain('继续配置')
    if (surface === 'settings') {
      const view = locked?.querySelector('button')
      expect(view?.textContent).toContain('查看配置')
      view?.click()
      expect(manage).toHaveBeenCalledWith('locked')
      expect(ready?.querySelector('[role="switch"]')).not.toBeNull()
    }
    else {
      expect(locked?.querySelector('button')).toBeNull()
      expect(ready?.textContent).toContain(translateBuddy('zh-CN', 'onboarding.connected'))
    }
  })

  it('keeps connection settings readable without save, login or model cleanup during credential failure', async () => {
    const store = createStore('Configured')
    const source: LocalProvider = { ...provider('Configured'), custom: true, api: 'openai-responses', baseUrl: 'https://example.invalid/v1' }
    store.providers.value = [source]
    store.registeredModels.value = [{ ...model('Existing model'), available: false }]
    const root = document.createElement('div')
    document.body.append(root)
    const app = createApp({ setup: () => () => h(DesktopProviderDetail, { providerSettings: store, providerId: source.id }) })
    app.mount(root)
    cleanups.push(() => {
      app.unmount()
      root.remove()
    })
    Array.from(root.querySelectorAll('button')).find(button => button.textContent?.includes('编辑'))?.click()
    await nextTick()
    const dialog = document.querySelector('.desktop-provider-connection-dialog')
    expect(dialog?.textContent).toContain('保存')

    store.providers.value = [{ ...source, credentialUnavailable: true, setupComplete: false }]
    await nextTick()
    expect(root.textContent).toContain('凭据暂不可读取')
    expect(root.textContent).toContain('Existing model')
    expect(root.textContent).not.toMatch(/继续配置|清除认证|修改认证/)
    expect(root.querySelector('[aria-label="清理不可用模型"]')).toBeNull()
    expect(dialog?.textContent).not.toContain('保存')
    const endpoint = Array.from(dialog!.querySelectorAll('input')).find(input => input.value === source.baseUrl)
    expect(endpoint?.disabled).toBe(true)

    store.providers.value = [source]
    await nextTick()
    expect(dialog?.textContent).toContain('保存')
    expect(root.querySelector('[aria-label="清理不可用模型"]')).not.toBeNull()
  })

  it('displays continue setup and delete buttons for incomplete providers', async () => {
    const store = createStore('Beta')
    store.providers.value = [{
      ...provider('Beta'),
      enabled: false,
      enabledModelCount: 0,
      modelCount: 0,
      setupComplete: false,
      storedCredentialType: null,
    }]
    const root = document.createElement('div')
    document.body.append(root)
    const app = createApp({
      setup: () => () => h(DesktopModelsSettings, { providerSettings: store }),
    })
    app.mount(root)
    cleanups.push(() => {
      app.unmount()
      root.remove()
    })
    await nextTick()

    const row = root.querySelector('.desktop-models-settings__provider-row')
    expect(row?.textContent).toContain(translateBuddy('zh-CN', 'desktop.providers.continueSetup'))
    expect(row?.textContent).toContain(translateBuddy('zh-CN', 'common.delete'))
    expect(row?.textContent).not.toContain(translateBuddy('zh-CN', 'desktop.providers.manage'))
    expect(row?.querySelector('.desktop-models-settings__provider-availability')).toBeNull()
  })
})

describe('provider wizard ownership', () => {
  it('saves explicit no-auth before advancing, resumes it and preserves it when editing the service', async () => {
    const store = createStore('Local')
    store.builtinPresets.value = []
    store.providers.value = [{ ...provider('Local'), custom: true, api: 'openai-completions', baseUrl: 'http://127.0.0.1:8000/v1', storedCredentialType: null }]
    const show = shallowRef(true)
    const scope = effectScope()
    cleanups.push(() => scope.stop())
    const wizard = scope.run(() => useProviderSetupWizard({ providerSettings: () => store, show, resumeProviderId: shallowRef('service') }))!
    expect(wizard.step.value).toBe(2)
    expect(wizard.canComplete.value).toBe(false)
    expect(wizard.canContinueWithoutAuthentication.value).toBe(true)
    const save = deferred<boolean>()
    const persist = store.upsertCustomProvider
    store.upsertCustomProvider = async (input) => {
      if (!await save.promise)
        return false
      return persist(input)
    }
    const pending = wizard.continueWithoutAuthentication()
    expect(wizard.connectionBusy.value).toBe(true)
    wizard.goToPreviousStep()
    expect(wizard.step.value).toBe(2)
    save.resolve(true)
    await pending
    expect(wizard.step.value).toBe(3)
    expect(wizard.selectedProvider.value?.authentication).toBe('none')
    expect(wizard.canComplete.value).toBe(true)
    show.value = false
    show.value = true
    expect(wizard.step.value).toBe(3)
    wizard.navigateToReachedStep(1)
    wizard.customForm.displayName = 'Renamed local'
    await wizard.createCustom()
    expect(wizard.selectedProvider.value?.authentication).toBe('none')
    expect(wizard.selectedProvider.value?.displayName).toBe('Renamed local')
  })

  it('keeps failed and stale no-auth saves from advancing the wizard', async () => {
    const store = createStore('Local')
    store.providers.value = [{ ...provider('Local'), custom: true, api: 'openai-responses', baseUrl: 'http://127.0.0.1:8000/v1', storedCredentialType: null }]
    const show = shallowRef(true)
    const scope = effectScope()
    cleanups.push(() => scope.stop())
    const wizard = scope.run(() => useProviderSetupWizard({ providerSettings: () => store, show, resumeProviderId: shallowRef('service') }))!
    store.upsertCustomProvider = async () => false
    await wizard.continueWithoutAuthentication()
    expect(wizard.step.value).toBe(2)
    expect(wizard.connectionBusy.value).toBe(false)
    const save = deferred<boolean>()
    store.upsertCustomProvider = () => save.promise
    const pending = wizard.continueWithoutAuthentication()
    show.value = false
    show.value = true
    save.resolve(true)
    await pending
    expect(wizard.step.value).toBe(2)
    expect(wizard.selectedProvider.value?.authentication).toBe('api_key')
    expect(wizard.connectionBusy.value).toBe(false)
  })

  it('closes a resumed wizard if its own credentials become unreadable', async () => {
    const store = createStore('Configured')
    const show = shallowRef(true)
    const scope = effectScope()
    cleanups.push(() => scope.stop())
    scope.run(() => useProviderSetupWizard({ providerSettings: () => store, show, resumeProviderId: shallowRef('service') }))
    store.providers.value = [provider('Configured'), { ...provider('Other'), id: 'other', credentialUnavailable: true }]
    await nextTick()
    expect(show.value).toBe(true)
    store.providers.value = [{ ...provider('Configured'), credentialUnavailable: true }]
    await nextTick()
    expect(show.value).toBe(false)
  })

  it('only offers no-auth on supported custom APIs and resumes authentication edits at connection', () => {
    const store = createStore('Local')
    const scope = effectScope()
    cleanups.push(() => scope.stop())
    const show = shallowRef(false)
    const startAtConnection = shallowRef(false)
    const wizard = scope.run(() => useProviderSetupWizard({ providerSettings: () => store, show, resumeProviderId: shallowRef('service'), startAtConnection }))!
    show.value = true
    startAtConnection.value = true
    expect(wizard.step.value).toBe(2)
    expect(wizard.canContinueWithoutAuthentication.value).toBe(false)
    store.providers.value = [{ ...provider('Local'), custom: true, api: 'anthropic-messages' }]
    expect(wizard.canContinueWithoutAuthentication.value).toBe(false)
    store.providers.value = [{ ...provider('Local'), custom: true, api: 'openai-responses', authentication: 'none', storedCredentialType: null }]
    expect(wizard.canContinueWithoutAuthentication.value).toBe(true)
    expect(wizard.canComplete.value).toBe(true)
  })

  it('creates another instance of an already added preset and resumes only its own setup', async () => {
    const store = createStore('DeepSeek')
    const show = shallowRef(true)
    const scope = effectScope()
    cleanups.push(() => scope.stop())
    const wizard = scope.run(() => useProviderSetupWizard({ providerSettings: () => store, show, resumeProviderId: shallowRef(null) }))!
    const preset = wizard.filteredProviders.value[0]!
    await wizard.addBuiltin(preset)
    const firstId = wizard.selectedProviderId.value
    expect(firstId).not.toBe('service')
    expect(store.providers.value).toHaveLength(2)
    expect(wizard.step.value).toBe(2)
    wizard.goToPreviousStep()
    await wizard.addBuiltin(preset)
    expect(wizard.selectedProviderId.value).toBe(firstId)
    expect(store.providers.value).toHaveLength(2)
    show.value = false
    show.value = true
    await wizard.addBuiltin(preset)
    expect(store.providers.value).toHaveLength(3)
    expect(wizard.selectedProviderId.value).not.toBe(firstId)
    wizard.builtinDisplayName.value = 'DeepSeek Work'
    await wizard.login('api_key')
    expect(wizard.selectedProvider.value?.displayName).toBe('DeepSeek Work')
    expect(store.providers.value[0]?.displayName).toBe('DeepSeek')
  })

  it('keeps example endpoints out of saved form values and validates custom connections', async () => {
    const store = createStore('Alpha')
    const show = shallowRef(true)
    const scope = effectScope()
    cleanups.push(() => scope.stop())
    const wizard = scope.run(() => useProviderSetupWizard({ providerSettings: () => store, show, resumeProviderId: shallowRef(null) }))!
    wizard.updateCustomName('Proxy')
    expect(wizard.customForm.baseUrl).toBe('')
    expect(wizard.canContinueCustom.value).toBe(false)
    for (const url of ['   ', 'not-a-url', 'ftp://models.example.test/v1', 'http://user:secret@models.example.test/v1']) {
      wizard.customForm.baseUrl = url
      expect(wizard.canContinueCustom.value).toBe(false)
    }
    for (const url of ['https://models.example.test/v1', 'http://models.example.test/v1', 'http://127.0.0.1:8000/v1']) {
      wizard.customForm.baseUrl = url
      expect(wizard.canContinueCustom.value).toBe(true)
    }
    show.value = false
    show.value = true
    expect(wizard.customForm.baseUrl).toBe('')
  })

  it('resumes after asynchronous catalog refill without overwriting later connection edits', () => {
    const store = createStore('Alpha')
    store.providers.value = []
    const scope = effectScope()
    cleanups.push(() => scope.stop())
    const wizard = scope.run(() => useProviderSetupWizard({ providerSettings: () => store, show: shallowRef(true), resumeProviderId: shallowRef('service') }))!
    expect(wizard.step.value).toBe(1)
    store.providers.value = [{ ...provider('Alpha'), custom: true, storedCredentialType: null }]
    expect(wizard.step.value).toBe(2)
    expect(wizard.customForm.displayName).toBe('Alpha')
    wizard.customForm.displayName = 'Unsaved name'
    store.providers.value = [{ ...store.providers.value[0]!, modelCount: 2 }]
    expect(wizard.customForm.displayName).toBe('Unsaved name')
  })

  it('targets new store actions and ignores old login and completion responses', async () => {
    const first = createStore('Alpha')
    const second = createStore('Beta')
    first.providers.value = [{ ...provider('Alpha'), storedCredentialType: null }]
    second.providers.value = [{ ...provider('Beta'), storedCredentialType: null }]
    const login = deferred<boolean>()
    first.loginProvider = () => login.promise
    const props = shallowReactive({ providerSettings: first })
    const show = shallowRef(true)
    const scope = effectScope()
    cleanups.push(() => scope.stop())
    const wizard = scope.run(() => useProviderSetupWizard({ providerSettings: () => props.providerSettings, show, resumeProviderId: shallowRef('service') }))!
    const oldLogin = wizard.login('api_key')
    props.providerSettings = second
    login.resolve(true)
    await oldLogin
    expect(wizard.step.value).toBe(2)
    await wizard.toggleModel('model', false)
    expect(first.registeredModels.value[0]?.enabled).toBe(true)
    expect(second.registeredModels.value[0]?.enabled).toBe(false)
    await wizard.toggleModel('model', true)
    second.providers.value = [provider('Beta')]
    const enable = deferred<boolean>()
    second.setProviderEnabled = () => enable.promise
    const oldFinish = wizard.finish()
    show.value = false
    show.value = true
    enable.resolve(true)
    await oldFinish
    expect(show.value).toBe(true)
  })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((accept) => {
    resolve = accept
  })
  return { promise, resolve }
}

function manualModel(): LocalCustomProviderModel {
  return { id: 'manual', name: 'Manual', contextWindow: 4096, maxTokens: 1024, reasoning: false, input: ['text'] }
}

function provider(displayName: string): LocalProvider {
  return {
    activeRunCount: 0,
    authentication: 'api_key',
    requestHeaders: [],
    added: true,
    api: null,
    authTypes: ['api_key'],
    baseUrl: null,
    builtinProviderId: 'service',
    canSyncModels: true,
    custom: false,
    description: null,
    displayName,
    enabled: true,
    enabledModelCount: 1,
    id: 'service',
    modelCount: 1,
    setupComplete: true,
    status: 'available',
    storedCredentialType: 'api_key',
    syncUnavailableReason: null,
  }
}

function model(displayName: string): LocalRuntimeModelOption {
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
    displayName,
    enabled: true,
    hasParameterOverride: false,
    lastSeenAt: null,
    maxTokens: 1024,
    modelId: 'model',
    overrideContextWindow: null,
    overrideMaxTokens: null,
    providerId: 'service',
    reasoningOptions: [],
    serviceTiers: [],
    source: 'builtin',
    sourceContextWindow: 4096,
    sourceMaxTokens: 1024,
    sourceParametersUpdated: false,
  }
}

function createStore(name: string, locale: BuddyLocale = 'zh-CN') {
  const providers = shallowRef<ReadonlyArray<LocalProvider>>([provider(name)])
  const registeredModels = shallowRef<ReadonlyArray<LocalRuntimeModelOption>>([model(name)])
  const succeed = async () => true
  return {
    builtinPresets: shallowRef<ReadonlyArray<LocalBuiltinProviderPreset>>([provider(name)]),
    authChallenge: shallowRef(null),
    defaultEffort: shallowRef(null),
    defaultModelId: shallowRef(null),
    isAuthenticating: shallowRef(false),
    isLoadingModelCatalog: shallowRef(false),
    isRefreshingModelSnapshot: shallowRef(false),
    language: shallowRef(locale),
    modelProviderError: shallowRef(null),
    chatModelCatalog: { models: registeredModels, providers },
    modelSnapshot: shallowRef(null),
    mutatingProviderId: shallowRef(null),
    providers,
    registeredModels,
    syncingProviderId: shallowRef(null),
    acknowledgeModelSourceUpdate: succeed,
    addProvider: async (builtinProviderId: string) => {
      const instance = { ...provider(name), builtinProviderId, id: `instance-${providers.value.length}`, storedCredentialType: null }
      providers.value = [...providers.value, instance]
      return instance
    },
    renameProvider: async (id: string, displayName: string) => {
      providers.value = providers.value.map(item => item.id === id ? { ...item, displayName } : item)
      return true
    },
    cancelAuth: async () => {},
    clearModelProviderError: () => {},
    clearProviderCredential: succeed,
    createCustomProvider: async () => null,
    dispose: () => {},
    loadModelCatalog: succeed,
    loginProvider: succeed,
    logoutProvider: succeed,
    openModelSnapshotDirectory: succeed,
    rememberModelSelection: succeed,
    removeModel: async (providerId, modelId) => {
      registeredModels.value = registeredModels.value.filter(item => !(item.providerId === providerId && item.modelId === modelId))
      return true
    },
    removeProvider: succeed,
    refreshModelSnapshot: succeed,
    respondToAuth: succeed,
    restoreModelSourceParameters: succeed,
    setModelCatalogSource: succeed,
    setModelType: vi.fn(async () => true),
    setModelCapabilities: succeed,
    setDefaultEffort: succeed,
    setDefaultModel: succeed,
    setProviderEnabled: succeed,
    syncProviderModels: succeed,
    upsertManualModel: succeed,
    setModelParameters: async (providerId, modelId, parameters) => {
      registeredModels.value = registeredModels.value.map(item => item.providerId === providerId && item.modelId === modelId ? { ...item, ...parameters } : item)
      return true
    },
    setProviderModelEnabled: async (providerId, modelId, enabled) => {
      registeredModels.value = registeredModels.value.map(item => item.providerId === providerId && item.modelId === modelId ? { ...item, enabled } : item)
      return true
    },
    setProviderModelsEnabled: async (providerId, modelIds, enabled) => {
      const selected = new Set(modelIds)
      registeredModels.value = registeredModels.value.map(item => item.providerId === providerId && selected.has(item.modelId) ? { ...item, enabled } : item)
      return true
    },
    upsertCustomProvider: async (input): Promise<boolean> => {
      providers.value = providers.value.map(item => item.id === input.id ? { ...item, displayName: input.displayName, authentication: input.authentication ?? 'api_key' } : item)
      return true
    },
  } satisfies ModelProvidersStore
}
