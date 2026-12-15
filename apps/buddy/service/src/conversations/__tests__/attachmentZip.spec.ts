import { Buffer } from 'node:buffer'
import { strToU8, Zip, ZipDeflate, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { withAttachmentZip } from '../attachmentZip'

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
