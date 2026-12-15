import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'

export const linuxUploadMaxBytes = 64 * 1024 * 1024

export interface LinuxStagedFile {
  directory: string
  path: string
  size: number
  sha256: string
}

export type LinuxFileUpload = (bytes: Uint8Array, publish: (file: LinuxStagedFile, signal: AbortSignal) => Promise<void>, signal?: AbortSignal) => Promise<void>

type StartUpload = (id: string, size: number) => ChildProcessWithoutNullStreams

export function createLinuxFileUpload(directory: string, lifetime: AbortSignal, start: StartUpload): LinuxFileUpload {
  return async (bytes, publish, signal) => {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > linuxUploadMaxBytes)
      throw new Error('FILE_INVALID_REQUEST')
    const disconnected = new AbortController()
    const active = AbortSignal.any([lifetime, disconnected.signal, AbortSignal.timeout(180_000), ...(signal ? [signal] : [])])
    active.throwIfAborted()
    const id = randomUUID()
    const payload = Buffer.from(bytes)
    const size = payload.byteLength
    const sha256 = createHash('sha256').update(payload).digest('hex')
    const child = start(id, size)
    const staged = Promise.withResolvers<void>()
    const closed = Promise.withResolvers<boolean>()
    let phase: 'starting' | 'uploading' | 'staged' | 'closing' = 'starting'
    const fail = () => disconnected.abort(new Error('LINUX_FILE_UPLOAD_FAILED'))
    const abort = () => {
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
          child.stdin.write(payload)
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
      await staged.promise
      active.throwIfAborted()
      await publish({ directory, path: `upload-${id}/bytes`, size, sha256 }, active)
    }
    finally {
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
