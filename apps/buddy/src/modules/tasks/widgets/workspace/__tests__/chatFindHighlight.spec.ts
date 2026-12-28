// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearChatFindHighlights, highlightChatFindMatches } from '../chatFindHighlight'

class FakeHighlight extends Set<Range> {}

function installHighlightRegistry() {
  const registry = new Map<string, FakeHighlight>()
  vi.stubGlobal('CSS', { highlights: registry })
  vi.stubGlobal('Highlight', FakeHighlight)
  return registry
}

function renderTranscript() {
  document.body.innerHTML = `
    <div>
      <div data-message-id="m1"><div data-chat-find-scope>Hello there, hello again</div></div>
      <div data-message-id="m2"><div data-chat-find-scope>HELLO active</div></div>
    </div>
  `
  return document.body.firstElementChild as HTMLElement
}

describe('highlightChatFindMatches', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
  })

  it('separates inactive and active matches in their scopes', () => {
    const registry = installHighlightRegistry()
    const root = renderTranscript()

    highlightChatFindMatches(root, 'hello', 'm2')

    const describeRanges = (highlight: FakeHighlight | undefined) => [...(highlight ?? [])].map(range =>
      `${range.startContainer.parentElement?.closest('[data-message-id]')?.getAttribute('data-message-id')}:${range.toString()}`)

    expect(describeRanges(registry.get('chat-find-match'))).toEqual(['m1:Hello', 'm1:hello'])
    expect(describeRanges(registry.get('chat-find-active'))).toEqual(['m2:HELLO'])

    clearChatFindHighlights()
    expect(registry.size).toBe(0)
  })

  it('clears previous matches when the query is empty', () => {
    const registry = installHighlightRegistry()
    const root = renderTranscript()

    highlightChatFindMatches(root, 'hello', 'm1')
    highlightChatFindMatches(root, '   ', 'm1')

    expect(registry.size).toBe(0)
  })
})