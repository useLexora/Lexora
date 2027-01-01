import { formatKeybinding, isKeybinding, resolvedKeybinding } from './keybinding'

export const COMPOSER_MENTION_SHORTCUTS = {
  'composer.mentionMultiSelect': { keybinding: 'Mod+Enter', labelKey: 'desktop.shortcuts.composerMentionMultiSelect' },
  'composer.mentionPreviousTab': { keybinding: 'Alt+ArrowUp', labelKey: 'desktop.shortcuts.composerMentionPreviousTab' },
  'composer.mentionNextTab': { keybinding: 'Alt+ArrowDown', labelKey: 'desktop.shortcuts.composerMentionNextTab' },
  'composer.mentionBack': { keybinding: 'Alt+ArrowLeft', labelKey: 'desktop.shortcuts.composerMentionBack' },
} as const

export type ComposerMentionShortcuts = ReturnType<typeof composerMentionShortcuts>
export type ComposerMentionShortcutLabels = ComposerMentionShortcuts['labels']

export function composerMentionShortcuts(bindings: Readonly<Record<string, readonly string[]>> = {}, platform = 'linux') {
  const binding = (id: keyof typeof COMPOSER_MENTION_SHORTCUTS) => bindings[id]?.[0] ?? COMPOSER_MENTION_SHORTCUTS[id].keybinding
  const multiSelect = binding('composer.mentionMultiSelect')
  const previousTab = binding('composer.mentionPreviousTab')
  const nextTab = binding('composer.mentionNextTab')
  const back = binding('composer.mentionBack')
  const tabs = [previousTab, nextTab].filter(Boolean)
  const compact = (value: string) => formatKeybinding(value, platform).replaceAll(' + ', ' ')
  return {
    platform,
    multiSelect,
    previousTab,
    nextTab,
    back,
    labels: {
      multiSelect: formatKeybinding(multiSelect, platform),
      back: compact(back),
      switchTab: previousTab === 'Alt+ArrowUp' && nextTab === 'Alt+ArrowDown' ? 'Alt ↑↓' : tabs.map(compact).join(' / '),
      switchKeys: tabs.map(value => resolvedKeybinding(value, platform).replace('Ctrl+', 'Control+')).join(' ') || undefined,
    },
  }
}

export type ComposerMentionShortcutNotice = 'ime-hotkey' | 'ime-space' | 'window-menu' | 'macos-spotlight'

export function composerMentionShortcutNotices(binding: string, platform: string): ComposerMentionShortcutNotice[] {
  if (!binding || !isKeybinding(binding))
    return []
  const resolved = resolvedKeybinding(binding, platform)
  const parts = resolved.split('+')
  const key = parts.pop()!
  const modifiers = new Set(parts)
  const notices: ComposerMentionShortcutNotice[] = []
  if (platform === 'win32') {
    if (key === 'Space' && modifiers.has('Alt') && !modifiers.has('Ctrl') && !modifiers.has('Meta'))
      notices.push('window-menu')
    else if (resolved === 'Ctrl+Space')
      notices.push('ime-hotkey')
    else if (key === 'Space' && (modifiers.has('Ctrl') || modifiers.has('Alt') || modifiers.has('Meta')))
      notices.push('ime-space')
  }
  else if (platform === 'darwin' && resolved === 'Meta+Space') {
    notices.push('macos-spotlight')
  }
  return notices
}
