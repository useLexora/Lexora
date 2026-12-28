import { describe, expect, it } from 'vitest'
import {
  alignOutlineHeadingTops,
  normalizeHeadingText,
  PREVIEW_READING_ANCHOR,
  resolveActiveHeadingIndex,
  resolvePreviewScrollTopForLine,
  resolvePreviewSourceLine,
} from '../documentReadingPosition'

const outline = [
  { line: 1, text: 'Title' },
  { line: 21, text: 'Setup' },
  { line: 41, text: 'Usage' },
]
const headingTops = [20, 500, 1_000]
const textLineCount = 81
const maxTop = 3_000

describe('markdown preview reading position mapping', () => {
  it('normalizes heading text for rendered alignment', () => {
    expect(normalizeHeadingText('  Setup\n   guide  ')).toBe('Setup guide')
  })

  it('pairs rendered headings by order when counts match even if inline formatting changed text', () => {
    expect(alignOutlineHeadingTops(outline, [
      { text: 'Title', top: 20 },
      { text: 'Setup with formatting', top: 500 },
      { text: 'Usage', top: 1_000 },
    ])).toEqual([20, 500, 1_000])
  })

  it('waits until every outline heading has rendered', () => {
    expect(alignOutlineHeadingTops(outline, [
      { text: 'Title', top: 20 },
      { text: 'Setup', top: 500 },
    ])).toBeNull()
  })

  it('skips extra DOM headings by matching heading text in order', () => {
    expect(alignOutlineHeadingTops(outline, [
      { text: 'Raw HTML', top: 8 },
      { text: 'Title', top: 20 },
      { text: 'Setup', top: 500 },
      { text: 'Usage', top: 1_000 },
    ])).toEqual([20, 500, 1_000])
  })

  it('resolves the active heading against the configured tolerance', () => {
    expect(resolveActiveHeadingIndex(0, headingTops)).toBe(0)
    expect(resolveActiveHeadingIndex(480, headingTops)).toBe(1)
    expect(resolveActiveHeadingIndex(1_000, headingTops)).toBe(2)
    expect(resolveActiveHeadingIndex(1_000, [])).toBe(0)
  })

  it('maps the first source line to the document top', () => {
    expect(resolvePreviewScrollTopForLine({ line: 1, outline, headingTops, maxTop, textLineCount })).toBe(0)
  })

  it('interpolates between heading anchors using the reading anchor offset', () => {
    const target = resolvePreviewScrollTopForLine({ line: 11, outline, headingTops, maxTop, textLineCount })
    expect(target).toBe(20 + 0.5 * (500 - 20) - PREVIEW_READING_ANCHOR)
  })

  it('extrapolates after the last heading to the document end', () => {
    const target = resolvePreviewScrollTopForLine({ line: 81, outline, headingTops, maxTop, textLineCount })
    expect(target).toBe(maxTop - PREVIEW_READING_ANCHOR)
    const middle = resolvePreviewScrollTopForLine({ line: 61, outline, headingTops, maxTop, textLineCount })
    expect(middle).toBeCloseTo(1_000 + 20 / 40 * (maxTop - 1_000) - PREVIEW_READING_ANCHOR, 5)
  })

  it('returns null while rendered layout is not ready instead of snapping to the top', () => {
    expect(resolvePreviewScrollTopForLine({ line: 30, outline, headingTops: [], maxTop: 0, textLineCount })).toBeNull()
    expect(resolvePreviewScrollTopForLine({ line: 30, outline, headingTops: [20], maxTop: 1_200, textLineCount })).toBeNull()
  })

  it('keeps an empty source waiting for later lines but snaps line one to the top', () => {
    expect(resolvePreviewScrollTopForLine({ line: 1, outline: [], headingTops: [], maxTop: 0, textLineCount: 1 })).toBe(0)
    expect(resolvePreviewScrollTopForLine({ line: 5, outline: [], headingTops: [], maxTop: 0, textLineCount: 1 })).toBeNull()
  })

  it('falls back to proportional height when the document has no headings', () => {
    expect(resolvePreviewScrollTopForLine({ line: 51, outline: [], headingTops: [], maxTop: 1_000, textLineCount: 101 })).toBe(500)
    expect(resolvePreviewScrollTopForLine({ line: 51, outline: [], headingTops: [], maxTop: 0, textLineCount: 101 })).toBeNull()
  })

  it('maps preview scroll back to source lines using the same anchors', () => {
    expect(resolvePreviewSourceLine({ scrollTop: 0, maxTop, textLineCount, outline, headingTops })).toBe(1)
    expect(resolvePreviewSourceLine({ scrollTop: 252, maxTop, textLineCount, outline, headingTops })).toBe(11)
    expect(resolvePreviewSourceLine({ scrollTop: 1_992, maxTop, textLineCount, outline, headingTops })).toBe(61)
    expect(resolvePreviewSourceLine({ scrollTop: maxTop, maxTop, textLineCount, outline, headingTops })).toBe(textLineCount)
    expect(resolvePreviewSourceLine({ scrollTop: 500, maxTop, textLineCount, outline, headingTops: [] })).toBeNull()
  })

  it('keeps the heading after a reflow rounds its fractional scroll position to a CSS pixel', () => {
    const layout = { outline, maxTop, textLineCount, headingTops: [20, 492.15625, 1_000] }
    const scrollTop = Math.round(resolvePreviewScrollTopForLine({ ...layout, line: 21 })!)
    expect(resolvePreviewSourceLine({ ...layout, scrollTop })).toBe(21)
    expect(resolvePreviewSourceLine({ ...layout, scrollTop: scrollTop - 1 })).toBe(20)
  })

  it('round trips line targets through preview scroll', () => {
    for (const line of [2, 11, 21, 31, 41, 55, 70, 81]) {
      const scrollTop = resolvePreviewScrollTopForLine({ line, outline, headingTops, maxTop, textLineCount })!
      const back = resolvePreviewSourceLine({ scrollTop, maxTop, textLineCount, outline, headingTops })
      expect(back).toBe(line)
    }
  })

  it('maps heading-less previews back proportionally', () => {
    expect(resolvePreviewSourceLine({ scrollTop: 500, maxTop: 1_000, textLineCount: 101, outline: [], headingTops: [] })).toBe(51)
    expect(resolvePreviewSourceLine({ scrollTop: 0, maxTop: 0, textLineCount: 3, outline: [], headingTops: [] })).toBe(1)
  })
})
