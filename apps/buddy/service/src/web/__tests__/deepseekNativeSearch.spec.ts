import type { Model } from '@earendil-works/pi-ai'
import type { ProviderWebFetch, PublicWebGet } from '../../../../shared/network/webTransport'
import type { NativeSearchModels } from '../NativeWebSearch'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeContext } from '@earendil-works/pi-ai'
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { DEFAULT_WEB_SETTINGS } from '../../../../shared/network/webProtocol'
import { BuddyDataPaths } from '../../storage/BuddyDataPaths'
import { DeepSeekSearchCollector, deepSeekSearchPayload, isDeepSeekSearchModel } from '../deepseekNativeSearch'
import { WebCapabilityService } from '../WebCapabilityService'

const model: Model<'openai-completions'> = {
  api: 'openai-completions',
  provider: 'custom-deepseek',
  id: 'deepseek-flash',
  name: 'Test model',
  baseUrl: 'https://api.deepseek.com/v1',
  reasoning: true,
  input: ['text'],
  contextWindow: 8192,
  maxTokens: 1024,
  cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 },
}
const source = { url: 'https://example.com/release', title: 'Release notes', snippet: 'The new release' }
const call = { id: 'search-1', type: 'deepseek_web_search', status: 'completed', action: { type: 'search', queries: ['release notes'] }, sources: [{ type: 'url', ...source }] }
const usage = { choices: [], usage: { prompt_tokens: 30, completion_tokens: 8, prompt_cache_hit_tokens: 20, prompt_cache_miss_tokens: 10, total_tokens: 38 } }
const projected = { input: 10, output: 8, cacheRead: 20, cacheWrite: 0, totalTokens: 38 }

const choice = (fields: object) => ({ choices: [{ index: 0, delta: {}, finish_reason: null, ...fields }] })
const progress = (search = call) => choice({ server_tool_event: { type: 'call_completed', step: 0, call: search } })
const stop = (...calls: unknown[]) => choice({ finish_reason: 'stop', delta: { server_tool_calls: [{ index: 0, calls }] } })
function collect(...events: unknown[]) {
  const collector = new DeepSeekSearchCollector()
  for (const event of events)
    collector.accept(event)
  return collector
}

describe('deepSeek hosted search', () => {
  it('requires the supported model, Completions API and exact official endpoint', () => {
    for (const baseUrl of ['https://api.deepseek.com', 'https://api.deepseek.com/', model.baseUrl, `${model.baseUrl}/`])
      expect(isDeepSeekSearchModel({ ...model, baseUrl })).toBe(true)
    for (const baseUrl of ['http://api.deepseek.com', 'https://api.deepseek.com.other.example', 'https://user@api.deepseek.com', 'https://api.deepseek.com:8443', `${model.baseUrl}?`, `${model.baseUrl}#`, `${model.baseUrl}/v2`, `${model.baseUrl}/../v1`])
      expect(isDeepSeekSearchModel({ ...model, baseUrl })).toBe(false)
    expect(isDeepSeekSearchModel({ ...model, api: 'openai-responses' })).toBe(false)
    expect(isDeepSeekSearchModel({ ...model, id: 'deepseek-chat' })).toBe(false)
  })

  it('replaces client tools and conflicting search or thinking options without forcing a call', () => {
    const payload = { messages: [{ role: 'user', content: 'release notes' }], tools: [], tool_choice: 'required', thinking: { type: 'enabled' }, reasoning_effort: 'high', web_search_options: {} }
    expect(deepSeekSearchPayload(payload)).toEqual({ messages: payload.messages, tools: [{ type: 'deepseek_web_search' }], thinking: { type: 'disabled' }, stream_options: { include_usage: true } })
    expect(payload.tool_choice).toBe('required')
  })

  it.each(['progress', 'terminal', 'both'])('extracts just completed searches from %s; deduplicates validated sources', (location) => {
    const search = { ...call, sources: [...call.sources, { ...call.sources[0]!, url: `${source.url}#citation` }, { ...call.sources[0]!, url: 'file:///etc/hosts' }] }
    const collector = collect(
      ...(location === 'terminal' ? [] : [progress(search)]),
      choice({ delta: { reasoning_content: 'not a summary', content: '  Summary ' } }),
      choice({ delta: { content: 'text.' } }),
      location === 'progress' ? stop() : stop(search),
      usage,
    )
    expect(collector.result()).toEqual({ sources: [source], generatedSummary: 'Summary text.', usage: { inputTokens: 30, outputTokens: 8, cost: null } })
    expect(collector.modelUsage(model)).toMatchObject(projected)
    expect(collector.modelUsage(model)?.cost.total).toBeCloseTo(0.000036, 10)
  })

  it('joins terminal URL annotations with progress and final search metadata before applying the result limit', () => {
    const rows = Array.from({ length: 45 }, (_, index) => ({ type: 'url', url: `${source.url}/${index + 1}`, title: `Page ${index + 1}`, snippet: `Snippet ${index + 1}` }))
    const annotations = [rows[12]!, rows[44]!].map(({ url }) => ({ type: 'url_citation', url_citation: { url: `${url}#top`, title: url, start_index: 0, end_index: 7 } }))
    const collector = collect(
      progress({ ...call, sources: rows }),
      choice({ delta: { content: 'Summary' } }),
      choice({ finish_reason: 'stop', delta: {
        annotations,
        server_tool_calls: [{ calls: [{ ...call, sources: [{ url: rows[12]!.url }, rows[44]] }] }],
      } }),
    )
    const result = collector.result()
    expect(result.sources).toHaveLength(12)
    expect(result.sources.slice(0, 2)).toEqual([
      { url: `${rows[12]!.url}#top`, title: 'Page 13', snippet: 'Snippet 13', cited: true },
      { url: `${rows[44]!.url}#top`, title: 'Page 45', snippet: 'Snippet 45', cited: true },
    ])
    expect(result.citationsTruncated).toBeUndefined()
  })

  it.each([
    ['links, annotations and tool counts', [choice({ delta: { content: source.url, annotations: [{ type: 'url_citation', url_citation: source }] } }), stop(), { choices: [], usage: { server_tool_use: { tool_search: 1 } } }]],
    ['terminal citations without a completed search', [choice({ finish_reason: 'stop', delta: { annotations: [{ type: 'url_citation', url_citation: source }] } })]],
    ['started but not completed', [choice({ server_tool_event: { type: 'call_started', call } }), stop()]],
    ['terminal metadata sent in a non-terminal chunk', [choice({ delta: { server_tool_calls: [{ calls: [call] }] } }), stop()]],
    ['failed search, page open, wrong tool', [stop({ ...call, status: 'failed' }, { ...call, action: { type: 'open_page' } }, { ...call, type: 'deepseek_read_url' })]],
    ['evidence for another choice', [{ choices: [{ index: 1, server_tool_event: { type: 'call_completed', call } }] }, stop()]],
  ] as const)('does not treat %s as search evidence', (_name, events) => {
    expect(() => collect(...events).result()).toThrow('WEB_NATIVE_SEARCH_NOT_USED')
  })

  it.each([
    ['no valid sources', [stop({ ...call, sources: [{ url: 'http://localhost/private' }] })], 'WEB_EMPTY_CONTENT'],
    ['missing stop', [progress()], 'WEB_INVALID_RESPONSE'],
    ['length stop', [progress(), choice({ finish_reason: 'length' })], 'WEB_INVALID_RESPONSE'],
    ['provider error after valid evidence', [progress(), stop(), { error: { message: 'fixture' } }], 'WEB_INVALID_RESPONSE'],
    ['oversize summary', [choice({ delta: { content: 'x'.repeat(32 * 1024) } }), choice({ delta: { content: 'x' } }), stop(call)], 'WEB_RESPONSE_TOO_LARGE'],
  ] as const)('rejects %s while retaining confirmed usage', (_name, events, code) => {
    const collector = collect(...events, usage)
    expect(() => collector.result()).toThrow(code)
    expect(collector.modelUsage(model)).toMatchObject(projected)
  })

  it('does not manufacture billable usage from absent or malformed counters', () => {
    expect(collect(stop(call)).modelUsage(model)).toBeUndefined()
    expect(collect(stop(call), { usage: { prompt_tokens: '12', completion_tokens: 8 } }).modelUsage(model)).toBeUndefined()
  })
})

function serviceFixture(events: unknown[]) {
  const providerFetch = vi.fn<ProviderWebFetch>(async () => new Response(`${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } }))
  const get = vi.fn<PublicWebGet>(async url => ({
    url,
    status: 200,
    headers: new Headers({ 'content-type': 'text/html' }),
    bytes: new TextEncoder().encode('<ol id="b_results"><li class="b_algo"><h2><a href="https://example.org/fallback">Fallback</a></h2></li></ol>'),
  }))
  const models: NativeSearchModels = {
    getAuth: async () => ({ auth: { apiKey: 'fixture-key' } }),
    completeSimple: (target, context, options) => {
      if (!options?.fetch || options.transport !== 'sse')
        throw new Error('Offline fixture requires injected SSE transport')
      return streamSimple(target as typeof model, normalizeContext(context), { ...options, apiKey: 'fixture-key' }).result()
    },
  }
  const settings = { ...DEFAULT_WEB_SETTINGS, search: DEFAULT_WEB_SETTINGS.search.filter(entry => ['native', 'bing'].includes(entry.provider)) }
  const service = new WebCapabilityService({
    models,
    paths: new BuddyDataPaths(join(tmpdir(), 'deepseek-native-search-fixture')),
    settings: { get: () => settings, getTavilyKey: async () => null },
    host: { providerFetch, get, authorize: async () => {}, render: async () => { throw new Error('Unexpected render') } },
  })
  onTestFinished(() => service.dispose())
  return { service, providerFetch, get }
}

describe('deepSeek search through Pi Completions', () => {
  it('sends the provider dialect to the official API and exposes streamed search evidence and usage', async () => {
    const { service, providerFetch, get } = serviceFixture([progress(), choice({ delta: { content: 'Release summary' } }), stop(call), usage])
    const result = await service.search({ provider: 'native', model, query: 'release notes' })
    expect(result).toMatchObject({ ok: true, provider: `${model.provider}-native`, sources: [source], generatedSummary: 'Release summary', usage: { inputTokens: 30, outputTokens: 8 }, modelUsage: projected })
    expect(providerFetch.mock.calls).toHaveLength(1)
    const [url, init] = providerFetch.mock.calls[0]!
    expect([url, init.method]).toEqual([`${model.baseUrl}/chat/completions`, 'POST'])
    const body = JSON.parse(typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body))
    expect(body).toMatchObject({ model: model.id, stream: true, tools: [{ type: 'deepseek_web_search' }], thinking: { type: 'disabled' } })
    expect(body).not.toHaveProperty('tool_choice')
    expect(get).not.toHaveBeenCalled()
  })

  it('falls through to the configured public backend for links without search while accounting for the attempt', async () => {
    const { service, providerFetch, get } = serviceFixture([choice({ delta: { content: `See ${source.url}` } }), stop(), usage])
    expect(await service.search({ model, query: 'release notes' })).toMatchObject({
      ok: true,
      provider: 'bing',
      sources: [{ url: 'https://example.org/fallback' }],
      modelUsage: projected,
      attempts: [{ provider: `${model.provider}-native`, code: 'WEB_NATIVE_SEARCH_NOT_USED' }, { provider: 'bing', code: null }],
    })
    expect(providerFetch).toHaveBeenCalledTimes(1)
    expect(get).toHaveBeenCalledTimes(1)
  })
})
