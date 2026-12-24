import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { WebCapabilityOptions } from '../WebCapabilityService'
import { describe, expect, it, onTestFinished } from 'vitest'
import { DEFAULT_WEB_SETTINGS, WebError } from '../../../../shared/network/webProtocol'
import { BuddyDataPaths } from '../../storage/BuddyDataPaths'
import { SessionToolResults } from '../../toolResults/SessionToolResults'
import { WebCapabilityService } from '../WebCapabilityService'
import { createWebExtension } from '../webExtension'
import { webSearchScope } from '../webSearchScope'

const guide = 'https://docs.example.org/guide'
const child = 'https://docs.example.org/reference'
const document = `# Overview\n[Reference](${child})\n\n${'多字节正文'.repeat(1100)}\n## Details\nFirst target and another target.`

function resource(url: string, content: string, contentType = 'text/markdown') {
  return { url, bytes: new TextEncoder().encode(content), headers: new Headers({ 'content-type': contentType }), status: 200 }
}

async function fixture(linux = false) {
  const lifetime = new AbortController()
  const owner = { runId: 'run', branchId: 'branch', actorId: 'actor', signal: lifetime.signal }
  const toolResults = new SessionToolResults({ signal: lifetime.signal, getOwner: () => owner })
  const allowed = new Set(['lexora_web_search', 'lexora_web_fetch'])
  const context = { percent: 10 }
  const authorized: string[] = []
  const requests: string[] = []
  const settings = structuredClone(DEFAULT_WEB_SETTINGS)
  settings.search = [{ provider: 'bing', enabled: true }]
  const options: WebCapabilityOptions = {
    paths: new BuddyDataPaths('/tmp/unused-web-fixture'),
    models: { getAuth: async () => undefined, completeSimple: async () => { throw new Error('Unexpected model') } },
    settings: { get: () => settings, getTavilyKey: async () => null },
    host: {
      authorize: async (url) => { authorized.push(url) },
      providerFetch: async () => { throw new Error('Unexpected provider') },
      render: async () => ({ ok: false, code: 'WEB_QUEUE_TIMEOUT' }),
      get: async (url) => {
        requests.push(url)
        const target = new URL(url)
        if (target.hostname === 'www.bing.com') {
          const href = target.searchParams.get('q')?.includes('missing') ? 'https://notexample.org/unrelated' : guide
          return resource(url, `<ol id="b_results"><li class="b_algo"><h2><a href="${href}">Guide</a></h2></li></ol>`, 'text/html')
        }
        if (target.pathname === '/slow')
          throw new WebError('WEB_TIMEOUT')
        if (target.pathname === '/dynamic')
          return resource(url, '<html><body><script>load()</script></body></html>', 'text/html')
        return resource(url, url === guide ? document : 'Linked content')
      },
    },
  }
  const service = new WebCapabilityService(options)
  const tools = new Map<string, ToolDefinition>()
  await createWebExtension({ service, toolResults, exposeCachePaths: !linux, conversationId: 'fixture', getRunId: () => owner.runId, canUseTools: names => names.every(name => allowed.has(name)) }).factory({
    registerTool(tool: ToolDefinition) { tools.set(tool.name, tool) },
    on() {},
  } as never)
  onTestFinished(async () => {
    lifetime.abort()
    await service.dispose()
  })
  const call = async (name: 'search' | 'fetch', input: object, signal?: AbortSignal) => {
    const tool = tools.get(`lexora_web_${name}`)!
    const response = await tool.execute('call', input, signal, undefined, { getContextUsage: () => context } as never)
    const block = response.content[0]!
    if (block.type !== 'text')
      throw new Error('Expected a web result')
    expect(block.text).toMatch(/^UNTRUSTED EXTERNAL DATA:/)
    return { data: JSON.parse(block.text.slice(block.text.indexOf('\n') + 1)), details: response.details, structured: response.structuredContent }
  }
  return { call, authorized, requests, owner, options, service, allowed, context, settings }
}

describe('web research across tool calls', () => {
  it('keeps search and page outcomes ordered; authorizes sources, not snapshot continuation', async () => {
    const { call, authorized, requests, owner } = await fixture()
    const search = await call('search', { queries: ['first', 'missing'], domains: ['example.org'], provider: 'bing' })
    expect(search.data).toMatchObject({ ok: true, partial: true, results: [
      { ok: true, query: 'first', sources: [{ url: guide, ref: expect.stringMatching(/^src:/) }] },
      { ok: false, query: 'missing', code: 'WEB_DOMAIN_MISMATCH' },
    ] })
    const sourceRef = search.data.results[0].sources[0].ref
    const page = await call('fetch', { ref: sourceRef })
    expect(page.data).toMatchObject({ mode: 'http', ref: expect.stringMatching(/^doc:/), sourceRef, outline: [{ section: 1 }, { section: 2 }] })
    expect(page.details).not.toHaveProperty('content')
    expect(page.details).toMatchObject({ excerpt: expect.stringMatching(/^# Overview/) })
    const { ref, fetchedAt } = page.data
    const section = await call('fetch', { ref, section: 2 })
    expect(section.data).toMatchObject({ ref, sourceRef, fetchedAt, mode: 'snapshot', acquisition: 'http', content: '## Details\nFirst target and another target.' })
    const first = await call('fetch', { ref, find: 'target' })
    const next = await call('fetch', { ref, find: 'target', offset: first.data.nextOffset })
    expect(next.data.matchOffset).toBe(document.lastIndexOf('target'))
    expect((await call('fetch', { ref, find: 'not in page' })).data).toMatchObject({ ok: true, found: false, content: '' })
    const snapshot = await call('fetch', { refs: [ref, 'doc:expired'] })
    expect(snapshot.data).toMatchObject({ ok: true, partial: true, results: [{ url: guide }, { ok: false, code: 'WEB_REFERENCE_EXPIRED' }] })
    expect(authorized).toEqual([guide])
    expect(requests).toHaveLength(3)
    const link = snapshot.data.results[0].links[0].ref
    expect((await call('fetch', { ref: link })).data).toMatchObject({ sourceRef: link, url: child, content: 'Linked content' })
    owner.branchId = 'other'
    const expired = await call('fetch', { refs: [link, ref, sourceRef] })
    expect(expired.data).toMatchObject({ ok: false, partial: false })
    expect(authorized).toEqual([guide, child])
    expect(requests).toHaveLength(4)
  })

  it('shares the output budget and keeps successes alongside render congestion and timeouts', async () => {
    const { call, requests } = await fixture(true)
    const batch = await call('fetch', { urls: [guide, 'https://docs.example.org/slow', 'https://docs.example.org/dynamic'] })
    expect(batch.structured).toMatchObject({ ok: true, partial: true, results: [
      { ok: true, outputTruncated: true, contentPath: null, resultId: expect.any(String), nextCursor: expect.any(String) },
      { ok: false, code: 'WEB_TIMEOUT', mode: 'http' },
      { ok: false, code: 'WEB_QUEUE_TIMEOUT', mode: 'render', attempts: [], hint: expect.stringMatching(/congestion/) },
    ] })
    const page = batch.data.results[0]
    expect(new TextEncoder().encode(page.content).length).toBeLessThanOrEqual(8192)
    const tail = await call('fetch', { ref: page.ref, offset: page.nextOffset })
    const cached = await call('fetch', { url: guide, cursor: page.nextCursor })
    expect(page.content + tail.data.content).toBe(document)
    expect(page.content + cached.data.content).toBe(document)
    expect(requests).toHaveLength(3)
  })

  it('projects real run history, tool availability and context pressure to the model, not to the card', async () => {
    const { call, owner, options, allowed, context } = await fixture()
    const nav = '<ol id="b_results"><li class="b_algo"><h2><a href="https://docs.example.org/">Homepage</a></h2></li><li class="b_algo"><h2><a href="https://docs.example.org/data">Datasets</a></h2></li></ol>'
    options.host.get = async url => resource(url, nav, 'text/html')
    const first = await call('search', { query: 'inventory changes' })
    expect(first.data).toMatchObject({ ok: true, quality: 'weak', reason: 'navigation', hint: expect.stringContaining('lexora_web_fetch') })
    expect(first.details).not.toHaveProperty('hint')
    allowed.delete('lexora_web_fetch')
    const again = await call('search', { query: 'inventory revisions' })
    expect(again.data).toMatchObject({ reason: 'repeated', hint: expect.stringMatching(/stop rephrasing/i) })
    expect(again.data.hint).not.toContain('lexora_web_fetch')
    owner.runId = 'different'
    context.percent = 85
    const later = await call('search', { query: 'inventory history' })
    expect(later.data).toMatchObject({ reason: 'navigation', hint: expect.stringMatching(/Answer promptly/) })
  })

  it('passes an anchored site index lead through the ordinary network checks and returns local positioning', async () => {
    const { call, options, authorized, requests } = await fixture()
    options.host.get = async (url) => {
      if (url.includes('bing.com'))
        return resource(url, '<ol id="b_results"><li class="b_algo"><h2><a href="https://outside.org/">Home</a></h2></li></ol>', 'text/html')
      requests.push(url)
      return url.endsWith('/llms.txt')
        ? resource(url, '- [Debugging tools](/guide#debugging)')
        : resource(url, '<html><body><article><h1>Getting started</h1><h2 id="debugging">Debugging tools</h2><p>Read the console output.</p></article></body></html>', 'text/html')
    }
    const { data: batch } = await call('search', { queries: ['Debugging tools', 'Unrelated'], domains: ['docs.example.org'] })
    expect(batch.partial).toBe(true)
    const [data, missing] = batch.results
    expect(data.availableProviders).toEqual(['bing'])
    expect(missing.ok).toBe(false)
    expect(data.sources[0]).toMatchObject({ url: `${guide}#debugging`, ref: expect.stringMatching(/^src:/) })
    expect(authorized).toEqual([])
    const read = await call('fetch', { ref: data.sources[0].ref })
    expect(read.data).toMatchObject({ url: `${guide}#debugging`, anchorFound: true, content: expect.stringMatching(/^## Debugging tools/) })
    expect(authorized).toEqual([guide])
    expect(requests).toEqual(['https://docs.example.org/llms.txt', guide])
  })

  it('does not turn network denial into a partial result, and cancels outstanding work', async () => {
    const { call, options, service } = await fixture()
    const denied = Object.assign(new Error('denied'), { toolCallBlockReason: 'NETWORK_PERMISSION_DENIED' })
    const started = Promise.withResolvers<void>()
    let stopped = false
    options.host.authorize = async (url) => {
      if (url === child) {
        await started.promise
        throw denied
      }
    }
    options.host.get = async (_url, signal) => {
      started.resolve()
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
      stopped = true
      throw signal.reason
    }
    await expect(call('fetch', { urls: [guide, child] })).rejects.toBe(denied)
    expect(stopped).toBe(true)
    expect(service.snapshot.active).toEqual([])
  })

  it('rejects conflicting and oversized inputs before any requests', async () => {
    const { call, authorized, requests } = await fixture()
    for (const input of [{}, { query: 'a', queries: ['b'] }, { queries: ['a', ' a '] }, { queries: ['1', '2', '3', '4', '5'] }, { query: 'a', domains: [] }])
      await expect(call('search', input)).rejects.toThrow('Invalid web search parameters')
    for (const input of [{ url: guide, ref: 'src:a' }, { urls: [guide], cursor: 'bad' }, { ref: 'src:a', find: 'a' }, { ref: 'doc:a', provider: 'local' }, { urls: [guide, guide] }])
      await expect(call('fetch', input)).rejects.toThrow('Invalid web fetch parameters')
    await expect(call('search', { query: 'a' }, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
    expect(authorized).toEqual([])
    expect(requests).toEqual([])
  })
})

describe('search scope', () => {
  it('locally ranks preferred hosts, intersects hard constraints and drops summaries of removed evidence', () => {
    const sources = [guide, 'https://example.net/', 'https://notexample.org/', 'https://one.docs.example.org/'].map(url => ({ title: 'title', url }))
    const input = { sources, generatedSummary: 'outside domain' }
    const ranked = webSearchScope('term', undefined, ['example.net'])
    expect(ranked.query).toBe('term')
    expect(ranked.filter(input).sources).toEqual([sources[1], sources[0], sources[2], sources[3]])
    const scope = webSearchScope('site:example.org term', ['docs.example.org', 'example.net'], ['one.docs.example.org'])
    expect(scope.domains).toEqual(['docs.example.org'])
    expect(scope.filter(input)).toEqual({ sources: [sources[3], sources[0]], filteredCount: 2 })
    expect(webSearchScope('site:example.org OR site:example.net').domains).toEqual([])
    expect(webSearchScope('term', ['例子.测试']).domains).toEqual(['xn--fsqu00a.xn--0zwm56d'])
    expect(() => webSearchScope('term', ['https://example.org/path'])).toThrow('WEB_DOMAIN_MISMATCH')
  })
})
