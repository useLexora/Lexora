import type { ApplicationSettings, ShortcutSettings } from '@/modules/settings/contracts'
import type { WorkbenchCommand } from '@/workbench/common/workbench'
import type { ContributionRegistry } from '@/workbench/services/ContributionRegistry'
import { COMPOSER_MENTION_SHORTCUTS, composerMentionShortcutNotices } from '@buddy-shared/shortcuts/composerMentionShortcut'
import { conflictingShortcuts, isKeybinding } from '@buddy-shared/shortcuts/keybinding'
import { computed, onScopeDispose, shallowRef } from 'vue'
import { translateBuddy } from '@/i18n/buddyMessages'
import { commandKeybinding, commandLabel } from '@/workbench/common/workbench'

type ShortcutCommand = Pick<WorkbenchCommand, 'id' | 'label' | 'keybinding' | 'alternateKeybindings' | 'shortcutScope' | 'hidden'>

export function useDesktopKeybindings(registry: ContributionRegistry, settings: ApplicationSettings, platform: () => string): ShortcutSettings {
  const revision = shallowRef(0)
  onScopeDispose(registry.subscribe(() => revision.value++))
  const configured = () => settings.config.value?.desktop.keybindings ?? {}
  // Mention actions are handled by the active editor, not by the window command dispatcher.
  const mentions = Object.entries(COMPOSER_MENTION_SHORTCUTS).map(([id, { keybinding, labelKey }]) => ({
    id,
    keybinding,
    label: () => translateBuddy(settings.language.value, labelKey),
    shortcutScope: 'main' as const,
  }))
  const commands = computed<ShortcutCommand[]>(() => {
    void revision.value
    return [...registry.commands.values(), ...mentions]
  })
  const bindings = computed(() => {
    const overrides = configured()
    return Object.fromEntries(commands.value.map(command => [
      command.id,
      Object.hasOwn(overrides, command.id) ? [overrides[command.id]!] : [commandKeybinding(command) ?? '', ...command.alternateKeybindings ?? []],
    ]))
  })
  const entries = computed(() => commands.value.filter(command => !command.hidden).map((command) => {
    const [binding = '', ...alternatives] = bindings.value[command.id]!
    const note = Object.hasOwn(COMPOSER_MENTION_SHORTCUTS, command.id)
      ? composerMentionShortcutNotices(binding, platform()).map(code => translateBuddy(settings.language.value, `desktop.shortcuts.composerMentionNotice.${code}`)).join(' ')
      : ''
    return {
      id: command.id,
      label: commandLabel(command),
      binding,
      alternatives,
      defaultBinding: commandKeybinding(command) ?? '',
      scope: command.shortcutScope ?? 'workbench',
      modified: Object.hasOwn(configured(), command.id),
      ...note ? { note } : {},
    }
  }))
  function check(id: string, binding: string | null) {
    const command = commands.value.find(item => item.id === id)
    const defaultBinding = commandKeybinding(command) ?? ''
    const alternatives = command?.alternateKeybindings ?? []
    const candidates = binding === null ? [defaultBinding, ...alternatives] : [binding]
    return {
      valid: !!command && candidates.every(isKeybinding),
      conflicts: [...new Set(candidates.flatMap(candidate => conflictingShortcuts(entries.value, id, candidate, platform())))],
      useDefault: binding === defaultBinding && !alternatives.length,
    }
  }
  async function set(id: string, binding: string | null): Promise<boolean> {
    const result = check(id, binding)
    if (!result.valid || result.conflicts.length)
      return false
    const next = { ...configured() }
    if (binding === null || result.useDefault)
      delete next[id]
    else
      next[id] = binding
    return settings.updateSettings({ desktop: { keybindings: next } })
  }
  return {
    entries,
    bindings,
    platform: computed(platform),
    conflicts: (id, binding) => check(id, binding).conflicts,
    set,
    reset: () => settings.updateSettings({ desktop: { keybindings: {} } }),
  }
}
