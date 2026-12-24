import { Buffer, isUtf8 } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { readTextMaterialPage, TEXT_MATERIAL_READ_MAX_BYTES, TEXT_MATERIAL_READ_MAX_UNITS } from '../../../shared/conversation/textMaterialRead'
import { detectReadingImageMime } from '../images/detectReadingImageMime'

export const MAX_TOOL_RESULT_BYTES = 32 * 1024 * 1024
const MAX_SESSION_BYTES = 64 * 1024 * 1024
const MAX_SESSION_RESULTS = 256
const TTL = 30 * 60 * 1000

interface ResultOwner {
  runId: string
  branchId?: string | null
  actorId?: string | null
  signal?: AbortSignal
}

interface SessionToolResultOptions {
  signal: AbortSignal
  getOwner: () => ResultOwner | null | undefined
}

interface ResultIdentity {
  readonly resultId: string
  readonly sizeBytes: number
  readonly mimeType: string
}

export type TextResultReference = ResultIdentity & { readonly kind: 'text', readonly length: number }
export type ToolResultReference = TextResultReference | (ResultIdentity & { readonly kind: 'binary' | 'image' })

interface StoredResult {
  key: string
  expires: number
  cost: number
  reference: ToolResultReference
  data: string | Buffer
  available?: () => boolean
}

export interface SessionToolResultWriter {
  isCurrent: () => boolean
  saveText: (text: string) => TextResultReference | null
  saveBytes: (bytes: Uint8Array, mimeType: string) => ToolResultReference | null
}

function parseResultMime(value: string) {
  if (value.length > 1024 || /[^\t\x20-\x7E]/.test(value))
    return null
  const rawType = value.split(';', 1)[0]!
  const mimeType = rawType.trim().toLowerCase()
  if (!/^[\w!#$&^.+-]{1,64}\/[\w!#$&^.+-]{1,64}$/.test(mimeType))
    return null
  let text = /^(?:text\/|application\/(?:(?:.+\+)?json|xml|toml|yaml)$|image\/svg\+xml$)/.test(mimeType)
  const parameter = /;\s*([\w!#$%&'*+.^`|~-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([\w!#$%&'*+.^`|~-]+))\s*/y
  parameter.lastIndex = rawType.length
  while (parameter.lastIndex < value.length) {
    const match = parameter.exec(value)
    if (!match)
      return null
    if (match[1]!.toLowerCase() === 'charset' && !/^utf-?8$/i.test(match[2] ?? match[3]!))
      text = false
  }
  return { mimeType, text }
}

export function toolResultNotice(references: readonly ToolResultReference[]): string {
  return [
    `Temporary results on this session branch: ${JSON.stringify(references)}`,
    'Use lexora_result_read with resultId for text pages (UTF-16 offset) or images, without re-running the source tool. Binary results are copy-only. On explicit request only, use lexora_result_copy if available, with resultId and a new authorized Linux path. No file has been copied to the Linux workspace.',
  ].join('\n')
}

export class SessionToolResults {
  readonly #options: SessionToolResultOptions
  readonly #results = new Map<string, StoredResult>()
  #bytes = 0
  #timer?: ReturnType<typeof setTimeout>

  constructor(options: SessionToolResultOptions) {
    this.#options = options
    options.signal.addEventListener('abort', () => {
      clearTimeout(this.#timer)
      this.#results.clear()
      this.#bytes = 0
    }, { once: true })
  }

  #owner() {
    if (this.#options.signal.aborted)
      return null
    const owner = this.#options.getOwner()
    if (!owner?.branchId || !owner.runId || owner.signal?.aborted)
      return null
    const key = JSON.stringify([owner.branchId, owner.actorId || null, owner.actorId ? null : owner.runId])
    return { key, runId: owner.runId, signal: owner.signal }
  }

  writer(available?: () => boolean): SessionToolResultWriter | null {
    const owner = this.#owner()
    if (!owner)
      return null
    const isCurrent = () => {
      const active = this.#owner()
      return !owner.signal?.aborted && active?.key === owner.key && active.runId === owner.runId && available?.() !== false
    }
    const save = <T extends ToolResultReference>(reference: T, data: string | Buffer) => {
      if (!isCurrent())
        return null
      const cost = typeof data === 'string' ? Math.max(data.length * 2, reference.sizeBytes) : data.length
      for (const [id] of this.#results) {
        if (this.#results.size < MAX_SESSION_RESULTS && this.#bytes + cost <= MAX_SESSION_BYTES)
          break
        this.revoke(id)
      }
      Object.freeze(reference)
      this.#results.set(reference.resultId, { key: owner.key, expires: Date.now() + TTL, reference, data, cost, available })
      this.#bytes += cost
      this.#scheduleExpiry()
      return reference
    }
    return {
      isCurrent,
      saveText: (text) => {
        const sizeBytes = Buffer.byteLength(text)
        if (sizeBytes > MAX_TOOL_RESULT_BYTES)
          return null
        return save({ resultId: `result:${randomUUID()}`, kind: 'text', mimeType: 'text/plain', length: text.length, sizeBytes }, text)
      },
      saveBytes: (bytes, mimeType) => {
        if (bytes.byteLength > MAX_TOOL_RESULT_BYTES)
          return null
        const image = detectReadingImageMime(bytes)
        const media = parseResultMime(mimeType)
        const identity = { resultId: `result:${randomUUID()}`, mimeType: image ?? media?.mimeType ?? 'application/octet-stream', sizeBytes: bytes.byteLength }
        if (!image && media?.text && !bytes.includes(0) && isUtf8(bytes)) {
          const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8')
          return save({ ...identity, kind: 'text', length: text.length }, text)
        }
        return save({ ...identity, kind: image ? 'image' : 'binary' }, Buffer.from(bytes))
      },
    }
  }

  saveText(text: string, sourceId?: string): TextResultReference | null {
    if (sourceId === undefined)
      return this.writer()?.saveText(text) ?? null
    const derived = this.writer(() => this.has(sourceId))?.saveText(text)
    return derived && this.has(derived.resultId) ? derived : null
  }

  #scheduleExpiry() {
    if (this.#timer)
      return
    const next = this.#results.values().next().value
    if (!next)
      return
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      for (const [id, result] of this.#results) {
        if (Date.now() < result.expires)
          break
        this.revoke(id)
      }
      this.#scheduleExpiry()
    }, Math.max(0, next.expires - Date.now()))
    this.#timer.unref()
  }

  revoke(resultId: string) {
    const result = this.#results.get(resultId)
    if (result) {
      this.#bytes -= result.cost
      this.#results.delete(resultId)
      if (!this.#results.size) {
        clearTimeout(this.#timer)
        this.#timer = undefined
      }
    }
  }

  #find(resultId: string) {
    const result = this.#results.get(resultId)
    if (result && result.key === this.#owner()?.key) {
      if (result.expires > Date.now() && (result.available?.() ?? true))
        return result
      this.revoke(resultId)
    }
  }

  #get(resultId: string) {
    const result = this.#find(resultId)
    if (!result)
      throw new Error('TOOL_RESULT_UNAVAILABLE_OR_EXPIRED')
    return result
  }

  has(resultId: string): boolean {
    return !!this.#find(resultId)
  }

  describe(resultId: string): ToolResultReference {
    return this.#get(resultId).reference
  }

  readText(resultId: string, offset?: number, limit?: number) {
    const { reference, data } = this.#get(resultId)
    if (reference.kind !== 'text' || typeof data !== 'string')
      throw new Error('TOOL_RESULT_NOT_TEXT')
    if (limit !== undefined && limit > TEXT_MATERIAL_READ_MAX_UNITS)
      throw new Error('TEXT_READ_INVALID_LIMIT')
    return { ...reference, ...readTextMaterialPage(data, { offset, limit, maxJsonBytes: TEXT_MATERIAL_READ_MAX_BYTES }) }
  }

  bytes(resultId: string): Buffer {
    const { data } = this.#get(resultId)
    return typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data)
  }
}
