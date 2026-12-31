import { isKeybinding, resolvedKeybinding } from './keybinding'

export const COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID = 'composer.mentionMultiSelect'
export const DEFAULT_COMPOSER_MENTION_MULTISELECT_SHORTCUT = 'Mod+Enter'
export const COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT_ID = 'composer.mentionPreviousTab'
export const DEFAULT_COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT = 'Alt+ArrowUp'
export const COMPOSER_MENTION_NEXT_TAB_SHORTCUT_ID = 'composer.mentionNextTab'
export const DEFAULT_COMPOSER_MENTION_NEXT_TAB_SHORTCUT = 'Alt+ArrowDown'
export const COMPOSER_MENTION_BACK_SHORTCUT_ID = 'composer.mentionBack'
export const DEFAULT_COMPOSER_MENTION_BACK_SHORTCUT = 'Alt+ArrowLeft'

export type ComposerMentionShortcutNotice = 'ime-hotkey' | 'ime-space' | 'window-menu' | 'macos-spotlight'

export function isComposerMentionShortcutAllowed(binding: string): boolean {
  return Boolean(binding) && isKeybinding(binding)
}

export function isComposerMentionTabShortcutAllowed(binding: string): boolean {
  return Boolean(binding) && isKeybinding(binding)
}

export function isComposerMentionBackShortcutAllowed(binding: string): boolean {
  return Boolean(binding) && isKeybinding(binding)
}

export function resolveComposerMentionBackShortcut(keybindings: Readonly<Record<string, string>> | undefined): string {
  const configured = keybindings?.[COMPOSER_MENTION_BACK_SHORTCUT_ID]
  return configured && isComposerMentionBackShortcutAllowed(configured) ? configured : DEFAULT_COMPOSER_MENTION_BACK_SHORTCUT
}

export function resolveComposerMentionTabShortcuts(keybindings: Readonly<Record<string, string>> | undefined): { previous: string, next: string } {
  const previous = keybindings?.[COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT_ID]
  const next = keybindings?.[COMPOSER_MENTION_NEXT_TAB_SHORTCUT_ID]
  const back = resolveComposerMentionBackShortcut(keybindings)
  const resolvedPrevious = previous && isComposerMentionTabShortcutAllowed(previous) ? previous : DEFAULT_COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT
  const resolvedNext = next && isComposerMentionTabShortcutAllowed(next) ? next : DEFAULT_COMPOSER_MENTION_NEXT_TAB_SHORTCUT
  return resolvedPrevious === resolvedNext || resolvedPrevious === back || resolvedNext === back
    ? { previous: DEFAULT_COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT, next: DEFAULT_COMPOSER_MENTION_NEXT_TAB_SHORTCUT }
    : { previous: resolvedPrevious, next: resolvedNext }
}

export function resolveComposerMentionShortcut(keybindings: Readonly<Record<string, string>> | undefined): string {
  const configured = keybindings?.[COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID]
  if (!configured || !isComposerMentionShortcutAllowed(configured))
    return DEFAULT_COMPOSER_MENTION_MULTISELECT_SHORTCUT
  const tabs = resolveComposerMentionTabShortcuts(keybindings)
  return configured === tabs.previous || configured === tabs.next || configured === resolveComposerMentionBackShortcut(keybindings) ? DEFAULT_COMPOSER_MENTION_MULTISELECT_SHORTCUT : configured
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

export interface ComposerMentionShortcutRule {
  isAllowed: (binding: string) => boolean
  notices: (binding: string, platform: string) => ComposerMentionShortcutNotice[]
}

const COMPOSER_MENTION_SHORTCUT_RULES: Readonly<Record<string, ComposerMentionShortcutRule>> = {
  [COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID]: { isAllowed: isComposerMentionShortcutAllowed, notices: composerMentionShortcutNotices },
  [COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT_ID]: { isAllowed: isComposerMentionTabShortcutAllowed, notices: composerMentionShortcutNotices },
  [COMPOSER_MENTION_NEXT_TAB_SHORTCUT_ID]: { isAllowed: isComposerMentionTabShortcutAllowed, notices: composerMentionShortcutNotices },
  [COMPOSER_MENTION_BACK_SHORTCUT_ID]: { isAllowed: isComposerMentionBackShortcutAllowed, notices: composerMentionShortcutNotices },
}

export function composerMentionShortcutRule(id: string): ComposerMentionShortcutRule | undefined {
  return COMPOSER_MENTION_SHORTCUT_RULES[id]
}

const shortcutSymbols: Readonly<Record<string, string>> = { Meta: '⌘', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→' }

function compactKeybinding(binding: string, platform: string): string {
  return resolvedKeybinding(binding, platform).split('+').map(part => shortcutSymbols[part] ?? part).join(' ')
}

export function composerMentionShortcutLabel(binding: string, platform: string): string {
  return compactKeybinding(binding, platform)
}

export function composerMentionTabSwitchLabel(previous: string, next: string, platform: string): string {
  const previousParts = resolvedKeybinding(previous, platform).split('+')
  const nextParts = resolvedKeybinding(next, platform).split('+')
  const previousKey = previousParts.pop()!
  const nextKey = nextParts.pop()!
  if (previousParts.join('+') === nextParts.join('+') && shortcutSymbols[previousKey] && shortcutSymbols[nextKey])
    return [...previousParts.map(part => shortcutSymbols[part] ?? part), `${shortcutSymbols[previousKey]}${shortcutSymbols[nextKey]}`].join(' ')
  return `${compactKeybinding(previous, platform)} / ${compactKeybinding(next, platform)}`
}
