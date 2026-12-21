import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { access, lstat, mkdir, open, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import { promisify } from 'node:util'
import { gunzip, gzip } from 'node:zlib'

import { syncStorageDirectory } from '../../../platform/storage/storageFiles'

export const CHANGE_PACK_TARGET_BYTES = 8 * 1024 * 1024
const MAX_LOOSE_BYTES = 8 * 1024 * 1024

export function isOwnedLooseName(name: string): boolean {
  return /^(?:[a-f0-9]{64}|[a-z0-9][\w-]{0,127}-(?:before|after))\.txt$/i.test(name)
}

export async function readOwnedLooseSnapshot(directory: string, path: string): Promise<string | null> {
  if (path !== join(directory, basename(path)) || !isOwnedLooseName(basename(path)))
    return null
  try {
    const stat = await lstat(path)
    if (!stat.isFile() || stat.size > MAX_LOOSE_BYTES || relative(path, await realpath(path)) !== '')
      return null
    const file = await open(path, 'r')
    try {
      const opened = await file.stat()
      if (opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size !== stat.size)
        return null
      const bytes = await file.readFile()
      const text = bytes.toString('utf8')
      if (bytes.length !== stat.size || !Buffer.from(text).equals(bytes))
        return null
      const contentKey = /^([a-f0-9]{64})\.txt$/.exec(basename(path))?.[1]
      return !contentKey || hashSnapshotText(text) === contentKey ? text : null
    }
    finally { await file.close() }
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return null
    throw error
  }
}

const gzipAsync = promisify(gzip)
const gunzipAsync = promisify(gunzip)

const PACK_MAGIC = Buffer.from('LXCHPK01', 'ascii')
const MAX_PACK_DECOMPRESSED_BYTES = 128 * 1024 * 1024
const PACK_POINTER_PATTERN = /\.pack#([a-f0-9]{64})$/
const CONTENT_HASH_PATTERN = /^[a-f0-9]{64}$/

export interface PackedSnapshotPointer {
  packPath: string
  key: string
}

export function hashSnapshotText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function formatPackedSnapshotPointer(packPath: string, key: string): string {
  if (!CONTENT_HASH_PATTERN.test(key))
    throw new Error('Invalid change snapshot content hash')
  return `${packPath}#${key}`
}

export function parsePackedSnapshotPointer(snapshotPath: string): PackedSnapshotPointer | null {
  const match = PACK_POINTER_PATTERN.exec(snapshotPath)
  if (!match)
    return null
  const key = match[1]!
  return {
    packPath: snapshotPath.slice(0, snapshotPath.length - key.length - 1),
    key,
  }
}

export function resolveSnapshotFilePath(snapshotPath: string): string {
  return parsePackedSnapshotPointer(snapshotPath)?.packPath ?? snapshotPath
}

export async function readChangeSnapshot(
  snapshotPath: string,
  packCache?: Map<string, Promise<Map<string, string> | null>>,
): Promise<string | null> {
  const packed = parsePackedSnapshotPointer(snapshotPath)
  if (!packed) {
    try {
      return await readFile(snapshotPath, 'utf8')
    }
    catch {
      return null
    }
  }
  let pending = packCache?.get(packed.packPath)
  if (!pending) {
    pending = readChangeSnapshotPack(packed.packPath)
    packCache?.set(packed.packPath, pending)
  }
  const entries = await pending
  return entries?.get(packed.key) ?? null
}

export async function writeContentAddressedSnapshot(directory: string, filePath: string, text: string): Promise<void> {
  try {
    await access(filePath)
    return
  }
  catch {}
  await mkdir(directory, { mode: 0o700, recursive: true })
  const temporary = join(directory, `.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, text, { flag: 'wx', mode: 0o600 })
    try {
      await rename(temporary, filePath)
    }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST' || code === 'EPERM') {
        await access(filePath)
        await unlink(temporary).catch(() => {})
        return
      }
      throw error
    }
  }
  catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}

export async function readChangeSnapshotPack(packPath: string): Promise<Map<string, string> | null> {
  let raw: Buffer
  try {
    const stat = await lstat(packPath)
    if (!stat.isFile() || stat.size > MAX_PACK_DECOMPRESSED_BYTES + 1024 * 1024 || relative(packPath, await realpath(packPath)) !== '')
      return null
    raw = await readFile(packPath)
  }
  catch {
    return null
  }
  return decodeChangeSnapshotPack(raw)
}

async function decodeChangeSnapshotPack(raw: Buffer): Promise<Map<string, string> | null> {
  if (raw.length <= PACK_MAGIC.length || !raw.subarray(0, PACK_MAGIC.length).equals(PACK_MAGIC))
    return null
  try {
    const inflated = await gunzipAsync(raw.subarray(PACK_MAGIC.length), { maxOutputLength: MAX_PACK_DECOMPRESSED_BYTES })
    const parsed = JSON.parse(inflated.toString('utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return null
    const record = parsed as { version?: unknown, entries?: unknown }
    if (record.version !== 1 || !record.entries || typeof record.entries !== 'object' || Array.isArray(record.entries))
      return null
    const entries = new Map<string, string>()
    for (const [key, value] of Object.entries(record.entries as Record<string, unknown>)) {
      if (!CONTENT_HASH_PATTERN.test(key) || typeof value !== 'string' || hashSnapshotText(value) !== key)
        return null
      entries.set(key, value)
    }
    return entries
  }
  catch {
    return null
  }
}

export async function writeVerifiedChangeSnapshotPack(packPath: string, entries: ReadonlyMap<string, string>): Promise<void> {
  const ordered: Record<string, string> = {}
  for (const key of [...entries.keys()].sort()) {
    if (!CONTENT_HASH_PATTERN.test(key))
      throw new Error('Invalid change snapshot content hash')
    const text = entries.get(key)!
    if (hashSnapshotText(text) !== key)
      throw new Error('Change snapshot content hash mismatch before write')
    ordered[key] = text
  }
  const compressed = await gzipAsync(Buffer.from(JSON.stringify({ version: 1, entries: ordered }), 'utf8'), { level: 6 })
  const payload = Buffer.concat([PACK_MAGIC, compressed])
  const directory = dirname(packPath)
  if (relative(directory, await realpath(directory)) !== '')
    throw new Error('CHANGE_SNAPSHOT_DIRECTORY_CHANGED')
  const temporary = join(directory, `.${randomUUID()}.pack.tmp`)
  try {
    await writeFile(temporary, payload, { flag: 'wx', mode: 0o600, flush: true })
    const verified = await readChangeSnapshotPack(temporary)
    if (!verified || verified.size !== entries.size)
      throw new Error('Change snapshot pack verification failed')
    for (const [key, value] of verified) {
      if (hashSnapshotText(value) !== key || entries.get(key) !== value)
        throw new Error('Change snapshot pack integrity mismatch')
    }
    await rename(temporary, packPath)
    await syncStorageDirectory(directory)
  }
  catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}
