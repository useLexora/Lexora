import { describe, expect, it } from 'vitest'
import { extractMarkdownHeadings } from '../markdownOutline'

describe('extractMarkdownHeadings', () => {
  it('extracts nested headings with line numbers', () => {
    const headings = extractMarkdownHeadings('# Title\n\nintro\n\n## Section\n\n### Nested\n\n## Other\n')
    expect(headings.map(item => ({ text: item.text, level: item.level, depth: item.depth, line: item.line }))).toEqual([
      { text: 'Title', level: 1, depth: 0, line: 1 },
      { text: 'Section', level: 2, depth: 1, line: 5 },
      { text: 'Nested', level: 3, depth: 2, line: 7 },
      { text: 'Other', level: 2, depth: 1, line: 9 },
    ])
  })

  it('returns empty for documents without headings', () => {
    expect(extractMarkdownHeadings('just a paragraph\n\nand more')).toEqual([])
  })
})
