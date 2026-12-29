import type { ChatSearchPosition } from './chatMessageViewport'
import { onScopeDispose } from 'vue'
import { quoteExcludedSelector, scrollQuoteRange } from '@/shared/ui/selection/quoteText'

const MAX_RANGES = 200
const blockSelector = 'p, div, br, li, td, th, pre, blockquote, h1, h2, h3, h4, h5, h6, .line'

function visitMatches(body: HTMLElement, query: string, accept: (first: Text, start: number, last: Text, end: number) => boolean) {
  if (!query.trim())
    return
  const pattern = new RegExp(RegExp.escape(query), 'giu')
  let done = false
  const spans: { node: Text, start: number }[] = []
  let text = ''
  function flushBlock() {
    let index = 0
    for (const match of text.matchAll(pattern)) {
      const end = match.index + match[0].length
      while (spans[index + 1] && spans[index + 1]!.start <= match.index)
        index++
      const first = spans[index]!
      while (spans[index + 1] && spans[index + 1]!.start < end)
        index++
      const last = spans[index]!
      if (!accept(first.node, match.index - first.start, last.node, end - last.start)) {
        done = true
        break
      }
    }
    text = ''
    spans.length = 0
  }

  function visit(parent: Element) {
    for (let node = parent.firstChild; node && !done; node = node.nextSibling) {
      if (node.nodeType === Node.TEXT_NODE) {
        spans.push({ node: node as Text, start: text.length })
        text += node.nodeValue
        continue
      }
      if (node.nodeType !== Node.ELEMENT_NODE)
        continue
      const element = node as Element
      const excluded = element.matches(quoteExcludedSelector)
      const boundary = excluded || element.matches(blockSelector)
      if (boundary && text)
        flushBlock()
      if (!excluded)
        visit(element)
      if (boundary && text)
        flushBlock()
    }
  }

  visit(body)
  if (text)
    flushBlock()
}

export function findChatSearchRanges(body: HTMLElement, query: string, skip = 0): Range[] {
  const ranges: Range[] = []
  visitMatches(body, query, (first, start, last, end) => {
    if (skip-- > 0)
      return true
    const range = body.ownerDocument.createRange()
    range.setStart(first, start)
    range.setEnd(last, end)
    ranges.push(range)
    return ranges.length < MAX_RANGES
  })
  return ranges
}

export function captureChatFindAnchor(root: HTMLElement | null) {
  const viewport = root?.querySelector<HTMLElement>('[data-chat-scroll-viewport]')
  if (!viewport)
    return
  const bounds = viewport.getBoundingClientRect()
  const center = bounds.top + bounds.height / 2
  let distance = Infinity
  let body: HTMLElement | undefined
  for (const element of viewport.querySelectorAll<HTMLElement>('[data-message-id] .buddy-chat-message-content__text')) {
    const rect = element.getBoundingClientRect()
    if (!rect.height || rect.bottom < bounds.top || rect.top > bounds.bottom)
      continue
    const gap = Math.max(rect.top - center, center - rect.bottom, 0)
    if (gap < distance) {
      body = element
      distance = gap
    }
  }
  const messageId = body?.closest<HTMLElement>('[data-message-id]')?.dataset.messageId
  if (!body || !messageId)
    return
  const rect = body.getBoundingClientRect()
  const y = Math.max(rect.top + 1, Math.min(center, rect.bottom - 1))
  const caret = body.ownerDocument.caretRangeFromPoint(rect.left + rect.width / 2, y)
  const inset = y - rect.top
  return {
    messageId,
    closestIndex(query: string): number {
      if (!caret || !body?.isConnected || !body.contains(caret.startContainer))
        return 0
      const target = body.getBoundingClientRect().top + inset
      const candidate = body.ownerDocument.createRange()
      function gap(node: Text, offset: number) {
        candidate.setStart(node, offset)
        candidate.collapse(true)
        const rect = candidate.getBoundingClientRect()
        return Math.abs(rect.top + rect.height / 2 - target)
      }
      let previous: Text | undefined
      let previousOffset = 0
      let index = -1
      visitMatches(body, query, (node, offset) => {
        if (caret.comparePoint(node, offset) > 0) {
          if (!previous || gap(node, offset) < gap(previous, previousOffset))
            index++
          return false
        }
        previous = node
        previousOffset = offset
        index++
        return true
      })
      return Math.max(0, index)
    },
  }
}

function highlightLayer(owner: Window & typeof globalThis, name: string) {
  const registry = owner.CSS.highlights
  const layer = registry.get(name) ?? new owner.Highlight()
  if (!registry.has(name))
    registry.set(name, layer)
  return {
    layer,
    release(ranges: Range[]) {
      for (const range of ranges)
        layer.delete(range)
      if (!layer.size && registry.get(name) === layer)
        registry.delete(name)
    },
  }
}

function createHighlights(body: HTMLElement, position: ChatSearchPosition) {
  const owner = body.ownerDocument.defaultView!
  const start = Math.floor(position.index / MAX_RANGES) * MAX_RANGES
  const ranges = findChatSearchRanges(body, position.query, start)
  if (!ranges.length)
    return
  const current = highlightLayer(owner, 'buddy-search-current')
  const matches = highlightLayer(owner, 'buddy-search-match')
  for (const range of ranges)
    matches.layer.add(range)
  let active: Range | undefined
  return {
    body,
    signal: position.signal,
    reusable(target: ChatSearchPosition) {
      const range = ranges[target.index - start]
      return target.signal === position.signal && target.query === position.query && range && !range.collapsed && body.contains(range.startContainer)
    },
    select(index: number) {
      const next = ranges[index - start]
      if (active !== next) {
        if (active) {
          current.layer.delete(active)
          matches.layer.add(active)
        }
        if (next) {
          matches.layer.delete(next)
          current.layer.add(next)
        }
        active = next
      }
      return active
    },
    release() {
      matches.release(ranges)
      current.release(ranges)
    },
  }
}

export function useChatSearchHighlight() {
  let timer: ReturnType<typeof setTimeout> | undefined
  let highlights: ReturnType<typeof createHighlights>

  function clear() {
    if (!highlights)
      return
    clearTimeout(timer)
    highlights.signal?.removeEventListener('abort', clear)
    highlights.release()
    highlights = undefined
  }

  function show(row: HTMLElement, position: ChatSearchPosition, height: number) {
    if (position.signal?.aborted)
      return 0
    const body = row.querySelector<HTMLElement>('[data-message-id] .buddy-chat-message-content__text')
    if (!body)
      return 0
    if (body !== highlights?.body || !highlights.reusable(position)) {
      clear()
      highlights = createHighlights(body, position)
      if (!highlights)
        return 0
      if (position.signal)
        position.signal.addEventListener('abort', clear, { once: true })
      else
        timer = setTimeout(clear, 4_000)
    }
    const active = highlights.select(position.index)
    if (!active)
      return 0
    scrollQuoteRange(active, body)
    const rect = active.getClientRects()[0]
    return rect ? rect.top - row.getBoundingClientRect().top - (height - rect.height) / 2 : 0
  }

  function prune() {
    if (highlights && !highlights.body.isConnected)
      clear()
  }

  function clearTransient() {
    if (!highlights?.signal)
      clear()
  }

  onScopeDispose(clear)
  return { clear, clearTransient, prune, show }
}
