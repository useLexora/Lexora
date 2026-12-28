import type { MarkdownOutlineHeading } from '@/shared/ui/markdown/markdownOutline'

export const PREVIEW_READING_ANCHOR = 8
export const PREVIEW_HEADING_ACTIVE_TOLERANCE = 24
const SCROLL_ROUNDING_TOLERANCE = 0.5

export interface HeadingSnapshot {
  readonly text: string
  readonly top: number
}

export type OutlineLine = Pick<MarkdownOutlineHeading, 'line'> & { readonly text?: string }

export interface PreviewLineTargetInput {
  readonly line: number
  readonly outline: readonly OutlineLine[]
  readonly headingTops: readonly number[]
  readonly maxTop: number
  readonly textLineCount: number
  readonly anchor?: number
}

export interface PreviewSourceLineInput {
  readonly scrollTop: number
  readonly maxTop: number
  readonly textLineCount: number
  readonly outline: readonly OutlineLine[]
  readonly headingTops: readonly number[]
  readonly anchor?: number
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function normalizeHeadingText(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * Aligns rendered heading offsets with the lexer outline. Equal counts pair by order because
 * rendered inline formatting can change textContent; extra DOM headings fall back to text matching.
 */
export function alignOutlineHeadingTops(
  outline: readonly OutlineLine[],
  headings: readonly HeadingSnapshot[],
): number[] | null {
  if (!outline.length)
    return []
  if (headings.length < outline.length)
    return null
  if (headings.length === outline.length)
    return headings.map(heading => heading.top)
  const tops: number[] = []
  let cursor = 0
  for (const item of outline) {
    let match = -1
    if (item.text) {
      const expected = normalizeHeadingText(item.text)
      for (let index = cursor; index < headings.length; index += 1) {
        if (headings[index]!.text === expected) {
          match = index
          break
        }
      }
    }
    if (match < 0)
      return null
    tops.push(headings[match]!.top)
    cursor = match + 1
  }
  return tops
}

export function resolveActiveHeadingIndex(
  scrollTop: number,
  headingTops: readonly number[],
  tolerance = PREVIEW_HEADING_ACTIVE_TOLERANCE,
): number {
  let start = 0
  let end = headingTops.length
  while (start < end) {
    const middle = Math.floor((start + end) / 2)
    if (headingTops[middle]! <= scrollTop + tolerance)
      start = middle + 1
    else
      end = middle
  }
  return Math.max(0, start - 1)
}

/**
 * Maps a source line to the preview scroll offset that keeps the same reading level.
 * Returns null while the rendered layout cannot answer yet (async Markdown still mounting).
 */
export function resolvePreviewScrollTopForLine(input: PreviewLineTargetInput): number | null {
  const anchor = input.anchor ?? PREVIEW_READING_ANCHOR
  const line = Math.max(1, input.line)
  const { outline, headingTops, maxTop, textLineCount } = input
  if (line <= 1)
    return 0
  if (outline.length) {
    if (headingTops.length < outline.length)
      return null
    const firstLine = outline[0]!.line
    const firstTop = headingTops[0]!
    if (line <= firstLine) {
      const ratio = clamp((line - 1) / Math.max(1, firstLine - 1), 0, 1)
      return Math.max(0, ratio * firstTop - anchor)
    }
    let activeIndex = 0
    while (activeIndex + 1 < outline.length && outline[activeIndex + 1]!.line <= line)
      activeIndex += 1
    const activeLine = outline[activeIndex]!.line
    const activeTop = headingTops[activeIndex]!
    const nextLine = outline[activeIndex + 1]?.line
    const nextTop = headingTops[activeIndex + 1]
    if (nextLine !== undefined && nextTop !== undefined && nextLine > activeLine) {
      const ratio = clamp((line - activeLine) / (nextLine - activeLine), 0, 1)
      return Math.max(0, activeTop + ratio * (nextTop - activeTop) - anchor)
    }
    if (textLineCount > activeLine) {
      const ratio = clamp((line - activeLine) / (textLineCount - activeLine), 0, 1)
      return Math.max(0, activeTop + ratio * (Math.max(activeTop, maxTop) - activeTop) - anchor)
    }
    return Math.max(0, activeTop - anchor)
  }
  if (textLineCount <= 1)
    return null
  if (maxTop <= 0)
    return null
  const ratio = clamp((line - 1) / (textLineCount - 1), 0, 1)
  return Math.min(maxTop, ratio * maxTop)
}

/**
 * Maps the preview scroll offset back to a source line using the same heading/pixel anchors.
 */
export function resolvePreviewSourceLine(input: PreviewSourceLineInput): number | null {
  const anchor = input.anchor ?? PREVIEW_READING_ANCHOR
  const { scrollTop, maxTop, textLineCount, outline, headingTops } = input
  if (scrollTop <= 1)
    return 1
  if (outline.length) {
    if (headingTops.length < outline.length)
      return null
    const readingTop = scrollTop + anchor
    const index = resolveActiveHeadingIndex(readingTop, headingTops, SCROLL_ROUNDING_TOLERANCE)
    const activeLine = outline[index]!.line
    const activeTop = headingTops[index]!
    if (Math.abs(readingTop - activeTop) <= SCROLL_ROUNDING_TOLERANCE)
      return activeLine
    if (index === 0 && activeLine > 1 && readingTop < activeTop) {
      const ratio = clamp(readingTop / Math.max(1, activeTop), 0, 1)
      return Math.max(1, Math.min(activeLine, 1 + Math.floor(ratio * (activeLine - 1) + 1e-6)))
    }
    const nextLine = outline[index + 1]?.line
    const nextTop = headingTops[index + 1]
    if (nextLine !== undefined && nextTop !== undefined && nextTop > activeTop) {
      const ratio = clamp((readingTop - activeTop) / (nextTop - activeTop), 0, 1)
      return activeLine + Math.floor(ratio * (nextLine - activeLine) + 1e-6)
    }
    if (textLineCount > activeLine) {
      const bottomTop = Math.max(activeTop, maxTop)
      if (bottomTop > activeTop) {
        const ratio = clamp((readingTop - activeTop) / (bottomTop - activeTop), 0, 1)
        return activeLine + Math.floor(ratio * (textLineCount - activeLine) + 1e-6)
      }
    }
    return activeLine
  }
  if (maxTop <= 0)
    return 1
  const ratio = clamp(scrollTop / maxTop, 0, 1)
  return Math.max(1, Math.round(ratio * Math.max(0, textLineCount - 1)) + 1)
}
