import { describe, expect, it } from 'vitest'
import { parseMentionTypeFilter } from '../mentionTypeFilter'

describe('file and folder search shortcuts', () => {
  it('keeps the path and search term intact', () => {
    expect(parseMentionTypeFilter('fo:src/Doc')).toEqual({ entryKind: 'directory', filterQuery: 'src/Doc' })
    expect(parseMentionTypeFilter('FI:')).toEqual({ entryKind: 'file', filterQuery: '' })
    expect(parseMentionTypeFilter('fi:D:\\docs')).toEqual({ entryKind: 'file', filterQuery: 'D:\\docs' })
  })

  it.each(['', 'folder', 'file:log', 'folder:log', 'src/fi:x', 'C:/file'])('leaves literal query "%s" untouched', (query) => {
    expect(parseMentionTypeFilter(query)).toEqual({ filterQuery: query })
  })
})
