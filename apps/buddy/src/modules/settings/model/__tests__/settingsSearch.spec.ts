import type { SettingsContribution, SettingsModuleNode } from '../settingsRegistry'
import { extensionSettingItemSchema } from '@buddy-shared/extensions/extensionSettings'
import { describe, expect, it, vi } from 'vitest'
import { builtinSettings } from '../builtinSettings'
import { SettingsRegistry } from '../settingsRegistry'
import { searchSettings } from '../settingsSearch'

const entryMockState = vi.hoisted(() => ({ override: undefined as readonly unknown[] | undefined }))

vi.mock('../settingsSearchEntries', () => {
  const defaults = [
    {
      category: 'proxy',
      target: 'proxy-manual-address',
      title: 'desktop.settings.proxy.server',
      description: 'desktop.settings.proxy.serverHelp',
      aliases: ['socks5', 'http proxy', '代理服务器'],
      options: ['desktop.settings.proxy.system', 'desktop.settings.proxy.direct'],
    },
    {
      category: 'proxy',
      target: 'proxy-manual-address',
      title: 'desktop.settings.proxy.mode',
      fallbackTarget: 'proxy-mode-fallback-target',
      aliases: ['proxy mode alias'],
    },
    {
      category: 'appearance',
      target: 'appearance-theme-picker',
      title: 'desktop.settings.theme',
      options: ['desktop.settings.themeDark', 'desktop.settings.themeLight', 'desktop.settings.themeSystem'],
      aliases: ['color scheme', '配色方案'],
    },
    {
      category: 'models',
      target: 'models-hidden-provider-entry',
      title: 'desktop.settings.category.models',
      aliases: ['hidden-provider-alias'],
    },
  ]
  return {
    get settingsSearchEntries() {
      return entryMockState.override ?? defaults
    },
  }
})

function pluginContribution(): SettingsContribution {
  const relay = extensionSettingItemSchema.parse({
    id: 'acme.settings.relay',
    key: 'relayMode',
    type: 'select',
    title: 'Relay endpoint',
    description: 'Custom relay address',
    group: 'acme.settings.group',
    default: 'private-option-default-1',
    options: [
      { label: 'Automatic relay', value: 'private-option-value-a' },
      { label: 'Manual relay', value: 'private-option-value-b' },
    ],
  })
  const port = extensionSettingItemSchema.parse({
    id: 'acme.settings.custom-port',
    key: 'customPort',
    type: 'string',
    title: '自定义代理端口',
    description: '本地监听端口号',
    group: 'acme.settings.group',
    default: 'sk-private-default-98765',
  })
  const inline = extensionSettingItemSchema.parse({
    id: 'acme.settings.inline-toggle',
    key: 'inlineToggle',
    type: 'boolean',
    title: 'Inline turbo switch',
    group: 'settings.general.general',
    default: false,
  })
  return {
    modules: [
      {
        id: 'acme.settings.module',
        title: language => language === 'zh-CN' ? '示例插件' : 'Acme Plugin',
        description: language => language === 'zh-CN' ? '示例扩展配置' : 'Sample extension preferences',
        section: 'plugins',
        order: 10,
        requiresRuntime: false,
      },
    ],
    groups: [
      { id: 'acme.settings.group', module: 'acme.settings.module', title: language => language === 'zh-CN' ? '连接选项' : 'Connection options', order: 0 },
      { id: 'acme.settings.extra-group', module: 'settings.general', title: 'Extra inline group', order: 99 },
    ],
    items: [
      { id: relay.id, group: relay.group, order: 0, kind: 'plugin', field: { extensionId: 'acme.settings', revision: '1', item: relay } },
      { id: port.id, group: port.group, order: 1, kind: 'plugin', field: { extensionId: 'acme.settings', revision: '1', item: port } },
      { id: inline.id, group: inline.group, order: 20, kind: 'plugin', field: { extensionId: 'acme.settings', revision: '1', item: inline } },
    ],
  }
}

function createModules(): SettingsModuleNode[] {
  const registry = new SettingsRegistry()
  registry.register('settings', builtinSettings)
  registry.register('acme.settings', pluginContribution())
  return [...registry.modules]
}

describe('settings search', () => {
  it('returns nothing for blank or punctuation-only queries', () => {
    const modules = createModules()
    expect(searchSettings(modules, 'zh-CN', '')).toEqual([])
    expect(searchSettings(modules, 'zh-CN', '   \n ')).toEqual([])
    expect(searchSettings(modules, 'zh-CN', ',')).toEqual([])
    expect(searchSettings(modules, 'zh-CN', ' / , ')).toEqual([])
  })

  it('deduplicates identical adjacent module and group names in paths', () => {
    const modules = createModules()
    const languageItem = searchSettings(modules, 'zh-CN', '语言').find(entry => entry.target === 'settings.general.language')
    expect(languageItem?.path).toBe('个人 › 常规')
  })

  it('supports general-field aliases', () => {
    const modules = createModules()
    for (const alias of ['后台运行', '保留后台']) {
      expect(searchSettings(modules, 'zh-CN', alias).some(entry => entry.target === 'settings.general.exitBehavior')).toBe(true)
    }
    expect(searchSettings(modules, 'zh-CN', '侧边栏').some(entry => entry.target === 'settings.general.contextPanelMode')).toBe(true)
    expect(searchSettings(modules, 'zh-CN', '自动隐藏').some(entry => entry.target === 'settings.general.contextPanelAutoCollapse')).toBe(true)
    for (const alias of ['英文', '中文', 'English']) {
      expect(searchSettings(modules, 'zh-CN', alias).some(entry => entry.target === 'settings.general.language')).toBe(true)
    }
  })

  it('indexes modules with their upper section as path and localized title', () => {
    const modules = createModules()
    const general = modules.find(module => module.id === 'settings.general')!
    const zh = searchSettings(modules, 'zh-CN', '常规')
    const moduleHit = zh.find(entry => entry.id === `module:${general.id}`)
    expect(moduleHit).toMatchObject({
      title: '常规',
      path: '个人',
      module: general,
    })
    expect(moduleHit).not.toHaveProperty('groupId')
    expect(moduleHit).not.toHaveProperty('target')

    const en = searchSettings(modules, 'en-US', '常规')
    const enModuleHit = en.find(entry => entry.module.id === general.id && entry.path === 'Personal')
    expect(enModuleHit?.title).toBe('General')
    expect(enModuleHit?.module).toBe(general)
  })

  it('trusts the provided visibility-filtered modules and finds groups by title', () => {
    const modules = createModules().filter(module => module.id !== 'settings.models')
    expect(searchSettings(modules, 'zh-CN', '模型服务').some(entry => entry.module.id === 'settings.models')).toBe(false)
    expect(searchSettings(modules, 'zh-CN', 'hidden-provider-alias')).toEqual([])
    expect(searchSettings(modules, 'zh-CN', 'models-hidden-provider-entry')).toEqual([])

    const groupHits = searchSettings(modules, 'zh-CN', '资源面板')
    const groupHit = groupHits.find(entry => entry.groupId === 'settings.general.context-panel')
    expect(groupHit).toBeDefined()
    expect(groupHit?.title).toBe('资源面板')
    expect(groupHit?.path).toContain('›')
    expect(groupHit?.path).toContain('常规')
    expect(groupHit).not.toHaveProperty('target')
  })

  it('finds general fields cross-language with descriptions, options, groupId and item.id target', () => {
    const modules = createModules()
    const trayZh = searchSettings(modules, 'zh-CN', 'background service')
    const tray = trayZh.find(entry => entry.target === 'settings.general.exitBehavior')
    expect(tray).toBeDefined()
    expect(tray?.groupId).toBe('settings.general.general')
    expect(tray?.title).toBe('退出行为')
    expect(tray?.module.id).toBe('settings.general')
    expect(tray?.path).toContain('常规')

    const chineseTrigger = searchSettings(modules, 'en-US', '输入法触发').find(entry => entry.target === 'settings.general.chineseInputTriggers')
    expect(chineseTrigger?.title).toBe('Chinese input method triggers')

    const optionMatch = searchSettings(modules, 'zh-CN', 'independent').find(entry => entry.target === 'settings.general.contextPanelMode')
    expect(optionMatch?.title).toBe('浏览模式')

    const descriptionMatch = searchSettings(modules, 'zh-CN', '后台运行').some(entry => entry.target === 'settings.general.exitBehavior')
    expect(descriptionMatch).toBe(true)
  })

  it('locates the profile module by alias', () => {
    const modules = createModules()
    expect(searchSettings(modules, 'zh-CN', '头像')[0]?.module.id).toBe('settings.profile')
    expect(searchSettings(modules, 'en-US', '个人资料')[0]?.title).toBe('Profile')
  })

  it('indexes settingsSearchEntries with translated metadata, aliases and option labels without groupId', () => {
    const modules = createModules()
    const aliasHit = searchSettings(modules, 'zh-CN', 'socks5').find(entry => entry.target === 'proxy-manual-address')
    expect(aliasHit).toMatchObject({
      title: '代理地址',
      module: expect.objectContaining({ id: 'settings.proxy' }),
      target: 'proxy-manual-address',
    })
    expect(aliasHit).not.toHaveProperty('groupId')
    expect(aliasHit?.path).toBe('系统 › 网络代理')

    const optionEn = searchSettings(modules, 'en-US', 'Direct').find(entry => entry.target === 'proxy-manual-address')
    expect(optionEn?.title).toBe('Proxy address')

    const crossLanguageAlias = searchSettings(modules, 'en-US', '配色方案').find(entry => entry.target === 'appearance-theme-picker')
    expect(crossLanguageAlias).toMatchObject({
      title: 'Theme',
      target: 'appearance-theme-picker',
    })

    const optionCrossLanguage = searchSettings(modules, 'zh-CN', 'Dark').find(entry => entry.target === 'appearance-theme-picker')
    expect(optionCrossLanguage).toBeDefined()
  })

  it('indexes plugin items by title, description and option label, using registered item.id as target', () => {
    const modules = createModules()
    const byTitle = searchSettings(modules, 'en-US', 'relay endpoint')
    expect(byTitle[0]?.target).toBe('acme.settings.relay')
    expect(byTitle[0]?.groupId).toBe('acme.settings.group')
    expect(byTitle[0]?.module.id).toBe('acme.settings.module')

    const byOption = searchSettings(modules, 'zh-CN', 'automatic relay').find(entry => entry.target === 'acme.settings.relay')
    expect(byOption).toBeDefined()

    const inline = searchSettings(modules, 'zh-CN', 'inline turbo').find(entry => entry.target === 'acme.settings.inline-toggle')
    expect(inline?.module.id).toBe('settings.general')
    expect(inline?.groupId).toBe('settings.general.general')
  })

  it('matches single-locale plugin metadata across Chinese and English queries', () => {
    const modules = createModules()
    const crossLanguage = searchSettings(modules, 'en-US', 'proxy port')
    expect(crossLanguage.some(entry => entry.target === 'acme.settings.custom-port')).toBe(true)

    const reverse = searchSettings(modules, 'zh-CN', 'relay 地址')
    expect(reverse.some(entry => entry.target === 'acme.settings.relay')).toBe(true)
  })

  it('keeps entries sharing a target under distinct ids and forwards fallbackTarget', () => {
    const modules = createModules()
    const shared = searchSettings(modules, 'zh-CN', 'proxy-manual-address')
      .filter(entry => entry.target === 'proxy-manual-address')
    expect(shared.length).toBe(2)
    expect(new Set(shared.map(entry => entry.id)).size).toBe(2)
    expect(shared.find(entry => entry.title === '连接方式')).toMatchObject({
      target: 'proxy-manual-address',
      fallbackTarget: 'proxy-mode-fallback-target',
    })
    expect(shared.find(entry => entry.title === '代理地址')).not.toHaveProperty('fallbackTarget')
  })

  it('searches API Key metadata with the real registry without dropping shared-target entries', async () => {
    const actual = await vi.importActual<{ settingsSearchEntries: readonly unknown[] }>('../settingsSearchEntries')
    entryMockState.override = actual.settingsSearchEntries
    try {
      const modules = createModules()
      const apiKeys = searchSettings(modules, 'zh-CN', 'API Key')
      for (const target of ['models.authentication', 'web.tavilyApiKey']) {
        expect(apiKeys.some(entry => entry.target === target)).toBe(true)
      }
      expect(new Set(apiKeys.map(entry => entry.id)).size).toBe(apiKeys.length)

      const subtask = searchSettings(modules, 'zh-CN', '子任务通知').find(entry => entry.target === 'notifications.subtaskNotifications')
      expect(subtask?.fallbackTarget).toBe('notifications.enabled')

      const notificationTitles = searchSettings(modules, 'zh-CN', '通知').filter(entry => entry.title.endsWith('通知'))
      expect(notificationTitles.length).toBeGreaterThan(2)
      expect(new Set(notificationTitles.map(entry => entry.id)).size).toBe(notificationTitles.length)
    }
    finally {
      entryMockState.override = undefined
    }
  })

  it('never indexes plugin defaults or raw option values', () => {
    const modules = createModules()
    expect(searchSettings(modules, 'zh-CN', 'sk-private-default-98765')).toEqual([])
    expect(searchSettings(modules, 'zh-CN', 'private-option-default-1')).toEqual([])
    expect(searchSettings(modules, 'zh-CN', 'private-option-value-a')).toEqual([])
    expect(searchSettings(modules, 'en-US', 'private-option-value-b')).toEqual([])
  })

  it('matches multi-word queries across fields and ranks strong title/alias hits first', () => {
    const modules = createModules()
    // Both words must match, and they may come from different weighted fields (title + path).
    const multiWord = searchSettings(modules, 'zh-CN', '退出 常规')
    expect(multiWord[0]?.target).toBe('settings.general.exitBehavior')
    expect(searchSettings(modules, 'zh-CN', '退出 触发符').some(entry => entry.target === 'settings.general.exitBehavior')).toBe(false)

    // Exact module title beats results that merely mention the phrase in options/descriptions.
    const exactTitle = searchSettings(modules, 'zh-CN', '网络代理')
    expect(exactTitle[0]?.module.id).toBe('settings.proxy')
    expect(exactTitle[0]?.title).toBe('网络代理')

    // Curated alias for a settingsSearchEntries item outranks incidental text matches.
    const aliasFirst = searchSettings(modules, 'zh-CN', 'socks5')
    expect(aliasFirst[0]?.target).toBe('proxy-manual-address')
  })

  it('keeps result ids unique and skips opaque content items', () => {
    const modules = createModules()
    for (const query of ['常规', 'general', 'proxy', '代理', 'theme', '个人']) {
      const results = searchSettings(modules, 'zh-CN', query)
      expect(new Set(results.map(entry => entry.id)).size).toBe(results.length)
      expect(results.some(entry => entry.target?.endsWith('.body') || entry.target === 'settings.general.profile')).toBe(false)
    }
  })
})
