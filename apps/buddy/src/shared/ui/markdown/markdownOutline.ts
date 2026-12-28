import { lexer } from 'marked'

export interface MarkdownOutlineHeading {
  readonly id: string
  readonly text: string
  readonly level: number
  readonly depth: number
  readonly line: number
  readonly index: number
}

/** Prefer this name; kept as alias for call sites that say "outline". */
export function extractMarkdownOutline(text: string): MarkdownOutlineHeading[] {
  return extractMarkdownHeadings(text)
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
        headings.push({
          id: `md-h-${index}`,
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
