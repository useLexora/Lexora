import type { ChatPromptContextOption } from '@/modules/prompt-input'
import { describe, expect, it } from 'vitest'
import {
  filterOptionsByMentionEntryKind,
  matchesMentionEntryKind,
  parseMentionTypeFilter,
} from '../mentionTypeFilter'

function option(label: string, entryKind?: 'file' | 'directory', kind: ChatPromptContextOption['kind'] = 'file'): ChatPromptContextOption {
  return {
    description: null,
    entryKind,
    kind,
    label,
    path: `/${label}`,
    value: label,
  }
}

describe('parseMentionTypeFilter', () => {
  it('parses @fo: as directory filter and strips the prefix for fuzzy search', () => {
    expect(parseMentionTypeFilter('fo:src')).toEqual({ entryKind: 'directory', filterQuery: 'src' })
    expect(parseMentionTypeFilter('FO:Apps')).toEqual({ entryKind: 'directory', filterQuery: 'Apps' })
    expect(parseMentionTypeFilter('fo:')).toEqual({ entryKind: 'directory', filterQuery: '' })
  })

  it('parses @fi: as file filter and strips the prefix for fuzzy search', () => {
    expect(parseMentionTypeFilter('fi:readme')).toEqual({ entryKind: 'file', filterQuery: 'readme' })
    expect(parseMentionTypeFilter('Fi:note.md')).toEqual({ entryKind: 'file', filterQuery: 'note.md' })
    expect(parseMentionTypeFilter('fi:')).toEqual({ entryKind: 'file', filterQuery: '' })
  })

  it('leaves queries without fo:/fi: prefixes unchanged', () => {
    expect(parseMentionTypeFilter('')).toEqual({ filterQuery: '' })
    expect(parseMentionTypeFilter('src')).toEqual({ filterQuery: 'src' })
    expect(parseMentionTypeFilter('folder')).toEqual({ filterQuery: 'folder' })
    expect(parseMentionTypeFilter('fo')).toEqual({ filterQuery: 'fo' })
    expect(parseMentionTypeFilter('fi')).toEqual({ filterQuery: 'fi' })
    expect(parseMentionTypeFilter('form:x')).toEqual({ filterQuery: 'form:x' })
  })

  it('ignores prefixes when the feature flag is off', () => {
    expect(parseMentionTypeFilter('fo:src', false)).toEqual({ filterQuery: 'fo:src' })
    expect(parseMentionTypeFilter('fi:readme', false)).toEqual({ filterQuery: 'fi:readme' })
  })
})

describe('filterOptionsByMentionEntryKind', () => {
  const file = option('readme.md', 'file')
  const bareFile = option('notes.txt')
  const directory = option('src', 'directory')
  const actor = option('Lexora', undefined, 'actorReference')

  it('keeps only directories for fo', () => {
    expect(filterOptionsByMentionEntryKind([file, bareFile, directory, actor], 'directory')).toEqual([directory])
  })

  it('keeps only files for fi (including options without entryKind)', () => {
    expect(filterOptionsByMentionEntryKind([file, bareFile, directory, actor], 'file')).toEqual([file, bareFile])
  })

  it('keeps all options when no type filter is set', () => {
    const options = [file, bareFile, directory, actor]
    expect(filterOptionsByMentionEntryKind(options)).toEqual(options)
    expect(matchesMentionEntryKind(directory)).toBe(true)
    expect(matchesMentionEntryKind(actor, undefined)).toBe(true)
  })
})
