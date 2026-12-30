import type { LinuxStagedFile, LinuxUploadSource } from '../../../platform/linuxWorkspace/fileUpload'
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
  source: Uint8Array | LinuxUploadSource
  signal?: AbortSignal
  authorize: () => Promise<void>
  changed: (operationId: string, path: string) => void
}

const stagingRoot = 'linux-publication'
const uncertainMutationErrors = new Set(['FILE_ENGINE_INTERRUPTED', 'FILE_JOURNAL_FAILED', 'FILE_PROTOCOL_FAILED', 'FILE_RECOVERY_REQUIRED', 'FILE_IO_FAILED'])

export class LinuxWriteRecoveryError extends Error {
  readonly code = 'FILE_RECOVERY_REQUIRED'

  readonly operationId: string

  constructor(operationId: string, parent = false) {
    const outcome = parent ? 'Check the parent directory. The file write did not start.' : 'The write may have completed.'
    super(`FILE_RECOVERY_REQUIRED: ${operationId}. ${outcome} Check the target and the original operation before making another change. Do not replay the write.`)
    this.operationId = operationId
  }
}

export function validateLinuxBinaryWrite(path: string, source: Uint8Array | LinuxUploadSource) {
  if (!path || Buffer.byteLength(path) > 4096 || path.includes('\\') || path.includes('\0') || /^[a-z]:/i.test(path))
    throw new Error('FILE_INVALID_REQUEST')
  const parts = path.split('/')
  if (parts.length > 127 || parts.some(part => !part || part === '.' || part === '..'))
    throw new Error('FILE_INVALID_REQUEST')
  if (source instanceof Uint8Array && source.byteLength > linuxUploadMaxBytes)
    throw new Error('FILE_TOO_LARGE')
}

async function authorize(options: LinuxBinaryWrite) {
  const { source } = options
  const assertCurrent = source instanceof Uint8Array ? undefined : source.assertCurrent
  assertCurrent?.()
  await options.authorize()
  assertCurrent?.()
}

export async function createLinuxBinaryFile(options: LinuxBinaryWrite) {
  const { engine, source, path, signal } = options
  signal?.throwIfAborted()
  validateLinuxBinaryWrite(path, source)
  await authorize(options)
  let published: string | undefined
  try {
    await engine.withLinuxUpload(source, async (stage, active) => {
      if (!(source instanceof Uint8Array) && (stage.size !== source.size || stage.sha256 !== source.sha256))
        throw new Error('FILE_CHANGED')
      published = await publish(options, stage, active)
      await authorize(options)
    }, signal)
  }
  catch (error) {
    if (published)
      throw new LinuxWriteRecoveryError(published)
    throw error
  }
}

async function publish(options: LinuxBinaryWrite, stage: LinuxStagedFile, signal: AbortSignal) {
  const { engine, root, path, directory } = options
  const check = async () => {
    signal.throwIfAborted()
    await authorize(options)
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
  const recovery = (mutation: NativeFileMutation) => new LinuxWriteRecoveryError(mutation.operationId, mutation.action.kind === 'createDirectory')
  const confirm = (mutation: NativeFileMutation, record: NativeFileOperation | null) => {
    if (!record || record.operationId !== mutation.operationId || record.kind !== mutation.action.kind
      || posix.normalize(record.source) !== posix.join(directory, mutation.path)) {
      throw recovery(mutation)
    }
    if (record.status === 'not-applied')
      throw new Error(record.error ?? 'FILE_OPERATION_FAILED')
    if (record.status !== 'applied' || (mutation.action.kind === 'writeFile' && record.receipt?.etag !== stage.sha256))
      throw recovery(mutation)
    options.changed(mutation.operationId, mutation.path)
  }
  const apply = async (mutation: NativeFileMutation) => {
    await check()
    const cancel = () => {
      void engine.cancel(mutation.operationId).catch(() => {})
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      signal.throwIfAborted()
      const record = await engine.mutate(mutation).catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && typeof error.code === 'string' && uncertainMutationErrors.has(error.code))
          return null
        throw error
      })
      if (!record)
        return mutation
      confirm(mutation, record)
    }
    finally { signal.removeEventListener('abort', cancel) }
  }
  const commit = async () => {
    for (const parent of parents.reverse()) {
      try {
        const unresolved = await apply({ operationId: randomUUID(), leaseId, root, path: parent, action: { kind: 'createDirectory' } })
        if (unresolved)
          return unresolved
      }
      catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'FILE_CONFLICT'))
          throw error
      }
    }
    return apply(request)
  }
  await check()
  await engine.acquire(leaseId, [
    ...parents.map(path => ({ root, path, subtree: false })),
    { root, path, subtree: false },
    { root: stagingRoot, path: stage.path, subtree: false },
  ], false, signal)
  let released = false
  const unresolved = await commit().finally(async () => {
    released = await engine.release(leaseId).then(() => true, () => false)
  })
  if (unresolved) {
    const receipt = await check().then(() => engine.query(unresolved.operationId, unresolved)).catch(() => null)
    confirm(unresolved, receipt)
    if (unresolved !== request)
      throw recovery(unresolved)
  }
  if (!released)
    throw recovery(request)
  return request.operationId
}
