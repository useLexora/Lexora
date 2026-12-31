import { describe, expect, it } from 'vitest'
import { composerMentionShortcutNotices, composerMentionShortcuts } from '../composerMentionShortcut'

describe('composer mention shortcuts', () => {
  it('keeps the default hints and formats custom bindings for the current platform', () => {
    expect(composerMentionShortcuts().labels).toEqual({
      multiSelect: 'Ctrl + Enter',
      back: 'Alt ←',
      switchTab: 'Alt ↑↓',
      switchKeys: 'Alt+ArrowUp Alt+ArrowDown',
    })
    const bindings = {
      'composer.mentionPreviousTab': ['Mod+Alt+P'],
      'composer.mentionNextTab': ['Mod+Alt+N'],
      'composer.mentionBack': ['Mod+Alt+B'],
    }
    expect(composerMentionShortcuts(bindings, 'win32').labels).toMatchObject({
      switchTab: 'Ctrl Alt P / Ctrl Alt N',
      switchKeys: 'Control+Alt+P Control+Alt+N',
    })
    expect(composerMentionShortcuts(bindings, 'darwin').labels.back).toBe('Alt ⌘ B')
  })

  it('omits cleared keys from visible and accessible hints without restoring defaults', () => {
    const bindings = {
      'composer.mentionMultiSelect': [''],
      'composer.mentionPreviousTab': [''],
      'composer.mentionNextTab': ['F8'],
      'composer.mentionBack': [''],
    }
    expect(composerMentionShortcuts(bindings).labels).toEqual({ multiSelect: '', back: '', switchTab: 'F8', switchKeys: 'F8' })
    bindings['composer.mentionNextTab'] = ['']
    expect(composerMentionShortcuts(bindings).labels).toEqual({ multiSelect: '', back: '', switchTab: '', switchKeys: undefined })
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
