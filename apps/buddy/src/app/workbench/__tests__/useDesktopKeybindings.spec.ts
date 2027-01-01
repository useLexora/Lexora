// @vitest-environment jsdom
import type { LexoraConfig } from '@buddy-electron/shared/desktopApi'
import type { ApplicationSettings } from '@/modules/settings/contracts'
import type { SettingsContext } from '@/modules/settings/settingsContext'
import type { WorkbenchCommand } from '@/workbench/common/workbench'
import type { ContributionRegistry } from '@/workbench/services/ContributionRegistry'
import { composerMentionShortcuts } from '@buddy-shared/shortcuts/composerMentionShortcut'
import { NMessageProvider } from 'naive-ui'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createApp, effectScope, h, nextTick, ref, shallowRef } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { builtinSettings } from '@/modules/settings/model/builtinSettings'
import { SettingsRegistry } from '@/modules/settings/model/settingsRegistry'
import DesktopShortcutsSettingsView from '@/modules/settings/pages/DesktopShortcutsSettingsView.vue'
import { useProvideSettingsContext } from '@/modules/settings/settingsContext'
import { useProvideSettingsModule } from '@/modules/settings/state/settingsModuleContext'
import { useDesktopKeybindings } from '../useDesktopKeybindings'

function setup(keybindings: Record<string, string> = {}, commands: Omit<WorkbenchCommand, 'execute'>[] = []) {
  const registry = {
    commands: new Map(commands.map(command => [command.id, command])),
    subscribe: () => () => {},
  } as unknown as ContributionRegistry
  const config = ref({ desktop: { keybindings } } as LexoraConfig)
  const updateSettings = vi.fn<ApplicationSettings['updateSettings']>(async (patch) => {
    config.value.desktop.keybindings = patch.desktop!.keybindings!
    return true
  })
  const settings: ApplicationSettings = { config, language: ref('zh-CN'), settingsError: ref(null), updateSettings }
  const scope = effectScope()
  onTestFinished(() => scope.stop())
  const shortcuts = scope.run(() => useDesktopKeybindings(registry, settings, () => 'win32'))!
  const composer = () => composerMentionShortcuts(shortcuts.bindings.value, shortcuts.platform.value)
  return { shortcuts, composer, updateSettings, config, settings }
}

describe('desktop composer shortcuts', () => {
  it.each([
    ['composer.mentionMultiSelect', 'Mod+Enter'],
    ['composer.mentionPreviousTab', 'Alt+ArrowUp'],
    ['composer.mentionNextTab', 'Alt+ArrowDown'],
    ['composer.mentionBack', 'Alt+ArrowLeft'],
  ] as const)('allows clearing and restoring %s without changing another binding', async (id, key) => {
    const { shortcuts, config } = setup({ other: 'F7' })
    const entry = () => shortcuts.entries.value.find(item => item.id === id)
    expect(entry()).toMatchObject({ binding: key, defaultBinding: key, scope: 'main', modified: false })
    expect(await shortcuts.set(id, '')).toBe(true)
    expect(config.value.desktop.keybindings).toEqual({ other: 'F7', [id]: '' })
    expect(entry()).toMatchObject({ binding: '', modified: true })
    expect(shortcuts.bindings.value[id]).toEqual([''])
    expect(await shortcuts.set(id, null)).toBe(true)
    expect(config.value.desktop.keybindings).toEqual({ other: 'F7' })
    expect(entry()).toMatchObject({ binding: key, modified: false })
  })

  it('requires the owner to release the key before reassigning or restoring it', async () => {
    const { shortcuts, composer, updateSettings } = setup()
    const multi = 'composer.mentionMultiSelect'
    const back = 'composer.mentionBack'
    expect(shortcuts.conflicts(multi, 'Alt+ArrowLeft')).toMatchObject([{ id: back, label: '「@」列表返回上一级' }])
    expect(await shortcuts.set(multi, 'Alt+ArrowLeft')).toBe(false)
    expect(updateSettings).not.toHaveBeenCalled()

    expect(await shortcuts.set(back, '')).toBe(true)
    expect(await shortcuts.set(multi, 'Alt+ArrowLeft')).toBe(true)
    expect(composer()).toMatchObject({ multiSelect: 'Alt+ArrowLeft', back: '' })
    expect(shortcuts.conflicts(back, null)).toMatchObject([{ id: multi }])
    expect(await shortcuts.set(back, null)).toBe(false)
    expect(composer()).toMatchObject({ multiSelect: 'Alt+ArrowLeft', back: '' })
    expect(await shortcuts.set(multi, 'Mod+Alt+M')).toBe(true)
    expect(await shortcuts.set(back, null)).toBe(true)
    expect(composer()).toMatchObject({ multiSelect: 'Mod+Alt+M', back: 'Alt+ArrowLeft' })
  })

  it('shows the conflicting owner before saving and lets the user clear the recorded shortcut', async () => {
    const { shortcuts, settings, composer } = setup()
    const root = document.createElement('div')
    document.body.append(root)
    const app = createApp({
      setup() {
        useProvideSettingsContext({ applicationSettings: settings, shortcuts } as SettingsContext)
        const registry = new SettingsRegistry()
        registry.register('settings', builtinSettings)
        useProvideSettingsModule(shallowRef(registry.modules.find(item => item.id === 'settings.shortcuts')!))
        return () => h(NMessageProvider, () => h(DesktopShortcutsSettingsView))
      },
    })
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: DesktopShortcutsSettingsView }] })
    app.use(router)
    await router.isReady()
    app.mount(root)
    onTestFinished(() => {
      app.unmount()
      root.remove()
    })
    root.querySelector<HTMLButtonElement>('[data-command-id="composer.mentionBack"] [aria-label="修改"]')!.click()
    await nextTick()
    const recorder = document.querySelector<HTMLInputElement>('[data-testid="shortcut-recorder"] input')!
    recorder.focus()
    recorder.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', code: 'ArrowUp', altKey: true, bubbles: true, cancelable: true }))
    await nextTick()
    const save = [...document.querySelectorAll<HTMLButtonElement>('.n-modal button')].find(button => button.textContent?.trim() === '保存')!
    expect(document.querySelector('.n-modal [role="alert"]')?.textContent).toContain('「@」列表上一个分类')
    expect(save.disabled).toBe(true)
    expect(composer().back).toBe('Alt+ArrowLeft')
    document.querySelector<HTMLElement>('[data-testid="shortcut-recorder"] [data-clear]')!.click()
    await nextTick()
    expect(recorder.value).toBe('')
    expect(save.disabled).toBe(false)
    save.click()
    await nextTick()
    expect(composer()).toMatchObject({ back: '', previousTab: 'Alt+ArrowUp' })
  })

  it('checks platform aliases, scopes and default alternatives before writing', async () => {
    const { shortcuts, updateSettings, composer } = setup({ 'work': '', 'composer.mentionMultiSelect': 'Mod+Alt+K' }, [
      { id: 'work', label: 'Work', keybinding: 'Mod+P', alternateKeybindings: ['F7'] },
      { id: 'context', label: 'Context', keybinding: 'F7', shortcutScope: 'context' },
    ])
    const previous = 'composer.mentionPreviousTab'
    expect(composer().multiSelect).toBe('Mod+Alt+K')
    expect(await shortcuts.set(previous, 'Ctrl+Alt+K')).toBe(false)
    expect(await shortcuts.set(previous, 'Alt+ArrowDown')).toBe(false)
    expect(await shortcuts.set(previous, 'P')).toBe(false)
    expect(updateSettings).not.toHaveBeenCalled()
    expect(await shortcuts.set(previous, 'F7')).toBe(true)
    expect(composer().previousTab).toBe('F7')
    expect(shortcuts.conflicts('work', null).map(item => item.id)).toContain(previous)
    expect(await shortcuts.set('work', null)).toBe(false)
    expect(await shortcuts.set(previous, 'Mod+Space')).toBe(true)
    expect(shortcuts.entries.value.find(item => item.id === previous)?.note).toContain('输入法')
  })
})
