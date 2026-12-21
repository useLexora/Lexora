import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Writable } from 'node:stream'
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'

export const linuxUploadMaxBytes = 64 * 1024 * 1024
const blockSize = 256 * 1024
const idleTimeout = 180_000

export interface LinuxUploadSource {
  size: number
  sha256: string
  chunks: AsyncIterable<Uint8Array>
  onProgress?: (sentBytes: number) => void
  assertCurrent?: () => void
}

export interface LinuxStagedFile {
  directory: string
  path: string
  size: number
  sha256: string
}

export type LinuxFileUpload = (source: Uint8Array | LinuxUploadSource, publish: (file: LinuxStagedFile, signal: AbortSignal) => Promise<void>, signal?: AbortSignal) => Promise<void>

type StartUpload = (id: string, size: number) => ChildProcessWithoutNullStreams

export function validateLinuxUploadSource(source: LinuxUploadSource): LinuxUploadSource {
  if (!source || source instanceof Uint8Array)
    throw new Error('FILE_INVALID_REQUEST')
  const { size, sha256, chunks, onProgress, assertCurrent } = source
  if (!Number.isSafeInteger(size) || size < 0 || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)
    || typeof chunks?.[Symbol.asyncIterator] !== 'function' || (onProgress !== undefined && typeof onProgress !== 'function')
    || (assertCurrent !== undefined && typeof assertCurrent !== 'function')) {
    throw new Error('FILE_INVALID_REQUEST')
  }
  return { size, sha256, chunks, onProgress, assertCurrent }
}

function byteSource(bytes: Uint8Array): LinuxUploadSource {
  if (bytes.byteLength > linuxUploadMaxBytes)
    throw new Error('FILE_INVALID_REQUEST')
  return {
    size: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    chunks: (async function* () { yield bytes })(),
  }
}

async function send(source: LinuxUploadSource, input: Writable, signal: AbortSignal, idle: NodeJS.Timeout) {
  const { size, sha256, chunks, onProgress } = source
  const hash = createHash('sha256')
  const iterator = chunks[Symbol.asyncIterator]()
  let sent = 0
  let done = false
  const close = async () => {
    if (!done) {
      done = true
      await iterator.return?.()
    }
  }
  const abort = () => {
    void close().catch(() => {})
  }
  signal.addEventListener('abort', abort, { once: true })
  try {
    while (true) {
      signal.throwIfAborted()
      const next = await iterator.next()
      signal.throwIfAborted()
      if (next.done) {
        done = true
        break
      }
      const chunk = next.value
      if (!(chunk instanceof Uint8Array))
        throw new Error('FILE_INVALID_REQUEST')
      if (chunk.byteLength > size - sent)
        throw new Error('FILE_CHANGED')
      for (let offset = 0; offset < chunk.byteLength; offset += blockSize) {
        const block = Buffer.from(chunk.subarray(offset, offset + blockSize))
        hash.update(block)
        await new Promise<void>((resolve, reject) => {
          input.write(block, error => error ? reject(new Error('LINUX_FILE_UPLOAD_FAILED')) : resolve())
        })
        signal.throwIfAborted()
        sent += block.byteLength
        idle.refresh()
        onProgress?.(sent)
        signal.throwIfAborted()
      }
    }
    if (sent !== size || hash.digest('hex') !== sha256)
      throw new Error('FILE_CHANGED')
    if (!sent)
      onProgress?.(0)
  }
  finally {
    signal.removeEventListener('abort', abort)
    await close()
  }
}

export function createLinuxFileUpload(directory: string, lifetime: AbortSignal, start: StartUpload): LinuxFileUpload {
  return async (input, publish, signal) => {
    const disconnected = new AbortController()
    const active = AbortSignal.any([lifetime, disconnected.signal, ...(signal ? [signal] : [])])
    active.throwIfAborted()
    const source = input instanceof Uint8Array ? byteSource(input) : validateLinuxUploadSource(input)
    const { size, sha256 } = source
    const id = randomUUID()
    const child = start(id, size)
    const sent = Promise.withResolvers<void>()
    const staged = Promise.withResolvers<void>()
    const closed = Promise.withResolvers<boolean>()
    let phase: 'starting' | 'uploading' | 'staged' | 'closing' = 'starting'
    const fail = () => disconnected.abort(new Error('LINUX_FILE_UPLOAD_FAILED'))
    const idle = setTimeout(() => disconnected.abort(new Error('LINUX_FILE_UPLOAD_TIMEOUT')), idleTimeout)
    const abort = () => {
      sent.reject(active.reason)
      staged.reject(active.reason)
      if (phase !== 'staged')
        child.stdin.destroy()
    }
    active.addEventListener('abort', abort, { once: true })
    child.on('error', fail)
    child.stdin.on('error', fail)
    child.stderr.on('error', fail).resume()
    child.stdout.on('error', fail)
    child.once('close', (code) => {
      if (phase !== 'closing')
        fail()
      closed.resolve(code === 0)
    })
    child.stdout.on('data', (chunk: Buffer) => {
      for (const marker of chunk) {
        if (active.aborted)
          return
        if (phase === 'starting' && marker === 1) {
          phase = 'uploading'
          idle.refresh()
          void send(source, child.stdin, active, idle).then(sent.resolve, sent.reject)
        }
        else if (phase === 'uploading' && marker === 2) {
          phase = 'staged'
          staged.resolve()
        }
        else {
          fail()
          return
        }
      }
    })
    let cleaned: boolean
    try {
      active.throwIfAborted()
      await Promise.all([sent.promise, staged.promise])
      clearTimeout(idle)
      active.throwIfAborted()
      await publish({ directory, path: `upload-${id}/bytes`, size, sha256 }, active)
      active.throwIfAborted()
    }
    finally {
      clearTimeout(idle)
      phase = 'closing'
      active.removeEventListener('abort', abort)
      child.stdin.end()
      const kill = setTimeout(() => child.kill('SIGKILL'), 5000)
      cleaned = await closed.promise
      clearTimeout(kill)
    }
    if (!cleaned)
      throw new Error('LINUX_FILE_UPLOAD_CLEANUP_FAILED')
  }
}
