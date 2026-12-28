import { describe, expect, it } from 'vitest'
import {
  COMPOSER_MENTION_MULTISELECT_SHORTCUT_ID,
  composerMentionShortcutNotices,
  DEFAULT_COMPOSER_MENTION_MULTISELECT_SHORTCUT,
  isComposerMentionShortcutAllowed,
  resolveComposerMentionShortcut,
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
    expect(isComposerMentionShortcutAllowed('Alt+ArrowLeft')).toBe(false)
    expect(isComposerMentionShortcutAllowed('Alt+ArrowUp')).toBe(false)
    expect(isComposerMentionShortcutAllowed('Alt+ArrowDown')).toBe(false)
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
