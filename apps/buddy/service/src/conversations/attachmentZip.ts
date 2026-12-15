import type { Entry, ExtraField, ZipFile } from 'yauzl'
import { Buffer, isUtf8 } from 'node:buffer'
import { posix } from 'node:path'
import { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { crc32, createInflateRaw } from 'node:zlib'
import { fromBufferPromise, parseExtraFields, validateFileName } from 'yauzl'
import { BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT, BUDDY_TEXT_ATTACHMENT_EXTENSIONS } from '../../../shared/conversation/attachmentPolicy'

const MAX_ENTRIES = 2048
const MAX_INDEX_BYTES = 2 * 1024 * 1024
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

async function indexZip(zip: ZipFile, bytes: Buffer, signal: AbortSignal) {
  // yauzl locates the end record. Check the single-volume fields it ignores and require contiguous records.
  const end = bytes.length - 22 - zip.comment.length
  if (end >= 20 && bytes.readUInt32LE(end - 20) === 0x07064B50)
    throw new ArchiveError('ZIP64_UNSUPPORTED')
  const start = bytes.readUInt32LE(end + 16)
  if (zip.entryCount > MAX_ENTRIES || end - start > MAX_INDEX_BYTES)
    throw new ArchiveError('ZIP_INDEX_LIMIT')
  if (bytes.readUInt16LE(end + 6) || bytes.readUInt16LE(end + 8) !== zip.entryCount || start + bytes.readUInt32LE(end + 12) !== end)
    throw new ArchiveError('ZIP_INVALID_DIRECTORY')
  let cursor = start
  const entries: Entry[] = []
  const members: ZipMember[] = []
  const paths = new Map<string, boolean>()
  for await (const entry of zip.eachEntry()) {
    signal.throwIfAborted()
    if (bytes.readUInt16LE(cursor + 34) !== 0)
      throw new ArchiveError('ZIP_MULTIVOLUME_UNSUPPORTED')
    cursor += 46 + entry.fileNameLength + entry.extraFieldLength + entry.fileCommentLength
    if (cursor > end || entry.relativeOffsetOfLocalHeader >= start)
      throw new ArchiveError('ZIP_INVALID_DIRECTORY')
    checkExtraFields(entry.extraFields, entry.extraFieldLength)
    members.push(memberMetadata(entry, entries.length, paths))
    entries.push(entry)
  }
  if (cursor !== end)
    throw new ArchiveError('ZIP_INVALID_DIRECTORY')
  for (const name of paths.keys()) {
    for (let i = name.indexOf('/'); i >= 0; i = name.indexOf('/', i + 1)) {
      if (paths.get(name.slice(0, i)) === false)
        throw new ArchiveError('ZIP_AMBIGUOUS_NAME')
    }
  }
  if (paths.has('[content_types].xml') && [...paths.keys()].some(name => /^(?:word|xl|ppt)\//.test(name)))
    throw new ArchiveError('ZIP_OFFICE_DOCUMENT_UNSUPPORTED')
  const ordered = entries.toSorted((a, b) => a.relativeOffsetOfLocalHeader - b.relativeOffsetOfLocalHeader)
  if ((ordered[0]?.relativeOffsetOfLocalHeader ?? start) !== 0)
    throw new ArchiveError('ZIP_INVALID_LOCAL_RECORD')
  let indexBytes = end - start
  for (const [i, entry] of ordered.entries()) {
    signal.throwIfAborted()
    const header = await zip.readLocalFileHeaderPromise(entry, { minimal: false })
    const next = ordered[i + 1]?.relativeOffsetOfLocalHeader ?? start
    const dataEnd = header.fileDataStart + entry.compressedSize
    indexBytes += header.fileDataStart - entry.relativeOffsetOfLocalHeader
    if (indexBytes > MAX_INDEX_BYTES)
      throw new ArchiveError('ZIP_INDEX_LIMIT')
    checkExtraFields(parseExtraFields(header.extraField), header.extraFieldLength)
    if (!header.fileName.equals(entry.fileNameRaw) || header.generalPurposeBitFlag !== entry.generalPurposeBitFlag
      || header.compressionMethod !== entry.compressionMethod || dataEnd > next) {
      throw new ArchiveError('ZIP_INVALID_LOCAL_RECORD')
    }
    if (entry.generalPurposeBitFlag & 8) {
      const descriptor = next - dataEnd === 16 && bytes.readUInt32LE(dataEnd) === 0x08074B50 ? dataEnd + 4 : dataEnd
      if (next - descriptor !== 12 || bytes.readUInt32LE(descriptor) !== entry.crc32
        || bytes.readUInt32LE(descriptor + 4) !== entry.compressedSize || bytes.readUInt32LE(descriptor + 8) !== entry.uncompressedSize
        || header.crc32 || header.compressedSize || header.uncompressedSize) {
        throw new ArchiveError('ZIP_INVALID_DESCRIPTOR')
      }
    }
    else if (dataEnd !== next || header.crc32 !== entry.crc32 || header.compressedSize !== entry.compressedSize || header.uncompressedSize !== entry.uncompressedSize) {
      throw new ArchiveError('ZIP_INVALID_LOCAL_RECORD')
    }
  }
  return { entries, members }
}

async function readMember(zip: ZipFile, entry: Entry, signal: AbortSignal) {
  signal.throwIfAborted()
  const source = await zip.openReadStreamPromise(entry, { decodeFileData: false })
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
  let zip: ZipFile | undefined
  try {
    const file = await fromBufferPromise(bytes, { decodeStrings: false, validateEntrySizes: true })
    zip = file
    const { entries, members } = await indexZip(file, bytes, signal)
    signal.throwIfAborted()
    const result = await use({
      members,
      async read(member) {
        const index = members.indexOf(member)
        if (index < 0 || member.type !== 'file' || member.skip)
          throw new ArchiveError(member.skip === 'size_limit' ? 'ZIP_MEMBER_SIZE_LIMIT' : 'ZIP_NOT_TEXT_MEMBER')
        try {
          return await readMember(file, entries[index]!, signal)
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
