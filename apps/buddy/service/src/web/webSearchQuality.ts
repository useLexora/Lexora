import type { WebSearchWeakReason } from '../../../shared/network/webProtocol'
import type { WebSearchSource } from './webSearchBackends'

interface SearchSample {
  provider: string
  domains: readonly string[]
  query: string
  sources: readonly WebSearchSource[]
}

export type WebSearchQuality = { quality: 'strong' } | { quality: 'weak', reason: WebSearchWeakReason }

export class WebSearchHistory {
  readonly #queries = new Map<string, string>()

  repeated({ provider, domains, query, sources }: SearchSample) {
    const urls = sources.map(source => source.url)
    if (new Set(urls.map(url => url.split('#', 1)[0])).size < 2)
      return false
    const key = JSON.stringify([provider, [...domains].sort(), urls])
    const previous = this.#queries.get(key)
    this.#queries.delete(key)
    this.#queries.set(key, query)
    if (this.#queries.size > 32)
      this.#queries.delete(this.#queries.keys().next().value!)
    return previous !== undefined && previous !== query
  }
}

function navigationOnly({ url, snippet }: WebSearchSource) {
  const { pathname, search, hash } = new URL(url)
  if (search || hash)
    return false
  return /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:(?:index(?:\.(?:html?|php))?|home|about|contact|sitemap|search|docs?|support|help|data|publications|(?:log|sign)[-_]?in)\/?)?$/i.test(pathname)
    || (/^\/[^/]+\/$/.test(pathname) && /\btable of contents\b|目录/i.test(snippet?.slice(0, 80) ?? ''))
}

function mostlyNavigation(sources: readonly WebSearchSource[], terms: string[]) {
  const top = sources.slice(0, 5)
  if (top.filter(navigationOnly).length <= top.length / 2)
    return false
  const hosts = top.map(source => new URL(source.url).hostname.split('.'))
  const specific = [...new Set(terms)].filter(term => hosts.filter(host => host.includes(term)).length <= top.length / 2)
  return sources.every((source) => {
    if (navigationOnly(source))
      return true
    const text = `${source.title} ${new URL(source.url).pathname} ${source.snippet ?? ''}`.normalize('NFKC').toLowerCase()
    const matches = specific.filter(term => text.includes(term)).length
    return !source.cited && matches < Math.min(2, specific.length)
  })
}

function missingIdentifier(raw: string, sources: readonly WebSearchSource[]) {
  const identifiers = raw.match(/\b[a-zA-Z]*[a-z][A-Z][a-zA-Z\d]{2,}\b/g)
  if (!identifiers || sources.length < 3 || sources.filter(source => source.snippet).length < sources.length / 2)
    return false
  const text = sources.map(source => `${source.title} ${source.url} ${source.snippet ?? ''}`).join(' ').toLowerCase()
  return !sources.some(source => source.cited) && identifiers.every(identifier => !text.includes(identifier.toLowerCase()))
}

function unrelated(source: WebSearchSource, terms: string[], chinese: boolean) {
  if (source.cited)
    return false
  const text = `${source.title} ${source.snippet ?? ''}`.normalize('NFKC').toLowerCase()
  const comparable = chinese
    ? (text.match(/\p{Script=Han}/gu)?.length ?? 0) >= 4
    : !/\p{Script=Han}/u.test(text) && (text.match(/[a-z]{3,}/g)?.length ?? 0) >= 4
  const evidence = `${text} ${source.url.replace(/^https?:\/\//, '').toLowerCase()}`
  return comparable && !terms.some(term => evidence.includes(term))
}

export function webSearchQuality(sample: SearchSample, history?: WebSearchHistory): WebSearchQuality {
  const raw = sample.query.normalize('NFKC').replace(/(?:^|\s)-?site:\S+/gi, ' ').replace(/\s+/g, ' ').trim()
  const query = raw.toLowerCase()
  if (/(?:官网|首页|主页|网站入口|登录|导航)(?:地址|链接|入口|页面)?[？?。! ]*$|\b(?:home(?:page)?|website|official site|(?:log|sign)[ -]?in)[?.! ]*$/i.test(query))
    return { quality: 'strong' }

  const repeated = sample.provider !== 'official' && !sample.sources.some(source => source.cited) && history?.repeated({ ...sample, query })
  const words = (query.match(/[a-z][a-z\d]+/g) ?? []).filter(word => !/^(?:of|the|and|or|for|to|in|is|are|on|how|what|when|where|why|does)$/.test(word))
  const han = Array.from(query.matchAll(/(?=(\p{Script=Han}{2}))/gu), match => match[1]!)
  const versions = query.match(/\d+(?:\.\d+)+/g) ?? []
  const terms = [...words, ...han, ...versions]
  const topical = versions.length > 0 || /[a-z][A-Z][a-z]{2,}/.test(raw) || han.length >= 2
    || (han.length > 0 && words.length > 0) || (words.length >= 2 && words.some(word => word.length >= 4))
  const exactTitle = terms.length > 0 && sample.sources.some((source) => {
    const title = source.title.normalize('NFKC').toLowerCase()
    return terms.every(term => title.includes(term))
  })
  if (exactTitle)
    return { quality: 'strong' }
  if (repeated)
    return { quality: 'weak', reason: 'repeated' }
  if (topical && mostlyNavigation(sample.sources, terms))
    return { quality: 'weak', reason: 'navigation' }
  if (topical && (sample.sources.every(source => unrelated(source, terms, han.length > 0)) || missingIdentifier(raw, sample.sources)))
    return { quality: 'weak', reason: 'off_topic' }
  return { quality: 'strong' }
}
