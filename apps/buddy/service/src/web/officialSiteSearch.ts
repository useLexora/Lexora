import type { PublicWebGet, WebResource } from '../../../shared/network/webTransport'
import type { WebSearchResponse, WebSearchSource } from './webSearchBackends'
import { isIP } from 'node:net'
import { domainToASCII } from 'node:url'
import { parseHTML } from 'linkedom'
import { z } from 'zod'
import { publicWebUrl } from '../../../platform/network/publicWebTransport'
import { WebError } from '../../../shared/network/webProtocol'
import { requireWebSuccess } from '../../../shared/network/webTransport'
import { decodeWebText } from './webContent'
import { searchOperators } from './webSearchScope'

interface OfficialTarget {
  kind: 'mdn' | 'sqlite' | 'index'
  url: string
  terms: string[]
}

const MAX_BYTES = 1024 * 1024
const MAX_RESULTS = 8
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
const noise = /^(?:v?\d.*|and|the|for|how|what|when|does|use|using|on|of|to|in|is|an|official|docs?|documentation|version|latest|mdn|如何|使用|什么|官方|官网|文档|版本|最新|查询)$/i

function searchWords(query: string, host: string) {
  const brand = host.split('.').at(-2)?.replace(/js$/, '')
  const words = query.split(/(\w+(?:\.\w+)*)/)
    .flatMap((part, index) => index % 2 ? [part] : [...segmenter.segment(part)].filter(word => word.isWordLike).map(word => word.segment))
    .filter(word => word.length > 1 && !noise.test(word))
  const specific = words.filter(word => word.toLowerCase().replace(/\.?js$/, '') !== brand)
  const identifiers = specific.filter(word => /[a-z\d][A-Z]|\w[._]\w/.test(word))
  return [...new Set(identifiers.length ? identifiers : specific.length ? specific : words)].slice(0, 16)
}

function splitIdentifier(value: string) {
  return value.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
}

export function officialSiteTarget(query: string, domains: readonly string[]): OfficialTarget | undefined {
  const host = domains[0]
  if (domains.length !== 1 || !host || host.length > 253 || isIP(host) || /\.(?:localdomain|intranet|private|corp|home)$/.test(host)
    || host.split('.').some(label => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label))) {
    return
  }
  const site = searchOperators(query).match(/(?:^|\s)site:(?:https?:\/\/)?([\p{L}\p{N}\p{M}.-]+)\/?(?=\s|$)/iu)
  if (site) {
    const domain = domainToASCII(site[1]!.replace(/\.$/, ''))
    if (!domain.includes('.') || (host !== domain && !host.endsWith(`.${domain}`)))
      return
    query = `${query.slice(0, site.index)} ${query.slice(site.index! + site[0].length)}`
  }
  if (/\bsite\s*:/i.test(query) || /\b(?:or|not)\b|\||(?:^|\s)-/i.test(searchOperators(query)))
    return
  let url: URL
  try {
    url = publicWebUrl(`https://${host}/llms.txt`)
  }
  catch { return }
  if (url.hostname !== host)
    return
  const kind = host === 'developer.mozilla.org' ? 'mdn' : host === 'sqlite.org' || host === 'www.sqlite.org' ? 'sqlite' : 'index'
  if (kind === 'mdn')
    url = new URL('https://developer.mozilla.org/en-US/search-index.json')
  if (kind === 'sqlite')
    url = new URL('https://www.sqlite.org/doclist.html')
  const words = searchWords(query, host)
  if (!words.length)
    return
  const parts = words.flatMap(word => splitIdentifier(word).split(/[\s._]+/))
    .filter(word => word.length > 1 && !noise.test(word) && !/^(?:api|get|set|has)$/i.test(word))
  const terms = [...words, ...parts].map(word => word.toLowerCase())
  return { kind, url: url.href, terms: [...new Set(terms)] }
}

const mdnDocument = z.object({ url: z.string(), title: z.string() })

function* mdnSources(text: string): Generator<WebSearchSource> {
  let data: unknown
  try {
    data = JSON.parse(text)
  }
  catch { throw new WebError('WEB_INVALID_RESPONSE') }
  if (!Array.isArray(data))
    throw new WebError('WEB_INVALID_RESPONSE')
  for (const item of data) {
    const entry = mdnDocument.safeParse(item)
    if (entry.success && entry.data.url.startsWith('/en-US/docs/'))
      yield entry.data
  }
}

function* sqliteSources(document: ReturnType<typeof parseHTML>['document']): Generator<WebSearchSource> {
  for (const anchor of document.querySelectorAll('a[href]')) {
    if (anchor.closest('nav, header, footer, form, .menu, .submenu'))
      continue
    const url = anchor.getAttribute('href')!
    const title = anchor.textContent?.trim()
    if (title && /\.html(?:#.*)?$/i.test(url))
      yield { url, title }
  }
}

function* indexSources(text: string): Generator<WebSearchSource> {
  for (const line of text.split('\n')) {
    if (line.length > 8192)
      continue
    const link = line.trim().match(/^(?:[-*+]\s+)?\[([^\]]+)\]\((\S+)\)(?:\s*:(.*))?$/)
    if (link) {
      const url = link[2]!.replace(/^<([^<>]+)>$/, '$1')
      if (!/[<>]/.test(url))
        yield { url, title: link[1]!.replace(/\s*\{#[^}]+\}$/, ''), snippet: link[3] }
    }
  }
}

function indexScore(terms: string[], title: string, url: URL) {
  const path = url.pathname + url.hash
  let decoded: string
  try {
    decoded = decodeURIComponent(path)
  }
  catch { return 0 }
  const score = (value: string) => {
    const text = value.toLowerCase()
    const expanded = splitIdentifier(value).toLowerCase()
    const tokens = new Set(`${text} ${expanded}`.match(/[\p{L}\p{N}]+/gu))
    return terms.filter(term => /\p{Script=Han}/u.test(term) ? text.includes(term) : tokens.has(term) || tokens.has(`${term}s`)).length
  }
  const stem = decoded.match(/\/([^/#]+)\.(?:html?|md)(?:#.*)?$/i)?.[1]?.toLowerCase()
  const exactPage = stem && terms.some(term => stem === term || stem === `${term}s`)
  return score(title) * 2 + score(decoded) + (exactPage ? 2 : 0)
}

function responseSources(resource: WebResource, kind: OfficialTarget['kind']) {
  const type = resource.headers.get('content-type') ?? ''
  const text = decodeWebText(resource.bytes, type).trim()
  if (!text)
    throw new WebError('WEB_EMPTY_CONTENT')
  const html = kind === 'sqlite' || /text\/html/i.test(type) || text.startsWith('<') ? parseHTML(text).document : null
  const heading = html?.querySelector('title, h1')?.textContent?.trim() || html?.querySelector('body')?.textContent?.trim() || text
  if (html?.querySelector('#challenge-form, #cf-challenge-running, #captcha-form, form[action*="captcha"], .g-recaptcha')
    || /^(?:just a moment|verify (?:that )?you are human|security verification|captcha|robot check)/i.test(heading)) {
    throw new WebError('WEB_CHALLENGE')
  }
  if (/^(?:too many requests|rate limit exceeded)/i.test(heading))
    throw new WebError('WEB_RATE_LIMITED')
  if (html?.querySelector('input[type="password"]') || /^(?:access denied|forbidden)/i.test(heading))
    throw new WebError('WEB_ACCESS_DENIED')
  if (html) {
    if (kind !== 'sqlite')
      throw new WebError('WEB_INVALID_RESPONSE')
    return sqliteSources(html)
  }
  return kind === 'mdn' ? mdnSources(text) : indexSources(text)
}

export async function officialSiteSearch(get: PublicWebGet, target: OfficialTarget, signal: AbortSignal, directories?: Map<string, Promise<WebResource>>): Promise<WebSearchResponse> {
  signal.throwIfAborted()
  const limit = target.kind === 'mdn' ? 2 * MAX_BYTES : MAX_BYTES
  let pending = directories?.get(target.url)
  if (!pending) {
    pending = get(target.url, signal, limit, 'same-origin')
    directories?.set(target.url, pending)
  }
  const resource = await pending
  signal.throwIfAborted()
  if (resource.bytes.byteLength > limit)
    throw new WebError('WEB_RESPONSE_TOO_LARGE')
  requireWebSuccess(resource.status, resource.headers, resource.bytes)
  const base = URL.parse(resource.url)
  if (!base || base.origin !== new URL(target.url).origin || base.protocol !== 'https:' || base.username || base.password)
    throw new WebError('WEB_DOMAIN_MISMATCH')
  const ranked = new Map<string, { source: WebSearchSource, score: number }>()
  for (const item of responseSources(resource, target.kind)) {
    const title = item.title.replace(/\s+/g, ' ').trim().slice(0, 300)
    const url = URL.parse(item.url, base)
    if (!title || !url || url.protocol !== 'https:' || url.origin !== base.origin || url.username || url.password
      || url.href.length > 4096 || url.pathname === base.pathname) {
      continue
    }
    const score = indexScore(target.terms, title, url)
    if (score <= (ranked.get(url.href)?.score ?? 0))
      continue
    const snippet = item.snippet?.replace(/\s+/g, ' ').trim().slice(0, 1500)
    ranked.set(url.href, { source: { title, url: url.href, ...(snippet && { snippet }) }, score })
  }
  if (!ranked.size)
    throw new WebError('WEB_EMPTY_CONTENT')
  return { sources: [...ranked.values()].sort((a, b) => b.score - a.score).slice(0, MAX_RESULTS).map(entry => entry.source) }
}
