import { onScopeDispose } from 'vue'
import { findQuoteTextRanges, scrollQuoteRange } from './quoteText'

const highlightDuration = 2400

export function useQuoteHighlight(highlightName: string) {
  let registry: HighlightRegistry | undefined
  let current: Highlight | null = null
  let timer: ReturnType<typeof setTimeout> | undefined

  function clear() {
    clearTimeout(timer)
    timer = undefined
    if (current && registry?.get(highlightName) === current)
      registry.delete(highlightName)
    registry = undefined
    current = null
  }

  function show(body: HTMLElement, quote: { text: string, textOffset?: number }, root: HTMLElement): boolean {
    clear()
    const ranges = findQuoteTextRanges(body, quote)
    const owner = body.ownerDocument.defaultView
    if (!ranges.length || !owner)
      return false
    registry = owner.CSS.highlights
    current = new owner.Highlight(...ranges)
    registry.set(highlightName, current)
    scrollQuoteRange(ranges[0]!, root)
    timer = setTimeout(clear, highlightDuration)
    return true
  }

  onScopeDispose(clear)
  return { show, clear }
}
