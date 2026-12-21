import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { win32 } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'

const executeFile = promisify(execFile)
const MAX_LINE_BUFFER_BYTES = 4096
const WINDOWS_CODEPAGE_PROBE_TIMEOUT_MS = 2000
const EMPTY = Buffer.alloc(0)

const WINDOWS_CODEPAGE_ENCODINGS: Readonly<Record<number, string>> = {
  65001: 'utf-8',
  54936: 'gb18030',
  874: 'windows-874',
  932: 'shift_jis',
  936: 'gbk',
  949: 'euc-kr',
  950: 'big5',
  1250: 'windows-1250',
  1251: 'windows-1251',
  1252: 'windows-1252',
  1253: 'windows-1253',
  1254: 'windows-1254',
  1255: 'windows-1255',
  1256: 'windows-1256',
  1257: 'windows-1257',
  1258: 'windows-1258',
}

let cachedConsoleEncoding: Promise<string | null> | undefined

export function parseWindowsCodePage(raw: string): number | null {
  const match = /\b(\d{3,5})\b/.exec(raw)
  const codePage = match ? Number(match[1]) : Number.NaN
  return Number.isInteger(codePage) && codePage > 0 ? codePage : null
}

export function resolveWindowsCodePageEncoding(codePage: number): string | null {
  const encoding = WINDOWS_CODEPAGE_ENCODINGS[codePage]
  return !encoding || encoding === 'utf-8' ? null : encoding
}

export function resolveWindowsConsoleEncoding(options: {
  platform?: NodeJS.Platform
  probe?: () => Promise<string>
} = {}): Promise<string | null> {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32')
    return Promise.resolve(null)
  if (options.probe)
    return probeConsoleEncoding(options.probe)
  cachedConsoleEncoding ??= probeConsoleEncoding(runWindowsChcp)
  return cachedConsoleEncoding
}

async function probeConsoleEncoding(probe: () => Promise<string>): Promise<string | null> {
  try {
    const codePage = parseWindowsCodePage(await probe())
    return codePage === null ? null : resolveWindowsCodePageEncoding(codePage)
  }
  catch {
    return null
  }
}

async function runWindowsChcp(): Promise<string> {
  const systemRoot = Object.entries(process.env).find(([key]) => key.toUpperCase() === 'SYSTEMROOT')?.[1]
  const executable = systemRoot ? win32.join(systemRoot, 'System32', 'cmd.exe') : 'cmd.exe'
  const { stdout, stderr } = await executeFile(executable, ['/d', '/s', '/c', 'chcp'], {
    encoding: 'utf8',
    timeout: WINDOWS_CODEPAGE_PROBE_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: 4096,
    windowsHide: true,
  })
  return `${stdout}\n${stderr}`
}

export function createWindowsOutputNormalizer(options: {
  platform?: NodeJS.Platform
  fallbackEncoding: string | null
}): {
  push: (chunk: Buffer) => Buffer | null
  flush: () => Buffer | null
} {
  const platform = options.platform ?? process.platform
  const legacyEncoding = platform === 'win32' && options.fallbackEncoding && options.fallbackEncoding.toLowerCase() !== 'utf-8'
    ? options.fallbackEncoding
    : null
  if (!legacyEncoding) {
    return {
      push: chunk => chunk.length > 0 ? chunk : null,
      flush: () => null,
    }
  }

  try {
    // Validate encoding label upfront so a bad runtime label degrades cleanly to passthrough.
    void new TextDecoder(legacyEncoding)
  }
  catch {
    return {
      push: chunk => chunk.length > 0 ? chunk : null,
      flush: () => null,
    }
  }

  const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let pendingBomByte: number | null | undefined
  let utf16Decoder: TextDecoder | null = null
  let lineLegacyDecoder: TextDecoder | null = null
  let pendingLine: Buffer = EMPTY

  const decodeSegment = (segment: Buffer): Buffer => {
    if (segment.length === 0 || isAscii(segment))
      return segment
    try {
      strictUtf8.decode(segment)
      return segment
    }
    catch {
      return Buffer.from(new TextDecoder(legacyEncoding).decode(segment), 'utf8')
    }
  }

  const processLines = (input: Buffer, outputs: Buffer[]): void => {
    let cursor = 0
    while (cursor < input.length) {
      if (lineLegacyDecoder) {
        const boundary = findLineBoundary(input, cursor)
        if (boundary === -1) {
          const text = lineLegacyDecoder.decode(input.subarray(cursor), { stream: true })
          if (text)
            outputs.push(Buffer.from(text, 'utf8'))
          return
        }
        const text = lineLegacyDecoder.decode(input.subarray(cursor, boundary + 1), { stream: true }) + lineLegacyDecoder.decode()
        if (text)
          outputs.push(Buffer.from(text, 'utf8'))
        lineLegacyDecoder = null
        cursor = boundary + 1
        continue
      }

      const combined = pendingLine.length > 0
        ? Buffer.concat([pendingLine, input.subarray(cursor)])
        : input.subarray(cursor)
      pendingLine = EMPTY
      cursor = input.length

      let segmentStart = 0
      for (let i = 0; i < combined.length; i++) {
        const byte = combined[i]!
        if (byte === 0x0A || byte === 0x0D) {
          outputs.push(decodeSegment(combined.subarray(segmentStart, i + 1)))
          segmentStart = i + 1
        }
      }

      const tail = combined.subarray(segmentStart)
      if (tail.length === 0)
        return
      if (isAscii(tail)) {
        outputs.push(tail)
        return
      }
      if (tail.length < MAX_LINE_BUFFER_BYTES) {
        pendingLine = Buffer.from(tail)
        return
      }

      const incomplete = trailingIncompleteUtf8Length(tail)
      const head = tail.subarray(0, tail.length - incomplete)
      const rest = tail.subarray(tail.length - incomplete)
      if (head.length > 0 && isStrictUtf8(strictUtf8, head)) {
        outputs.push(head)
        pendingLine = rest.length > 0 ? Buffer.from(rest) : EMPTY
        return
      }
      lineLegacyDecoder = new TextDecoder(legacyEncoding)
      const text = lineLegacyDecoder.decode(tail, { stream: true })
      if (text)
        outputs.push(Buffer.from(text, 'utf8'))
    }
  }

  const combineOutputs = (outputs: Buffer[]): Buffer | null => {
    if (outputs.length === 0)
      return null
    return outputs.length === 1 ? outputs[0]! : Buffer.concat(outputs)
  }

  return {
    push(chunk: Buffer): Buffer | null {
      if (chunk.length === 0)
        return null
      if (utf16Decoder) {
        const text = utf16Decoder.decode(chunk, { stream: true })
        return text ? Buffer.from(text, 'utf8') : null
      }
      let data = chunk
      if (pendingBomByte !== null) {
        const candidate = pendingBomByte === undefined
          ? chunk
          : Buffer.concat([Buffer.from([pendingBomByte]), chunk])
        const [first, second] = candidate
        if (second === undefined && (first === 0xFF || first === 0xFE)) {
          pendingBomByte = first
          return null
        }
        pendingBomByte = null
        if ((first === 0xFF && second === 0xFE) || (first === 0xFE && second === 0xFF)) {
          utf16Decoder = new TextDecoder(first === 0xFF ? 'utf-16le' : 'utf-16be')
          const text = utf16Decoder.decode(candidate, { stream: true })
          return text ? Buffer.from(text, 'utf8') : null
        }
        data = candidate
      }
      const outputs: Buffer[] = []
      processLines(data, outputs)
      return combineOutputs(outputs)
    },
    flush(): Buffer | null {
      if (utf16Decoder) {
        const text = utf16Decoder.decode()
        utf16Decoder = null
        return text ? Buffer.from(text, 'utf8') : null
      }
      const outputs: Buffer[] = []
      if (typeof pendingBomByte === 'number') {
        const byte = pendingBomByte
        pendingBomByte = null
        outputs.push(decodeSegment(Buffer.from([byte])))
      }
      else {
        pendingBomByte = null
      }
      if (lineLegacyDecoder) {
        const text = lineLegacyDecoder.decode()
        lineLegacyDecoder = null
        if (text)
          outputs.push(Buffer.from(text, 'utf8'))
      }
      if (pendingLine.length > 0) {
        const remaining = pendingLine
        pendingLine = EMPTY
        outputs.push(decodeSegment(remaining))
      }
      return combineOutputs(outputs)
    },
  }
}

export function wrapShellOutputCallback(
  onData: (data: Buffer) => void,
  options: { platform?: NodeJS.Platform, fallbackEncoding: string | null },
): {
  onData: (data: Buffer) => void
  flush: () => void
} {
  const normalizer = createWindowsOutputNormalizer(options)
  return {
    onData(chunk) {
      const normalized = normalizer.push(chunk)
      if (normalized && normalized.length > 0)
        onData(normalized)
    },
    flush() {
      const remaining = normalizer.flush()
      if (remaining && remaining.length > 0)
        onData(remaining)
    },
  }
}

function isAscii(buffer: Buffer): boolean {
  for (let i = 0; i < buffer.length; i++) {
    if (buffer[i]! > 0x7F)
      return false
  }
  return true
}

function isStrictUtf8(decoder: TextDecoder, buffer: Buffer): boolean {
  try {
    decoder.decode(buffer)
    return true
  }
  catch {
    return false
  }
}

function findLineBoundary(buffer: Buffer, start: number): number {
  for (let i = start; i < buffer.length; i++) {
    const byte = buffer[i]!
    if (byte === 0x0A || byte === 0x0D)
      return i
  }
  return -1
}

function trailingIncompleteUtf8Length(buffer: Buffer): number {
  let index = buffer.length - 1
  let continuations = 0
  while (index >= 0 && continuations < 3) {
    const byte = buffer[index]!
    if (byte < 0x80 || byte > 0xBF)
      break
    continuations++
    index--
  }
  if (index < 0)
    return 0
  const lead = buffer[index]!
  const expected = lead >= 0xC2 && lead <= 0xDF
    ? 2
    : lead >= 0xE0 && lead <= 0xEF
      ? 3
      : lead >= 0xF0 && lead <= 0xF4
        ? 4
        : 1
  const available = continuations + 1
  return expected > 1 && available < expected ? available : 0
}
