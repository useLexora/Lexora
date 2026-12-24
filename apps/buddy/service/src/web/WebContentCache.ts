import type { Buffer } from 'node:buffer'
import type { BuddyDataPaths } from '../storage/BuddyDataPaths'
import type { SessionToolResults } from '../toolResults/SessionToolResults'
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { WebError } from '../../../shared/network/webProtocol'

export const WEB_PAGE_BYTES = 24 * 1024

export function webTextPage(bytes: Buffer, start = 0, pageBytes = WEB_PAGE_BYTES) {
  let end = Math.min(bytes.length, start + pageBytes)
  while (end < bytes.length && (bytes[end]! & 0xC0) === 0x80)
    end--
  return { content: bytes.subarray(start, end).toString('utf8'), end }
}

export function webTextWindow(bytes: Buffer, start: number, offset: number, pageBytes: number | undefined, cursor?: string) {
  const { content, end } = webTextPage(bytes, start, pageBytes)
  const outputTruncated = end < bytes.length
  return {
    content,
    offset,
    outputTruncated,
    ...(outputTruncated && { nextOffset: offset + content.length }),
    ...(cursor && { nextCursor: outputTruncated ? `${cursor.split(':', 1)[0]}:${end}` : null }),
  }
}

interface CachedPage {
  url: string
  fragments?: readonly string[]
  resultId: string
  provider: string
  acquisitionIncomplete: boolean
}

function matchesUrl(entry: CachedPage, url: string) {
  if (url === entry.url)
    return true
  const parsed = URL.parse(url)
  if (!parsed || (parsed.hash && !entry.fragments?.includes(parsed.hash)))
    return false
  parsed.hash = ''
  return parsed.href === entry.url
}

export class WebContentPages {
  readonly #results?: SessionToolResults
  readonly #entries = new Map<string, CachedPage>()

  constructor(results?: SessionToolResults) {
    this.#results = results
  }

  writer() {
    const writer = this.#results?.writer()
    return (url: string, text: string, end: number, provider: string, acquisitionIncomplete: boolean, fragments?: readonly string[]) => {
      const reference = writer?.saveText(text)
      if (!reference)
        throw new WebError('WEB_CACHE_FAILED')
      const id = randomUUID()
      this.#entries.set(id, { url, fragments, resultId: reference.resultId, provider, acquisitionIncomplete })
      if (this.#entries.size > 16)
        this.#entries.delete(this.#entries.keys().next().value!)
      return { nextCursor: `${id}:${end}`, resultId: reference.resultId }
    }
  }

  read(url: string, cursor: string, provider?: string) {
    const [id, offset] = cursor.split(':')
    const entry = id && this.#entries.get(id)
    const start = Number(offset)
    if (!entry || !matchesUrl(entry, url) || (provider && provider !== 'auto' && provider !== entry.provider)
      || cursor !== `${id}:${start}` || !Number.isSafeInteger(start) || start < 0) {
      throw new Error('WEB_CURSOR_INVALID_OR_EXPIRED')
    }
    if (!this.#results?.has(entry.resultId))
      throw new Error('WEB_CURSOR_INVALID_OR_EXPIRED')
    const bytes = this.#results.bytes(entry.resultId)
    if (start >= bytes.length || (bytes[start]! & 0xC0) === 0x80)
      throw new Error('WEB_CURSOR_INVALID_OR_EXPIRED')
    const { resultId, acquisitionIncomplete } = entry
    const page = webTextWindow(bytes, start, bytes.toString('utf8', 0, start).length, WEB_PAGE_BYTES, cursor)
    return { ok: true as const, url, resultId, provider: entry.provider, acquisitionIncomplete, contentPath: null, ...page }
  }
}

export interface WebCacheReceipt {
  readonly path: string
  readonly bytes: number
  readonly cleanup: 'completed' | 'failed'
  readonly removed: number
}

export class WebContentCache {
  readonly #paths: BuddyDataPaths
  readonly #pending = new Map<string, Promise<unknown>>()
  #disposing: Promise<void> | undefined

  constructor(paths: BuddyDataPaths) { this.#paths = paths }

  write(conversationId: string, content: string, signal?: AbortSignal): Promise<WebCacheReceipt> {
    if (this.#disposing)
      return Promise.reject(new Error('WEB_CACHE_STOPPED'))
    const previous = this.#pending.get(conversationId) ?? Promise.resolve()
    const result = previous.catch(() => {}).then(async () => {
      signal?.throwIfAborted()
      const directory = join(this.#paths.conversationDirectory(conversationId), 'web-cache')
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const path = join(directory, `${randomUUID()}.txt`)
      signal?.throwIfAborted()
      try {
        await writeFile(path, content, { mode: 0o600, flag: 'wx' })
      }
      catch (error) {
        if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'EEXIST')
          await unlink(path).catch(() => {})
        throw error
      }
      let removed = 0
      let cleanup: WebCacheReceipt['cleanup'] = 'completed'
      try {
        const entries = await readdir(directory, { withFileTypes: true })
        const files = await Promise.all(entries.filter(entry => entry.isFile() && /^[\da-f-]{36}\.txt$/.test(entry.name)).map(async (entry) => {
          const filePath = join(directory, entry.name)
          return { path: filePath, mtime: (await stat(filePath)).mtimeMs }
        }))
        const expired = files.filter(file => file.path !== path).sort((a, b) => b.mtime - a.mtime).slice(31)
        const results = await Promise.allSettled(expired.map(file => unlink(file.path)))
        removed = results.filter(result => result.status === 'fulfilled').length
        if (removed !== results.length)
          cleanup = 'failed'
      }
      catch { cleanup = 'failed' }
      return { path, bytes: new TextEncoder().encode(content).byteLength, removed, cleanup }
    })
    this.#pending.set(conversationId, result)
    void result.finally(() => {
      if (this.#pending.get(conversationId) === result)
        this.#pending.delete(conversationId)
    }).catch(() => {})
    return result
  }

  dispose(): Promise<void> {
    this.#disposing ??= Promise.allSettled([...this.#pending.values()]).then(() => {})
    return this.#disposing
  }
}
