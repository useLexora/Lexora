import type { ChatPromptContextOption } from '@/modules/prompt-input'
import { DEFAULT_COMPOSER_MENTION_MULTISELECT_SHORTCUT } from '@buddy-shared/shortcuts/composerMentionShortcut'
import { isKeybinding } from '@buddy-shared/shortcuts/keybinding'
import { COMPOSER_AT_MULTISELECT_ENABLED } from './composerAtKeyboard'

export function suggestionOptionKey(option: Pick<ChatPromptContextOption, 'kind' | 'value' | 'path' | 'commandId' | 'skill'>): string {
  return option.commandId
    ?? option.skill?.id
    ?? `${option.kind}:${option.value}:${option.path ?? ''}`
}

export function isMentionFileOption(option: ChatPromptContextOption | undefined): option is ChatPromptContextOption & { kind: 'file' } {
  return option?.kind === 'file'
}

/** Multi-select covers both files and directories; bare Space still selects/enters a directory (R-13). */
export function isMentionMultiSelectOption(option: ChatPromptContextOption | undefined): option is ChatPromptContextOption & { kind: 'file' } {
  return isMentionFileOption(option)
}

export interface MentionShortcutEvent extends Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'> {
  code?: string
  keyCode?: number
  isComposing?: boolean
}

const KEY_TO_CODE: Readonly<Record<string, string>> = {
  '\\': 'Backslash',
  '[': 'BracketLeft',
  ']': 'BracketRight',
  ',': 'Comma',
  '.': 'Period',
  '/': 'Slash',
  ';': 'Semicolon',
  '\'': 'Quote',
  '`': 'Backquote',
  '-': 'Minus',
  '=': 'Equal',
}

function matchesKeyToken(event: MentionShortcutEvent, token: string): boolean {
  const code = event.code || ''
  const key = event.key ?? ''
  if (token === 'Space') {
    return code ? code === 'Space' : key === ' ' || key === 'Space' || key === 'Spacebar'
  }
  if (/^[A-Z0-9]$/.test(token)) {
    const expected = /^\d$/.test(token) ? `Digit${token}` : `Key${token}`
    return code ? code === expected : key.toUpperCase() === token
  }
  const punctuation = KEY_TO_CODE[token]
  if (punctuation)
    return code ? code === punctuation : key === token
  return code ? code === token : key === token
}

// An IME can forward Ctrl+Space as an unnamed Process/229 keydown instead of the Space key.
function matchesImeSpace(event: MentionShortcutEvent): boolean {
  if (event.code && event.code !== 'Space')
    return false
  return event.key === 'Process' || event.key === 'Unidentified' || event.keyCode === 229 || event.isComposing === true
}

/** Ctrl/Cmd+Space toggles jump multi-select (avoids bare Space used by R-13 directory select). */
export function shouldToggleMentionMultiSelect(
  event: MentionShortcutEvent,
  options: { shortcut?: string, enabled?: boolean } = {},
): boolean {
  if (!(options.enabled ?? COMPOSER_AT_MULTISELECT_ENABLED))
    return false
  const binding = options.shortcut || DEFAULT_COMPOSER_MENTION_MULTISELECT_SHORTCUT
  if (!isKeybinding(binding))
    return false
  const parts = binding.split('+')
  const token = parts.pop()!
  const modifiers = new Set(parts)
  const needsCtrl = modifiers.has('Ctrl')
  const needsMeta = modifiers.has('Meta')
  const needsMod = modifiers.has('Mod')
  const ctrl = event.ctrlKey === true
  const meta = event.metaKey === true
  if (needsCtrl && !ctrl)
    return false
  if (needsMeta && !meta)
    return false
  if (needsMod && !(ctrl || meta))
    return false
  if ((event.altKey === true) !== modifiers.has('Alt') || (event.shiftKey === true) !== modifiers.has('Shift'))
    return false
  if (ctrl && !(needsCtrl || needsMod))
    return false
  if (meta && !(needsMeta || needsMod))
    return false
  return matchesKeyToken(event, token) || (token === 'Space' && matchesImeSpace(event))
}

export function shouldRangeSelectMention(
  event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'altKey' | 'ctrlKey' | 'metaKey'>,
  enabled = COMPOSER_AT_MULTISELECT_ENABLED,
): boolean {
  return enabled
    && (event.key === 'ArrowDown' || event.key === 'ArrowUp')
    && event.shiftKey
    && !event.altKey
    && !event.ctrlKey
    && !event.metaKey
}

export function toggleSuggestionKey(selected: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(selected)
  if (next.has(key))
    next.delete(key)
  else
    next.add(key)
  return next
}

export function rangeSuggestionKeys(
  options: ReadonlyArray<{ option: ChatPromptContextOption }>,
  fromIndex: number,
  toIndex: number,
): Set<string> {
  const start = Math.min(fromIndex, toIndex)
  const end = Math.max(fromIndex, toIndex)
  const keys = new Set<string>()
  for (let index = start; index <= end; index += 1) {
    const option = options[index]?.option
    if (option && isMentionMultiSelectOption(option))
      keys.add(suggestionOptionKey(option))
  }
  return keys
}

export function selectedMentionFileOptions(
  options: ReadonlyArray<{ option: ChatPromptContextOption }>,
  selected: ReadonlySet<string>,
): ChatPromptContextOption[] {
  return options
    .map(({ option }) => option)
    .filter(option => isMentionMultiSelectOption(option) && selected.has(suggestionOptionKey(option)))
}
