import type { ChatPromptContextOption } from '@/modules/prompt-input'
import { describe, expect, it } from 'vitest'
import { COMPOSER_AT_MULTISELECT_ENABLED } from '../composerAtKeyboard'
import {
  isMentionMultiSelectOption,
  rangeSuggestionKeys,
  selectedMentionFileOptions,
  shouldRangeSelectMention,
  shouldToggleMentionMultiSelect,
  suggestionOptionKey,
  toggleSuggestionKey,
} from '../composerMentionMultiSelect'

function file(path: string, entryKind: 'file' | 'directory' = 'file'): ChatPromptContextOption {
  return {
    kind: 'file',
    description: null,
    entryKind,
    label: path,
    value: path,
    path,
  }
}

describe('composerMentionMultiSelect (R-16)', () => {
  it('keeps multi-select enabled by default', () => {
    expect(COMPOSER_AT_MULTISELECT_ENABLED).toBe(true)
  })

  it('toggles with default Ctrl/Cmd+Enter and ranges with Shift+Arrow', () => {
    expect(shouldToggleMentionMultiSelect({ key: 'Enter', code: 'Enter', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })).toBe(true)
    expect(shouldToggleMentionMultiSelect({ key: 'Enter', code: 'Enter', ctrlKey: false, metaKey: true, altKey: false, shiftKey: false })).toBe(true)
    expect(shouldToggleMentionMultiSelect({ key: 'Enter', code: 'Enter', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false })).toBe(false)
    expect(shouldToggleMentionMultiSelect({ key: ' ', code: 'Space', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })).toBe(false)
    expect(shouldToggleMentionMultiSelect({ key: 'Enter', code: 'Enter', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }, { enabled: false })).toBe(false)
    expect(shouldRangeSelectMention({ key: 'ArrowDown', shiftKey: true, altKey: false, ctrlKey: false, metaKey: false })).toBe(true)
    expect(shouldRangeSelectMention({ key: 'ArrowUp', shiftKey: true, altKey: false, ctrlKey: false, metaKey: false })).toBe(true)
    expect(shouldRangeSelectMention({ key: 'ArrowDown', shiftKey: false, altKey: false, ctrlKey: false, metaKey: false })).toBe(false)
  })

  it('matches a configured shortcut and stops matching the replaced Ctrl+Space', () => {
    const toggle = (event: Parameters<typeof shouldToggleMentionMultiSelect>[0], shortcut: string) => shouldToggleMentionMultiSelect(event, { shortcut })
    expect(toggle({ key: 'm', code: 'KeyM', ctrlKey: true, metaKey: false, altKey: true, shiftKey: false }, 'Mod+Alt+M')).toBe(true)
    expect(toggle({ key: 'm', code: 'KeyM', ctrlKey: false, metaKey: true, altKey: true, shiftKey: false }, 'Mod+Alt+M')).toBe(true)
    expect(toggle({ key: 'm', code: 'KeyM', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }, 'Mod+Alt+M')).toBe(false)
    expect(toggle({ key: 'M', code: 'KeyM', ctrlKey: true, metaKey: false, altKey: true, shiftKey: true }, 'Mod+Alt+M')).toBe(false)
    expect(toggle({ key: ' ', code: 'Space', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }, 'Mod+Alt+M')).toBe(false)
    expect(toggle({ key: 'Enter', code: 'Enter', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }, 'Mod+Enter')).toBe(true)
    expect(toggle({ key: 'Enter', code: 'Enter', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }, 'Mod+Enter')).toBe(false)
  })

  it('recognizes Ctrl+Space when the IME reports it as Process with keyCode 229', () => {
    const imeSpace = { key: 'Process', code: 'Space', keyCode: 229, isComposing: true, ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }
    expect(shouldToggleMentionMultiSelect(imeSpace, { shortcut: 'Mod+Space' })).toBe(true)
    expect(shouldToggleMentionMultiSelect({ ...imeSpace, code: '' }, { shortcut: 'Mod+Space' })).toBe(true)
    expect(shouldToggleMentionMultiSelect(imeSpace)).toBe(false)
    expect(shouldToggleMentionMultiSelect({ ...imeSpace, code: 'Enter', key: 'Process' }, { shortcut: 'Mod+Space' })).toBe(false)
    expect(shouldToggleMentionMultiSelect({ key: 'Process', code: 'Enter', keyCode: 229, isComposing: true, ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })).toBe(true)
  })

  it('includes directories in multi-select membership', () => {
    expect(isMentionMultiSelectOption(file('a.ts'))).toBe(true)
    expect(isMentionMultiSelectOption(file('dir', 'directory'))).toBe(true)
    expect(shouldToggleMentionMultiSelect({ key: 'Enter', code: 'Enter', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })).toBe(true)
  })

  it('toggles keys and builds contiguous file ranges including directories', () => {
    const options = [
      { option: file('a.ts') },
      { option: file('src', 'directory') },
      { option: file('b.ts') },
      { option: file('c.ts') },
    ]
    let selected = new Set<string>()
    selected = toggleSuggestionKey(selected, suggestionOptionKey(options[0]!.option))
    expect(selected.has(suggestionOptionKey(options[0]!.option))).toBe(true)
    selected = toggleSuggestionKey(selected, suggestionOptionKey(options[0]!.option))
    expect(selected.size).toBe(0)

    const range = rangeSuggestionKeys(options, 0, 3)
    expect([...range]).toEqual([
      suggestionOptionKey(options[0]!.option),
      suggestionOptionKey(options[1]!.option),
      suggestionOptionKey(options[2]!.option),
      suggestionOptionKey(options[3]!.option),
    ])
    expect(selectedMentionFileOptions(options, range).map(option => option.path)).toEqual(['a.ts', 'src', 'b.ts', 'c.ts'])
  })
})
