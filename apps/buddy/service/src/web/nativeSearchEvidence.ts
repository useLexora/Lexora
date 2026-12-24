import type { WebSearchResponse, WebSearchSource } from './webSearchBackends'
import { WebError } from '../../../shared/network/webProtocol'
import { searchSourceUrl } from './webSearchBackends'

const SOURCE_LIMIT = 12
const CANDIDATE_LIMIT = 40

export class NativeSearchEvidence {
  readonly #citations = new Map<string, WebSearchSource>()
  readonly #candidates = new Map<string, WebSearchSource>()
  #citationsTruncated = false

  add(source: Record<string, unknown> | undefined, kind: 'candidate' | 'citation'): void {
    if (typeof source?.url !== 'string')
      return
    const url = searchSourceUrl(source.url)
    if (!url)
      return
    const key = url.split('#', 1)[0]!
    const existing = this.#citations.get(key) ?? this.#candidates.get(key)
    const promote = kind === 'citation' && !existing?.cited
    if (promote && this.#citations.size >= SOURCE_LIMIT) {
      this.#citationsTruncated = true
      return
    }
    if (!promote && !existing && this.#candidates.size >= CANDIDATE_LIMIT)
      return

    const hostname = new URL(url).hostname
    const entry: WebSearchSource = existing ?? { url, title: hostname }
    const title = typeof source.title === 'string' ? source.title.trim() : ''
    if (title && title !== hostname && title !== key && title !== url && title !== source.url.trim() && (promote || entry.title === hostname))
      entry.title = title.slice(0, 300)
    const snippet = typeof source.snippet === 'string' ? source.snippet.trim() : ''
    if (snippet && (promote || !entry.snippet))
      entry.snippet = snippet.slice(0, 1500)
    if (promote) {
      entry.cited = true
      entry.url = url
      this.#candidates.delete(key)
      this.#citations.set(key, entry)
    }
    else if (!existing) {
      this.#candidates.set(key, entry)
    }
  }

  result(): Pick<WebSearchResponse, 'sources' | 'citationsTruncated'> {
    const sources = [...this.#citations.values(), ...this.#candidates.values()].slice(0, SOURCE_LIMIT)
    if (!sources.length)
      throw new WebError('WEB_EMPTY_CONTENT')
    return { sources, ...(this.#citationsTruncated ? { citationsTruncated: true } : {}) }
  }
}
