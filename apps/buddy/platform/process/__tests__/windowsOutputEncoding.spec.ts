import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import {
  createWindowsOutputNormalizer,
  parseWindowsCodePage,
  resolveWindowsCodePageEncoding,
  resolveWindowsConsoleEncoding,
  wrapShellOutputCallback,
} from '../windowsOutputEncoding'

const GBK_WHERE_MISSING = Buffer.from([
  0xD0,
  0xC5,
  0xCF,
  0xA2,
  0x3A,
  0x20,
  0xD3,
  0xC3,
  0xCC,
  0xE1,
  0xB9,
  0xA9,
  0xB5,
  0xC4,
  0xC4,
  0xA3,
  0xCA,
  0xBD,
  0xCE,
  0xDE,
  0xB7,
  0xA8,
  0xD5,
  0xD2,
  0xB5,
  0xBD,
  0xCE,
  0xC4,
  0xBC,
  0xFE,
  0xA1,
  0xA3,
])
const GBK_CHINESE = Buffer.from([0xD6, 0xD0, 0xCE, 0xC4])

function normalizeChunks(chunks: Buffer[], options: { platform?: NodeJS.Platform, fallbackEncoding: string | null }): string {
  const received: Buffer[] = []
  const output = wrapShellOutputCallback(chunk => received.push(chunk), options)
  for (const chunk of chunks)
    output.onData(chunk)
  output.flush()
  return Buffer.concat(received).toString('utf8')
}

describe('windows console output encoding', () => {
  it('parses localized chcp output and maps legacy code pages to WHATWG encodings', async () => {
    expect(parseWindowsCodePage('活动代码页: 936\r\n')).toBe(936)
    expect(parseWindowsCodePage('Active code page: 437\r\n')).toBe(437)
    expect(parseWindowsCodePage('現在のコード ページ: 932\r\n')).toBe(932)
    expect(parseWindowsCodePage('no digits here')).toBeNull()

    expect(resolveWindowsCodePageEncoding(936)).toBe('gbk')
    expect(resolveWindowsCodePageEncoding(54936)).toBe('gb18030')
    expect(resolveWindowsCodePageEncoding(932)).toBe('shift_jis')
    expect(resolveWindowsCodePageEncoding(950)).toBe('big5')
    expect(resolveWindowsCodePageEncoding(65001)).toBeNull()
    expect(resolveWindowsCodePageEncoding(437)).toBeNull()

    expect(await resolveWindowsConsoleEncoding({ platform: 'linux', probe: async () => '936' })).toBeNull()
    expect(await resolveWindowsConsoleEncoding({ platform: 'win32', probe: async () => '活动代码页: 936\r\n' })).toBe('gbk')
    expect(await resolveWindowsConsoleEncoding({ platform: 'win32', probe: async () => 'Active code page: 65001\r\n' })).toBeNull()
    expect(await resolveWindowsConsoleEncoding({ platform: 'win32', probe: async () => Promise.reject(new Error('boom')) })).toBeNull()
  })

  it('preserves valid UTF-8 with ANSI escapes and decodes legacy GBK lines including mixed streams', () => {
    const mixed = [
      Buffer.from('\x1B[32mstdout=中文 🎉\x1B[0m\r\n', 'utf8'),
      Buffer.concat([GBK_WHERE_MISSING, Buffer.from('\r\n')]),
      Buffer.from('after=仍然UTF8\n', 'utf8'),
    ]
    const decoded = normalizeChunks(mixed, { platform: 'win32', fallbackEncoding: 'gbk' })
    expect(decoded).toBe('\x1B[32mstdout=中文 🎉\x1B[0m\r\n信息: 用提供的模式无法找到文件。\r\nafter=仍然UTF8\n')
    expect(decoded).not.toContain('\uFFFD')
  })

  it('handles byte-by-byte chunk splits for both UTF-8 and GBK without losing characters', () => {
    const utf8Line = Buffer.from('你好世界\n', 'utf8')
    const gbkLine = Buffer.concat([GBK_WHERE_MISSING, Buffer.from('\n')])
    const allBytes = Buffer.concat([utf8Line, gbkLine, Buffer.from('无换行中文', 'utf8')])
    const singleByteChunks = Array.from({ length: allBytes.length }, (_, i) => allBytes.subarray(i, i + 1))

    const decoded = normalizeChunks(singleByteChunks, { platform: 'win32', fallbackEncoding: 'gbk' })
    expect(decoded).toBe('你好世界\n信息: 用提供的模式无法找到文件。\n无换行中文')
  })

  it('flushes pure ASCII without trailing newlines immediately and handles >4KB lines across multibyte boundaries', () => {
    const normalizer = createWindowsOutputNormalizer({ platform: 'win32', fallbackEncoding: 'gbk' })
    expect(normalizer.push(Buffer.from('progress 50%'))?.toString('utf8')).toBe('progress 50%')
    expect(normalizer.flush()).toBeNull()

    const asciiPrefix = Buffer.alloc(4095, 0x61)
    const crossBoundaryGbk = Buffer.concat([asciiPrefix, GBK_CHINESE, Buffer.from('\n')])
    const decodedGbk = normalizeChunks(
      [crossBoundaryGbk.subarray(0, 4096), crossBoundaryGbk.subarray(4096)],
      { platform: 'win32', fallbackEncoding: 'gbk' },
    )
    expect(decodedGbk).toBe(`${'a'.repeat(4095)}中文\n`)

    const longUtf8 = `${'中'.repeat(1500)}\n`
    const longUtf8Buffer = Buffer.from(longUtf8, 'utf8')
    const decodedUtf8 = normalizeChunks(
      [longUtf8Buffer.subarray(0, 4096), longUtf8Buffer.subarray(4096)],
      { platform: 'win32', fallbackEncoding: 'gbk' },
    )
    expect(decodedUtf8).toBe(longUtf8)

    const longGbk = Buffer.concat([
      Buffer.concat(Array.from<Buffer>({ length: 2100 }).fill(GBK_CHINESE)),
      Buffer.from('\n'),
      Buffer.from('next=utf8中文\n', 'utf8'),
    ])
    const decodedLongGbk = normalizeChunks(
      [longGbk.subarray(0, 4097), longGbk.subarray(4097)],
      { platform: 'win32', fallbackEncoding: 'gbk' },
    )
    expect(decodedLongGbk).toBe(`${'中文'.repeat(2100)}\nnext=utf8中文\n`)
  })

  it('decodes UTF-16LE and UTF-16BE BOM streams even when the BOM splits across chunks', () => {
    const utf16le = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from('你好UTF16\r\n', 'utf16le')])
    expect(normalizeChunks([utf16le.subarray(0, 1), utf16le.subarray(1)], { platform: 'win32', fallbackEncoding: 'gbk' }))
      .toBe('你好UTF16\r\n')

    const utf16bePayload = Buffer.from('中文', 'utf16le').swap16()
    const utf16be = Buffer.concat([Buffer.from([0xFE, 0xFF]), utf16bePayload])
    expect(normalizeChunks([utf16be], { platform: 'win32', fallbackEncoding: 'gbk' })).toBe('中文')
  })

  it('passes bytes through unchanged off Windows or when fallback encoding is UTF-8, null, or invalid', () => {
    for (const options of [
      { platform: 'linux' as const, fallbackEncoding: 'gbk' },
      { platform: 'win32' as const, fallbackEncoding: null },
      { platform: 'win32' as const, fallbackEncoding: 'utf-8' },
      { platform: 'win32' as const, fallbackEncoding: 'not-a-real-encoding' },
    ]) {
      const normalizer = createWindowsOutputNormalizer(options)
      expect(normalizer.push(GBK_CHINESE)).toBe(GBK_CHINESE)
      expect(normalizer.flush()).toBeNull()
    }
  })
})
