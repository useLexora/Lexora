import { describe, expect, it } from 'vitest'
import {
  COMPOSER_MENTION_BACK_SHORTCUT_ID,
  COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID,
  COMPOSER_MENTION_NEXT_TAB_SHORTCUT_ID,
  COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT_ID,
  composerMentionShortcutLabel,
  composerMentionShortcutNotices,
  composerMentionTabSwitchLabel,
  DEFAULT_COMPOSER_MENTION_BACK_SHORTCUT,
  DEFAULT_COMPOSER_MENTION_MULTISELECT_SHORTCUT,
  DEFAULT_COMPOSER_MENTION_NEXT_TAB_SHORTCUT,
  DEFAULT_COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT,
  isComposerMentionBackShortcutAllowed,
  isComposerMentionShortcutAllowed,
  isComposerMentionTabShortcutAllowed,
  resolveComposerMentionBackShortcut,
  resolveComposerMentionShortcut,
  resolveComposerMentionTabShortcuts,
} from '../composerMentionShortcut'

describe('composer mention shortcut preferences', () => {
  it('defaults to Mod+Enter when no custom binding is stored', () => {
    expect(COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID).toBe('composer.mentionMultiSelect')
    expect(DEFAULT_COMPOSER_MENTION_MULTISELECT_SHORTCUT).toBe('Mod+Enter')
    expect(resolveComposerMentionShortcut(undefined)).toBe('Mod+Enter')
    expect(resolveComposerMentionShortcut({})).toBe('Mod+Enter')
    expect(resolveComposerMentionShortcut({ [COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID]: 'Mod+Alt+K' })).toBe('Mod+Alt+K')
    expect(resolveComposerMentionShortcut({ [COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID]: 'Alt+ArrowLeft' })).toBe('Mod+Enter')
  })

  it('accepts shortcuts that do not collide with composer directory navigation', () => {
    expect(isComposerMentionShortcutAllowed('Mod+Space')).toBe(true)
    expect(isComposerMentionShortcutAllowed('Mod+Enter')).toBe(true)
    expect(isComposerMentionShortcutAllowed('Mod+Alt+M')).toBe(true)
    expect(isComposerMentionShortcutAllowed('F5')).toBe(true)
    expect(isComposerMentionShortcutAllowed('')).toBe(false)
    expect(isComposerMentionShortcutAllowed('M')).toBe(false)
    expect(isComposerMentionShortcutAllowed('Alt+ArrowLeft')).toBe(true)
    expect(isComposerMentionShortcutAllowed('Alt+ArrowUp')).toBe(true)
    expect(isComposerMentionShortcutAllowed('Alt+ArrowDown')).toBe(true)
    expect(isComposerMentionTabShortcutAllowed('Alt+ArrowUp')).toBe(true)
    expect(isComposerMentionTabShortcutAllowed('Alt+ArrowDown')).toBe(true)
    expect(isComposerMentionTabShortcutAllowed('Alt+ArrowLeft')).toBe(true)
    expect(isComposerMentionTabShortcutAllowed('')).toBe(false)
    expect(isComposerMentionBackShortcutAllowed('Alt+ArrowLeft')).toBe(true)
    expect(isComposerMentionBackShortcutAllowed('Mod+Alt+B')).toBe(true)
    expect(isComposerMentionBackShortcutAllowed('')).toBe(false)
  })

  it('resolves separate tab switch shortcuts with directional defaults and rejects duplicate or reserved keys', () => {
    expect(COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT_ID).toBe('composer.mentionPreviousTab')
    expect(COMPOSER_MENTION_NEXT_TAB_SHORTCUT_ID).toBe('composer.mentionNextTab')
    expect(DEFAULT_COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT).toBe('Alt+ArrowUp')
    expect(DEFAULT_COMPOSER_MENTION_NEXT_TAB_SHORTCUT).toBe('Alt+ArrowDown')
    expect(resolveComposerMentionTabShortcuts(undefined)).toEqual({ previous: 'Alt+ArrowUp', next: 'Alt+ArrowDown' })
    expect(resolveComposerMentionTabShortcuts({ [COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT_ID]: 'Mod+Alt+P', [COMPOSER_MENTION_NEXT_TAB_SHORTCUT_ID]: 'Mod+Alt+N' })).toEqual({ previous: 'Mod+Alt+P', next: 'Mod+Alt+N' })
    expect(resolveComposerMentionTabShortcuts({ [COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT_ID]: 'Alt+ArrowDown' })).toEqual({ previous: 'Alt+ArrowUp', next: 'Alt+ArrowDown' })
    expect(resolveComposerMentionTabShortcuts({ [COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT_ID]: 'Alt+ArrowLeft' })).toEqual({ previous: 'Alt+ArrowUp', next: 'Alt+ArrowDown' })
    expect(resolveComposerMentionShortcut({ [COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID]: 'Alt+ArrowUp' })).toBe('Mod+Enter')
  })

  it('resolves the configurable back shortcut and keeps composer bindings from colliding', () => {
    expect(COMPOSER_MENTION_BACK_SHORTCUT_ID).toBe('composer.mentionBack')
    expect(DEFAULT_COMPOSER_MENTION_BACK_SHORTCUT).toBe('Alt+ArrowLeft')
    expect(resolveComposerMentionBackShortcut(undefined)).toBe('Alt+ArrowLeft')
    expect(resolveComposerMentionBackShortcut({ [COMPOSER_MENTION_BACK_SHORTCUT_ID]: 'Mod+Alt+B' })).toBe('Mod+Alt+B')
    expect(resolveComposerMentionBackShortcut({ [COMPOSER_MENTION_BACK_SHORTCUT_ID]: 'NotAKey' })).toBe('Alt+ArrowLeft')
    expect(resolveComposerMentionShortcut({ [COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID]: 'Alt+ArrowLeft' })).toBe('Mod+Enter')
    expect(resolveComposerMentionTabShortcuts({ [COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT_ID]: 'Alt+ArrowLeft' })).toEqual({ previous: 'Alt+ArrowUp', next: 'Alt+ArrowDown' })
  })

  it('formats tab switch labels for shared and distinct modifiers', () => {
    expect(composerMentionTabSwitchLabel('Alt+ArrowUp', 'Alt+ArrowDown', 'win32')).toBe('Alt ↑↓')
    expect(composerMentionTabSwitchLabel('Mod+Alt+P', 'Mod+Alt+N', 'win32')).toBe('Ctrl Alt P / Ctrl Alt N')
    expect(composerMentionShortcutLabel('Alt+ArrowLeft', 'win32')).toBe('Alt ←')
    expect(composerMentionShortcutLabel('Mod+Alt+B', 'darwin')).toBe('Alt ⌘ B')
  })

  it('reports input method and system conflicts without blocking them', () => {
    expect(composerMentionShortcutNotices('Mod+Space', 'win32')).toEqual(['ime-hotkey'])
    expect(composerMentionShortcutNotices('Mod+Alt+M', 'win32')).toEqual([])
    expect(composerMentionShortcutNotices('Alt+Space', 'win32')).toEqual(['window-menu'])
    expect(composerMentionShortcutNotices('Mod+Shift+Space', 'win32')).toEqual(['ime-space'])
    expect(composerMentionShortcutNotices('Mod+Space', 'darwin')).toEqual(['macos-spotlight'])
    expect(composerMentionShortcutNotices('Mod+Space', 'linux')).toEqual([])
    expect(composerMentionShortcutNotices('', 'win32')).toEqual([])
  })
})
