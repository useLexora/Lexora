// @vitest-environment jsdom
import type { SettingsGroupNode, SettingsItem } from '../../../model/settingsRegistry'
import { extensionSettingItemSchema } from '@buddy-shared/extensions/extensionSettings'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h } from 'vue'
import DesktopSettingsGroups from '../DesktopSettingsGroups.vue'

vi.mock('vue-router', () => ({
  useRoute: () => ({ query: {} }),
}))

vi.mock('../../../settingsContext', async () => {
  const { ref } = await import('vue')
  return { useSettingsContext: () => ({ applicationSettings: { language: ref('zh-CN') } }) }
})

vi.mock('../../app/DesktopGeneralSettingField.vue', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    default: defineComponent({
      setup: () => () => h('div', { class: 'general-field-stub' }, 'general'),
    }),
  }
})

vi.mock('../../plugins/DesktopPluginSetting.vue', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    default: defineComponent({
      setup: () => () => h('div', { class: 'plugin-field-stub' }, 'plugin'),
    }),
  }
})

vi.mock('../../runtime/DesktopShellSettingsTable.vue', () => ({
  default: { render: () => null },
}))

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup())
})

describe('registry search targets', () => {
  it('exposes item.id as data-settings-target on general and plugin items while preserving group anchors and slots', () => {
    const pluginItem = extensionSettingItemSchema.parse({
      id: 'tests.ext.enabled',
      group: 'settings.general.general',
      key: 'enabled',
      type: 'boolean',
      title: 'Enabled',
      default: false,
    })
    const items: SettingsItem[] = [
      { id: 'settings.general.language', group: 'settings.general.general', order: 0, kind: 'general', field: 'language' },
      { id: 'tests.ext.enabled', group: 'settings.general.general', order: 1, kind: 'plugin', field: { extensionId: 'tests.ext', revision: '1', item: pluginItem } },
      { id: 'settings.general.profile', group: 'settings.general.general', order: 2, kind: 'content' },
    ]
    const groups: SettingsGroupNode[] = [{
      id: 'settings.general.general',
      module: 'settings.general',
      title: 'General',
      order: 0,
      owner: 'settings',
      items,
    }]
    const root = document.createElement('div')
    document.body.append(root)
    const App = defineComponent({
      setup() {
        return () => h(DesktopSettingsGroups, { groups }, {
          default: () => h('div', { class: 'content-slot' }, 'custom content'),
        })
      },
    })
    const app = createApp(App)
    app.mount(root)
    cleanups.push(() => {
      app.unmount()
      root.remove()
    })

    const generalTarget = root.querySelector('[data-settings-target="settings.general.language"]')
    expect(generalTarget?.classList.contains('general-field-stub')).toBe(true)
    const pluginTarget = root.querySelector('[data-settings-target="tests.ext.enabled"]')
    expect(pluginTarget?.classList.contains('plugin-field-stub')).toBe(true)
    expect(root.querySelector('[data-settings-group="settings.general.general"]')).not.toBeNull()
    expect(root.querySelector('.content-slot')?.textContent).toBe('custom content')
  })
})
