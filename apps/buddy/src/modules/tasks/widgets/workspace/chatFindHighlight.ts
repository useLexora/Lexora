const FIND_MATCH_HIGHLIGHT = 'chat-find-match'
const FIND_ACTIVE_HIGHLIGHT = 'chat-find-active'

export function highlightChatFindMatches(
  root: HTMLElement | null,
  query: string,
  activeMessageId: string | null,
): void {
  const registry = typeof CSS === 'undefined' ? undefined : CSS.highlights
  if (!registry || typeof Highlight === 'undefined')
    return
  registry.delete(FIND_MATCH_HIGHLIGHT)
  registry.delete(FIND_ACTIVE_HIGHLIGHT)
  const needle = query.trim().toLowerCase()
  if (!root || !needle)
    return
  const otherMatches = new Highlight()
  const activeMatches = new Highlight()
  for (const scope of root.querySelectorAll<HTMLElement>('[data-chat-find-scope]')) {
    const messageId = scope.closest('[data-message-id]')?.getAttribute('data-message-id') ?? null
    const active = messageId !== null && messageId === activeMessageId
    const walker = root.ownerDocument.createTreeWalker(scope, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent ?? ''
      const lower = text.toLowerCase()
      let start = 0
      while (start < lower.length) {
        const index = lower.indexOf(needle, start)
        if (index < 0)
          break
        const range = root.ownerDocument.createRange()
        range.setStart(node, index)
        range.setEnd(node, index + needle.length)
        const highlight = active ? activeMatches : otherMatches
        highlight.add(range)
        start = index + needle.length
      }
    }
  }
  if (otherMatches.size)
    registry.set(FIND_MATCH_HIGHLIGHT, otherMatches)
  if (activeMatches.size)
    registry.set(FIND_ACTIVE_HIGHLIGHT, activeMatches)
}

export function clearChatFindHighlights(): void {
  const registry = typeof CSS === 'undefined' ? undefined : CSS.highlights
  if (!registry)
    return
  registry.delete(FIND_MATCH_HIGHLIGHT)
  registry.delete(FIND_ACTIVE_HIGHLIGHT)
}