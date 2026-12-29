import type { ChatPromptContextOption } from '@/modules/prompt-input'
import { expect, it } from 'vitest'
import { selectMentionRange, toggleMention } from '../composerMentionMultiSelect'

it('extends from an existing selection across different kinds and skips navigation-only groups', () => {
  const rows: { option: ChatPromptContextOption }[] = [
    { option: { kind: 'file', label: 'src', entryKind: 'directory', value: 'a', path: '/a/src', description: null } },
    { option: { kind: 'actorReference', actorReference: { type: 'actor_ref', actorId: 'actor', name: 'src' }, label: 'src', value: 'actor', path: null, description: null } },
    { option: { kind: 'sessionGroup', label: 'Group', value: 'group', path: null, description: null } },
    { option: { kind: 'file', label: 'src', entryKind: 'file', value: 'b', path: '/b/src', description: null } },
  ]
  const base = toggleMention(new Map(), { kind: 'file', label: 'src', value: 'other', path: '/elsewhere/src', description: null })
  const range = selectMentionRange(base, rows, 3, 0)
  expect([...range.values()].map(option => option.value)).toEqual(['other', 'a', 'actor', 'b'])
  expect([...toggleMention(range, rows[0]!.option).values()].map(option => option.value)).toEqual(['other', 'actor', 'b'])
  expect(base.size).toBe(1)
})
