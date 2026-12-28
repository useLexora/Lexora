import type { ChatPromptContextOption } from '@/modules/prompt-input'
import { expect, it } from 'vitest'
import { rangeSuggestionKeys, selectedMentionFileOptions, suggestionOptionKey, toggleSuggestionKey } from '../composerMentionMultiSelect'

it('selects only files and folders in display order, including reversed ranges and duplicate names', () => {
  const options: { option: ChatPromptContextOption }[] = [
    { option: { kind: 'file', label: 'src', entryKind: 'directory', value: 'a', path: '/a/src', description: null } },
    { option: { kind: 'actorReference', label: 'src', value: 'actor', path: null, description: null } },
    { option: { kind: 'file', label: 'src', entryKind: 'file', value: 'b', path: '/b/src', description: null } },
  ]
  const range = rangeSuggestionKeys(options, 2, 0)
  expect(range.size).toBe(2)
  expect(selectedMentionFileOptions(options, range).map(option => option.path)).toEqual(['/a/src', '/b/src'])
  const toggled = toggleSuggestionKey(range, suggestionOptionKey(options[0]!.option))
  expect(selectedMentionFileOptions(options, toggled).map(option => option.value)).toEqual(['b'])
})
