import type { WebCapabilityOptions } from '../WebCapabilityService'
import type { WebFetchInput } from '../webToolInputs'
import { Buffer } from 'node:buffer'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { DEFAULT_WEB_SETTINGS, WebError } from '../../../../shared/network/webProtocol'
import { BuddyDataPaths } from '../../storage/BuddyDataPaths'
import { SessionToolResults } from '../../toolResults/SessionToolResults'
import { WebCapabilityService } from '../WebCapabilityService'
import { WEB_PAGE_BYTES, WebContentPages } from '../WebContentCache'
import { WebEvidence } from '../WebEvidence'
import { readWebTargets } from '../webReader'
import { fetchTargets } from '../webToolInputs'

const guide = 'https://example.org/guide?lang=zh'
const other = 'https://example.org/guide?lang=en'
const shell = '<html><body><script>load()</script></body></html>'
const article = `<html><body><main><h1>Intro</h1><p>${'段落😀'.repeat(880)}</p><h2 id="details">Details</h2><p>${'细节💡'.repeat(1000)}</p><h2 id="end">End</h2><p>Last paragraph.</p></main></body></html>`

function resource(url: string, html = article, status = 200) {
  return { url, bytes: new TextEncoder().encode(html), headers: new Headers({ 'content-type': 'text/html' }), status }
}

async function fixture(linux = true) {
  const root = await mkdtemp(join(tmpdir(), 'web-reader-'))
  const paths = new BuddyDataPaths(root)
  const lifetime = new AbortController()
  const owner = { branchId: 'main', actorId: 'actor', runId: 'run' }
  const results = new SessionToolResults({ signal: lifetime.signal, getOwner: () => owner })
  const evidence = new WebEvidence(results)
  const pages = linux ? new WebContentPages(results) : undefined
  const settings = structuredClone(DEFAULT_WEB_SETTINGS)
  const authorized: string[] = []
  const requests: string[] = []
  const remote: string[] = []
  const host: WebCapabilityOptions['host'] = {
    authorize: async (url) => { authorized.push(url) },
    get: async (url) => {
      requests.push(url)
      return resource(url)
    },
    render: async () => { throw new Error('Unexpected render') },
    providerFetch: async (_url, init) => {
      remote.push(typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body))
      return Response.json({ results: [{ url: guide, raw_content: 'Remote text' }], usage: { credits: 2 } })
    },
  }
  const service = new WebCapabilityService({
    host,
    paths,
    models: { getAuth: async () => undefined, completeSimple: async () => { throw new Error('Unexpected model') } },
    settings: { get: () => settings, getTavilyKey: async () => 'fixture-key' },
  })
  onTestFinished(async () => {
    lifetime.abort()
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  })
  const conversationId = 'task'
  const read = (input: WebFetchInput, signal?: AbortSignal) => readWebTargets({ service, conversationId, evidence, pages }, input, fetchTargets(input), signal)
  return { read, host, service, settings, evidence, results, owner, authorized, requests, remote, directory: paths.conversationDirectory(conversationId) }
}

function fetched(item: Awaited<ReturnType<typeof readWebTargets>>[number] | undefined) {
  if (!item?.ok || item.mode === 'snapshot')
    throw new Error('Expected acquired page')
  return item
}

describe('web reader', () => {
  it('shares a Linux body and absolute UTF-16 positions without sending fragments or exposing indexes', async () => {
    const { read, authorized, requests, results } = await fixture()
    const urls = [`${guide}#details`, `${guide}#end`, `${guide}#unknown`, guide]
    const items = (await read({ urls })).map(fetched)
    const [details, end, missing, first] = items
    expect(authorized).toEqual([guide])
    expect(requests).toEqual([guide])
    expect(items.map(item => item.url)).toEqual(urls)
    expect(items.map(item => item.anchorFound)).toEqual([true, true, false, undefined])
    expect(first).not.toHaveProperty('anchorFound')
    expect(items.filter(item => item.outline)).toHaveLength(1)
    expect(new Set(items.map(item => item.ref)).size).toBe(1)
    expect(new Set(items.map(item => item.resultId)).size).toBe(1)
    expect(items.reduce((bytes, item) => bytes + Buffer.byteLength(item.content), 0)).toBeLessThanOrEqual(WEB_PAGE_BYTES)
    const full = results.bytes(details!.resultId!).toString()
    for (const page of items) {
      expect(page).not.toHaveProperty('anchorOffsets')
      expect(page).not.toHaveProperty('fragmentPages')
      expect(page).not.toHaveProperty('hint')
      expect(Object.values(page)).not.toContain(undefined)
      expect(page.contentPath).toBeNull()
      expect(page.content).toBe(full.slice(page.offset, page.nextOffset))
      expect(page.content.isWellFormed()).toBe(true)
    }
    expect(details!.offset).toBe(full.indexOf('## Details'))
    expect(details!.nextOffset).toBe(details!.offset + details!.content.length)
    expect(end).toMatchObject({ offset: full.indexOf('## End'), outputTruncated: false })
    expect(end).not.toHaveProperty('nextOffset')
    expect(end!.nextCursor).toBeNull()
    expect(missing).toMatchObject({ content: first!.content, offset: 0, nextOffset: first!.nextOffset })
    const url = urls[0]!
    const cursor = details!.nextCursor!
    const ref = details!.ref!
    const offset = details!.nextOffset!
    const [tail] = await read({ url, cursor })
    expect(tail).toMatchObject({ mode: 'snapshot', offset, content: full.slice(offset), nextCursor: null })
    expect(tail).not.toHaveProperty('fragments')
    expect(tail).not.toHaveProperty('nextOffset')
    expect(await read({ ref, offset })).toMatchObject([{ mode: 'snapshot', offset, content: full.slice(offset) }])
    await expect(read({ url: `${other}#details`, cursor })).rejects.toThrow('WEB_CURSOR_INVALID_OR_EXPIRED')
    await expect(read({ url: `${guide}#not-requested`, cursor })).rejects.toThrow('WEB_CURSOR_INVALID_OR_EXPIRED')
    results.revoke(details!.resultId!)
    await expect(read({ url, cursor })).rejects.toThrow('WEB_CURSOR_INVALID_OR_EXPIRED')
    expect(await read({ ref, offset })).toMatchObject([{ code: 'WEB_REFERENCE_EXPIRED' }])
    expect(requests).toEqual([guide])
  })

  it('authorizes shared sources once, preserves each ref and separates query strings and batches on Desktop', async () => {
    const { read, evidence, requests, authorized, directory } = await fixture(false)
    const writer = evidence.writer()
    const refs = [`${guide}#end`, `${other}#details`, `${guide}#details`].map(url => writer.source(url)!)
    const items = (await read({ refs, provider: 'local' })).map(fetched)
    expect(items.map(item => item.sourceRef)).toEqual(refs)
    expect(authorized).toEqual([guide, other])
    expect(requests).toEqual([guide, other])
    expect(items[0]).toMatchObject({ ref: items[2]!.ref, contentPath: items[2]!.contentPath, content: expect.stringMatching(/^## End/) })
    expect(items[0]).not.toHaveProperty('nextOffset')
    expect(items[0]).not.toHaveProperty('nextCursor')
    expect(items[1]!.ref).not.toBe(items[2]!.ref)
    expect(items[1]!.contentPath).not.toBe(items[2]!.contentPath)
    expect(await readdir(join(directory, 'web-cache'))).toHaveLength(2)
    const saved = await readFile(items[2]!.contentPath!, 'utf8')
    expect(saved).toContain(`Source: ${guide}\n`)
    expect(saved).toContain('## End')
    const again = fetched((await read({ ref: refs[0] }))[0])
    expect(again.ref).not.toBe(items[0]!.ref)
    expect(requests).toEqual([guide, other, guide])
  })

  it('budgets doc: batches and only diagnoses invalid positions for live, owned snapshots', async () => {
    const { read, evidence, owner, authorized } = await fixture()
    const content = `# 文😀\n${'中'.repeat(5000)}`
    const refs = Array.from({ length: 4 }, () => evidence.writer().document({
      url: guide,
      title: 'Private title',
      content,
      contentType: 'text/markdown',
      handler: 'text',
      warnings: [],
      acquisitionIncomplete: false,
    })!.ref)
    const pages = await read({ refs })
    expect(pages.reduce((sum, page) => sum + (page.ok ? Buffer.byteLength(page.content) : 0), 0)).toBeLessThanOrEqual(WEB_PAGE_BYTES)
    for (const page of pages) {
      if (!page.ok)
        throw new Error('Expected snapshot')
      expect(page.content).toBe(content.slice(0, page.nextOffset))
    }
    const ref = refs[0]!
    expect(await read({ ref, section: 2 })).toMatchObject([{ code: 'WEB_SECTION_INVALID' }])
    expect(await read({ ref, offset: 4 })).toMatchObject([{ code: 'WEB_OFFSET_INVALID' }])
    expect(await read({ ref, offset: content.length + 1 })).toMatchObject([{ code: 'WEB_OFFSET_INVALID' }])
    owner.branchId = 'other'
    expect(await read({ ref, section: 2 })).toEqual([{ ok: false, provider: null, attempts: [], ref, code: 'WEB_REFERENCE_EXPIRED' }])
    expect(authorized).toEqual([])
  })

  it('locates rendered fragments and stops at a rendered shell or a missing local page', async () => {
    const { read, settings, host, remote } = await fixture()
    settings.fetch.remote = true
    const renders: string[] = []
    host.get = async url => resource(url, shell)
    host.render = async (url) => {
      renders.push(url)
      return { ok: true, url, html: renders.length === 1 ? article : shell }
    }
    const urls = [`${guide}#details`, `${guide}#end`]
    expect(await read({ urls })).toMatchObject([
      { ok: true, mode: 'render', anchorFound: true, content: expect.stringMatching(/^## Details/) },
      { ok: true, mode: 'render', anchorFound: true, content: expect.stringMatching(/^## End/) },
    ])
    expect(await read({ url: guide })).toMatchObject([{ code: 'WEB_PAGE_SHELL', mode: 'render' }])
    for (const status of [404, 410]) {
      host.get = async url => resource(url, '', status)
      expect(await read({ url: guide })).toMatchObject([{ code: 'WEB_PAGE_NOT_FOUND', mode: 'http', attempts: [{ status }] }])
    }
    host.get = async url => resource(url, '<html><head><title>404 Page Not Found</title></head><body>Missing</body></html>')
    expect(await read({ url: guide })).toMatchObject([{ code: 'WEB_PAGE_NOT_FOUND', mode: 'http' }])
    expect(renders).toEqual([guide, guide])
    expect(remote).toEqual([])
  })

  it('honors disabled rendering, explicit providers and remote opt-in, counting a shared extraction once', async () => {
    const { read, settings, host, remote } = await fixture()
    host.get = async url => resource(url, shell)
    settings.fetch.render = false
    const urls = [`${guide}#details`, `${guide}#end`]
    expect(await read({ url: urls[0] })).toMatchObject([{ code: 'WEB_RENDER_REQUIRED' }])
    expect(remote).toEqual([])
    settings.fetch.remote = true
    expect(await read({ url: urls[0], provider: 'local' })).toMatchObject([{ code: 'WEB_RENDER_REQUIRED' }])
    const items = (await read({ urls })).map(fetched)
    expect(items.map(item => item.usage)).toEqual([{ credits: 2, cost: null }, undefined])
    expect(items.map(item => item.anchorFound)).toEqual([false, false])
    expect(items[0]).toMatchObject({ provider: 'tavily', mode: 'remote', ref: items[1]!.ref })
    expect(items[0]).not.toHaveProperty('outline')
    expect(remote).toHaveLength(1)
    expect(JSON.parse(remote[0]!)).toMatchObject({ urls: [guide] })
    expect(remote[0]).not.toContain('#')
    host.providerFetch = async () => new Response(null, { status: 404 })
    expect(await read({ url: guide, provider: 'tavily' })).toMatchObject([{ code: 'WEB_HTTP_ERROR', mode: 'remote' }])
  })

  it.each(['denied', 'cancelled'])('aborts and drains shared work when a sibling is %s', async (reason) => {
    const { read, host, service } = await fixture()
    const denial = Object.assign(new Error('denied'), { toolCallBlockReason: 'NETWORK_PERMISSION_DENIED' })
    const started = Promise.withResolvers<void>()
    let stopped = false
    host.authorize = async (url) => {
      if (url === other) {
        await started.promise
        throw reason === 'denied' ? denial : new WebError('WEB_CANCELLED')
      }
    }
    host.get = async (_url, signal) => {
      started.resolve()
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      stopped = true
      throw signal.reason
    }
    const pending = read({ urls: [`${guide}#first`, other, `${guide}#second`] })
    if (reason === 'denied')
      await expect(pending).rejects.toBe(denial)
    else
      await expect(pending).rejects.toThrow('WEB_CANCELLED')
    expect(stopped).toBe(true)
    expect(service.snapshot.active).toEqual([])
  })
})
