import { describe, expect, it } from 'vitest'
import { publicRunEventSchema, toPublicRunEvent } from '../../../../shared/runs/publicRunEvent'
import { buddyToolPresentationSchema, WEB_CARD_LIMITS } from '../../../../shared/runs/runEventPresentation'
import { createWebToolPresentation } from '../webToolPresentation'

const content = [{ type: 'text', text: '{"sources":[{"title":"invented","url":"https://invented.test"}]}' }]
const source = { title: 'Example', url: 'https://docs.example.com/guide#intro', snippet: 'Read this', cited: true, ref: 'src:private' }

describe('web tool event projection', () => {
  it('only publishes safe sources from details, preserving query order and mixed outcomes', () => {
    const toolName = 'lexora_web_search'
    const presentation = createWebToolPresentation({
      toolName,
      arguments: { queries: ['first', 'second'], domains: ['example.com'] },
      result: {
        content,
        details: {
          ok: true,
          partial: true,
          results: [
            {
              ok: true,
              query: 'first',
              provider: 'bing',
              quality: 'strong',
              reason: 'private',
              attempts: [
                { provider: 'official', code: null, quality: 'weak', reason: 'navigation', hint: 'private' },
                { provider: 'google', code: 'WEB_TIMEOUT', raw: 'private' },
                { provider: 'brave', code: 'WEB_ARBITRARY_TEXT' },
                { provider: 'bing', code: null },
              ],
              citationsTruncated: true,
              generatedSummary: 'private generated answer',
              sources: [source, source, ...[
                'file:///private',
                'javascript:alert(1)',
                'https://x:private@a.example',
                'https://127.0.0.1/',
                'https://a.example/?access_token=private',
                'https://a.example/#access_token=private',
                'https://a.example/?api%2Dkey=private',
                'https://a.example/?token=private',
                'https://a.example/?sp=r&sv=2023-11-03&sig=private%3D',
                'https://a.example/?%73ig=private',
                'https://a.example/#SIG=private',
                'https://a.example/#read?sig=private',
                `https://a.example/${'x'.repeat(4096)}`,
              ].map(url => ({ url, title: 'private' }))],
            },
            { ok: false, code: 'WEB_DOMAIN_MISMATCH', quality: 'empty', hint: 'private hint' },
          ],
        },
      },
    })!
    expect(presentation).toMatchObject({
      card: 'web',
      operation: 'search',
      target: 'first · second · example.com',
      output: null,
      truncated: true,
      result: { partial: true, items: [
        { ok: true, provider: 'bing', quality: 'strong', attempted: [{ provider: 'official', code: null, quality: 'weak', reason: 'navigation' }, { provider: 'google', code: 'WEB_TIMEOUT' }, 'brave'], sourcesTruncated: true, sources: [{ url: source.url, title: source.title, snippet: source.snippet, cited: true }] },
        { ok: false, query: 'second', code: 'WEB_DOMAIN_MISMATCH', quality: 'empty', sources: [] },
      ] },
    })
    const event = toPublicRunEvent({ createdAt: '2026-01-01T00:00:00.000Z', runId: 'run', sequence: 2, type: 'tool.completed', payload: { presentation, toolName, toolCallId: 'call', isError: false } })
    expect(publicRunEventSchema.parse(event).payload.presentation).toEqual(presentation)
    expect(JSON.stringify(event)).not.toMatch(/private|invented|generatedSummary|WEB_ARBITRARY_TEXT/)
    expect(buddyToolPresentationSchema.safeParse({ ...presentation, operation: 'fetch' }).success).toBe(false)
  })

  it('accepts only matching search quality and reasons, keeping failed attempts separate from weak results', () => {
    const input = { toolName: 'lexora_web_search', arguments: { query: 'topic' } }
    const details = {
      ok: true,
      provider: 'private-account-native',
      quality: 'weak',
      reason: 'repeated',
      attempts: [
        { provider: 'private-account-native', code: null, quality: 'weak', reason: 'repeated' },
        { provider: 'google', code: null, quality: 'weak', reason: 'off_topic' },
        { provider: 'brave', code: null, quality: 'weak', reason: 'private' },
        { provider: 'bing', code: 'WEB_EMPTY_CONTENT', quality: 'weak', reason: 'navigation' },
        { provider: 'doc:private', code: null },
      ],
      sources: [source],
    }
    const card = createWebToolPresentation({ ...input, result: { content, details } })!
    const item = card.result!.items[0]!
    expect(item).toMatchObject({ provider: 'native', quality: 'weak', reason: 'repeated', attempted: [
      { provider: 'google', code: null, quality: 'weak', reason: 'off_topic' },
      'brave',
      { provider: 'bing', code: 'WEB_EMPTY_CONTENT' },
    ] })
    expect(JSON.stringify(buddyToolPresentationSchema.parse(card))).not.toContain('private')
    for (const extra of [{ ok: false }, { reason: 'private' }, { quality: 'strong' }, { quality: 'empty', reason: undefined }, { attempted: [{ provider: 'google', code: null, quality: 'weak', reason: 'private' }] }])
      expect(buddyToolPresentationSchema.safeParse({ ...card, result: { partial: false, items: [{ ...item, ...extra }] } }).success).toBe(false)
    const invalid = createWebToolPresentation({ ...input, result: { details: { ...details, reason: 'private' } } })!
    expect(invalid.result?.items[0]).not.toHaveProperty('reason')
    expect(buddyToolPresentationSchema.parse(invalid)).toEqual(invalid)
  })

  it('bounds each batch, keeps stored text cards readable and never projects new raw output without details', () => {
    const input = { toolName: 'lexora_web_search', arguments: { query: 'topic' } }
    const preview = createWebToolPresentation({ ...input, result: { content } })!
    expect(preview.output).toBeNull()
    const legacy = { ...preview, output: content[0]!.text }
    expect(buddyToolPresentationSchema.parse(legacy)).toEqual(legacy)
    const sources = Array.from({ length: 30 }, (_, i) => ({ url: `https://example.org/${i}`, title: 'long'.repeat(500), snippet: 'long'.repeat(500) }))
    const details = { ok: true, results: Array.from({ length: 10 }, (_, i) => ({ ok: true, query: `${i}`, sources })) }
    const card = createWebToolPresentation({ ...input, result: { content, details } })!
    expect(buddyToolPresentationSchema.parse(card)).toEqual(card)
    expect(card.truncated).toBe(true)
    expect(card.result?.items).toHaveLength(WEB_CARD_LIMITS.items)
    expect(card.result?.items.every(item => item.operation === 'search' && item.sourcesTruncated)).toBe(true)
    expect(card.result?.items.flatMap(item => item.operation === 'search' ? item.sources : [])).toHaveLength(WEB_CARD_LIMITS.sources)
  })

  it('keeps read coverage distinct from output truncation and never publishes raw page bodies or cursors', () => {
    const details = { ok: true, partial: true, results: [
      { ok: true, provider: 'local', mode: 'snapshot', url: 'https://example.org/#missing', title: 'Site', acquisitionIncomplete: false, outputTruncated: true, content: 'private text', contentPath: '/private', nextCursor: 'private', excerpt: `token=private ${'a'.repeat(650)}`, anchorFound: false, found: true, outline: [{ section: 1, title: 'private outline' }] },
      { ok: false, code: 'WEB_REFERENCE_EXPIRED', anchorFound: false, excerpt: 'private stale text' },
      { ok: false, code: 'WEB_QUEUE_TIMEOUT', mode: 'render' },
      { ok: true, mode: 'snapshot', url: 'https://docs.example.org/read', found: false, excerpt: 'private unmatched text' },
    ] }
    const input = { toolName: 'lexora_web_fetch', arguments: { refs: ['doc:1', 'src:2', 'src:3', 'doc:4'] } }
    expect(createWebToolPresentation(input)?.target).toBe('')
    const p = createWebToolPresentation({ ...input, result: { details, content } })!
    expect(buddyToolPresentationSchema.parse(p)).toMatchObject({
      target: 'example.org · docs.example.org',
      output: null,
      truncated: false,
      result: { items: [
        { ok: true, mode: 'snapshot', url: 'https://example.org/#missing', outputTruncated: true, acquisitionIncomplete: false, anchorFound: false, found: true, sectionCount: 1, excerpt: expect.stringMatching(/^token=\[redacted\] a+…$/) },
        { ok: false, title: '', url: null, code: 'WEB_REFERENCE_EXPIRED' },
        { ok: false, code: 'WEB_QUEUE_TIMEOUT', mode: 'render' },
        { ok: true, found: false },
      ] },
    })
    expect(JSON.stringify(p)).not.toMatch(/private|invented|src:|doc:/)
    expect(p.result?.items[1]).not.toHaveProperty('anchorFound')
    expect(p.result?.items[3]).not.toHaveProperty('anchorFound')
    const item = p.result!.items[0]!
    expect(item.operation === 'fetch' && item.excerpt?.length).toBe(WEB_CARD_LIMITS.excerpt)
    for (const extra of [{ url: 'javascript:alert(1)' }, { url: 'https://u:p@host.test/' }, { content: 'private' }, { ok: false }, { found: false }, { excerpt: 'a'.repeat(601) }, { attempted: [{ provider: 'a', code: 'WEB_UNKNOWN' }] }])
      expect(buddyToolPresentationSchema.safeParse({ ...p, result: { partial: false, items: [{ ...item, ...extra }] } }).success).toBe(false)
  })
})
