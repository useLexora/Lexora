import type { LinuxFileSource } from './SpaceFileService'
import { Buffer } from 'node:buffer'
import { isTextMaterialBoundary, readTextMaterialPage, TEXT_MATERIAL_READ_DEFAULT_UNITS, TEXT_MATERIAL_READ_MAX_BYTES, TEXT_MATERIAL_READ_MAX_UNITS } from '../../../shared/conversation/textMaterialRead'
import { FileReadError } from '../../../shared/files/fileReadError'
import { detectBinaryReadFormat } from '../agent/files/readFileContent'

export interface LinuxTextPageOptions { offset?: number, cursor?: number, limit?: number }
interface Cursor { offset: number, cursor: number }
interface Position extends Cursor { byte: number, position: number }
type Encoding = 'utf-8' | 'utf-16le' | 'utf-16be'
interface Checkpoint extends Pick<LinuxFileSource, 'path' | 'identity' | 'size'> { at: Position, encoding: Encoding }

const MAX_SEEK_BYTES = 1024 * 1024
const SEEK_CHUNK_BYTES = 64 * 1024
const MAX_CHECKPOINTS = 64

export class LinuxTextPageReader {
  #checkpoints: Checkpoint[] = []

  async read(file: LinuxFileSource, { offset = 1, cursor = 0, limit = 200 }: LinuxTextPageOptions, maxBytes: number, signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (!Number.isSafeInteger(offset) || offset < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 2000
      || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 16 * 1024) {
      throw new Error('FILE_INVALID_REQUEST')
    }
    if (!Number.isSafeInteger(cursor) || cursor < 0)
      throw new Error('READ_CURSOR_OUT_OF_RANGE')

    return this.page(file, { offset, cursor }, limit, maxBytes, signal)
  }

  async readUnits(file: LinuxFileSource, offset = 0, limit = TEXT_MATERIAL_READ_DEFAULT_UNITS, signal?: AbortSignal) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > TEXT_MATERIAL_READ_MAX_UNITS)
      throw new Error('FILE_INVALID_REQUEST')
    const { body, metadata } = await this.page(file, offset, limit, TEXT_MATERIAL_READ_MAX_BYTES, signal)
    const { complete, range } = metadata
    return { text: body, offset, range, complete, nextOffset: complete ? null : range.end, totalLength: complete ? range.end : null }
  }

  private async page(file: LinuxFileSource, target: Cursor | number, limit: number, maxBytes: number, signal?: AbortSignal) {
    const checkpoint = this.resume(file, target)
    const from = checkpoint?.at.byte ?? 0
    let byte = from
    const read = async (maximum: number) => {
      signal?.throwIfAborted()
      const length = Math.min(maximum, file.size - byte)
      const bytes = await file.read(byte, length)
      signal?.throwIfAborted()
      if (bytes.length !== length)
        throw new FileReadError('FILE_CHANGED')
      byte += length
      return bytes
    }

    const bytes = await read(Math.max(16, maxBytes * (checkpoint?.encoding === 'utf-8' ? 1 : 2) + 4))
    const { encoding, bom } = checkpoint ? { encoding: checkpoint.encoding, bom: 0 } : detectEncoding(bytes)
    let at = checkpoint?.at ?? { offset: 1, cursor: 0, byte: bom, position: 0 }
    const decoder = new TextDecoder(encoding, { fatal: true, ignoreBOM: true })
    const decode = (bytes: Buffer) => {
      try {
        return decoder.decode(bytes, { stream: byte < file.size })
      }
      catch {
        throw new Error('FILE_UNSUPPORTED: Expected UTF-8 or BOM-marked UTF-16 text.')
      }
    }
    let text = decode(bytes.subarray(bom))
    let index = findStart(text, at, target)
    while (index === undefined) {
      at = advance(at, text, encoding)
      if (byte === file.size) {
        if (typeof target === 'number')
          throw new Error('TEXT_READ_OFFSET_OUT_OF_RANGE')
        if (at.offset < target.offset)
          throw new Error(`Offset ${target.offset} is beyond end of file`)
        throw new Error('READ_CURSOR_OUT_OF_RANGE')
      }
      const remaining = MAX_SEEK_BYTES - (byte - from)
      if (remaining <= 0) {
        this.remember(file, at, encoding)
        throw new Error('READ_SEEK_LIMIT: Retry the same offset and cursor to continue locating the requested position.')
      }
      text = decode(await read(Math.min(remaining, SEEK_CHUNK_BYTES)))
      index = findStart(text, at, target)
    }

    const start = advance(at, text.slice(0, index), encoding)
    let candidate = text.slice(index)
    const byUnits = typeof target === 'number'
    if (byte < file.size && Buffer.byteLength(candidate) < maxBytes && (byUnits ? candidate.length < limit : lineBreaks(candidate, limit).count < limit))
      candidate += decode(await read(maxBytes * (encoding === 'utf-8' ? 1 : 2) + 4))
    const page = readTextMaterialPage(candidate, byUnits ? { limit, maxBytes, maxJsonBytes: maxBytes } : { limit: maxBytes, maxBytes })
    const lines = byUnits ? null : lineBreaks(page.text, limit)
    const body = lines?.count === limit ? page.text.slice(0, lines.start) : page.text
    const end = advance(start, body, encoding)
    const complete = end.byte === file.size
    if (!complete)
      this.remember(file, end, encoding)
    const next = complete ? null : { offset: end.offset, cursor: end.cursor }
    const range = { unit: 'utf16' as const, start: start.position, end: end.position }
    return { body, metadata: { state: 'current' as const, range, complete, next } }
  }

  private resume(file: LinuxFileSource, target: Cursor | number) {
    let result: Checkpoint | undefined
    let stale = false
    this.#checkpoints = this.#checkpoints.filter((checkpoint) => {
      if (checkpoint.path !== file.path)
        return true
      const { at } = checkpoint
      if (checkpoint.identity !== file.identity || checkpoint.size !== file.size) {
        stale ||= typeof target === 'number' ? at.position === target : at.offset === target.offset && at.cursor === target.cursor
        return false
      }
      const before = typeof target === 'number' ? at.position <= target : at.offset < target.offset || (at.offset === target.offset && at.cursor <= target.cursor)
      if (before && (!result || at.byte > result.at.byte))
        result = checkpoint
      return true
    })
    if (stale)
      throw new FileReadError('FILE_CHANGED')
    return result
  }

  private remember({ path, size, identity }: LinuxFileSource, at: Position, encoding: Encoding) {
    this.#checkpoints.push({ path, size, identity, at, encoding })
    if (this.#checkpoints.length > MAX_CHECKPOINTS)
      this.#checkpoints.shift()
  }
}

function detectEncoding(bytes: Buffer): { encoding: Encoding, bom: number } {
  if (bytes[0] === 0xFF && bytes[1] === 0xFE)
    return { encoding: 'utf-16le', bom: 2 }
  if (bytes[0] === 0xFE && bytes[1] === 0xFF)
    return { encoding: 'utf-16be', bom: 2 }
  if (detectBinaryReadFormat(bytes))
    throw new Error('FILE_UNSUPPORTED: Expected a text file.')
  const bom = bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF ? 3 : 0
  return { encoding: 'utf-8', bom }
}

function lineBreaks(text: string, limit: number) {
  let count = 0
  let start = 0
  while (count < limit) {
    const newline = text.indexOf('\n', start)
    if (newline < 0)
      break
    start = newline + 1
    count++
  }
  return { count, start }
}

function findStart(text: string, from: Position, target: Cursor | number) {
  if (typeof target === 'number') {
    const index = target - from.position
    if (!isTextMaterialBoundary(text, index))
      throw new Error('TEXT_READ_OFFSET_INSIDE_SURROGATE_PAIR')
    return index <= text.length ? index : undefined
  }
  const lines = target.offset - from.offset
  const { count, start } = lineBreaks(text, lines)
  if (count < lines)
    return undefined
  const index = start + (lines ? target.cursor : target.cursor - from.cursor)
  const newline = text.indexOf('\n', start)
  if (newline >= 0 && index > newline)
    throw new Error('READ_CURSOR_OUT_OF_RANGE')
  if (index > text.length)
    return undefined
  if (!isTextMaterialBoundary(text, index))
    throw new Error('READ_CURSOR_INSIDE_SURROGATE_PAIR')
  return index
}

function advance(from: Position, text: string, encoding: Encoding): Position {
  if (encoding === 'utf-8' && text.includes('\0'))
    throw new Error('FILE_UNSUPPORTED: Expected UTF-8 or BOM-marked UTF-16 text.')
  const { count, start } = lineBreaks(text, Infinity)
  return {
    offset: from.offset + count,
    cursor: count ? text.length - start : from.cursor + text.length,
    byte: from.byte + (encoding === 'utf-8' ? Buffer.byteLength(text) : text.length * 2),
    position: from.position + text.length,
  }
}
