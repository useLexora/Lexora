import type { LexoraConfig } from '@buddy-electron/shared/desktopApi'
import type { ApplicationSettings } from '@/modules/settings/contracts'
import type { ContributionRegistry } from '@/workbench/services/ContributionRegistry'
import { COMPOSER_MENTION_BACK_SHORTCUT_ID, COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID, COMPOSER_MENTION_NEXT_TAB_SHORTCUT_ID, COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT_ID } from '@buddy-shared/shortcuts/composerMentionShortcut'
import { describe, expect, it, vi } from 'vitest'
import { effectScope, ref } from 'vue'
import { useDesktopKeybindings } from '../useDesktopKeybindings'

function setup(options: { keybindings?: Record<string, string>, commands?: Array<{ id: string, label: string, keybinding?: string, shortcutScope?: 'application' | 'workbench' | 'main' | 'context' }> } = {}) {
  const registry = {
    commands: new Map((options.commands ?? []).map(command => [command.id, command])),
    subscribe: () => () => {},
  } as unknown as ContributionRegistry
  const config = ref<LexoraConfig | null>({ desktop: { keybindings: options.keybindings ?? {} } } as unknown as LexoraConfig)
  const updateSettings = vi.fn(async () => true)
  const settings: ApplicationSettings = {
    config,
    language: ref('zh-CN'),
    settingsError: ref(null),
    updateSettings,
  }
  const scope = effectScope()
  const bindings = scope.run(() => useDesktopKeybindings(registry, settings, () => 'win32'))!
  return { bindings, config, updateSettings, scope }
}

describe('useDesktopKeybindings composer multi-select shortcut', () => {
  it('lists the composer multi-select toggle with its Ctrl/Cmd+Enter default binding', () => {
    const { bindings, scope } = setup()
    const entry = bindings.entries.value.find(item => item.id === COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID)
    expect(entry).toMatchObject({ binding: 'Mod+Enter', defaultBinding: 'Mod+Enter', scope: 'main', modified: false })
    expect(entry?.note).toBeUndefined()
    expect(bindings.bindings.value[COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID]).toEqual(['Mod+Enter'])
    scope.stop()
  })

  it('saves a valid custom shortcut and rejects reserved or conflicting bindings', async () => {
    const { bindings, config, updateSettings, scope } = setup({ commands: [{ id: 'other', label: 'Other', keybinding: 'Mod+Alt+M', shortcutScope: 'main' }] })
    expect(await bindings.set(COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID, 'Mod+Alt+K')).toBe(true)
    expect(updateSettings).toHaveBeenCalledWith({ desktop: { keybindings: { [COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID]: 'Mod+Alt+K' } } })
    config.value = { desktop: { keybindings: { [COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID]: 'Mod+Alt+K' } } } as unknown as LexoraConfig
    const entry = bindings.entries.value.find(item => item.id === COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID)
    expect(entry).toMatchObject({ binding: 'Mod+Alt+K', modified: true })
    expect(entry?.note).toBeUndefined()
    expect(bindings.bindings.value[COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID]).toEqual(['Mod+Alt+K'])

    updateSettings.mockClear()
    expect(await bindings.set(COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID, '')).toBe(false)
    expect(await bindings.set(COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID, 'Alt+ArrowLeft')).toBe(false)
    expect(await bindings.set(COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID, 'Mod+Alt+M')).toBe(false)
    expect(updateSettings).not.toHaveBeenCalled()
    scope.stop()
  })

  it('restores the default by removing the custom binding', async () => {
    const { bindings, updateSettings, scope } = setup({ keybindings: { [COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID]: 'Mod+Alt+K' } })
    expect(await bindings.set(COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID, null)).toBe(true)
    expect(updateSettings).toHaveBeenCalledWith({ desktop: { keybindings: {} } })
    scope.stop()
  })

  it('lists the composer tab switch shortcuts with Alt arrows defaults and saves custom bindings independently', async () => {
    const { bindings, config, updateSettings, scope } = setup()
    expect(bindings.entries.value.find(item => item.id === COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT_ID)).toMatchObject({ binding: 'Alt+ArrowUp', defaultBinding: 'Alt+ArrowUp', scope: 'main', modified: false })
    expect(bindings.entries.value.find(item => item.id === COMPOSER_MENTION_NEXT_TAB_SHORTCUT_ID)).toMatchObject({ binding: 'Alt+ArrowDown', defaultBinding: 'Alt+ArrowDown', scope: 'main', modified: false })
    expect(bindings.bindings.value[COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT_ID]).toEqual(['Alt+ArrowUp'])
    expect(bindings.bindings.value[COMPOSER_MENTION_NEXT_TAB_SHORTCUT_ID]).toEqual(['Alt+ArrowDown'])

    expect(await bindings.set(COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT_ID, 'Mod+Alt+P')).toBe(true)
    expect(updateSettings).toHaveBeenCalledWith({ desktop: { keybindings: { [COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT_ID]: 'Mod+Alt+P' } } })
    config.value = { desktop: { keybindings: { [COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT_ID]: 'Mod+Alt+P' } } } as unknown as LexoraConfig
    expect(bindings.entries.value.find(item => item.id === COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT_ID)).toMatchObject({ binding: 'Mod+Alt+P', modified: true })

    updateSettings.mockClear()
    expect(await bindings.set(COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT_ID, 'Alt+ArrowDown')).toBe(false)
    expect(await bindings.set(COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT_ID, 'Alt+ArrowLeft')).toBe(false)
    expect(await bindings.set(COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID, 'Alt+ArrowDown')).toBe(false)
    expect(updateSettings).not.toHaveBeenCalled()
    scope.stop()
  })

  it('lists the composer back shortcut as configurable and frees Alt+ArrowLeft after rebinding', async () => {
    const { bindings, config, updateSettings, scope } = setup()
    expect(bindings.entries.value.find(item => item.id === COMPOSER_MENTION_BACK_SHORTCUT_ID)).toMatchObject({ binding: 'Alt+ArrowLeft', defaultBinding: 'Alt+ArrowLeft', scope: 'main', modified: false })
    expect(bindings.bindings.value[COMPOSER_MENTION_BACK_SHORTCUT_ID]).toEqual(['Alt+ArrowLeft'])

    expect(await bindings.set(COMPOSER_MENTION_BACK_SHORTCUT_ID, 'Mod+Alt+B')).toBe(true)
    expect(updateSettings).toHaveBeenCalledWith({ desktop: { keybindings: { [COMPOSER_MENTION_BACK_SHORTCUT_ID]: 'Mod+Alt+B' } } })
    config.value = { desktop: { keybindings: { [COMPOSER_MENTION_BACK_SHORTCUT_ID]: 'Mod+Alt+B' } } } as unknown as LexoraConfig
    expect(bindings.entries.value.find(item => item.id === COMPOSER_MENTION_BACK_SHORTCUT_ID)).toMatchObject({ binding: 'Mod+Alt+B', modified: true })
    expect(await bindings.set(COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID, 'Alt+ArrowLeft')).toBe(true)

    updateSettings.mockClear()
    expect(await bindings.set(COMPOSER_MENTION_BACK_SHORTCUT_ID, 'Mod+Alt+B')).toBe(true)
    expect(await bindings.set(COMPOSER_MENTION_BACK_SHORTCUT_ID, 'Alt+ArrowDown')).toBe(false)
    scope.stop()
  })
})
