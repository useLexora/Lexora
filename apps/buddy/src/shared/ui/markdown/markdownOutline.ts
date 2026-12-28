import { lexer } from 'marked'

export interface MarkdownOutlineHeading {
  readonly column: number
  readonly length: number
  readonly text: string
  readonly level: number
  readonly depth: number
  readonly line: number
  readonly index: number
}

export function extractMarkdownHeadings(text: string): MarkdownOutlineHeading[] {
  const headings: MarkdownOutlineHeading[] = []
  const levels: number[] = []
  let line = 1
  let index = 0
  for (const token of lexer(text)) {
    if (token.type === 'heading') {
      while (levels.length && levels.at(-1)! >= token.depth)
        levels.pop()
      const headingText = token.text.replace(/\s+/g, ' ').trim()
      if (headingText) {
        const firstLine = token.raw.split('\n', 1)[0]!
        const offset = firstLine.indexOf(token.text)
        headings.push({
          column: offset < 0 ? 1 : offset + 1,
          length: offset < 0 ? firstLine.length : token.text.length,
          text: headingText,
          level: token.depth,
          depth: levels.length,
          line,
          index,
        })
        index += 1
        levels.push(token.depth)
      }
    }
    for (const char of token.raw) {
      if (char === '\n')
        line += 1
    }
  }
  return headings
}
