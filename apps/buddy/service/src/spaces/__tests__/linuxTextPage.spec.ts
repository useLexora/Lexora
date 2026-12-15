import type { LinuxFileSource } from '../SpaceFileService'
import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { LinuxTextPageReader } from '../linuxTextPage'

function source(bytes: Buffer): LinuxFileSource {
  return {
    path: '/workspace/note',
    identity: 'original',
    size: bytes.length,
    read: async (start, length) => bytes.subarray(start, start + length),
  }
}

describe('bounded Linux text pages', () => {
  it.each(['utf8', 'utf16le', 'utf16be'] as const)('decodes split %s characters and preserves inner BOMs, CRLF and exact UTF-16 offsets', async (encoding) => {
    const budget = 65
    const prefix = 'a'.repeat(encoding === 'utf8' ? 2 * budget : budget)
    const text = `${prefix}😀\r\n${'文😀abc'.repeat(50)}\r\n\uFEFFnext\n\nlast`
    const bytes = Buffer.from(`\uFEFF${text}`, encoding === 'utf8' ? 'utf8' : 'utf16le')
    if (encoding === 'utf16be')
      bytes.swap16()
    const file = source(bytes)
    const reader = new LinuxTextPageReader()
    const first = await reader.read(file, { cursor: prefix.length, limit: 1 }, budget)
    expect(first.body).toBe('😀\r\n')
    expect(first.metadata.range).toEqual({ unit: 'utf16', start: prefix.length, end: prefix.length + 4 })
    expect(first.metadata.next).toEqual({ offset: 2, cursor: 0 })
    let current = first
    let full = prefix + first.body
    while (current.metadata.next) {
      current = await reader.read(file, { ...current.metadata.next, limit: 1 }, budget)
      expect(current.body.length).toBeGreaterThan(0)
      expect(Buffer.byteLength(current.body)).toBeLessThanOrEqual(budget)
      expect(current.metadata.range).toEqual({ unit: 'utf16', start: full.length, end: full.length + current.body.length })
      full += current.body
    }
    expect(full).toBe(text)
    await expect(reader.read(file, { cursor: prefix.length + 1 }, budget)).rejects.toThrow('READ_CURSOR_INSIDE_SURROGATE_PAIR')
    await expect(reader.read(file, { offset: 2, cursor: 2 }, budget)).rejects.toThrow('READ_CURSOR_INSIDE_SURROGATE_PAIR')
    await expect(reader.read(file, { offset: 4, cursor: 1 }, budget)).rejects.toThrow('READ_CURSOR_OUT_OF_RANGE')
    await expect(reader.read(file, { offset: 6 }, budget)).rejects.toThrow('Offset 6 is beyond end of file')
  })

  it('counts skipped lines across stream windows and applies the cursor and line limit at the requested offset', async () => {
    const prefix = '文😀\r\n'.repeat(16_000)
    const file = source(Buffer.from(`${prefix}😀first\r\nsecond\nlast`))
    const reader = new LinuxTextPageReader()
    const page = await reader.read(file, { offset: 16_001, cursor: 2, limit: 2 }, 1792)
    expect(page.body).toBe('first\r\nsecond\n')
    expect(page.metadata.range).toEqual({ unit: 'utf16', start: prefix.length + 2, end: prefix.length + 2 + page.body.length })
    expect(page.metadata.next).toEqual({ offset: 16_003, cursor: 0 })
    expect((await reader.read(file, page.metadata.next!, 1792)).body).toBe('last')
  })

  it('walks a single line larger than 32 MiB to EOF with linear transfer and no prefix scans', async () => {
    const size = 33 * 1024 * 1024 + 1
    const budget = 16_128
    let consumed = 0
    let transferred = 0
    const reader = new LinuxTextPageReader()
    const file: LinuxFileSource = {
      path: '/workspace/long',
      identity: 'original',
      size,
      async read(start, length) {
        expect(start).toBe(consumed)
        expect(length).toBeLessThanOrEqual(2 * budget + 4)
        transferred += length
        return Buffer.alloc(length, 0x61)
      },
    }
    let next: { offset: number, cursor: number } | null = { offset: 1, cursor: 0 }
    while (next) {
      const page = await reader.read(file, { ...next, limit: 1 }, budget)
      const end = Math.min(consumed + budget, size)
      expect(page.body).toBe('a'.repeat(end - consumed))
      expect(page.metadata.range).toEqual({ unit: 'utf16', start: consumed, end })
      next = page.metadata.next
      expect(next).toEqual(end === size ? null : { offset: 1, cursor: end })
      consumed = end
    }
    expect(consumed).toBe(size)
    expect(transferred).toBeLessThanOrEqual(size + budget + 4 * Math.ceil(size / budget))
  })

  it('bounds a cold seek and resumes at the last decoded character instead of refetching the prefix', async () => {
    const reader = new LinuxTextPageReader()
    const seek = 1024 * 1024
    const budget = 1792
    const ranges: { start: number, length: number }[] = []
    const file: LinuxFileSource = {
      ...source(Buffer.alloc(0)),
      size: 64 * 1024 * 1024,
      async read(start, length) {
        ranges.push({ start, length })
        const bytes = Buffer.alloc(length, 0x61)
        const emojiStart = seek - 2
        if (start + length > emojiStart && start < emojiStart + 4)
          Buffer.from('😀').copy(bytes, Math.max(0, emojiStart - start), Math.max(0, start - emojiStart))
        return bytes
      },
    }
    const request = { cursor: seek + 100 }
    await expect(reader.read(file, request, budget)).rejects.toThrow('READ_SEEK_LIMIT')
    expect(ranges.reduce((sum, range) => sum + range.length, 0)).toBe(seek)
    expect(Math.max(...ranges.map(range => range.length))).toBeLessThanOrEqual(64 * 1024)
    const result = await reader.read(file, request, budget)
    expect(ranges.at(-2)?.start).toBe(seek - 2)
    expect(result.body).toBe('a'.repeat(budget))
    expect(result.metadata.range).toEqual({ unit: 'utf16', start: request.cursor, end: request.cursor + budget })
    const next = await reader.read(file, result.metadata.next!, budget)
    expect(ranges.at(-1)?.start).toBe(request.cursor + budget + 2)
    expect(next.metadata.range.start).toBe(result.metadata.range.end)
  })

  it('rejects unsupported formats and invalid encodings and handles empty and trailing lines', async () => {
    const reader = new LinuxTextPageReader()
    for (const bytes of [Buffer.from('PK\x03\x04'), Buffer.from([0, 1]), Buffer.from([0xF0, 0x9F]), Buffer.from([0xFE, 0xFF, 0xD8, 0x3D])])
      await expect(reader.read(source(bytes), {}, 128)).rejects.toThrow('FILE_UNSUPPORTED')
    for (const bytes of [Buffer.alloc(0), Buffer.from('\uFEFF'), Buffer.from([0xFF, 0xFE])])
      expect(await reader.read(source(bytes), {}, 128)).toMatchObject({ body: '', metadata: { complete: true, next: null } })
    expect(await reader.read(source(Buffer.from('a\n')), { offset: 2 }, 128)).toMatchObject({ body: '', metadata: { range: { start: 2, end: 2 }, complete: true } })
  })
})
