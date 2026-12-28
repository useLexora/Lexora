import type { BuddyTextQuote } from '@buddy-shared/conversation/buddyUserContent'
import { markdownCodeContentSelector, markdownCodeExcludedSelector, quoteExcludedSelector, readQuoteTextOffset } from './quoteText'

// Reads the exact CodeMirror document slice for a DOM selection inside a Markdown code block.
// Kept as a callback so CodeMirror is never statically imported into the main bundle.
export type MarkdownCodeTextReader = (content: HTMLElement, range: Range) => string | null

function parentElement(node: Node): Element | null {
  return node.nodeType === 1 ? node as Element : node.parentElement
}

export function readResourceTextSelection(
  root: HTMLElement,
  selection: Selection | null,
  source: BuddyTextQuote['source'],
  readCode?: MarkdownCodeTextReader,
): BuddyTextQuote | null {
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1)
    return null
  const range = selection.getRangeAt(0)
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer))
    return null
  const excluded = (node: Node) => parentElement(node)?.closest(quoteExcludedSelector)
  // Markdown tables render textless column resize buttons between header cells.
  const crossesExcluded = (node: Element) => !node.matches('button.table-node__resize-handle') && range.intersectsNode(node)

  // Never build code quotes from DOM text: line wrappers have no newline text nodes and
  // line numbers/gutters live beside them. Only handle selections wholly inside one code surface.
  const startContent = parentElement(range.startContainer)?.closest('.cm-content')
  const endContent = parentElement(range.endContainer)?.closest('.cm-content')
  const crossesCodeContent = Array.from(root.querySelectorAll('.cm-content')).some(crossesExcluded)
  if (startContent || endContent || crossesCodeContent) {
    const content = startContent instanceof HTMLElement ? startContent : null
    if (!readCode || !content || startContent !== endContent || !content.matches(markdownCodeContentSelector))
      return null
    const crossesCodeControl = (node: Element) => crossesExcluded(node)
      && (node.matches('button, input, textarea, select') || !!node.textContent?.trim())
    if (parentElement(range.startContainer)?.closest(markdownCodeExcludedSelector)
      || parentElement(range.endContainer)?.closest(markdownCodeExcludedSelector)
      || Array.from(content.querySelectorAll(markdownCodeExcludedSelector)).some(crossesCodeControl)) {
      return null
    }
    const text = readCode(content, range)
    if (typeof text !== 'string' || !text.trim())
      return null
    return { id: crypto.randomUUID(), source, text, textOffset: readQuoteTextOffset(root, range) }
  }

  if (excluded(range.startContainer) || excluded(range.endContainer)
    || Array.from(root.querySelectorAll(quoteExcludedSelector)).some(crossesExcluded)) {
    return null
  }
  const text = selection.toString()
  if (!text.trim())
    return null
  return { id: crypto.randomUUID(), source, text, textOffset: readQuoteTextOffset(root, range) }
}
