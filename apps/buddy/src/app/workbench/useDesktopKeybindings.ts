import type { BuddyI18nKey } from '@/i18n/buddyI18n'
import type { ApplicationSettings, ShortcutSettings } from '@/modules/settings/contracts'
import type { ContributionRegistry } from '@/workbench/services/ContributionRegistry'
import { COMPOSER_MENTION_BACK_SHORTCUT_ID, COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID, COMPOSER_MENTION_NEXT_TAB_SHORTCUT_ID, COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT_ID, composerMentionShortcutRule, DEFAULT_COMPOSER_MENTION_BACK_SHORTCUT, DEFAULT_COMPOSER_MENTION_MULTISELECT_SHORTCUT, DEFAULT_COMPOSER_MENTION_NEXT_TAB_SHORTCUT, DEFAULT_COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT } from '@buddy-shared/shortcuts/composerMentionShortcut'
import { conflictingShortcuts, isKeybinding } from '@buddy-shared/shortcuts/keybinding'
import { computed, onScopeDispose, shallowRef } from 'vue'
import { translateBuddy } from '@/i18n/buddyMessages'
import { commandKeybinding, commandLabel } from '@/workbench/common/workbench'

const FIXED_SHORTCUTS = [{
  id: COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID,
  labelKey: 'desktop.shortcuts.composerMentionMultiSelect' as BuddyI18nKey,
  scope: 'main' as const,
  defaultBinding: DEFAULT_COMPOSER_MENTION_MULTISELECT_SHORTCUT,
}, {
  id: COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT_ID,
  labelKey: 'desktop.shortcuts.composerMentionPreviousTab' as BuddyI18nKey,
  scope: 'main' as const,
  defaultBinding: DEFAULT_COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT,
}, {
  id: COMPOSER_MENTION_NEXT_TAB_SHORTCUT_ID,
  labelKey: 'desktop.shortcuts.composerMentionNextTab' as BuddyI18nKey,
  scope: 'main' as const,
  defaultBinding: DEFAULT_COMPOSER_MENTION_NEXT_TAB_SHORTCUT,
}, {
  id: COMPOSER_MENTION_BACK_SHORTCUT_ID,
  labelKey: 'desktop.shortcuts.composerMentionBack' as BuddyI18nKey,
  scope: 'main' as const,
  defaultBinding: DEFAULT_COMPOSER_MENTION_BACK_SHORTCUT,
}].map(entry => ({ ...entry, ...composerMentionShortcutRule(entry.id)! }))

export function useDesktopKeybindings(registry: ContributionRegistry, settings: ApplicationSettings, platform: () => string): ShortcutSettings {
  const revision = shallowRef(0)
  onScopeDispose(registry.subscribe(() => revision.value++))
  const configured = () => settings.config.value?.desktop.keybindings ?? {}
  function fixedBinding(id: string, isAllowed: (binding: string) => boolean, fallback: string): string {
    const binding = configured()[id]
    return binding && isAllowed(binding) ? binding : fallback
  }
  const bindings = computed(() => {
    void revision.value
    return {
      ...Object.fromEntries([...registry.commands.values()].map(command => [command.id, Object.hasOwn(configured(), command.id) ? [configured()[command.id]!] : [commandKeybinding(command) ?? '', ...command.alternateKeybindings ?? []]])),
      ...Object.fromEntries(FIXED_SHORTCUTS.map(entry => [entry.id, [fixedBinding(entry.id, entry.isAllowed, entry.defaultBinding)]])),
    }
  })
  const entries = computed(() => {
    void revision.value
    const commands = [...registry.commands.values()].filter(command => !command.hidden).map(command => ({
      id: command.id,
      label: commandLabel(command),
      binding: bindings.value[command.id]?.[0] ?? '',
      alternatives: bindings.value[command.id]?.slice(1) ?? [],
      defaultBinding: commandKeybinding(command) ?? '',
      scope: command.shortcutScope ?? 'workbench',
      modified: Object.hasOwn(configured(), command.id),
    }))
    const fixed = FIXED_SHORTCUTS.map((entry) => {
      const binding = fixedBinding(entry.id, entry.isAllowed, entry.defaultBinding)
      const note = entry.notices(binding, platform())
        .map(code => translateBuddy(settings.language.value, `desktop.shortcuts.composerMentionNotice.${code}` as BuddyI18nKey))
        .join(' ')
      return {
        id: entry.id,
        label: translateBuddy(settings.language.value, entry.labelKey),
        binding,
        alternatives: [],
        defaultBinding: entry.defaultBinding,
        scope: entry.scope,
        modified: Object.hasOwn(configured(), entry.id),
        ...note ? { note } : {},
      }
    })
    return [...commands, ...fixed]
  })
  async function set(id: string, binding: string | null): Promise<boolean> {
    const command = registry.commands.get(id)
    const fixed = FIXED_SHORTCUTS.find(entry => entry.id === id)
    if (!command && !fixed)
      return false
    const isAllowed = fixed ? fixed.isAllowed : isKeybinding
    const defaultBinding = fixed ? fixed.defaultBinding : commandKeybinding(command) ?? ''
    const candidates = binding === null ? [defaultBinding, ...command?.alternateKeybindings ?? []] : [binding]
    if (candidates.some(candidate => !isAllowed(candidate) || conflictingShortcuts(entries.value, id, candidate, platform()).length))
      return false
    const next = { ...configured() }
    if (binding === null || (binding === defaultBinding && !command?.alternateKeybindings?.length))
      delete next[id]
    else
      next[id] = binding
    return settings.updateSettings({ desktop: { keybindings: next } })
  }
  return { entries, bindings, platform: computed(platform), set, reset: () => settings.updateSettings({ desktop: { keybindings: {} } }) }
}
