import type { FileAction, NativeFileEngine } from '../files/NativeFileEngine'
import type { LinuxFileTarget } from './SpaceFileService'
import { AsyncLocalStorage } from 'node:async_hooks'
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { posix } from 'node:path'

interface LinuxFileMutation {
  engine: NativeFileEngine
  root: string
  target: LinuxFileTarget
  content: string | ((original: string) => string)
  signal?: AbortSignal
  directoryExists: (path: string) => Promise<boolean>
  assertCurrent: () => void
  authorize: () => Promise<void>
  changed: (operationId: string, path: string, kind: 'content' | 'structure') => void
}

interface TextVersion { text: string, etag: string }
export interface LinuxTextChange {
  target: LinuxFileTarget
  before: TextVersion | null
  after: TextVersion
}
export type LinuxMutationResult = LinuxTextChange | 'unknown' | 'not-applied'

interface LinuxMutationObservation { result?: LinuxMutationResult }
const observations = new AsyncLocalStorage<{ current?: LinuxMutationObservation }>()

export async function observeLinuxMutation<T>(execute: () => Promise<T>, receive: (result?: LinuxMutationResult) => void): Promise<T> {
  const observation: LinuxMutationObservation = {}
  const context: { current?: LinuxMutationObservation } = { current: observation }
  try {
    return await observations.run(context, execute)
  }
  finally {
    delete context.current
    receive(observation.result)
  }
}

export function isLinuxFileMissing(error: unknown) {
  return error instanceof Error && (error.message === 'FILE_NOT_FOUND' || ('code' in error && error.code === 'FILE_NOT_FOUND'))
}

export async function mutateLinuxText(options: LinuxFileMutation) {
  const { engine, root, target, content, signal } = options
  const { path } = target
  const observation = observations.getStore()?.current
  if (observation) {
    if (observation.result)
      throw new Error('FILE_INVALID_REQUEST')
    observation.result = 'not-applied'
  }
  const check = () => {
    signal?.throwIfAborted()
    options.assertCurrent()
  }
  if (!path)
    throw new Error('FILE_INVALID_REQUEST')
  check()
  const parents: string[] = []
  if (typeof content === 'string') {
    for (let parent = posix.dirname(path); parent !== '.'; parent = posix.dirname(parent)) {
      if (await options.directoryExists(parent))
        break
      parents.push(parent)
      check()
    }
  }
  const leaseId = randomUUID()
  const apply = async (path: string, action: FileAction) => {
    await options.authorize()
    check()
    const operationId = randomUUID()
    const cancel = () => {
      void engine.cancel(operationId).catch(() => {})
    }
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      const previous = observation?.result
      if (observation)
        observation.result = 'unknown'
      const result = await engine.mutate({ operationId, leaseId, root, path, action })
      const matches = result.operationId === operationId && result.kind === action.kind
      if (matches && result.status === 'not-applied') {
        if (observation)
          observation.result = previous
        throw new Error(result.error ?? 'FILE_OPERATION_FAILED')
      }
      const etag = action.kind === 'write' ? digest(action.text) : undefined
      if (!matches || result.status !== 'applied' || (etag && result.receipt?.etag !== etag))
        throw new Error('FILE_RECOVERY_REQUIRED: The operation outcome is unknown. Check the file before making another change.')
      options.changed(operationId, path, action.kind === 'write' ? 'content' : 'structure')
      options.assertCurrent()
      return etag
    }
    finally { signal?.removeEventListener('abort', cancel) }
  }
  check()
  await engine.acquire(leaseId, [{ root, path: parents.at(-1) ?? path, subtree: parents.length > 0 }], false, signal)
  try {
    await options.authorize()
    check()
    const document = parents.length
      ? null
      : await engine.read(root, path).catch((error: unknown) => {
          if (typeof content === 'string' && isLinuxFileMissing(error))
            return null
          throw error
        })
    check()
    const text = typeof content === 'string' ? content : content(document!.text)
    if (text.includes('\0') || Buffer.byteLength(text) > 16 * 1024 * 1024)
      throw new Error('FILE_UNSUPPORTED')
    if (!document) {
      for (const parent of parents.reverse())
        await apply(parent, { kind: 'createDirectory' })
      await apply(path, { kind: 'createFile' })
    }
    const etag = document || text ? await apply(path, { kind: 'write', text, expected: document?.etag ?? digest('') }) : undefined
    if (observation)
      observation.result = { target, before: document, after: { text, etag: etag ?? digest('') } }
  }
  finally { await engine.release(leaseId) }
}

function digest(text: string) {
  return createHash('sha256').update(text).digest('hex')
}
