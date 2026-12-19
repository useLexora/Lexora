import type { BigIntStats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import type { BuddyLocalResource } from '../../../shared/conversation/localResource'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { filePaths } from '../../../platform/filesystem/filePaths'
import { assertFileSnapshot } from '../../../platform/filesystem/fileResponse'
import { createSensitivePathMatcher } from '../permissions/sensitivePaths'
import { AttachmentError } from './AttachmentError'

export interface DesktopReference {
  localReference: BuddyLocalResource
  desktopVersion: string
}

const sensitivePaths = createSensitivePathMatcher()
const chunkSize = 1024 * 1024

function fileVersion(file: BuddyLocalResource, info: BigIntStats) {
  if (!info.isFile() || info.nlink !== 1n || info.size !== BigInt(file.sizeBytes))
    throw new AttachmentError('ATTACHMENT_INVALID')
  const identity = [file.path, info.dev, info.ino, info.size, info.birthtimeNs, info.mtimeNs, info.ctimeNs]
  return createHash('sha256').update(JSON.stringify(identity.map(String))).digest('hex')
}

export async function bindDesktopReference(file: BuddyLocalResource, expected?: string): Promise<DesktopReference> {
  try {
    const path = filePaths.resolveInput(file.path)
    if (file.kind !== 'file' || sensitivePaths.matches(path) || path !== file.path || await realpath(path) !== path)
      throw new AttachmentError('DIRECTORY_NOT_AUTHORIZED')
    const desktopVersion = fileVersion(file, await lstat(path, { bigint: true }))
    if (expected && desktopVersion !== expected)
      throw new AttachmentError('ATTACHMENT_INVALID')
    return { localReference: file, desktopVersion }
  }
  catch (error) {
    if (error instanceof AttachmentError)
      throw error
    throw new AttachmentError('ATTACHMENT_NOT_FOUND', { cause: error })
  }
}

async function openDesktopFile({ localReference: file, desktopVersion }: DesktopReference, signal: AbortSignal) {
  signal.throwIfAborted()
  await bindDesktopReference(file, desktopVersion)
  const handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await handle.stat({ bigint: true })
    if (fileVersion(file, before) !== desktopVersion)
      throw new Error('REFERENCE_FILE_CHANGED')
    signal.throwIfAborted()
    return { handle, verify: () => assertFileSnapshot(handle, file.path, before) }
  }
  catch (error) {
    await handle.close()
    throw error
  }
}

export async function withDesktopFile<T>(reference: DesktopReference, signal: AbortSignal, use: (handle: FileHandle) => Promise<T>): Promise<T> {
  const { handle, verify } = await openDesktopFile(reference, signal)
  try {
    const result = await use(handle)
    await verify()
    signal.throwIfAborted()
    return result
  }
  finally { await handle.close() }
}

export async function readDesktopRange(handle: FileHandle, position: number, length: number, signal: AbortSignal) {
  const bytes = Buffer.allocUnsafe(length)
  for (let offset = 0; offset < length;) {
    signal.throwIfAborted()
    const { bytesRead } = await handle.read(bytes, offset, length - offset, position + offset)
    if (!bytesRead)
      throw new Error('REFERENCE_FILE_CHANGED')
    offset += bytesRead
  }
  return bytes
}

export async function prepareDesktopDelivery(reference: DesktopReference, signal: AbortSignal, validate: () => void) {
  const size = reference.localReference.sizeBytes
  const hashes: Buffer[] = []
  const sha256 = await withDesktopFile(reference, signal, async (handle) => {
    const digest = createHash('sha256')
    for (let position = 0; position < size; position += chunkSize) {
      const bytes = await readDesktopRange(handle, position, Math.min(chunkSize, size - position), signal)
      digest.update(bytes)
      // 发送前逐块比对，避免等到远端收齐才发现原件已被替换。
      hashes.push(createHash('sha256').update(bytes).digest())
      if (hashes.length % 64 === 0)
        validate()
    }
    return digest.digest('hex')
  })
  async function* chunks(active: AbortSignal, check: () => void) {
    const { handle, verify } = await openDesktopFile(reference, active)
    try {
      for (const [index, hash] of hashes.entries()) {
        const position = index * chunkSize
        const bytes = await readDesktopRange(handle, position, Math.min(chunkSize, size - position), active)
        if (!createHash('sha256').update(bytes).digest().equals(hash))
          throw new Error('REFERENCE_FILE_CHANGED')
        if (index % 16 === 0)
          check()
        yield bytes
      }
      await verify()
      check()
    }
    finally { await handle.close() }
  }
  return { sha256, chunks }
}
