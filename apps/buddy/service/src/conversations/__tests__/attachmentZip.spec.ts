import { Buffer } from 'node:buffer'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strToU8, Zip, ZipDeflate, zipSync } from 'fflate'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { withAttachmentZip, withAttachmentZipFile } from '../attachmentZip'

const signal = new AbortController().signal
function sample(name = 'file.md', text = 'x'.repeat(3000)) {
  return Buffer.from(zipSync({ [name]: strToU8(text) }, { level: 6 }))
}

function descriptorZip() {
  const chunks: Uint8Array[] = []
  const writer = new Zip((error, bytes) => {
    if (error)
      throw error
    chunks.push(bytes)
  })
  const file = new ZipDeflate('目录/file.xml')
  writer.add(file)
  file.push(strToU8('<ok/>'), true)
  writer.end()
  return Buffer.concat(chunks)
}

const readFirst = (bytes: Buffer) => withAttachmentZip(bytes, signal, async zip => zip.read(zip.members[0]!))
const list = (bytes: Buffer) => withAttachmentZip(bytes, signal, async zip => zip.members)

describe('bounded ZIP snapshots', () => {
  it('validates ordinary streaming descriptors before delivering the selected text', async () => {
    const bytes = descriptorZip()
    expect(await readFirst(bytes)).toBe('<ok/>')
    const central = bytes.readUInt32LE(bytes.length - 6)
    bytes.writeUInt32LE(100, central - 4)
    await expect(list(bytes)).rejects.toThrow('ZIP_INVALID_DESCRIPTOR')
  })

  it.each(['../secret.md', '/home/hidden', 'C:/file', 'x\\file', 'dir/./file', 'name:stream', 'a//b', 'x\u0000.md'])('rejects unsafe names (%j)', async (name) => {
    await expect(list(sample(name))).rejects.toThrow('ZIP_UNSAFE_NAME')
  })

  it.each([['same.txt', 'SAME.txt'], ['café.md', 'café.md'], ['a/b.txt', 'a']])('rejects ambiguous names and file/directory conflicts', async (a, b) => {
    await expect(list(Buffer.from(zipSync({ [a]: strToU8('a'), [b]: strToU8('b') })))).rejects.toThrow('ZIP_AMBIGUOUS_NAME')
  })

  it.each(['symlink', 'device', 'flags', 'method', 'disk', 'bad offset', 'central length', 'header name', 'local size', 'name encoding', 'zip64'] as const)('rejects %s before listing', async (kind) => {
    const bytes = sample()
    const end = bytes.length - 22
    const central = bytes.readUInt32LE(end + 16)
    switch (kind) {
      case 'symlink':
        bytes.writeUInt32LE(0xA1FF0000, central + 38)
        break
      case 'device':
        bytes.writeUInt32LE(0x60000000, central + 38)
        break
      case 'flags':
        bytes.writeUInt16LE(1, central + 8)
        break
      case 'method':
        bytes.writeUInt16LE(99, central + 10)
        break
      case 'disk':
        bytes.writeUInt16LE(1, central + 34)
        break
      case 'bad offset':
        bytes.writeUInt32LE(central, central + 42)
        break
      case 'central length':
        bytes.writeUInt32LE(1, end + 12)
        break
      case 'header name':
        bytes[30] = 68
        break
      case 'local size':
        bytes.writeUInt32LE(4, 22)
        break
      case 'name encoding':
        bytes[central + 46] = 255
        break
      case 'zip64':
        bytes.writeUInt32LE(0x07064B50, end - 20)
        break
    }
    await expect(list(bytes)).rejects.toThrow(/^ZIP_/)
  })

  it.each(['crc', 'larger', 'smaller'] as const)('does not expand entries for a listing and refuses %s before returning text', async (kind) => {
    const bytes = sample()
    const central = bytes.readUInt32LE(bytes.length - 6)
    const value = kind === 'larger' ? 1 : 3001
    bytes.writeUInt32LE(value, kind === 'crc' ? 14 : 22)
    bytes.writeUInt32LE(value, central + (kind === 'crc' ? 16 : 24))
    expect(await list(bytes)).toHaveLength(1)
    await expect(readFirst(bytes)).rejects.toThrow(kind === 'larger' ? 'ZIP_OUTPUT_LIMIT' : 'ZIP_SIZE_OR_CRC_MISMATCH')
  })

  it('limits the index, names, individual members and text decoding independently', async () => {
    const many = Object.fromEntries(Array.from({ length: 2049 }, (_, i) => [`${i}.txt`, new Uint8Array()]))
    await expect(list(Buffer.from(zipSync(many)))).rejects.toThrow('ZIP_INDEX_LIMIT')
    await expect(list(sample('x'.repeat(513)))).rejects.toThrow('ZIP_PATH_LIMIT')
    await expect(readFirst(sample('too-big.txt', 'a'.repeat(2 * 1024 * 1024 + 1)))).rejects.toThrow('ZIP_MEMBER_SIZE_LIMIT')
    await expect(readFirst(sample('renamed.txt', '%PDF-1.7'))).rejects.toThrow('ZIP_NOT_UTF8_TEXT')
    await expect(readFirst(sample('data.exe'))).rejects.toThrow('ZIP_NOT_TEXT_MEMBER')
    await expect(readFirst(Buffer.from(zipSync({ 'nested.txt': sample() })))).rejects.toThrow('ZIP_NOT_UTF8_TEXT')
    await expect(list(Buffer.from(zipSync({ '[Content_Types].xml': strToU8('data'), 'word/document.xml': strToU8('data') })))).rejects.toThrow('ZIP_OFFICE_DOCUMENT_UNSUPPORTED')
  })

  it('does not publish after cancellation even when the member has been selected', async () => {
    const controller = new AbortController()
    await expect(withAttachmentZip(sample(), controller.signal, async (zip) => {
      const pending = zip.read(zip.members[0]!)
      controller.abort(new Error('aborted'))
      return pending
    })).rejects.toThrow('aborted')
  })
})

async function archiveHandle(bytes?: Buffer) {
  const root = await mkdtemp(join(tmpdir(), 'buddy-zip-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const handle = await open(join(root, 'archive.zip'), 'wx+')
  onTestFinished(() => handle.close())
  if (bytes)
    await handle.write(bytes, 0, bytes.length, 0)
  return handle
}

describe('range-based ZIP files', () => {
  it.skipIf(process.platform === 'win32').each([
    { mib: 1920, zeroCrc: 0xA78F4DCA },
    { mib: 3072, zeroCrc: 0x480BBE37 },
  ])('reads text past a $mib MiB sparse member without consuming or closing the borrowed handle', async ({ mib, zeroCrc }) => {
    const gap = mib * 1024 * 1024
    const text = '范围🌱'.repeat(16000)
    const bytes = Buffer.from(zipSync({ 'huge.txt': new Uint8Array(), 'note.txt': strToU8(text) }, { level: 0 }))
    const split = 30 + bytes.readUInt16LE(26)
    const central = bytes.readUInt32LE(bytes.length - 6)
    const second = central + 46 + bytes.readUInt16LE(central + 28)
    for (const offset of [14, central + 16]) {
      bytes.writeUInt32LE(zeroCrc, offset)
      bytes.writeUInt32LE(gap, offset + 4)
      bytes.writeUInt32LE(gap, offset + 8)
    }
    bytes.writeUInt32LE(split + gap, second + 42)
    bytes.writeUInt32LE(central + gap, bytes.length - 6)
    const handle = await archiveHandle()
    await handle.write(bytes, 0, split, 0)
    await handle.write(bytes, split, bytes.length - split, split + gap)
    const { size } = await handle.stat()
    expect(size).toBe(gap + bytes.length)
    const cursor = Buffer.alloc(1)
    await handle.read(cursor, 0, 1, null)
    const reads = vi.spyOn(handle, 'read')
    const result = await withAttachmentZipFile(handle, size, signal, async (zip) => {
      expect(zip.members[0]).toMatchObject({ name: 'huge.txt', sizeBytes: gap, skip: 'size_limit' })
      await expect(zip.read(zip.members[0]!)).rejects.toThrow('ZIP_MEMBER_SIZE_LIMIT')
      return zip.read(zip.members[1]!)
    })
    expect(result).toBe(text)
    const ranges = await Promise.all(reads.mock.results.map(result => result.value))
    expect(ranges.reduce((total, range) => total + range.bytesRead, 0)).toBeLessThan(256 * 1024)
    reads.mockRestore()
    await handle.read(cursor, 0, 1, null)
    expect(cursor.toString()).toBe('K')
    const payload = split + gap + 30 + bytes.readUInt16LE(split + 26)
    await handle.write(Buffer.from('!'), 0, 1, payload)
    await expect(withAttachmentZipFile(handle, size, signal, async zip => zip.read(zip.members[1]!))).rejects.toThrow('ZIP_SIZE_OR_CRC_MISMATCH')
    await handle.write(Buffer.from('!'), 0, 1, 30)
    await expect(withAttachmentZipFile(handle, size, signal, async zip => zip.members)).rejects.toThrow('ZIP_INVALID_LOCAL_RECORD')
  })

  it('batches dense metadata reads and keeps central-directory IDs beyond the snapshot limits', async () => {
    const many = Object.fromEntries(Array.from({ length: 10001 }, (_, i) => [`${'x'.repeat(68)}/${i}.txt`, strToU8(String(i))]))
    const bytes = Buffer.from(zipSync(many, { level: 0 }))
    const handle = await archiveHandle(bytes)
    const reads = vi.spyOn(handle, 'read')
    const result = await withAttachmentZipFile(handle, bytes.length, signal, async (zip) => {
      expect(zip.members).toHaveLength(10001)
      expect(zip.members[10000]?.memberId).toBe('entry-10000')
      return zip.read(zip.members[10000]!)
    })
    expect(result).toBe('10000')
    expect(reads.mock.results.length).toBeLessThan(2000)
    reads.mockRestore()
  })

  it('rejects excessive directory declarations and ZIP64 markers on skipped entries', async () => {
    const bytes = sample('asset.bin')
    const end = bytes.length - 22
    const central = bytes.readUInt32LE(end + 16)
    const handle = await archiveHandle()
    async function listBytes() {
      await handle.write(bytes, 0, bytes.length, 0)
      return withAttachmentZipFile(handle, bytes.length, signal, async zip => zip.members)
    }
    bytes.writeUInt32LE(0xFFFFFFFF, 22)
    bytes.writeUInt32LE(0xFFFFFFFF, central + 24)
    await expect(listBytes()).rejects.toThrow('ZIP64_UNSUPPORTED')
    bytes.writeUInt16LE(32769, end + 8)
    bytes.writeUInt16LE(32769, end + 10)
    await expect(listBytes()).rejects.toThrow('ZIP_INDEX_LIMIT')
  })

  it('checks streaming descriptors and preserves the caller handle on abort, truncation and rejection', async () => {
    const bytes = descriptorZip()
    const handle = await archiveHandle(bytes)
    const controller = new AbortController()
    const reason = new Error('cancelled')
    await expect(withAttachmentZipFile(handle, bytes.length, controller.signal, async (zip) => {
      const pending = zip.read(zip.members[0]!)
      controller.abort(reason)
      return pending
    })).rejects.toBe(reason)
    expect(await withAttachmentZipFile(handle, bytes.length, signal, async zip => zip.read(zip.members[0]!))).toBe('<ok/>')
    const listFile = (size: number) => withAttachmentZipFile(handle, size, signal, async zip => zip.members)
    await expect(listFile(0xFFFFFFFF)).rejects.toThrow('ZIP_SIZE_LIMIT')
    await expect(listFile(bytes.length + 1)).rejects.toThrow('ZIP_INVALID_RANGE')
    const central = bytes.readUInt32LE(bytes.length - 6)
    await handle.write(Buffer.alloc(4), 0, 4, central - 4)
    await expect(listFile(bytes.length)).rejects.toThrow('ZIP_INVALID_DESCRIPTOR')
    expect((await handle.stat()).size).toBe(bytes.length)
  })
})
