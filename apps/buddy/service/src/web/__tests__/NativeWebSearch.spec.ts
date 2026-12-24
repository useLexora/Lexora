import { describe, expect, it } from 'vitest'
import { NativeSearchResultCollector } from '../NativeWebSearch'

const url = (id: number) => `https://example.org/${id}`
const search = (sources: unknown[]) => ({ type: 'web_search_call', status: 'completed', action: { type: 'search', sources } })
const completed = (...output: unknown[]) => ({ type: 'response.completed', response: { status: 'completed', output } })
const citation = (id: number) => ({ type: 'url_citation', url: url(id), title: `Title ${id}` })
const message = (text: string, annotations: unknown[]) => ({ type: 'message', content: [{ type: 'output_text', text, annotations }] })
const block = (content_block: object) => ({ type: 'content_block_start', content_block })

describe('native search evidence', () => {
  it('prioritizes late citations even after the candidate budget fills, without erasing earlier metadata on replay', () => {
    const collector = new NativeSearchResultCollector('openai')
    const candidates = Array.from({ length: 40 }, (_, index) => ({ type: 'url', url: url(index + 1) }))
    collector.accept({ type: 'response.output_item.done', item: search(candidates) })
    collector.accept({ type: 'response.output_item.done', item: search([{ url: url(1), title: 'Candidate' }, { url: url(13), snippet: 'Snippet' }]) })
    collector.accept({ type: 'response.output_text.annotation.added', annotation: { ...citation(13), url: `${url(13)}#top` } })
    collector.accept({ type: 'response.content_part.done', part: { type: 'output_text', annotations: [citation(41)] } })
    const summary = `See [generated link](${url(99)}).`
    collector.accept({ type: 'response.output_text.delta', delta: summary })
    collector.accept(completed(search(candidates), message(summary, [{ ...citation(13), title: ' ' }, citation(42)])))
    const result = collector.result()
    expect(result.generatedSummary).toBe(summary)
    expect(result.sources).toHaveLength(12)
    expect(result.sources.slice(0, 4)).toEqual([
      { url: `${url(13)}#top`, title: 'Title 13', snippet: 'Snippet', cited: true },
      { url: url(41), title: 'Title 41', cited: true },
      { url: url(42), title: 'Title 42', cited: true },
      { url: url(1), title: 'Candidate' },
    ])
    expect(result.sources.map(source => source.url)).not.toContain(url(99))
    expect(result.citationsTruncated).toBeUndefined()
  })

  it.each([12, 13])('reports truncation only if one of %i distinct public citations was dropped', (count) => {
    const collector = new NativeSearchResultCollector('openai')
    const annotations = Array.from({ length: count }, (_, index) => citation(index))
    collector.accept({ type: 'response.web_search_call.completed', item_id: 'search-1', output_index: 0 })
    collector.accept(completed(message('Summary', [...annotations, { ...citation(0), url: `${url(0)}#repeat` }, { ...citation(50), url: 'http://localhost/' }])))
    const result = collector.result()
    expect(result.generatedSummary).toBe('Summary')
    expect(result.sources.map(source => source.url)).toEqual(annotations.slice(0, 12).map(item => item.url))
    expect(result.citationsTruncated).toBe(count > 12 ? true : undefined)
  })

  it('matches Google supports to original chunk indices, not cleaned source positions or generated segments', () => {
    const collector = new NativeSearchResultCollector('google')
    const chunks = Array.from({ length: 13 }, (_, index) => ({ web: { uri: url(index + 1), title: `Page ${index + 1}` } }))
    collector.accept({ candidates: [{
      content: { parts: [{ text: 'Hidden', thought: true }, { text: 'Summary' }] },
      groundingMetadata: { webSearchQueries: ['query'], groundingChunks: [{ retrievedContext: { uri: url(99) } }, ...chunks] },
    }] })
    collector.accept({ candidates: [{ finishReason: 'STOP', groundingMetadata: {
      groundingSupports: [{ segment: { text: 'Generated segment' }, groundingChunkIndices: [13, 0, 1, 13, -1, '2', 1.5, 14] }],
    } }] })
    const result = collector.result()
    expect(result.generatedSummary).toBe('Summary')
    expect(result.sources.filter(source => source.cited)).toEqual([
      { url: url(13), title: 'Page 13', cited: true },
      { url: url(1), title: 'Page 1', cited: true },
    ])
    expect(result.sources[2]).toEqual({ url: url(2), title: 'Page 2' })
  })

  it('uses only Anthropic web citations, merging streamed snippets into search results', () => {
    const collector = new NativeSearchResultCollector('anthropic')
    collector.accept(block({ type: 'web_search_tool_result', content: [
      { type: 'web_search_result', url: url(1), title: 'Candidate', cited: true },
      { type: 'web_search_result', url: url(2), title: 'Actual title' },
    ] }))
    const location = { type: 'web_search_result_location', title: null, url: url(2) }
    collector.accept(block({ type: 'text', text: 'Summary', citations: [{ ...location, url: url(3), title: 'Other title' }, { type: 'char_location', url: url(1) }] }))
    collector.accept({ type: 'content_block_delta', delta: { type: 'citations_delta', citation: { ...location, cited_text: '  Cited text  ' } } })
    collector.accept({ type: 'message_stop' })
    expect(collector.result().sources).toEqual([
      { url: url(3), title: 'Other title', cited: true },
      { url: url(2), title: 'Actual title', snippet: 'Cited text', cited: true },
      { url: url(1), title: 'Candidate' },
    ])
  })

  it.each([
    ['openai', [completed(search([]), message(`[link](${url(1)})`, [{ type: 'file_citation', url: url(2) }]))], 'WEB_EMPTY_CONTENT'],
    ['anthropic', [block({ type: 'text', citations: [{ type: 'web_search_result_location', url: url(1) }] }), { type: 'message_stop' }], 'WEB_NATIVE_SEARCH_NOT_USED'],
    ['anthropic', [block({ type: 'web_search_tool_result', content: { type: 'web_search_tool_result_error' } })], 'WEB_INVALID_RESPONSE'],
    ['google', [{ candidates: [{ finishReason: 'STOP', groundingMetadata: { webSearchQueries: [' '], groundingChunks: [{ web: { uri: url(1) } }] } }] }], 'WEB_NATIVE_SEARCH_NOT_USED'],
    ['google', [{ candidates: [{ finishReason: 'STOP', groundingMetadata: { webSearchQueries: ['query'], groundingChunks: [{ web: { uri: 'file:///invalid' } }] } }] }], 'WEB_EMPTY_CONTENT'],
  ] as const)('rejects %s without valid evidence (%s)', (family, events, code) => {
    const collector = new NativeSearchResultCollector(family)
    expect(() => {
      for (const event of events)
        collector.accept(event)
      collector.result()
    }).toThrow(code)
  })
})
