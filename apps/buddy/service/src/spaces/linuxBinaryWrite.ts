import type { LinuxStagedFile } from '../../../platform/linuxWorkspace/fileUpload'
import type { NativeFileEngine, NativeFileMutation, NativeFileOperation } from '../files/NativeFileEngine'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import { linuxUploadMaxBytes } from '../../../platform/linuxWorkspace/fileUpload'

interface LinuxBinaryWrite {
  engine: NativeFileEngine
  root: string
  directory: string
  path: string
  bytes: Uint8Array
  signal?: AbortSignal
  authorize: () => Promise<void>
  changed: (operationId: string) => void
}

const stagingRoot = 'linux-publication'

export function validateLinuxBinaryWrite(path: string, bytes: Uint8Array) {
  if (!(bytes instanceof Uint8Array) || !path || Buffer.byteLength(path) > 4096 || path.includes('\\') || path.includes('\0') || /^[a-z]:/i.test(path))
    throw new Error('FILE_INVALID_REQUEST')
  const parts = path.split('/')
  if (parts.length > 127 || parts.some(part => !part || part === '.' || part === '..'))
    throw new Error('FILE_INVALID_REQUEST')
  if (bytes.byteLength > linuxUploadMaxBytes)
    throw new Error('FILE_TOO_LARGE')
}

export async function createLinuxBinaryFile(options: LinuxBinaryWrite) {
  const { engine, bytes, path, signal } = options
  signal?.throwIfAborted()
  validateLinuxBinaryWrite(path, bytes)
  await options.authorize()
  await engine.withLinuxUpload(bytes, (stage, active) => publish(options, stage, active), signal)
}

async function publish(options: LinuxBinaryWrite, stage: LinuxStagedFile, signal: AbortSignal) {
  const { engine, root, path, directory } = options
  const check = async () => {
    signal.throwIfAborted()
    await options.authorize()
    signal.throwIfAborted()
  }
  await check()
  await engine.registerLinuxWriteRoot(stagingRoot, stage.directory)
  const leaseId = randomUUID()
  const parents: string[] = []
  for (let parent = posix.dirname(path); parent !== '.'; parent = posix.dirname(parent))
    parents.push(parent)
  const request: NativeFileMutation = {
    root,
    leaseId,
    path,
    operationId: randomUUID(),
    action: { kind: 'writeFile', stagingRoot, stagingPath: stage.path, size: stage.size, sha256: stage.sha256 },
  }
  const confirm = (mutation: NativeFileMutation, record: NativeFileOperation | null) => {
    if (record?.status === 'not-applied')
      throw new Error(record.error ?? 'FILE_OPERATION_FAILED')
    if (record?.status !== 'applied' || record.operationId !== mutation.operationId || record.kind !== mutation.action.kind
      || posix.normalize(record.source) !== posix.join(directory, mutation.path)
      || (mutation.action.kind === 'writeFile' && record.receipt?.etag !== stage.sha256)) {
      throw new Error(`FILE_RECOVERY_REQUIRED: ${mutation.operationId}`)
    }
    options.changed(mutation.operationId)
  }
  const apply = async (mutation: NativeFileMutation) => {
    await check()
    const cancel = () => {
      void engine.cancel(mutation.operationId).catch(() => {})
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      signal.throwIfAborted()
      confirm(mutation, await engine.mutate(mutation))
    }
    finally { signal.removeEventListener('abort', cancel) }
  }
  await check()
  await engine.acquire(leaseId, [
    ...parents.map(path => ({ root, path, subtree: false })),
    { root, path, subtree: false },
    { root: stagingRoot, path: stage.path, subtree: false },
  ], false, signal)
  let interrupted = false
  try {
    for (const parent of parents.reverse()) {
      try {
        await apply({ operationId: randomUUID(), leaseId, root, path: parent, action: { kind: 'createDirectory' } })
      }
      catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'FILE_CONFLICT'))
          throw error
      }
    }
    try {
      await apply(request)
    }
    catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'FILE_ENGINE_INTERRUPTED'))
        throw error
      interrupted = true
    }
  }
  finally { await engine.release(leaseId) }
  if (interrupted) {
    await check()
    confirm(request, await engine.query(request.operationId, request).catch(() => null))
  }
  await options.authorize()
}
