import type { ReleaseRoute } from '../../../platform/network/releaseAssets'
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import { z } from 'zod'
import { downloadReleaseRange } from '../../../platform/network/releaseAssets'

const blockMap = z.object({
  version: z.literal('2'),
  files: z.tuple([z.object({
    name: z.literal('file'),
    offset: z.literal(0),
    sizes: z.array(z.int().positive().max(32768)).max(125_000),
    checksums: z.array(z.string().regex(/^[A-Z0-9+/]{24}$/i)).max(125_000),
  })]),
})

async function readBlocks(path: string, size: number) {
  const json = await promisify(gunzip)(await readFile(path), { maxOutputLength: 6 * 1024 * 1024 })
  const [file] = blockMap.parse(JSON.parse(json.toString('utf8'))).files
  if (file.sizes.length !== file.checksums.length || file.sizes.reduce((sum, length) => sum + length, 0) !== size)
    throw new Error('UPDATE_BLOCKMAP_INVALID')
  return file
}

interface Segment {
  start: number
  end: number
  source: number | null
}

export async function planWindowsUpdate(oldMap: string, newMap: string, baseSize: number, size: number) {
  const old = await readBlocks(oldMap, baseSize)
  const next = await readBlocks(newMap, size)
  const offsets = new Map<string, number>()
  let offset = 0
  for (const [index, length] of old.sizes.entries()) {
    offsets.set(`${old.checksums[index]}:${length}`, offset)
    offset += length
  }

  const segments: Segment[] = []
  let start = 0
  let lastRange = -1
  for (const [index, length] of next.sizes.entries()) {
    const source = offsets.get(`${next.checksums[index]}:${length}`) ?? null
    const end = start + length
    const previous = segments.at(-1)
    const range = segments[lastRange]
    if (source === null && range && start - range.end <= 64 * 1024) {
      segments.length = lastRange + 1
      range.end = end
    }
    else if (previous && previous.source !== null && source === previous.source + previous.end - previous.start) {
      previous.end = end
    }
    else {
      if (source === null)
        lastRange = segments.length
      segments.push({ start, end, source })
    }
    start = end
  }
  const ranges = segments.filter(segment => segment.source === null)
  const bytes = ranges.reduce((sum, segment) => sum + segment.end - segment.start, 0)
  if (ranges.length > 64 || segments.length > 2048)
    throw new Error('UPDATE_BLOCKMAP_FRAGMENTED')
  return { segments, bytes }
}

export async function* rebuildWindowsInstaller(options: ReleaseRoute, base: string, segments: Segment[], received: (length: number) => void): AsyncGenerator<Uint8Array> {
  for (const { start, end, source } of segments) {
    options.signal.throwIfAborted()
    if (source !== null) {
      yield* createReadStream(base, { start: source, end: source + end - start - 1, signal: options.signal })
      continue
    }
    for await (const chunk of downloadReleaseRange(options, start, end)) {
      received(chunk.byteLength)
      yield chunk
    }
  }
}
