import type { PreparedLinuxRuntime } from '../../../platform/linuxWorkspace/workspaceRuntime'
import type { BoundedSemaphore } from '../../../shared/async/BoundedSemaphore'
import type { LinuxWorkspace } from '../../../shared/spaces/linuxWorkspace'
import type { NativeFileEngine } from '../files/NativeFileEngine'
import { Buffer } from 'node:buffer'
import { posix } from 'node:path'
import bootstrap from '../../../platform/linuxWorkspace/workspace-runtime.sh?raw'
import { isPrivateLinuxPath } from '../../../platform/linuxWorkspace/workspaceDirectories'
import { indexLinuxResources, statLinuxResources } from '../../../platform/linuxWorkspace/workspaceRuntime'

interface Snapshot { version: string, bytes: Buffer }
type Document = Snapshot | 'missing' | 'oversized' | 'unreadable'
interface Options {
  engine: NativeFileEngine
  key: string
  root: string
  workspace: LinuxWorkspace
  slots: BoundedSemaphore
  validate: () => Promise<void>
  prepare: () => Promise<PreparedLinuxRuntime & { connectionSignal?: AbortSignal }>
}

export type ProjectResources = Pick<LinuxProjectResources, 'index' | 'read'>

/** One permission scope on one live file service. Only versions are reusable, never grants. */
export class LinuxProjectResources {
  readonly #options: Options
  readonly #session: NativeFileEngine['resourceSession']
  readonly #files = new Map<string, Snapshot>()
  readonly #indexes = new Map<string, Promise<{ entries: string[], truncated: boolean }>>()
  readonly #reads = new Map<string, Promise<Document[]>>()
  #bytes = 0

  constructor(options: Options) {
    this.#options = options
    this.#session = options.engine.resourceSession
  }

  get current() { return this.#options.engine.resourceSession.id === this.#session.id }

  #path(path: string) {
    const { root, workspace } = this.#options
    if (path.length > 4096 || path.includes('\\') || path.includes('\0') || path.split('/').some(part => !part || part === '..' || part === '.'))
      throw new Error('FILE_INVALID_REQUEST')
    const absolute = posix.join(root, path)
    if (isPrivateLinuxPath(workspace, absolute))
      throw new Error('FILE_PERMISSION_REVOKED')
    return absolute
  }

  async #validate() {
    await this.#options.validate()
    if (!this.current)
      throw new Error('FILE_ENGINE_INTERRUPTED')
  }

  async #share<T>(pending: Map<string, Promise<T>>, key: string, load: () => Promise<T>, accept?: (result: T) => void) {
    const existing = pending.get(key)
    if (existing)
      return existing
    const task = this.#options.slots.acquire(AbortSignal.timeout(30_000)).then(async (release) => {
      try {
        await this.#validate()
        const result = await load()
        // Legacy probes run outside the pinned file process. Reject directory swaps in flight.
        if (!this.#session.native) {
          const { engine, key, root } = this.#options
          await engine.register(key, root)
        }
        await this.#validate()
        accept?.(result)
        return result
      }
      finally { release() }
    }).finally(() => pending.delete(key))
    pending.set(key, task)
    return task
  }

  index(directory: string) {
    return this.#share(this.#indexes, directory, async () => {
      const { engine, key, root, prepare } = this.#options
      const start = this.#path(directory)
      if (this.#session.native)
        return engine.resourceIndex(key, directory)
      const runtime = await prepare()
      return indexLinuxResources(runtime, bootstrap, root, start, runtime.connectionSignal)
    })
  }

  async read(paths: string[], maxBytes: number): Promise<Document[]> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 256 * 1024 || paths.length > 256)
      throw new Error('FILE_INVALID_REQUEST')
    if (!paths.length)
      return []
    for (const path of paths) this.#path(path)
    return this.#share(this.#reads, JSON.stringify([paths, maxBytes]), async () => {
      const results: Document[] = []
      for (let offset = 0; offset < paths.length;) {
        // Keep legacy command lines below the Windows limit, including shell quoting.
        let length = 0
        let end = offset
        while (end < paths.length && end - offset < 16) {
          if (!this.#session.native) {
            const path = paths[end]!
            length += path.length + 3 * path.split('\'').length
            if (length > 6144 && end > offset)
              break
          }
          end++
        }
        const batch = paths.slice(offset, end)
        const documents = this.#session.native ? await this.#native(batch, maxBytes) : await this.#legacy(batch, maxBytes)
        if (end < paths.length)
          await this.#validate()
        results.push(...documents)
        offset = end
      }
      return results
    }, (results) => {
      for (const [i, path] of paths.entries()) {
        const document = results[i]!
        this.#forget(path)
        if (typeof document !== 'string') {
          this.#files.set(path, document)
          this.#bytes += document.bytes.length
        }
      }
      while (this.#bytes > 4 * 1024 * 1024 || this.#files.size > 256)
        this.#forget(this.#files.keys().next().value!)
    })
  }

  #forget(path: string) {
    this.#bytes -= this.#files.get(path)?.bytes.length ?? 0
    this.#files.delete(path)
  }

  async #native(paths: string[], maxBytes: number): Promise<Document[]> {
    const { engine, key } = this.#options
    const previous = paths.map(path => this.#files.get(path))
    const result = await engine.readResources(key, paths.map((path, i) => ({ path, version: previous[i]?.version })), maxBytes)
    return result.map((item, i) => {
      if (item.status !== 'ok')
        return item.status
      const cached = previous[i]
      const bytes = item.text !== null ? Buffer.from(item.text) : cached?.version === item.version ? cached.bytes : undefined
      if (!bytes || bytes.length !== item.size || bytes.length > maxBytes)
        throw new Error('WORKSPACE_PROTOCOL_INVALID')
      return { version: item.version, bytes }
    })
  }

  async #legacy(paths: string[], maxBytes: number): Promise<Document[]> {
    const { engine, root, workspace, prepare } = this.#options
    const { connectionSignal } = await prepare()
    const stat = (paths: string[]) => statLinuxResources(workspace, bootstrap, root, paths, connectionSignal)
    const before = await stat(paths)
    const results: Document[] = []
    const changed: number[] = []
    for (const [i, path] of paths.entries()) {
      const file = before[i]!
      const cached = this.#files.get(path)
      if (typeof file === 'string')
        results[i] = file
      else if (file.size > maxBytes)
        results[i] = 'oversized'
      else if (cached?.version === file.identity && cached.bytes.length === file.size)
        results[i] = cached
      else
        changed.push(i)
    }
    if (!changed.length)
      return results
    for (let offset = 0; offset < changed.length; offset += 4) {
      await this.#validate()
      await Promise.all(changed.slice(offset, offset + 4).map(async (i) => {
        const file = before[i]!
        if (typeof file === 'string')
          throw new Error('WORKSPACE_PROTOCOL_INVALID')
        const bytes = await engine.readBytes(root, this.#path(paths[i]!), maxBytes, connectionSignal, file).catch(() => null)
        results[i] = bytes?.length === file.size ? { version: file.identity, bytes } : 'unreadable'
      }))
    }
    const after = await stat(changed.map(i => paths[i]!))
    for (const [index, i] of changed.entries()) {
      const file = after[index]!
      const result = results[i]!
      if (typeof file === 'string' || typeof result === 'string' || result.version !== file.identity || result.bytes.length !== file.size)
        results[i] = 'unreadable'
    }
    return results
  }
}
