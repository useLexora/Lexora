import type { Api, Model, Usage } from '@earendil-works/pi-ai'
import type { WebSearchProvider } from '../../../../shared/network/webProtocol'
import type { WebResource } from '../../../../shared/network/webTransport'
import type { WebCapabilityOptions } from '../WebCapabilityService'
import { describe, expect, it, onTestFinished } from 'vitest'
import { DEFAULT_WEB_SETTINGS, WebError } from '../../../../shared/network/webProtocol'
import { BuddyDataPaths } from '../../storage/BuddyDataPaths'
import { WebCapabilityService } from '../WebCapabilityService'
import { webRequestContext } from '../webRequestContext'
import { WebSearchHistory, webSearchQuality } from '../webSearchQuality'

const query = 'SQLite WAL checkpoint'
const home = { title: 'Home', url: 'https://example.org/' }
const guide = { title: 'SQLite WAL checkpoint guide', url: 'https://example.org/guide' }
const unrelated = { title: 'Weekly weather forecast for London', url: 'https://example.org/weather' }
const sample = { query, provider: 'bing', domains: ['example.org'], sources: [guide, home] }

describe('local search quality', () => {
  it('distinguishes all-navigation and unrelated results from mixed or intentionally navigational results', () => {
    const navigation = [home, { title: 'Sign in', url: 'https://example.org/sign-in' }]
    expect(webSearchQuality({ ...sample, sources: navigation })).toEqual({ quality: 'weak', reason: 'navigation' })
    expect(webSearchQuality({ ...sample, query: 'SQLite official website', sources: navigation }).quality).toBe('strong')
    for (const exact of ['onWatcherCleanup', '3.5', 'Vue Router 导航守卫执行顺序'])
      expect(webSearchQuality({ ...sample, query: exact, sources: [home] })).toEqual({ quality: 'weak', reason: 'navigation' })
    expect(webSearchQuality({ ...sample, sources: [unrelated] })).toEqual({ quality: 'weak', reason: 'off_topic' })
    expect(webSearchQuality({ ...sample, query: '数据库检查点', sources: [{ ...unrelated, title: '天气预报与旅行推荐' }] })).toEqual({ quality: 'weak', reason: 'off_topic' })
    expect(webSearchQuality({ ...sample, sources: [home, unrelated, guide] }).quality).toBe('strong')
  })

  it('does not mistake the organization name or a generic directory for the subject of a specific search', () => {
    const portals = [home, { title: 'Publications', url: `${home.url}publications/` }, { title: 'Example Energy Agency', url: `${home.url}partners/profile` }]
    const specific = { ...sample, query: 'Example annual energy production figures', sources: portals }
    expect(webSearchQuality(specific)).toEqual({ quality: 'weak', reason: 'navigation' })
    const report = { title: 'Annual production estimates', url: `${home.url}releases/42` }
    expect(webSearchQuality({ ...specific, sources: [...portals, report] }).quality).toBe('strong')
    const general = [1, 2, 3].map(i => ({ title: 'Library overview', url: `${home.url}tutorial/${i}`, snippet: 'Library setup and usage examples' }))
    const identifier = { ...sample, query: 'Library parseStreamFlags migration', sources: general }
    expect(webSearchQuality(identifier)).toEqual({ quality: 'weak', reason: 'off_topic' })
    expect(webSearchQuality({ ...identifier, sources: [...general, { ...report, title: 'parseStreamFlags' }] }).quality).toBe('strong')
  })

  it('does not downgrade a real citation, a different script or a short technical query for lack of lexical overlap', () => {
    expect(webSearchQuality({ ...sample, sources: [{ ...unrelated, title: 'Guide de référence du journal', cited: true }] }).quality).toBe('strong')
    expect(webSearchQuality({ ...sample, query: '如何修改数据库日志', sources: [guide] }).quality).toBe('strong')
    expect(webSearchQuality({ ...sample, query: 'Go io fs', sources: [{ ...guide, title: 'Working with file systems' }] }).quality).toBe('strong')
  })

  it('compares rewrites only within one bounded history, channel, hard scope and ordered multi-document result', () => {
    const history = new WebSearchHistory()
    const initial = { ...sample, query: 'SQLite WAL timing' }
    const rewrite = { ...sample, query: 'SQLite WAL blocking behavior' }
    expect(webSearchQuality(initial, history).quality).toBe('strong')
    expect(webSearchQuality({ ...sample, query: 'site:example.org SQLite  WAL Timing' }, history).quality).toBe('strong')
    expect(webSearchQuality({ ...rewrite, provider: 'brave' }, history).quality).toBe('strong')
    expect(webSearchQuality({ ...rewrite, domains: [] }, history).quality).toBe('strong')
    expect(webSearchQuality({ ...rewrite, sources: [home, guide] }, history).quality).toBe('strong')
    expect(webSearchQuality(rewrite, new WebSearchHistory()).quality).toBe('strong')
    expect(webSearchQuality(rewrite, history)).toEqual({ quality: 'weak', reason: 'repeated' })
    for (const sources of [[guide], [guide, { ...guide, url: `${guide.url}#checkpoint` }]]) {
      webSearchQuality({ ...sample, sources }, history)
      expect(webSearchQuality({ ...rewrite, sources }, history).quality).toBe('strong')
    }
    for (let i = 0; i < 64; i++)
      webSearchQuality({ ...sample, sources: [guide, { ...guide, url: `${guide.url}/${i}` }] }, history)
    expect(webSearchQuality(initial, history).quality).toBe('strong')
  })

  it('does not downgrade stable official lists, native citations or a precise title on a subsequent query', () => {
    const history = new WebSearchHistory()
    for (const results of [{ ...sample, provider: 'official' }, { ...sample, provider: 'fixture-native', sources: sample.sources.map(source => ({ ...source, cited: true })) }]) {
      webSearchQuality(results, history)
      expect(webSearchQuality({ ...results, query: 'SQLite WAL blocking behavior' }, history).quality).toBe('strong')
    }
    webSearchQuality({ ...sample, query: 'SQLite WAL timing' }, history)
    expect(webSearchQuality(sample, history).quality).toBe('strong')
  })
})

function page(url: string, body: string, status = 200): WebResource {
  return { url, status, headers: new Headers(), bytes: new TextEncoder().encode(body) }
}

const bing = `<ol id="b_results"><li class="b_algo"><h2><a href="${home.url}">Home</a></h2></li></ol>`
const duck = `<div id="links"><div class="web-result"><h2><a href="${guide.url}">${guide.title}</a></h2></div></div>`
const model = { provider: 'fixture', id: 'test', api: 'openai-responses', baseUrl: 'https://model.example.org', cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } as Model<Api>

function fixture(providers: WebSearchProvider[], get: (url: string) => WebResource) {
  const settings = structuredClone(DEFAULT_WEB_SETTINGS)
  settings.search = providers.map(provider => ({ provider, enabled: true }))
  const requests: string[] = []
  const options: WebCapabilityOptions = {
    paths: new BuddyDataPaths('/tmp/buddy-search-quality'),
    settings: { get: () => settings, getTavilyKey: async () => 'fixture-key' },
    models: {
      getAuth: async () => ({ auth: { apiKey: 'fixture-key' } }),
      completeSimple: async () => { throw new Error('Unexpected model request') },
    },
    host: {
      authorize: async () => {},
      render: async () => ({ ok: false, code: 'WEB_RENDER_REQUIRED' }),
      get: async (url) => {
        requests.push(new URL(url).hostname)
        return get(url)
      },
      providerFetch: async (url) => {
        requests.push(new URL(url).hostname)
        const event = { type: 'response.completed', response: {
          status: 'completed',
          output: [{ type: 'web_search_call', status: 'completed', action: { sources: [home] } }],
          usage: { input_tokens: 8, output_tokens: 3 },
        } }
        return new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
      },
    },
  }
  const service = new WebCapabilityService(options)
  onTestFinished(() => service.dispose())
  return { service, settings, requests, models: options.models }
}

describe('search routing by evidence', () => {
  it('skips paid routes after weak evidence and stops at the first strong enabled source', async () => {
    const { service, requests } = fixture(['bing', 'native', 'tavily', 'duckduckgo', 'brave'], url => page(url, url.includes('bing.com') ? bing : duck))
    const result = await service.search({ query, model })
    expect(result).toMatchObject({ ok: true, quality: 'strong', provider: 'duckduckgo', sources: [guide], attempts: [
      { provider: 'bing', code: null, quality: 'weak', reason: 'navigation' },
      { provider: 'duckduckgo', code: null },
    ] })
    expect(result).not.toHaveProperty('reason')
    expect(requests).toEqual(['www.bing.com', 'html.duckduckgo.com'])
    expect(await service.search({ query, model, provider: 'bing' })).toMatchObject({ ok: true, quality: 'weak', reason: 'navigation', provider: 'bing', sources: [home] })
    expect(requests).toEqual(['www.bing.com', 'html.duckduckgo.com', 'www.bing.com'])
  })

  it('recognizes rewritten searches after filtering and tries the next engine for repeated URLs', async () => {
    const results = `<ol id="b_results">${[guide, home].map(source => `<li class="b_algo"><h2><a href="${source.url}">${source.title}</a></h2></li>`).join('')}</ol>`
    const { service, requests } = fixture(['bing', 'duckduckgo'], url => page(url, url.includes('bing.com') ? results : duck))
    const history = new WebSearchHistory()
    expect(await service.search({ query, history })).toMatchObject({ provider: 'bing', quality: 'strong' })
    expect(await service.search({ query: 'SQLite WAL blocking behavior', history })).toMatchObject({ provider: 'duckduckgo', quality: 'strong', attempts: [
      { provider: 'bing', code: null, quality: 'weak', reason: 'repeated' },
      { provider: 'duckduckgo', code: null },
    ] })
    expect(requests).toEqual(['www.bing.com', 'www.bing.com', 'html.duckduckgo.com'])
  })

  it('keeps the first eligible weak result and all real attempts; never rotates past 429', async () => {
    const { service, requests } = fixture(['bing', 'duckduckgo', 'brave', 'google'], (url) => {
      if (url.includes('bing.com'))
        return page(url, bing)
      if (url.includes('duckduckgo.com'))
        throw new WebError('WEB_NETWORK_ERROR')
      return page(url, '', 429)
    })
    expect(await service.search({ query, model })).toMatchObject({ ok: true, quality: 'weak', provider: 'bing', sources: [home], attempts: [
      { code: null, reason: 'navigation' },
      { code: 'WEB_NETWORK_ERROR' },
      { code: 'WEB_RATE_LIMITED', status: 429 },
    ] })
    expect(requests).toEqual(['www.bing.com', 'html.duckduckgo.com', 'search.brave.com'])
  })

  it('rechecks both a retained weak source and a late response before returning evidence', async () => {
    const { service, settings } = fixture(['bing', 'duckduckgo'], (url) => {
      if (url.includes('bing.com'))
        return page(url, bing)
      for (const source of settings.search)
        source.enabled = false
      return page(url, duck)
    })
    const result = await service.search({ query })
    expect(result).toMatchObject({ ok: false, code: 'WEB_PROVIDER_UNAVAILABLE', availableProviders: [], attempts: [
      { provider: 'bing', code: null, quality: 'weak' },
      { provider: 'duckduckgo', code: null },
    ] })
    expect(result).not.toHaveProperty('sources')
    expect(result).not.toHaveProperty('quality')
  })

  it('drops evidence if the search model changes during final publication but keeps actual usage', async () => {
    const { service, settings } = fixture(['native'], url => page(url, ''))
    service.onDidChange(({ phase }) => {
      if (phase === 'settled')
        settings.searchModel = { providerId: 'another-provider', modelId: 'another-model' }
    })
    const result = await service.search({ query, model })
    expect(result).toMatchObject({ ok: false, code: 'WEB_PROVIDER_UNAVAILABLE', availableProviders: [], modelUsage: { totalTokens: 11 } })
    expect(result).not.toHaveProperty('sources')
    expect(result).not.toHaveProperty('quality')
  })

  it('preserves authorization denial after a native weak result, reporting confirmed usage exactly once', async () => {
    const denial = Object.assign(new Error('denied'), { toolCallBlockReason: 'NETWORK_PERMISSION_DENIED' })
    const { service, requests } = fixture(['native', 'bing', 'brave'], () => {
      throw denial
    })
    const charges: { provider: string, model: string, usage: Usage }[] = []
    await expect(service.search({ query, model, onUsage: (source, usage) => charges.push({ ...source, usage }) })).rejects.toBe(denial)
    expect(charges).toMatchObject([{ provider: 'fixture', model: 'test', usage: { totalTokens: 11 } }])
    expect(requests).toEqual(['model.example.org', 'www.bing.com'])
    const explicit = { query, model, provider: 'fixture-native' }
    const result = await service.search({ ...explicit, onUsage: (source, usage) => charges.push({ ...source, usage }) })
    expect(result).toMatchObject({ ok: true, quality: 'weak', provider: 'fixture-native' })
    expect(charges).toHaveLength(2)
    expect(result).not.toHaveProperty('modelUsage')
    expect(result).not.toHaveProperty('usageSource')
    expect(await service.search(explicit)).toMatchObject({ usageSource: { provider: 'fixture', model: 'test' }, modelUsage: { totalTokens: 11 } })
  })

  it.each(['WEB_URL_BLOCKED', 'WEB_BUSY', 'WEB_QUEUE_TIMEOUT', 'WEB_CANCELLED'] as const)('does not mask %s with a weak result or continue dispatching', async (code) => {
    const controller = new AbortController()
    const { service, requests } = fixture(['bing', 'duckduckgo', 'brave'], (url) => {
      if (url.includes('bing.com'))
        return page(url, bing)
      if (code === 'WEB_CANCELLED')
        controller.abort()
      throw new WebError(code)
    })
    const result = await service.search({ query, signal: controller.signal })
    expect(result).toMatchObject({ ok: false, code })
    expect(result).not.toHaveProperty('quality')
    expect(result.attempts).toHaveLength(code === 'WEB_URL_BLOCKED' ? 2 : 1)
    expect(requests).toEqual(['www.bing.com', 'html.duckduckgo.com'])
  })
})

describe('directed search routing', () => {
  it('keeps the user order and reads a single public directory only after weak or empty results', async () => {
    const { service, requests } = fixture(['bing', 'duckduckgo'], (url) => {
      if (url.includes('bing.com'))
        return page(url, bing)
      if (url.includes('duckduckgo.com'))
        return page(url, duck)
      expect(webRequestContext.getStore()!.preflight()).toBeGreaterThan(0)
      expect(url).toBe('https://docs.example.org/llms.txt')
      return page(url, '- [SQLite WAL checkpoint](/guide)\n- [SQLite WAL checkpoint](https://outside.example.org/guide)')
    })
    const input = { query: `site:example.org ${query}`, domains: ['DOCS.example.org'] }
    expect(await service.search(input)).toMatchObject({
      ok: true,
      provider: 'official',
      quality: 'strong',
      sources: [{ url: 'https://docs.example.org/guide' }],
      attempts: [{ provider: 'bing', code: 'WEB_DOMAIN_MISMATCH' }, { provider: 'duckduckgo', code: 'WEB_DOMAIN_MISMATCH' }, { provider: 'official', code: null }],
      availableProviders: ['bing', 'duckduckgo'],
    })
    expect(requests).toEqual(['www.bing.com', 'html.duckduckgo.com', 'docs.example.org'])
  })

  it('does not expose or run a standalone directory provider, or probe after strong results or for preferences', async () => {
    const { service, settings, requests } = fixture(['bing', 'duckduckgo'], url => page(url, url.includes('bing.com') ? bing : duck))
    const input = { query, domains: ['example.org'] }
    expect(await service.search({ ...input, provider: 'official' })).toMatchObject({ ok: false, code: 'WEB_PROVIDER_UNAVAILABLE', attempts: [], availableProviders: ['bing', 'duckduckgo'] })
    expect(await service.search({ ...input, provider: 'bing' })).toMatchObject({ provider: 'bing', quality: 'weak' })
    expect(await service.search(input)).toMatchObject({ provider: 'duckduckgo', quality: 'strong' })
    settings.search[1]!.enabled = false
    expect(await service.search({ query, preferredDomains: ['example.org'] })).toMatchObject({ provider: 'bing', quality: 'weak' })
    settings.search[0]!.enabled = false
    expect(await service.search(input)).toMatchObject({ ok: false, code: 'WEB_PROVIDER_UNAVAILABLE', attempts: [], availableProviders: [] })
    expect(requests).toEqual(['www.bing.com', 'www.bing.com', 'html.duckduckgo.com', 'www.bing.com'])
  })

  it('does not treat technical failures, challenges or denial as permission to visit the target', async () => {
    for (const status of [403, 429, 503]) {
      const { service, requests } = fixture(['bing'], url => page(url, 'Unavailable', status))
      expect(await service.search({ query, domains: ['docs.example.org'] })).toMatchObject({ ok: false })
      expect(requests).toEqual(['www.bing.com'])
    }
    const site = fixture(['bing'], (url) => {
      if (url.includes('bing.com'))
        return page(url, bing)
      throw Object.assign(new Error('denied'), { toolCallBlockReason: 'NETWORK_PERMISSION_DENIED' })
    })
    await expect(site.service.search({ query, domains: ['example.org'] })).rejects.toMatchObject({ toolCallBlockReason: 'NETWORK_PERMISSION_DENIED' })
    expect(site.requests).toEqual(['www.bing.com', 'example.org'])
  })

  it('discards late directory output if the underlying search service is turned off', async () => {
    const { service, settings } = fixture(['bing'], (url) => {
      if (url.includes('bing.com'))
        return page(url, bing)
      settings.search[0]!.enabled = false
      return page(url, '- [SQLite WAL checkpoint](/guide)')
    })
    const result = await service.search({ query, domains: ['example.org'] })
    expect(result).toMatchObject({ ok: false, code: 'WEB_PROVIDER_UNAVAILABLE', availableProviders: [] })
    expect(result).not.toHaveProperty('sources')
  })

  it.each([[403, 'WEB_ACCESS_DENIED'], [429, 'WEB_RATE_LIMITED'], [503, 'WEB_CHALLENGE'], [200, 'WEB_CHALLENGE']] as const)('stops at site rejection %s', async (status, code) => {
    const { service, requests } = fixture(['bing'], url => url.includes('bing.com') ? page(url, bing) : page(url, '<form id="challenge-form"></form>', status))
    const result = await service.search({ query, domains: ['docs.example.org'] })
    expect(result).toMatchObject({ ok: false, code, attempts: [{ provider: 'bing', code: 'WEB_DOMAIN_MISMATCH' }, { provider: 'official', code }] })
    expect(result).not.toHaveProperty('quality')
    expect(requests).toEqual(['www.bing.com', 'docs.example.org'])
  })

  it('omits unavailable models from recovery options when authentication is missing', async () => {
    const { service, models } = fixture(['native', 'bing'], url => page(url, '<h1>Unknown result</h1>'))
    models.getAuth = async () => undefined
    expect(await service.search({ query, model })).toMatchObject({ availableProviders: ['bing'], attempts: [{ provider: 'bing', code: 'WEB_INVALID_RESPONSE' }] })
  })

  it.each([[503, 'WEB_CHALLENGE'], [429, 'WEB_RATE_LIMITED']] as const)('honors verification headers on status %s without billing another provider', async (status, code) => {
    const site = fixture(['bing', 'tavily'], (url) => {
      const response = page(url, 'Access unavailable', status)
      response.headers.set('cf-mitigated', 'challenge')
      return response
    })
    expect(await site.service.search({ query, domains: ['docs.example.org'] })).toMatchObject({ ok: false, code })
    expect(site.requests).toEqual(['www.bing.com'])
  })

  it('only continues to free independent engines after a public engine challenge', async () => {
    const site = fixture(['bing', 'native', 'tavily', 'duckduckgo'], url =>
      url.includes('bing.com') ? page(url, '<title>Just a moment...</title>', 503) : page(url, duck))
    expect(await site.service.search({ query, model })).toMatchObject({
      ok: true,
      attempts: [{ provider: 'bing', code: 'WEB_CHALLENGE' }, { provider: 'duckduckgo', code: null }],
    })
    expect(site.requests).toHaveLength(2)
  })

  it('reserves empty quality for a true empty result or a hard domain mismatch', async () => {
    const { service } = fixture(['bing'], url => page(url, url.includes('bing.com') ? bing : ''))
    const domains = ['docs.example.org']
    expect(await service.search({ query, domains })).toMatchObject({ ok: false, quality: 'empty', code: 'WEB_EMPTY_CONTENT' })
    expect(await service.search({ query, domains, provider: 'bing' })).toMatchObject({ ok: false, quality: 'empty', code: 'WEB_DOMAIN_MISMATCH' })
    expect(await service.search({ query: `site:elsewhere.org ${query}`, domains })).toMatchObject({ ok: false, quality: 'empty', code: 'WEB_DOMAIN_MISMATCH', attempts: [] })
  })
})
