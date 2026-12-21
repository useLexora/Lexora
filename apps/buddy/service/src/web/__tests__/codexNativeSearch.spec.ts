import type { Model } from '@earendil-works/pi-ai'
import type { ProviderWebFetch, PublicWebGet } from '../../../../shared/network/webTransport'
import type { NativeSearchModels } from '../NativeWebSearch'
import { Buffer } from 'node:buffer'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { normalizeContext } from '@earendil-works/pi-ai'
import { streamSimple } from '@earendil-works/pi-ai/api/openai-codex-responses'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { DEFAULT_WEB_SETTINGS } from '../../../../shared/network/webProtocol'
import { BuddyDataPaths } from '../../storage/BuddyDataPaths'
import { WebCapabilityService } from '../WebCapabilityService'

const model: Model<'openai-codex-responses'> = {
  api: 'openai-codex-responses',
  provider: 'openai-codex',
  id: 'fixture-model',
  name: 'Codex fixture',
  baseUrl: 'https://codex.invalid/backend-api',
  reasoning: false,
  input: ['text'],
  contextWindow: 8192,
  maxTokens: 1024,
  cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1 },
}
const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture-account' } }
const token = `fixture.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fixture`
const query = 'Lexora release notes'
const native = 'openai-codex-native'
const source = { title: 'Release notes', url: 'https://example.com/notes' }
const fallback = { title: 'Bing source', url: 'https://example.org/fallback' }
const usage = { input_tokens: 18, output_tokens: 12, total_tokens: 30, input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 3 } }
const modelUsage = { input: 14, cacheRead: 4, output: 12, totalTokens: 30, reasoning: 3 }

function searchItem(sources = [source]) {
  return { type: 'response.output_item.done', output_index: 0, item: { id: 'search-1', type: 'web_search_call', status: 'completed', action: { type: 'search', query, sources } } }
}
function completed(output: unknown[] = []) {
  return { type: 'response.completed', response: { id: 'response-1', status: 'completed', output, usage } }
}
function linkedMessage() {
  return { type: 'message', role: 'assistant', id: 'message-1', content: [{ type: 'output_text', text: `[Read more](${source.url})`, annotations: [{ type: 'url_citation', ...source, start_index: 1, end_index: 10 }] }] }
}
function sse(events: unknown[], contentType = 'text/event-stream') {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join(''), { headers: { 'content-type': contentType } })
}

function fixture(respond: ProviderWebFetch) {
  const settings = structuredClone(DEFAULT_WEB_SETTINGS)
  settings.search = [
    { provider: 'native', enabled: true },
    { provider: 'google', enabled: true },
    { provider: 'bing', enabled: true },
    { provider: 'duckduckgo', enabled: false },
    { provider: 'brave', enabled: false },
    { provider: 'tavily', enabled: false },
  ]
  const providerFetch = vi.fn(respond)
  const get = vi.fn<PublicWebGet>(async (url) => {
    const pages: Record<string, string> = {
      'www.google.com': '<html><body><a href="/httpservice/retry/enablejs">Enable JavaScript</a></body></html>',
      'www.bing.com': `<html><body><ol id="b_results"><li class="b_algo"><h2><a href="${fallback.url}">${fallback.title}</a></h2></li></ol></body></html>`,
    }
    const body = pages[new URL(url).hostname]
    if (!body)
      throw new Error('Unexpected public search provider')
    return { bytes: new TextEncoder().encode(body), url, status: 200, headers: new Headers({ 'content-type': 'text/html' }) }
  })
  const completeSimple = vi.fn<NativeSearchModels['completeSimple']>((target, context, options) => {
    if (options?.transport !== 'sse' || !options.fetch)
      throw new Error('This fixture requires an injected SSE transport; network disabled')
    return streamSimple(target as typeof model, normalizeContext(context), { ...options, apiKey: token }).result()
  })
  const service = new WebCapabilityService({
    paths: new BuddyDataPaths(join(tmpdir(), 'buddy-codex-search-fixture')),
    models: { completeSimple, getAuth: async () => { throw new Error('Unexpected manual Codex authentication') } },
    settings: { get: () => settings, getTavilyKey: async () => null },
    host: { get, providerFetch, authorize: async () => {}, render: async () => { throw new Error('Unexpected interactive render') } },
  })
  onTestFinished(() => service.dispose())
  const search = (provider?: string, signal?: AbortSignal) => service.search({ query, model, provider, signal })
  return { search, get, settings, providerFetch, completeSimple }
}

describe('native Codex web search through Pi', () => {
  it.each(['text/event-stream', 'application/json'])('uses raw search evidence and confirmed usage from an SSE body labeled %s', async (contentType) => {
    const f = fixture(async () => sse([searchItem(), completed()], contentType))
    expect(await f.search('native')).toMatchObject({
      ok: true,
      provider: native,
      sources: [source],
      attempts: [{ provider: native, code: null }],
      usage: { inputTokens: 18, outputTokens: 12 },
      modelUsage,
    })
    expect(f.providerFetch.mock.calls).toHaveLength(1)
    const [url, init] = f.providerFetch.mock.calls[0]!
    const headers = new Headers(init.headers)
    expect([url, init.method]).toEqual([`${model.baseUrl}/codex/responses`, 'POST'])
    expect(headers.get('authorization')).toBe(`Bearer ${token}`)
    expect(headers.get('chatgpt-account-id')).toBe('fixture-account')
    const json = headers.get('content-encoding') === 'zstd' ? zstdDecompressSync(init.body).toString('utf8') : String(init.body)
    const body = JSON.parse(json)
    expect(body).toMatchObject({ model: model.id, store: false, stream: true, tools: [{ type: 'web_search' }], tool_choice: 'required', include: expect.arrayContaining(['web_search_call.action.sources']) })
    expect(body.input.filter((item: { role?: string }) => item.role === 'user')).toEqual([{ role: 'user', content: [{ type: 'input_text', text: query }] }])
    expect(body).not.toHaveProperty('conversation')
    expect(f.get).not.toHaveBeenCalled()
  })

  it.each([
    ['linked model text with citations but no search', () => sse([completed([linkedMessage()])]), 'WEB_NATIVE_SEARCH_NOT_USED'],
    ['an HTML response', () => new Response('<html><body>Sign in</body></html>', { headers: { 'content-type': 'text/html' } }), 'WEB_INVALID_RESPONSE'],
    ['a severed stream after a proven search', () => sse([searchItem()]), 'WEB_INVALID_RESPONSE'],
    ['malformed SSE JSON', () => new Response('data: {invalid}\n\n', { headers: { 'content-type': 'text/event-stream' } }), 'WEB_INVALID_RESPONSE'],
    ['a provider error event', () => sse([searchItem(), { type: 'error', code: 'failed', message: 'fixture failure' }]), 'WEB_INVALID_RESPONSE'],
    ['an HTTP error with a misleading success body', () => new Response(sse([searchItem(), completed()]).body, { status: 503 }), 'WEB_HTTP_ERROR'],
    ['an HTTP rate limit', () => Response.json({ error: 'fixture rate limit' }, { status: 429 }), 'WEB_RATE_LIMITED'],
    ['a completed search with no usable sources', () => sse([searchItem([]), completed()]), 'WEB_EMPTY_CONTENT'],
  ] as const)('returns the native-only failure for %s', async (_case, response, code) => {
    const f = fixture(async () => response())
    expect(await f.search(native)).toMatchObject({ ok: false, provider: native, code, attempts: [{ provider: native, code }] })
    expect(f.providerFetch).toHaveBeenCalledTimes(1)
    expect(f.get).not.toHaveBeenCalled()
  })

  it.each([
    ['WEB_NATIVE_SEARCH_NOT_USED', () => sse([completed([linkedMessage()])])],
    ['WEB_EMPTY_CONTENT', () => sse([searchItem([]), completed()])],
  ] as const)('preserves native usage after %s while auto falls through Google to Bing', async (code, response) => {
    const f = fixture(async () => response())
    expect(await f.search()).toMatchObject({
      ok: true,
      provider: 'bing',
      sources: [fallback],
      modelUsage,
      attempts: [{ provider: native, code }, { provider: 'google', code: 'WEB_RENDER_REQUIRED' }, { provider: 'bing', code: null }],
    })
    expect(f.get.mock.calls.map(([url]) => new URL(url).hostname)).toEqual(['www.google.com', 'www.bing.com'])
  })

  it('stops an in-flight SSE read on cancellation without starting another provider', async () => {
    const controller = new AbortController()
    const f = fixture(async () => new Response(new ReadableStream({ pull: () => controller.abort() }, { highWaterMark: 0 })))
    expect(await f.search('auto', controller.signal)).toMatchObject({ ok: false, code: 'WEB_CANCELLED', attempts: [] })
    expect(f.providerFetch).toHaveBeenCalledTimes(1)
    expect(f.get).not.toHaveBeenCalled()
  })

  it('propagates the original network authorization denial without falling back', async () => {
    const denial = Object.assign(new Error('denied'), { toolCallBlockReason: 'NETWORK_PERMISSION_DENIED' })
    const f = fixture(async () => {
      throw denial
    })
    await expect(f.search()).rejects.toBe(denial)
    expect(f.providerFetch).toHaveBeenCalledTimes(1)
    expect(f.get).not.toHaveBeenCalled()
  })

  it('does not advertise or dispatch disabled native search, even when named explicitly', async () => {
    const f = fixture(async () => sse([searchItem(), completed()]))
    f.settings.search.find(source => source.provider === 'native')!.enabled = false
    const explicit = await f.search('native')
    expect(explicit).toMatchObject({ ok: false, code: 'WEB_PROVIDER_UNAVAILABLE', attempts: [] })
    expect(explicit.availableProviders).not.toContain(native)
    expect(f.get).not.toHaveBeenCalled()
    expect(await f.search()).toMatchObject({ ok: true, provider: 'bing', sources: [fallback], attempts: [{ provider: 'google', code: 'WEB_RENDER_REQUIRED' }, { provider: 'bing', code: null }] })
    expect(f.providerFetch).not.toHaveBeenCalled()
    expect(f.completeSimple).not.toHaveBeenCalled()
  })
})
