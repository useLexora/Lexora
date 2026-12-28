import { isKeybinding, resolvedKeybinding } from './keybinding'

export const COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID = 'composer.mentionMultiSelect'
export const DEFAULT_COMPOSER_MENTION_MULTISELECT_SHORTCUT = 'Mod+Enter'

export type ComposerMentionShortcutNotice = 'ime-hotkey' | 'ime-space' | 'window-menu' | 'macos-spotlight'

export function isComposerMentionShortcutAllowed(binding: string): boolean {
  // Alt+ArrowLeft navigates to the parent directory while the mention list is open.
  return Boolean(binding) && isKeybinding(binding) && binding !== 'Alt+ArrowLeft'
}

export function resolveComposerMentionShortcut(keybindings: Readonly<Record<string, string>> | undefined): string {
  const configured = keybindings?.[COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID]
  return configured && isComposerMentionShortcutAllowed(configured) ? configured : DEFAULT_COMPOSER_MENTION_MULTISELECT_SHORTCUT
}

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
