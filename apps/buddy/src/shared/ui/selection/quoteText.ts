export const markdownCodeContentSelector = '.markdown-reading [data-markdown-quote-root] .milkdown-code-block .cm-content'

const codeChromeExcludedSelector = '.code-block-header, .line-numbers, .line-number, .cm-gutters, .cm-lineNumbers, .milkdown-code-block .tools'
export const markdownCodeExcludedSelector = `[data-quote-exclude], button, input, textarea, ${codeChromeExcludedSelector}, [aria-hidden="true"], [hidden]`

export const quoteExcludedSelector = `[data-quote-exclude], button, input, textarea, [contenteditable="true"]:not(.markdown-reading [data-markdown-quote-root]), ${codeChromeExcludedSelector}, [aria-hidden="true"], [hidden]`

function isExcludedQuoteText(parent: HTMLElement): boolean {
  if (getComputedStyle(parent).userSelect === 'none')
    return true
  const codeContent = parent.closest(markdownCodeContentSelector)
  if (codeContent) {
    // CodeMirror's own contenteditable surface belongs to the reading root, while
    // nested editable widgets, controls, and ARIA-hidden decorations do not.
    const nestedEditable = parent.closest('[contenteditable="true"]')
    return !!parent.closest(markdownCodeExcludedSelector) || (!!nestedEditable && nestedEditable !== codeContent)
  }
  return !!parent.closest(quoteExcludedSelector)
}

interface QuoteTextSpan {
  node: Text
  start: number
  offsets: number[]
}

function indexQuoteText(body: HTMLElement) {
  const spans: QuoteTextSpan[] = []
  const text: string[] = []
  const walker = body.ownerDocument.createTreeWalker(body, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => {
      const parent = node.parentElement
      return !parent || isExcludedQuoteText(parent)
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT
    },
  })
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const span: QuoteTextSpan = { node: node as Text, start: text.length, offsets: [] }
    for (let offset = 0; offset < span.node.length; offset++) {
      const character = span.node.data[offset]!
      if (/\s/u.test(character))
        continue
      text.push(character)
      span.offsets.push(offset)
    }
    if (span.offsets.length)
      spans.push(span)
  }
  return { text: text.join(''), spans }
}

export function readQuoteTextOffset(body: HTMLElement, range: Range): number | undefined {
  for (const span of indexQuoteText(body).spans) {
    const index = span.offsets.findIndex(offset => range.isPointInRange(span.node, offset))
    if (index !== -1)
      return span.start + index
  }
}

export function findQuoteTextRanges(body: HTMLElement, quote: { text: string, textOffset?: number }): Range[] {
  const needle = quote.text.replace(/\s/gu, '')
  if (!needle)
    return []
  const { text, spans } = indexQuoteText(body)
  let start = quote.textOffset ?? -1
  if (start < 0 || text.slice(start, start + needle.length) !== needle) {
    start = text.indexOf(needle)
    if (start === -1 || text.includes(needle, start + 1))
      return []
  }
  const end = start + needle.length
  return spans.flatMap((span) => {
    const from = Math.max(0, start - span.start)
    const to = Math.min(span.offsets.length, end - span.start)
    if (from >= to)
      return []
    const range = body.ownerDocument.createRange()
    range.setStart(span.node, span.start > start ? 0 : span.offsets[from]!)
    range.setEnd(span.node, span.start + span.offsets.length < end ? span.node.length : span.offsets[to - 1]! + 1)
    return [range]
  })
}

export function scrollQuoteRange(range: Range, root: HTMLElement) {
  let parent = range.startContainer.parentElement
  while (parent && root.contains(parent)) {
    const style = getComputedStyle(parent)
    const rect = range.getClientRects()[0]
    if (!rect)
      return
    const bounds = parent.getBoundingClientRect()
    if (/auto|scroll/.test(style.overflowY) && parent.scrollHeight > parent.clientHeight)
      parent.scrollTop += rect.top - bounds.top - (parent.clientHeight - rect.height) / 2
    if (/auto|scroll/.test(style.overflowX) && parent.scrollWidth > parent.clientWidth) {
      if (rect.left < bounds.left)
        parent.scrollLeft += rect.left - bounds.left
      else if (rect.right > bounds.right)
        parent.scrollLeft += rect.right - bounds.right
    }
    parent = parent.parentElement
  }
}
