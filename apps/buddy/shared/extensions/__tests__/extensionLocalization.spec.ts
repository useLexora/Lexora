import { describe, expect, it } from 'vitest'
import { extensionDisplay, extensionNavigationTitle } from '../extensionDisplay'
import { extensionManifestSchema, extensionMetadataSchema } from '../extensionManifest'

const manifest = {
  schemaVersion: 1,
  id: 'tests.local',
  name: 'Local',
  version: '1.0.0',
  apiVersion: 3,
  engines: { lexora: '*' },
  contributes: { settings: {
    modules: [{ id: 'tests.local.models', title: 'Models' }],
    groups: [{ id: 'tests.local.general', title: 'General', module: 'tests.local.models' }],
    items: [{ id: 'tests.local.mode', group: 'tests.local.general', key: 'mode', title: 'Mode', type: 'select', default: 'auto', options: [{ value: 'auto', label: 'Automatic' }] }],
  } },
}

function translated(settings: Record<string, unknown>) {
  return { ...manifest, localizations: { 'zh-CN': { name: '本地', tags: ['模型'], settings } } }
}

describe('plugin manifest localizations', () => {
  it('keeps listing metadata separate from owned settings and leaves original values intact', () => {
    const raw = translated({
      'tests.local.models': { title: '模型' },
      'tests.local.general': { title: '通用' },
      'tests.local.mode': { title: '模式', description: '选择模式', optionLabels: { auto: '自动' } },
    })
    const parsed = extensionManifestSchema.parse(raw)
    expect(parsed.localizations).toEqual(raw.localizations)
    expect(parsed.contributes).toEqual(extensionManifestSchema.parse(manifest).contributes)
    expect(extensionMetadataSchema.parse(parsed).localizations).toEqual({ 'zh-CN': { name: '本地', tags: ['模型'] } })
    expect(extensionManifestSchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed)
  })

  it('uses the translated name for matching navigation labels and preserves custom labels', () => {
    const plugin = extensionManifestSchema.parse(translated({}))
    const navigation = { title: plugin.name, view: 'tests.local.page', showHeader: true }
    const page = { ...plugin, contributes: { ...plugin.contributes, navigation } }
    expect(extensionDisplay(page, 'zh-CN').name).toBe('本地')
    expect(extensionNavigationTitle(page, 'zh-CN')).toBe('本地')
    expect(extensionNavigationTitle(page, 'en-US')).toBe('Local')
    navigation.title = 'Dashboard'
    expect(extensionNavigationTitle(page, 'zh-CN')).toBe('Dashboard')
    expect(extensionDisplay(extensionManifestSchema.parse(manifest), 'zh-CN').name).toBe('Local')
  })

  it('matches localized theme labels by declared ID without changing the theme', () => {
    const theme = { id: 'tests.local.light', label: 'Light', appearance: 'light', path: 'light.json' }
    const plugin = { ...manifest, contributes: { themes: [theme] } }
    const localized = (id: string) => ({ ...plugin, localizations: { 'zh-CN': { themeLabels: { [id]: '浅色' } } } })
    const parsed = extensionManifestSchema.parse(localized(theme.id))
    expect(parsed.contributes.themes).toEqual([theme])
    expect(parsed.localizations?.['zh-CN']?.themeLabels?.[theme.id]).toBe('浅色')
    expect(extensionManifestSchema.safeParse(localized('tests.local.unknown')).success).toBe(false)
  })

  it('rejects unknown settings, non-display fields and unmatched select values', () => {
    for (const settings of [
      { 'settings.general': { title: 'Override' } },
      { 'tests.local.missing': { title: 'Missing' } },
      { 'tests.local.models': { title: 'a'.repeat(41) } },
      { 'tests.local.general': { description: 'Not an item' } },
      { 'tests.local.mode': { default: 'auto' } },
      { 'tests.local.mode': { optionLabels: { other: 'Other' } } },
    ]) expect(extensionManifestSchema.safeParse(translated(settings)).success).toBe(false)
  })

  it('keeps invalid or future packages listable without accepting them for installation', () => {
    for (const localizations of [{ fr: { name: 'Local' } }, { 'en-US': { name: ' ' } }, { 'zh-CN': { tags: ['a'.repeat(41)] } }, { 'en-US': { author: 'Author' } }]) {
      const raw = { ...manifest, localizations }
      expect(extensionManifestSchema.safeParse(raw).success).toBe(false)
      expect(extensionMetadataSchema.parse(raw).name).toBe('Local')
    }
  })
})
