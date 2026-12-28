import type { PublicWebGet } from '../../../../shared/network/webTransport'
import { describe, expect, it } from 'vitest'
import { WebError } from '../../../../shared/network/webProtocol'
import { officialSiteSearch, officialSiteTarget } from '../officialSiteSearch'
import { webSearchScope } from '../webSearchScope'

const signal = new AbortController().signal
const mdnQuery = 'site:developer.mozilla.org AbortSignal.any() 官方文档'
const sqliteQuery = 'SQLite WAL automatic checkpoint site:sqlite.org'
const indexQuery = 'site:vuejs.org Vue 3.5 onWatcherCleanup 如何使用'

function target(query: string) {
  return officialSiteTarget(query, webSearchScope(query).domains)!
}

function resource(url: string, text: string, contentType = 'text/plain', status = 200) {
  return { url, status, bytes: new TextEncoder().encode(text), headers: new Headers({ 'content-type': contentType }) }
}

describe('official site targets', () => {
  it('requires one public DNS hostname from the hard scope, never a preferred host or keyword', () => {
    const query = 'MDN developer.mozilla.org AbortSignal.any'
    expect(officialSiteTarget(query, webSearchScope(query, undefined, ['developer.mozilla.org']).domains)).toBeUndefined()
    expect(officialSiteTarget(query, ['sqlite.org', 'developer.mozilla.org'])).toBeUndefined()
    for (const host of ['8.8.8.8', '127.1', '[::1]', 'localhost', 'docs.localhost', 'docs.local', 'docs.internal', 'docs.lan', 'docs.home.arpa', 'metadata.oraclecloud.com', 'docs.-invalid.org', 'docs.org:443', 'user@docs.org', 'docs.org/path'])
      expect(officialSiteTarget(query, [host])).toBeUndefined()
    expect(officialSiteTarget(query, ['developer.mozilla.org.example.net'])).toMatchObject({ kind: 'index', url: 'https://developer.mozilla.org.example.net/llms.txt' })
  })

  it('distinguishes search operators from quoted text and keeps dotted identifiers intact', () => {
    expect(target('"how to use site:developer.mozilla.org in search" CSS selectors')).toBeUndefined()
    expect(target('“example site:sqlite.org term”')).toBeUndefined()
    const query = 'site:developer.mozilla.org "logical OR"'
    expect(webSearchScope(query).domains).toEqual(['developer.mozilla.org'])
    expect(target(query)).toMatchObject({ kind: 'mdn' })
    const mdn = target('site:developer.mozilla.org ReadableStream.from static method')
    expect(mdn.url).toBe('https://developer.mozilla.org/en-US/search-index.json')
    expect(mdn.terms).toContain('readablestream.from')
    expect(target('site:sqlite.org database encoding 4096 bytes').url).toBe('https://www.sqlite.org/doclist.html')
  })

  it('does not widen exclusions, conflicting hosts, site paths or Boolean scope', () => {
    for (const query of [
      'watchers OR effects',
      'watchers | effects',
      '-site:vuejs.org watchers',
      'watchers -effects',
      'site:vuejs.org -site:docs.vuejs.org watchers',
      'site:vuejs.org site:vuejs.org watchers',
      'site:vuejs.org/guide watchers',
      'site:https://vuejs.org/api/ watchers',
      'site:other.org watchers',
      'site:vuejs.org',
    ]) {
      expect(officialSiteTarget(query, ['vuejs.org'])).toBeUndefined()
    }
    expect(officialSiteTarget('SITE:https://VueJS.org/ watchers', ['cn.vuejs.org'])).toMatchObject({ kind: 'index', url: 'https://cn.vuejs.org/llms.txt' })
    expect(officialSiteTarget('watchers', ['vuejs.org'])).toMatchObject({ kind: 'index', url: 'https://vuejs.org/llms.txt' })
  })
})

describe('official site search', () => {
  it('matches MDN entries locally without disclosing search terms and bounds the result', async () => {
    const documents = [
      { url: '/en-US/docs/Web/API/AbortSignal/any_static#examples', title: 'AbortSignal: any() static method' },
      { url: '/en-US/docs/Web/API/AbortSignal/any_static#examples', title: 'Duplicate' },
      { url: 'https://other.org/example', title: 'AbortSignal.any outside' },
      { url: 'javascript:alert(1)', title: 'AbortSignal.any' },
      { slug: 'web/api/abortsignal', title: 'Missing link' },
      { url: '/en-US/docs/Web/API/AbortSignal/any_static#syntax', title: 'Syntax' },
      ...Array.from({ length: 10 }, (_, i) => ({ url: `/en-US/docs/${i}`, title: `Signal ${'t'.repeat(500)}` })),
    ]
    const { sources } = await officialSiteSearch(async (url, _, limit, redirects) => {
      expect(url).toBe('https://developer.mozilla.org/en-US/search-index.json')
      expect(limit).toBe(2 * 1024 * 1024)
      expect(redirects).toBe('same-origin')
      return resource(url, JSON.stringify(documents), 'application/json')
    }, target(mdnQuery), signal)
    expect(sources).toHaveLength(8)
    expect(sources[0]).toEqual({ url: 'https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal/any_static#examples', title: 'AbortSignal: any() static method' })
    expect(sources[1]).toEqual({ url: 'https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal/any_static#syntax', title: 'Syntax' })
    expect(sources[2]!.title).toHaveLength(300)
  })

  it('matches the fixed SQLite document list and excludes navigation and foreign links', async () => {
    const html = `<html><title>List of Documents</title><body>
      <nav><a href="more.html">WAL</a></nav>
      <a href="undoredo.html">Automatic Undo/Redo With SQLite</a>
      <a href="walformat.html">WAL-mode File Format</a>
      <p><a href="wal.html">Write-Ahead Logging</a></p>
      <a href="//www.sqlite.org/wal.html">Duplicate</a>
      <a href="https://www.sqlite.org.evil.org/wal.html">WAL checkpoint</a>
      <a href="about.html">About</a><a href="search?page=2">Next</a>
    </body></html>`
    const endpoint = 'https://www.sqlite.org/doclist.html'
    expect(officialSiteTarget('WAL automatic checkpoint', ['www.sqlite.org'])).toMatchObject({ kind: 'sqlite', url: endpoint })
    const result = await officialSiteSearch(async (url) => {
      expect(url).toBe(endpoint)
      return resource(url, html, 'text/html')
    }, target(sqliteQuery), signal)
    expect(result.sources[0]).toEqual({ url: 'https://www.sqlite.org/wal.html', title: 'Write-Ahead Logging' })
    expect(result.sources.map(source => new URL(source.url).pathname)).toEqual(['/wal.html', '/undoredo.html', '/walformat.html'])
  })

  it('sends no query to an unknown site and ranks Markdown titles and paths locally', async () => {
    const requests: string[] = []
    const get: PublicWebGet = async (url, parent, limit, redirects) => {
      expect(redirects).toBe('same-origin')
      expect(parent).toBe(signal)
      expect(limit).toBe(1024 * 1024)
      requests.push(url)
      return resource(url, [
        '# Vue.js',
        '- [Creating a Vue Application](/guide/application.md)',
        '- [Unrelated](/docs/other.md): onWatcherCleanup',
        '- [Other](https://vuejs.org/guide/cleanup.md#usage): Existing description.',
        '- [Watchers {#watchers}](/guide/essentials/watchers.md)',
        '- [Duplicate](/guide/essentials/watchers.md)',
        '- [Watchers](//outside.org/watchers.md)',
        '- [Watchers](<https://outside.org/watchers.md>)',
        '- [Watchers](https://sub.vuejs.org/watchers.md)',
        '- [Watchers](http://vuejs.org/watchers.md)',
        '- [Watchers](https://user@vuejs.org/watchers.md)',
        '- [Watchers](https://vuejs.org:444/watchers.md)',
        '- [Watchers](javascript:alert(1))',
        '- [Watchers](blob:https://vuejs.org/123)',
      ].join('\n'))
    }
    const result = await officialSiteSearch(get, target(indexQuery), signal)
    expect(requests).toEqual(['https://vuejs.org/llms.txt'])
    expect(result).toEqual({ sources: [
      { url: 'https://vuejs.org/guide/essentials/watchers.md', title: 'Watchers' },
      { url: 'https://vuejs.org/guide/cleanup.md#usage', title: 'Other', snippet: 'Existing description.' },
    ] })
  })

  it('ranks across the index before applying the result limit; handles other identifiers and Chinese terms', async () => {
    const index = [
      ...Array.from({ length: 10 }, (_, i) => `- [Overview ${i}](/controllers/${i}.md)`),
      '- [useRouteController](reference.md#useRouteController)',
      '- [路由守卫](/guards)',
    ].join('\n')
    const get: PublicWebGet = async url => resource(url, index, 'text/markdown')
    const identifiers = await officialSiteSearch(get, target('site:docs.example.org v1.8 useRouteController()'), signal)
    expect(identifiers.sources).toHaveLength(8)
    expect(identifiers.sources[0]).toEqual({ title: 'useRouteController', url: 'https://docs.example.org/reference.md#useRouteController' })
    const chinese = await officialSiteSearch(get, target('site:docs.example.org 如何使用路由守卫'), signal)
    expect(chinese.sources).toEqual([{ title: '路由守卫', url: 'https://docs.example.org/guards' }])
  })

  it('rejects unrelated, empty, oversize, cross-origin and malformed responses', async () => {
    const index = target(indexQuery)
    for (const [body, code] of [
      ['', 'WEB_EMPTY_CONTENT'],
      ['- [Introduction](/intro.md): Watchers', 'WEB_EMPTY_CONTENT'],
      ['<html><title>Just a moment...</title></html>', 'WEB_CHALLENGE'],
      ['<form id="challenge-form"></form>', 'WEB_CHALLENGE'],
      ['<html><title>Access denied</title></html>', 'WEB_ACCESS_DENIED'],
      ['Too Many Requests', 'WEB_RATE_LIMITED'],
      ['x'.repeat(1024 * 1024 + 1), 'WEB_RESPONSE_TOO_LARGE'],
    ] as const) {
      await expect(officialSiteSearch(async url => resource(url, body), index, signal)).rejects.toMatchObject({ code })
    }
    await expect(officialSiteSearch(async url => resource(url, '- [API Reference](/api/index.md)'), target('site:vuejs.org getMissingAPI()'), signal)).rejects.toMatchObject({ code: 'WEB_EMPTY_CONTENT' })
    await expect(officialSiteSearch(async () => resource('https://other.org/llms.txt', '- [Watchers](/watchers)'), index, signal)).rejects.toMatchObject({ code: 'WEB_DOMAIN_MISMATCH' })
    await expect(officialSiteSearch(async url => resource(url, '{'), target(mdnQuery), signal)).rejects.toMatchObject({ code: 'WEB_INVALID_RESPONSE' })
    await expect(officialSiteSearch(async url => resource(url, '[]'), target(mdnQuery), signal)).rejects.toMatchObject({ code: 'WEB_EMPTY_CONTENT' })
  })

  it('preserves status errors and cancellation without retrying', async () => {
    const index = target(indexQuery)
    for (const [status, code] of [[401, 'WEB_ACCESS_DENIED'], [403, 'WEB_ACCESS_DENIED'], [429, 'WEB_RATE_LIMITED'], [503, 'WEB_HTTP_ERROR']] as const) {
      await expect(officialSiteSearch(async url => resource(url, '', 'text/plain', status), index, signal)).rejects.toMatchObject({ status, code })
    }
    const cancelled = new WebError('WEB_CANCELLED')
    const get: PublicWebGet = async () => {
      throw new Error('Unexpected request')
    }
    await expect(officialSiteSearch(get, index, AbortSignal.abort(cancelled))).rejects.toBe(cancelled)
    const denied = Object.assign(new Error('denied'), { toolCallBlockReason: 'NETWORK_PERMISSION_DENIED' })
    await expect(officialSiteSearch(async () => {
      throw denied
    }, index, signal)).rejects.toBe(denied)
  })
})
