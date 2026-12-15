import type { Buffer } from 'node:buffer'
import type { BuddyDataPaths } from '../storage/BuddyDataPaths'
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const PAGE_BYTES = 24 * 1024

export function webTextPage(bytes: Buffer, start = 0) {
  let end = Math.min(bytes.length, start + PAGE_BYTES)
  while (end < bytes.length && (bytes[end]! & 0xC0) === 0x80)
    end--
  return { content: bytes.subarray(start, end).toString('utf8'), end }
}

export class WebContentPages {
  readonly #entries = new Map<string, { url: string, bytes: Buffer, provider: string, acquisitionIncomplete: boolean }>()
  #size = 0

  save(url: string, bytes: Buffer, start: number, provider: string, acquisitionIncomplete: boolean) {
    const id = randomUUID()
    this.#entries.set(id, { url, bytes, provider, acquisitionIncomplete })
    this.#size += bytes.length
    for (const [key, entry] of this.#entries) {
      if (this.#entries.size <= 16 && this.#size <= 8 * 1024 * 1024)
        break
      this.#size -= entry.bytes.length
      this.#entries.delete(key)
    }
    return `${id}:${start}`
  }

  read(url: string, cursor: string, provider?: string) {
    const [id, offset] = cursor.split(':')
    const entry = id && this.#entries.get(id)
    const start = Number(offset)
    if (!entry || url !== entry.url || (provider && provider !== 'auto' && provider !== entry.provider)
      || cursor !== `${id}:${start}` || !Number.isSafeInteger(start) || start < 0 || start >= entry.bytes.length || (entry.bytes[start]! & 0xC0) === 0x80) {
      throw new Error('WEB_CURSOR_INVALID_OR_EXPIRED')
    }
    const { content, end } = webTextPage(entry.bytes, start)
    const outputTruncated = end < entry.bytes.length
    return { ok: true as const, url, provider: entry.provider, acquisitionIncomplete: entry.acquisitionIncomplete, content, contentPath: null, outputTruncated, nextCursor: outputTruncated ? `${id}:${end}` : null }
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
