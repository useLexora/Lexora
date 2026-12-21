import type { FileHandle } from 'node:fs/promises'
import type { Entry, ExtraField, ZipFile } from 'yauzl'
import { Buffer, isUtf8 } from 'node:buffer'
import { posix } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setImmediate } from 'node:timers/promises'
import { crc32, createInflateRaw } from 'node:zlib'
import { fromRandomAccessReaderPromise, parseExtraFields, RandomAccessReader, validateFileName } from 'yauzl'
import { BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT, BUDDY_TEXT_ATTACHMENT_EXTENSIONS } from '../../../shared/conversation/attachmentPolicy'

const SNAPSHOT_LIMITS = { entries: 2048, indexBytes: 2 * 1024 * 1024 }
const FILE_LIMITS = { entries: 32768, indexBytes: 16 * 1024 * 1024 }
const ZIP64_MARKER = 0xFFFFFFFF
const HEADER_READ_AHEAD = 1024
const RANGE_BYTES = 64 * 1024
const MAX_PATH_BYTES = 512
const MAX_MEMBER_BYTES = 2 * 1024 * 1024
const textExtensions = new Set([...BUDDY_TEXT_ATTACHMENT_EXTENSIONS, 'gradle', 'properties', 'mdx', 'markdown', 'env', 'kts', 'cfg', 'bat', 'cmd', 'ps1', 'mvn', 'gitignore'])
const safeExtraFields = new Set([0x000A, 0x5455, 0x5855, 0x7855, 0x7875, 0xCAFE])

export class ArchiveError extends Error {}

export interface ZipMember {
  memberId: string
  name: string
  type: 'directory' | 'file'
  sizeBytes: number
  skip?: 'size_limit' | 'non_text'
}

export interface AttachmentZip {
  members: ZipMember[]
  read: (member: ZipMember) => Promise<string>
}

class ZipRangeReader extends RandomAccessReader {
  private start = 0
  private window: Buffer = Buffer.alloc(0)
  private readonly source: Buffer | FileHandle
  readonly size: number
  readonly signal: AbortSignal

  constructor(source: Buffer | FileHandle, size: number, signal: AbortSignal) {
    super()
    this.source = source
    this.size = size
    this.signal = signal
  }

  async range(start: number, end: number) {
    this.signal.throwIfAborted()
    if (start < 0 || start > end || end > this.size)
      throw new ArchiveError('ZIP_INVALID_RANGE')
    if (Buffer.isBuffer(this.source))
      return this.source.subarray(start, end)
    if (start >= this.start && end <= this.start + this.window.length)
      return this.window.subarray(start - this.start, end - this.start)

    const length = Math.min(this.size - start, Math.max(end - start, HEADER_READ_AHEAD))
    const bytes = Buffer.allocUnsafe(length)
    let offset = 0
    while (offset < length) {
      const { bytesRead } = await this.source.read(bytes, offset, length - offset, start + offset)
      this.signal.throwIfAborted()
      if (!bytesRead)
        throw new ArchiveError('ZIP_INVALID_RANGE')
      offset += bytesRead
    }
    this.start = start
    this.window = bytes
    return bytes.subarray(0, end - start)
  }

  override read(buffer: Buffer, offset: number, length: number, position: number, callback: (error: Error | null) => void) {
    void this.range(position, position + length).then((bytes) => {
      bytes.copy(buffer, offset)
      callback(null)
    }, callback)
  }

  override _readStreamForRange(start: number, end: number) {
    return Readable.from(this.chunks(start, end), { objectMode: false })
  }

  private async* chunks(start: number, end: number) {
    for (let offset = start; offset < end; offset += RANGE_BYTES)
      yield await this.range(offset, Math.min(offset + RANGE_BYTES, end))
  }
}

function checkExtraFields(fields: ExtraField[], length: number) {
  if (fields.some(field => field.id === 1))
    throw new ArchiveError('ZIP64_UNSUPPORTED')
  if (fields.some(field => !safeExtraFields.has(field.id)) || fields.reduce((n, field) => n + 4 + field.data.length, 0) !== length)
    throw new ArchiveError('ZIP_UNSUPPORTED_EXTRA_FIELD')
}

function memberMetadata(entry: Entry, index: number, paths: Map<string, boolean>): ZipMember {
  if (!entry.canDecodeFileData() || entry.generalPurposeBitFlag & ~0x80E)
    throw new ArchiveError('ZIP_ENCRYPTED_OR_UNSUPPORTED_METHOD')
  if (entry.fileNameLength > MAX_PATH_BYTES)
    throw new ArchiveError('ZIP_PATH_LIMIT')
  if (!isUtf8(entry.fileNameRaw) || (!(entry.generalPurposeBitFlag & 0x800) && entry.fileNameRaw.some(byte => byte >= 128)))
    throw new ArchiveError('ZIP_UNSUPPORTED_NAME_ENCODING')
  const name = entry.fileNameRaw.toString('utf8').normalize('NFC')
  const directory = name.endsWith('/')
  const mode = (entry.externalFileAttributes >>> 16) & 0xF000
  if ((mode && mode !== (directory ? 0x4000 : 0x8000)) || entry.externalFileAttributes & 0x400
    || (!directory && entry.externalFileAttributes & 0x10) || (directory && (entry.uncompressedSize || entry.crc32))) {
    throw new ArchiveError('ZIP_LINK_OR_INVALID_TYPE')
  }
  const key = (directory ? name.slice(0, -1) : name).toLowerCase()
  const parts = key.split('/')
  if (!key || validateFileName(name) || /[:\p{Cc}\p{Cf}]/u.test(name) || parts.length > 64 || parts.some(part => !part || /[. ]$/.test(part)))
    throw new ArchiveError('ZIP_UNSAFE_NAME')
  if (paths.has(key))
    throw new ArchiveError('ZIP_AMBIGUOUS_NAME')
  paths.set(key, directory)
  const base = posix.basename(key)
  const text = textExtensions.has(posix.extname(base).slice(1)) || /^(?:readme|license|dockerfile|makefile|mvnw|\.env|\.gitignore)$/.test(base)
  const skip = !text ? 'non_text' as const : Math.max(entry.uncompressedSize, entry.compressedSize) > MAX_MEMBER_BYTES ? 'size_limit' as const : undefined
  return { memberId: `entry-${index}`, name, type: directory ? 'directory' : 'file', sizeBytes: entry.uncompressedSize, ...!directory && skip ? { skip } : {} }
}

async function readDirectory(zip: ZipFile, reader: ZipRangeReader, limits: typeof SNAPSHOT_LIMITS) {
  const end = reader.size - 22 - zip.comment.length
  const trailer = await reader.range(Math.max(0, end - 20), end + 22)
  const record = trailer.subarray(-22)
  const start = record.readUInt32LE(16)
  const size = record.readUInt32LE(12)
  if ((end >= 20 && trailer.readUInt32LE(0) === 0x07064B50) || start === ZIP64_MARKER || size === ZIP64_MARKER || zip.entryCount === 0xFFFF)
    throw new ArchiveError('ZIP64_UNSUPPORTED')
  if (zip.entryCount > limits.entries || size > limits.indexBytes)
    throw new ArchiveError('ZIP_INDEX_LIMIT')
  if (record.readUInt16LE(6) || record.readUInt16LE(8) !== zip.entryCount || start + size !== end)
    throw new ArchiveError('ZIP_INVALID_DIRECTORY')
  return { start, directory: await reader.range(start, end) }
}

async function indexZip(zip: ZipFile, reader: ZipRangeReader, limits: typeof SNAPSHOT_LIMITS) {
  const { signal } = reader
  const { start, directory } = await readDirectory(zip, reader, limits)
  let cursor = 0
  let nextYield = RANGE_BYTES
  const entries: { entry: Entry, member: ZipMember }[] = []
  const members: ZipMember[] = []
  const paths = new Map<string, boolean>()
  for await (const entry of zip.eachEntry()) {
    if (cursor >= nextYield) {
      await setImmediate()
      nextYield = cursor + RANGE_BYTES
    }
    signal.throwIfAborted()
    if (directory.readUInt16LE(cursor + 34) !== 0)
      throw new ArchiveError('ZIP_MULTIVOLUME_UNSUPPORTED')
    if (entry.compressedSize === ZIP64_MARKER || entry.uncompressedSize === ZIP64_MARKER || entry.relativeOffsetOfLocalHeader === ZIP64_MARKER)
      throw new ArchiveError('ZIP64_UNSUPPORTED')
    cursor += 46 + entry.fileNameLength + entry.extraFieldLength + entry.fileCommentLength
    if (cursor > directory.length || entry.relativeOffsetOfLocalHeader >= start)
      throw new ArchiveError('ZIP_INVALID_DIRECTORY')
    checkExtraFields(entry.extraFields, entry.extraFieldLength)
    // 大量空扩展字段会被 yauzl 展开为独立对象，校验后无需随索引保留。
    entry.extraFields.length = 0
    const member = memberMetadata(entry, entries.length, paths)
    members.push(member)
    entries.push({ entry, member })
  }
  if (cursor !== directory.length)
    throw new ArchiveError('ZIP_INVALID_DIRECTORY')
  for (const name of paths.keys()) {
    for (let i = name.indexOf('/'); i >= 0; i = name.indexOf('/', i + 1)) {
      if (paths.get(name.slice(0, i)) === false)
        throw new ArchiveError('ZIP_AMBIGUOUS_NAME')
    }
  }
  if (paths.has('[content_types].xml') && [...paths.keys()].some(name => /^(?:word|xl|ppt)\//.test(name)))
    throw new ArchiveError('ZIP_OFFICE_DOCUMENT_UNSUPPORTED')
  entries.sort((a, b) => a.entry.relativeOffsetOfLocalHeader - b.entry.relativeOffsetOfLocalHeader)
  if ((entries[0]?.entry.relativeOffsetOfLocalHeader ?? start) !== 0)
    throw new ArchiveError('ZIP_INVALID_LOCAL_RECORD')
  const readable = new Map<ZipMember, { entry: Entry, dataStart: number }>()
  let indexBytes = directory.length
  for (const [i, { entry, member }] of entries.entries()) {
    signal.throwIfAborted()
    const header = await zip.readLocalFileHeaderPromise(entry, { minimal: false })
    const next = entries[i + 1]?.entry.relativeOffsetOfLocalHeader ?? start
    const dataEnd = header.fileDataStart + entry.compressedSize
    indexBytes += header.fileDataStart - entry.relativeOffsetOfLocalHeader
    if (indexBytes > limits.indexBytes)
      throw new ArchiveError('ZIP_INDEX_LIMIT')
    checkExtraFields(parseExtraFields(header.extraField), header.extraFieldLength)
    if (!header.fileName.equals(entry.fileNameRaw) || header.generalPurposeBitFlag !== entry.generalPurposeBitFlag
      || header.compressionMethod !== entry.compressionMethod || dataEnd > next) {
      throw new ArchiveError('ZIP_INVALID_LOCAL_RECORD')
    }
    if (entry.generalPurposeBitFlag & 8) {
      if (next - dataEnd !== 12 && next - dataEnd !== 16)
        throw new ArchiveError('ZIP_INVALID_DESCRIPTOR')
      const bytes = await reader.range(dataEnd, next)
      const descriptor = bytes.length === 16 && bytes.readUInt32LE(0) === 0x08074B50 ? 4 : 0
      if (bytes.length - descriptor !== 12 || bytes.readUInt32LE(descriptor) !== entry.crc32
        || bytes.readUInt32LE(descriptor + 4) !== entry.compressedSize || bytes.readUInt32LE(descriptor + 8) !== entry.uncompressedSize
        || header.crc32 || header.compressedSize || header.uncompressedSize) {
        throw new ArchiveError('ZIP_INVALID_DESCRIPTOR')
      }
    }
    else if (dataEnd !== next || header.crc32 !== entry.crc32 || header.compressedSize !== entry.compressedSize || header.uncompressedSize !== entry.uncompressedSize) {
      throw new ArchiveError('ZIP_INVALID_LOCAL_RECORD')
    }
    if (member.type === 'file' && !member.skip)
      readable.set(member, { entry, dataStart: header.fileDataStart })
  }
  return { readable, members }
}

async function readMember(reader: ZipRangeReader, entry: Entry, dataStart: number) {
  const { signal } = reader
  signal.throwIfAborted()
  const source = reader.createReadStream({ start: dataStart, end: dataStart + entry.compressedSize })
  const bytes = Buffer.alloc(entry.uncompressedSize)
  let written = 0
  const sink = new Writable({
    write(chunk: Buffer, _encoding, next) {
      if (written + chunk.length > bytes.length)
        return next(new ArchiveError('ZIP_OUTPUT_LIMIT'))
      written += chunk.copy(bytes, written)
      next()
    },
  })
  if (entry.compressionMethod === 8) {
    const inflate = createInflateRaw()
    await pipeline(source, inflate, sink, { signal })
    if (inflate.bytesWritten !== entry.compressedSize)
      throw new ArchiveError('ZIP_SIZE_MISMATCH')
  }
  else {
    await pipeline(source, sink, { signal })
  }
  signal.throwIfAborted()
  if (written !== bytes.length || crc32(bytes) !== entry.crc32)
    throw new ArchiveError('ZIP_SIZE_OR_CRC_MISMATCH')
  if (!isUtf8(bytes))
    throw new ArchiveError('ZIP_NOT_UTF8_TEXT')
  const text = bytes.toString('utf8')
  if (/^(?:%PDF-|GIF8[79]a|MZ)/.test(text) || /[\p{Cc}--[\t\r\n\f]]/v.test(text))
    throw new ArchiveError('ZIP_NOT_UTF8_TEXT')
  return text
}

export async function withAttachmentZip<T>(bytes: Buffer, signal: AbortSignal, use: (zip: AttachmentZip) => Promise<T>) {
  signal.throwIfAborted()
  if (bytes.length > BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT)
    throw new ArchiveError('ZIP_SIZE_LIMIT')
  return withZip(new ZipRangeReader(bytes, bytes.length, signal), SNAPSHOT_LIMITS, use)
}

export async function withAttachmentZipFile<T>(handle: FileHandle, size: number, signal: AbortSignal, use: (zip: AttachmentZip) => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  if (!Number.isSafeInteger(size) || size < 0 || size >= ZIP64_MARKER)
    throw new ArchiveError('ZIP_SIZE_LIMIT')
  return withZip(new ZipRangeReader(handle, size, signal), FILE_LIMITS, use)
}

async function withZip<T>(reader: ZipRangeReader, limits: typeof SNAPSHOT_LIMITS, use: (zip: AttachmentZip) => Promise<T>) {
  const { signal } = reader
  let zip: ZipFile | undefined
  try {
    const file = await fromRandomAccessReaderPromise(reader, reader.size, { autoClose: false, decodeStrings: false, validateEntrySizes: true })
    zip = file
    const { readable, members } = await indexZip(file, reader, limits)
    signal.throwIfAborted()
    const result = await use({
      members,
      async read(member) {
        const record = readable.get(member)
        if (!record || !file.isOpen)
          throw new ArchiveError(member.skip === 'size_limit' ? 'ZIP_MEMBER_SIZE_LIMIT' : 'ZIP_NOT_TEXT_MEMBER')
        try {
          return await readMember(reader, record.entry, record.dataStart)
        }
        catch (error) {
          signal.throwIfAborted()
          throw error instanceof ArchiveError ? error : new ArchiveError('ZIP_INVALID_MEMBER')
        }
      },
    })
    signal.throwIfAborted()
    return result
  }
  catch (error) {
    signal.throwIfAborted()
    if (error instanceof ArchiveError || (error instanceof Error && /^TEXT_READ_[A-Z_]+$/.test(error.message)))
      throw error
    throw new ArchiveError('ZIP_INVALID_OR_UNSUPPORTED')
  }
  finally {
    zip?.close()
  }
}
