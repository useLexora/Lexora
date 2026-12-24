// @vitest-environment jsdom
import type { LexoraDesktopApi } from '@buddy-electron/shared/desktopApi'
import type { WebSearchModelSelection } from '@buddy-shared/network/webProtocol'
import { describe, expect, it } from 'vitest'
import { createApp, h, nextTick, shallowRef } from 'vue'
import { useModelProvidersStore, useProvideModelsContext } from '@/modules/models'
import DesktopWebSearchModel from '../DesktopWebSearchModel.vue'

describe('native search model setting', () => {
  it('keeps a pinned identity through revocation and recovery and allows clearing even with an empty catalog', async () => {
    const target = { providerId: 'search-service', modelId: 'family:search' }
    const provider = { id: target.providerId, displayName: 'Search service', enabled: true, added: true, status: 'available' }
    const model = { ...target, type: 'chat', displayName: 'Search model', enabled: true, available: true }
    let removed = false
    const api = {
      list: async () => removed ? [] : [{ ...provider }],
      listModels: async () => removed ? [] : [{ ...model }],
      listBuiltinPresets: async () => [],
      getDefaultModel: async () => target,
      onAuthChallenge: () => () => {},
      onChanged: () => () => {},
    } as unknown as LexoraDesktopApi['localChat']['providers']
    const store = useModelProvidersStore({ api, language: shallowRef('zh-CN') })
    const selection = shallowRef<WebSearchModelSelection>()
    const root = document.createElement('div')
    root.className = 'buddy-app'
    document.body.append(root)
    const app = createApp({ setup() {
      useProvideModelsContext(store)
      return () => h(DesktopWebSearchModel, {
        language: 'zh-CN',
        disabled: false,
        selection: selection.value,
        onChange: (value: WebSearchModelSelection | undefined) => { selection.value = value },
      })
    } })
    try {
      await store.loadModelCatalog()
      app.mount(root)
      const trigger = root.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!
      expect(trigger.textContent).toContain('跟随当前模型')
      trigger.click()
      await nextTick()
      root.querySelector<HTMLButtonElement>('[role="menuitemradio"]')!.click()
      await nextTick()
      expect(selection.value).toStrictEqual(target)
      expect(trigger.textContent).toContain('Search model')
      provider.status = 'authentication_required'
      await store.loadModelCatalog(true)
      expect(root.querySelector('[role="alert"]')?.textContent).toContain('不可用')
      expect(trigger.textContent).toContain(target.modelId)
      provider.status = 'available'
      model.enabled = false
      await store.loadModelCatalog(true)
      expect(root.querySelector('[role="alert"]')).not.toBeNull()
      model.enabled = true
      await store.loadModelCatalog(true)
      expect(root.querySelector('[role="alert"]')).toBeNull()
      expect(trigger.textContent).toContain('Search model')
      removed = true
      await store.loadModelCatalog(true)
      expect(selection.value).toStrictEqual(target)
      expect(root.querySelector('[role="alert"]')).not.toBeNull()
      root.querySelector<HTMLButtonElement>('button[aria-label="清空选择"]')!.click()
      await nextTick()
      expect(selection.value).toBeUndefined()
      expect(root.querySelector('[role="alert"]')).toBeNull()
      expect(trigger.textContent).toContain('跟随当前模型')
    }
    finally {
      app.unmount()
      store.dispose()
      root.remove()
    }
  })
})
