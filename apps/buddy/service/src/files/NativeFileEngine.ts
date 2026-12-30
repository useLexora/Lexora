import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { ZodType } from 'zod'
import type { LinuxFileUpload } from '../../../platform/linuxWorkspace/fileUpload'
import type { LinuxFileReadVersion } from '../../../platform/linuxWorkspace/workspaceRuntime'
import type { FileEngineExtension } from '../../../platform/native/workspaceProtocol'
import type { FileSearch } from '../../../shared/spaces/spaceFileApi'
import type { WorkspaceProgramOperation } from '../../../shared/spaces/workspaceProgram'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { z } from 'zod'
import { readNativeBoundedFile } from '../../../platform/filesystem/nativeBoundedFile'
import { fileEngineReady } from '../../../platform/native/workspaceProtocol'
import { Emitter } from '../../../shared/events/Emitter'
import { directoryPageSchema } from '../../../shared/files/filePreview'
import { fileSearchResultSchema, spaceDirectoryValidationSchema } from '../../../shared/spaces/spaceFileApi'
import { workspaceProgramResultSchema, workspaceRelativePathSchema } from '../../../shared/spaces/workspaceProgram'

export const nativeOperationSchema = z.object({
  operationId: z.string().uuid(),
  kind: z.string(),
  source: z.string(),
  destination: z.string().nullable(),
  status: z.enum(['prepared', 'executing', 'applied', 'not-applied', 'needs-recovery', 'acknowledged']),
  error: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  receipt: z.record(z.string(), z.unknown()).nullable(),
})
export type NativeFileOperation = z.infer<typeof nativeOperationSchema>
export type FileAction
  = { kind: 'write', text: string, expected?: string }
    | { kind: 'writeFile', stagingRoot: string, stagingPath: string, size: number, sha256: string, expected?: string }
    | { kind: 'createFile' | 'createDirectory' | 'trash' }
    | { kind: 'rename', destination: string }
    | { kind: 'copy' | 'move', destinationRoot: string, destination: string }
    | { kind: 'restore', originalOperationId: string }
export interface NativeFileClaim { root: string, path: string, subtree: boolean }
export interface NativeFileProtection { path: string, subtree: boolean }
export interface NativeFileMutation { operationId: string, root: string, path: string, leaseId?: string, action: FileAction }
const nativeDocumentSchema = z.object({ text: z.string(), etag: z.string().length(64), identity: z.string() })
const resourceIndexSchema = z.object({ entries: z.array(z.string().max(4096)).max(5000), truncated: z.boolean() })
const resourceFileSchema = z.union([
  z.object({ status: z.literal('ok'), version: z.string().min(1).max(256), size: z.number().int().nonnegative(), text: z.string().nullable() }),
  z.object({ status: z.enum(['missing', 'unreadable', 'oversized']) }),
])
const nativeRootSchema = z.object({ identity: z.string(), path: z.string() })
const changeDetails = z.array(z.object({
  root: z.string().min(1).max(512),
  changes: z.array(z.object({ path: workspaceRelativePathSchema, kind: z.enum(['content', 'structure']) })).min(1).max(256),
})).max(256).refine(details => new Set(details.map(detail => detail.root)).size === details.length)
const notificationSchema = z.discriminatedUnion('event', [
  z.object({ event: z.literal('changed'), roots: z.array(z.string()), details: changeDetails.optional().catch(undefined) }),
  z.object({ event: z.literal('operation'), operation: nativeOperationSchema }),
  z.object({ event: z.literal('progress'), operationId: z.string(), bytes: z.number() }),
])
const startupTimeout = 10_000
const shutdownTimeout = 5_000
const terminationTimeout = 5_000

interface FileEngineConnection {
  session: symbol
  child: ChildProcessWithoutNullStreams
  ready: PromiseWithResolvers<void>
  closed: PromiseWithResolvers<void>
  pending: Map<number, { resolve: (value: unknown) => void, reject: (reason: Error) => void }>
  buffer: Buffer
  extensions?: ReadonlySet<string>
  failed: boolean
  exited: boolean
  startupTimer?: ReturnType<typeof setTimeout>
}

interface RegisteredRoot {
  identity: string
  path: string
  watch: boolean
  connection: FileEngineConnection
}

class FileEngineError extends Error {
  readonly code: string
  readonly responseReceived: boolean

  constructor(code: string, responseReceived = false) {
    super(code === 'FILE_ENGINE_INTERRUPTED' ? `${code}: 文件操作可能已产生副作用，请重新读取后发起新操作。` : code)
    this.code = code
    this.responseReceived = responseReceived
    this.name = 'FileEngineError'
  }
}

async function within<T>(promise: Promise<T>, milliseconds: number, code: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new FileEngineError(code)), milliseconds)
      }),
    ])
  }
  finally { clearTimeout(timer) }
}

interface NativeFileTransport {
  spawn: () => ChildProcessWithoutNullStreams
  readBytes: (root: string, path: string, maxBytes: number, signal: AbortSignal | undefined, metadata: LinuxFileReadVersion) => Promise<Buffer>
  upload?: LinuxFileUpload
  readyTimeoutMs: number
}

export class NativeFileEngine {
  readonly #directory: string
  readonly #transport?: NativeFileTransport
  readonly #executable: string | undefined
  readonly #roots = new Map<string, RegisteredRoot>()
  readonly #revoked = new Set<string>()
  readonly #rootQueues = new Map<string, Promise<unknown>>()
  readonly #leases = new Map<string, FileEngineConnection>()
  readonly #events = new Emitter<z.infer<typeof notificationSchema>>(() => console.error('FILE_ENGINE_OBSERVER_FAILED'))
  readonly onDidChange = this.#events.event
  #connection: FileEngineConnection
  #starting?: Promise<FileEngineConnection>
  #disposing?: Promise<void>
  #sequence = 0
  #stopping = false

  constructor(directory: string, executable = process.env.LEXORA_BUDDY_FILE_READER, transport?: NativeFileTransport) {
    this.#transport = transport
    if (!executable && !transport)
      throw new FileEngineError('FILE_ENGINE_UNAVAILABLE')
    this.#directory = directory
    this.#executable = executable
    this.#connection = this.#spawn()
  }

  async ready(): Promise<void> { await this.#connect() }

  get busy() {
    return Boolean(this.#starting || this.#leases.size || this.#rootQueues.size || this.#connection.pending.size)
  }

  async registerLinuxWriteRoot(key: string, path: string) {
    if (!this.#transport?.upload)
      throw new FileEngineError('LINUX_FILE_UPLOAD_UNAVAILABLE')
    const registered = await this.register(key, path)
    if (registered.path !== path) {
      await this.revoke(key)
      throw new FileEngineError('FILE_PERMISSION_REVOKED')
    }
  }

  async withLinuxUpload(...args: Parameters<LinuxFileUpload>) {
    if (!this.#transport?.upload)
      throw new FileEngineError('LINUX_FILE_UPLOAD_UNAVAILABLE')
    await this.ready()
    return this.#transport.upload(...args)
  }

  async withStagingDirectory<T>(operation: (directory: string, root: string) => Promise<T>): Promise<T> {
    if (this.#transport)
      throw new FileEngineError('FILE_INVALID_REQUEST')
    await this.ready()
    const path = join(this.#directory, 'publication')
    await mkdir(path, { recursive: true, mode: 0o700 })
    const root = await realpath(path)
    const directory = await mkdtemp(join(root, 'operation-'))
    try {
      return await operation(directory, root)
    }
    finally { await rm(directory, { recursive: true, force: true }) }
  }

  readBytes(root: string, path: string, maxBytes: number, signal?: AbortSignal, metadata?: LinuxFileReadVersion): Promise<Buffer> {
    if (this.#transport && metadata)
      return this.#transport.readBytes(root, path, maxBytes, signal, metadata)
    if (this.#transport || metadata)
      return Promise.reject(new FileEngineError('FILE_INVALID_REQUEST'))
    return readNativeBoundedFile(root, path, maxBytes, signal, this.#executable)
  }

  async register(key: string, path: string, watch = false, signal?: AbortSignal) {
    const connection = await this.#connect()
    return this.#rootQueue(key, () => this.#register(connection, key, path, watch, signal))
  }

  async revoke(key: string) {
    this.#revoked.add(key)
    this.#roots.delete(key)
    const connection = this.#connection
    if (connection.failed) {
      await this.#waitForExit(connection)
      return null
    }
    return this.#send(connection, { type: 'revoke', key }, z.null())
  }

  hasRegisteredRoot(key: string, path: string, watch = true) {
    const root = this.#roots.get(key)
    return !this.#stopping && !this.#connection.failed && !this.#revoked.has(key) && root?.connection === this.#connection && root.path === path && (!watch || root.watch)
  }

  get resourceSession() {
    if (this.#stopping || this.#connection.failed)
      throw new FileEngineError('FILE_ENGINE_INTERRUPTED')
    return {
      id: this.#connection.session,
      native: this.#connection.extensions?.has('resourceFiles') === true,
      directoryVersions: this.#connection.extensions?.has('directoryVersions') === true,
    }
  }

  resourceIndex(root: string, directory: string) {
    return this.#request({ type: 'resourceIndex', root, directory }, resourceIndexSchema, [root], 'resourceFiles')
  }

  readResources(root: string, paths: { path: string, version?: string }[], maxBytes: number) {
    return this.#request({ type: 'readResources', root, paths, maxBytes }, z.array(resourceFileSchema).length(paths.length), [root], 'resourceFiles')
  }

  bindWorkspaceProgram(root: string, path: string) {
    const connection = this.#connection
    if (!connection.extensions?.has('programs'))
      throw new FileEngineError('FILE_UNSUPPORTED')
    if (this.#roots.get(root)?.path !== path)
      throw new FileEngineError('FILE_PERMISSION_REVOKED')
    return async (operation: WorkspaceProgramOperation, signal: AbortSignal, leaseId?: string) => {
      signal.throwIfAborted()
      if (this.#stopping || connection.failed || this.#connection !== connection)
        throw new FileEngineError('FILE_ENGINE_INTERRUPTED')
      const registered = this.#roots.get(root)
      if (registered?.connection !== connection || registered.path !== path)
        throw new FileEngineError('FILE_PERMISSION_REVOKED')
      if (operation.kind === 'run' && operation.write?.length && (!leaseId || this.#leases.get(leaseId) !== connection))
        throw new FileEngineError('FILE_LEASE_INVALID')
      const operationId = randomUUID()
      const cancel = () => {
        void this.#send(connection, { type: 'cancel', operationId }, z.null(), { control: true }).catch(() => {})
      }
      signal.addEventListener('abort', cancel, { once: true })
      try {
        const result = await this.#send(connection, { type: 'workspaceProgram', root, operationId, operation }, workspaceProgramResultSchema, { signal })
        signal.throwIfAborted()
        return result
      }
      finally { signal.removeEventListener('abort', cancel) }
    }
  }

  async search(root: string, input: FileSearch, excluded: string[]) {
    const { session, query, names, caseSensitive, regexp, wholeWord, include, exclude, disregardIgnore, paths, replacement, preserveCase } = input
    return this.#request({ type: 'search', root, options: { session, query, names, caseSensitive, regexp, wholeWord, include, exclude, disregardIgnore, paths, replacement, preserveCase, excluded } }, fileSearchResultSchema, [root], 'search')
  }

  async list(root: string, path: string, cursor?: string, snapshots = true) {
    const connection = await this.#requestConnection([root])
    // Text tools may truncate a page and resume at a different filename.
    const versioned = snapshots && connection.extensions?.has('directoryVersions') === true
    // A legacy cursor is a single filename. Never send a snapshot cursor after a downgrade.
    if (!versioned && cursor?.includes('/'))
      throw new FileEngineError('CURSOR_EXPIRED')
    const page = await this.#send(connection, { type: 'list', root, path, cursor, versioned: versioned || undefined }, directoryPageSchema)
    this.#checkDirectoryConnection(connection, root)
    if (!versioned)
      delete page.version
    return page
  }

  async checkDirectories(root: string, directories: readonly { path: string, version: string }[]): Promise<boolean[]> {
    const input = spaceDirectoryValidationSchema.shape.directories.safeParse(directories)
    if (!input.success)
      throw new FileEngineError('FILE_INVALID_REQUEST')
    const connection = await this.#requestConnection([root])
    if (!connection.extensions?.has('directoryVersions'))
      return input.data.map(() => false)
    const unchanged = await this.#send(connection, { type: 'checkDirectories', root, directories: input.data }, z.array(z.boolean()).length(input.data.length))
    this.#checkDirectoryConnection(connection, root)
    return unchanged
  }

  read(root: string, path: string) { return this.#request({ type: 'read', root, path }, nativeDocumentSchema, [root]) }
  mutate(request: NativeFileMutation) {
    const roots = [request.root]
    if (request.action.kind === 'copy' || request.action.kind === 'move')
      roots.push(request.action.destinationRoot)
    if (request.action.kind === 'writeFile')
      roots.push(request.action.stagingRoot)
    return this.#request({ type: 'mutate', request }, nativeOperationSchema, roots)
  }

  query(operationId: string, request?: NativeFileMutation) { return this.#request({ type: 'query', operationId, ...(request ? { request } : {}) }, nativeOperationSchema.nullable()) }
  history(root: string) { return this.#request({ type: 'history', root }, z.array(nativeOperationSchema), [root]) }
  protect(leaseId: string, claims: NativeFileProtection[]) { return this.#request({ type: 'protect', leaseId, claims }, z.null()) }
  acknowledge(root: string, operationId: string) { return this.#request({ type: 'acknowledge', root, operationId }, nativeOperationSchema, [root]) }
  cancel(operationId: string) { return this.#send(this.#connection, { type: 'cancel', operationId }, z.null()) }
  leases() { return this.#request({ type: 'leases' }, z.array(z.string())) }

  async release(leaseId: string, hazard = false, signal?: AbortSignal) {
    const owner = this.#leases.get(leaseId)
    const connection = owner ?? this.#connection
    const relinquish = () => {
      if (this.#leases.get(leaseId) === owner)
        this.#leases.delete(leaseId)
    }
    try {
      await this.#send(connection, { type: 'release', leaseId, hazard }, z.null(), { control: Boolean(owner), signal })
    }
    catch (error) {
      if (!connection.failed) {
        if (error instanceof FileEngineError && error.responseReceived)
          relinquish()
        throw error
      }
      void connection.closed.promise.then(relinquish)
      await this.#waitForExit(connection)
    }
    relinquish()
    return null
  }

  async acquire(leaseId: string, claims: NativeFileClaim[], external = false, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const connection = await this.#connect()
    await this.#restoreRoots(connection, claims.map(claim => claim.root).filter(root => root !== '*'))
    signal?.throwIfAborted()
    if (this.#stopping)
      throw new FileEngineError('FILE_ENGINE_UNAVAILABLE')
    if (this.#leases.has(leaseId))
      throw new FileEngineError('FILE_LEASE_INVALID')
    this.#leases.set(leaseId, connection)
    const remoteSignal = this.#transport ? signal : undefined
    let cancellation: Promise<null> | undefined
    const cancel = () => {
      cancellation = this.release(leaseId, false, remoteSignal)
      void cancellation.catch(() => {})
    }
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      await this.#send(connection, { type: 'acquire', leaseId, claims, external }, z.null(), { signal: remoteSignal })
      if (signal?.aborted) {
        await cancellation
        signal.throwIfAborted()
      }
      if (this.#leases.get(leaseId) !== connection)
        throw new FileEngineError('FILE_OPERATION_CANCELLED')
    }
    catch (error) {
      if (this.#leases.get(leaseId) === connection)
        this.#leases.delete(leaseId)
      throw error
    }
    finally { signal?.removeEventListener('abort', cancel) }
  }

  dispose(): Promise<void> {
    this.#stopping = true
    this.#disposing ??= this.#dispose().catch((error) => {
      this.#disposing = undefined
      throw error
    })
    return this.#disposing
  }

  async #dispose(): Promise<void> {
    const connection = this.#connection
    try {
      const shutdown = async () => {
        if (!connection.failed) {
          await this.#send(connection, { type: 'shutdown' }, z.null())
          connection.child.stdin.end()
        }
        await connection.closed.promise
      }
      try {
        await within(shutdown(), shutdownTimeout, 'FILE_ENGINE_STOP_TIMEOUT')
      }
      catch {
        this.#fail(connection)
        await this.#waitForExit(connection)
      }
    }
    finally { this.#events.dispose() }
  }

  #spawn(): FileEngineConnection {
    const env = Object.fromEntries(['SystemRoot', 'PATH', 'ProgramFiles', 'LOCALAPPDATA', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'TMPDIR', 'TEMP', 'TMP'].flatMap(key => process.env[key] ? [[key, process.env[key]!]] : []))
    const child = this.#transport ? this.#transport.spawn() : spawn(this.#executable!, ['--serve', this.#directory], { env, windowsHide: true, stdio: 'pipe' })
    const connection: FileEngineConnection = {
      session: Symbol('file-engine'),
      child,
      ready: Promise.withResolvers<void>(),
      closed: Promise.withResolvers<void>(),
      pending: new Map(),
      buffer: Buffer.alloc(0),
      failed: false,
      exited: false,
    }
    connection.startupTimer = setTimeout(() => this.#fail(connection), this.#transport?.readyTimeoutMs ?? startupTimeout)
    child.stdout.on('data', (chunk: Buffer) => this.#receive(connection, chunk))
    child.stdout.on('error', () => this.#fail(connection))
    child.stdout.on('end', () => this.#fail(connection))
    child.stderr.resume()
    child.stdin.on('error', () => this.#fail(connection))
    child.on('error', () => this.#fail(connection))
    child.on('close', () => {
      connection.exited = true
      this.#fail(connection)
      const error = new FileEngineError('FILE_ENGINE_INTERRUPTED')
      for (const pending of connection.pending.values())
        pending.reject(error)
      connection.pending.clear()
      connection.buffer = Buffer.alloc(0)
      connection.closed.resolve()
    })
    void connection.ready.promise.catch(() => {})
    return connection
  }

  async #connect(extension?: FileEngineExtension) {
    const connection = await this.#currentConnection()
    if (extension && !connection.extensions?.has(extension))
      throw new FileEngineError('FILE_UNSUPPORTED')
    return connection
  }

  async #currentConnection(): Promise<FileEngineConnection> {
    if (this.#stopping)
      throw new FileEngineError('FILE_ENGINE_UNAVAILABLE')
    if (this.#starting)
      return this.#starting
    const connection = this.#connection
    if (!connection.failed) {
      await connection.ready.promise
      if (connection.failed)
        throw new FileEngineError('FILE_ENGINE_INTERRUPTED')
      if (this.#stopping)
        throw new FileEngineError('FILE_ENGINE_UNAVAILABLE')
      return connection
    }
    this.#starting = this.#restart(connection)
    try {
      return await this.#starting
    }
    finally { this.#starting = undefined }
  }

  async #restart(previous: FileEngineConnection): Promise<FileEngineConnection> {
    await this.#waitForExit(previous)
    if (this.#stopping)
      throw new FileEngineError('FILE_ENGINE_UNAVAILABLE')
    if (this.#leases.size)
      throw new FileEngineError('FILE_ENGINE_ACTIVE_LEASES')
    const connection = this.#spawn()
    this.#connection = connection
    await connection.ready.promise
    if (connection.failed)
      throw new FileEngineError('FILE_ENGINE_INTERRUPTED')
    const roots = [...this.#roots].filter(([key, root]) => root.watch && !this.#revoked.has(key)).map(([key]) => key)
    if (roots.length)
      this.#events.fire({ event: 'changed', roots })
    return connection
  }

  #waitForExit(connection: FileEngineConnection): Promise<void> {
    return within(connection.closed.promise, terminationTimeout, 'FILE_ENGINE_STOP_TIMEOUT')
  }

  #rootQueue<T>(key: string, action: () => Promise<T>): Promise<T> {
    const result = (this.#rootQueues.get(key) ?? Promise.resolve()).catch(() => {}).then(action)
    this.#rootQueues.set(key, result)
    void result.finally(() => {
      if (this.#rootQueues.get(key) === result)
        this.#rootQueues.delete(key)
    }).catch(() => {})
    return result
  }

  async #register(connection: FileEngineConnection, key: string, path: string, watch: boolean, signal?: AbortSignal) {
    if (this.#stopping)
      throw new FileEngineError('FILE_ENGINE_UNAVAILABLE')
    if (this.#revoked.has(key))
      throw new FileEngineError('FILE_PERMISSION_REVOKED')
    const previous = this.#roots.get(key)
    const result = await this.#send(connection, { type: 'register', key, path, watch: watch || previous?.watch === true }, nativeRootSchema, { signal })
    if (this.#revoked.has(key) || (previous && (previous.identity !== result.identity || previous.path !== result.path))) {
      this.#revoked.add(key)
      await this.#send(connection, { type: 'revoke', key }, z.null())
      throw new FileEngineError('FILE_PERMISSION_REVOKED')
    }
    this.#roots.set(key, { ...result, watch: watch || previous?.watch === true, connection })
    return result
  }

  async #restoreRoots(connection: FileEngineConnection, roots: string[]): Promise<void> {
    await Promise.all([...new Set(roots)].map(key => this.#rootQueue(key, async () => {
      if (this.#revoked.has(key))
        throw new FileEngineError('FILE_PERMISSION_REVOKED')
      const root = this.#roots.get(key)
      if (root && root.connection !== connection)
        await this.#register(connection, key, root.path, root.watch)
    })))
  }

  #checkDirectoryConnection(connection: FileEngineConnection, root: string) {
    if (this.#stopping || connection.failed || connection !== this.#connection)
      throw new FileEngineError('FILE_ENGINE_INTERRUPTED')
    if (this.#revoked.has(root))
      throw new FileEngineError('FILE_PERMISSION_REVOKED')
  }

  async #requestConnection(roots: string[], extension?: FileEngineExtension) {
    const connection = await this.#connect(extension)
    await this.#restoreRoots(connection, roots)
    if (this.#stopping)
      throw new FileEngineError('FILE_ENGINE_UNAVAILABLE')
    return connection
  }

  async #request<T>(command: object, schema: ZodType<T>, roots: string[] = [], extension?: FileEngineExtension): Promise<T> {
    return this.#send(await this.#requestConnection(roots, extension), command, schema)
  }

  async #awaitResponse(connection: FileEngineConnection, response: Promise<unknown>, signal: AbortSignal) {
    let timeout: ReturnType<typeof setTimeout> | undefined
    const subscription = addAbortListener(signal, () => {
      timeout = setTimeout(() => this.#fail(connection), terminationTimeout)
    })
    try {
      return await response
    }
    finally {
      subscription[Symbol.dispose]()
      clearTimeout(timeout)
    }
  }

  async #send<T>(connection: FileEngineConnection, command: object, schema: ZodType<T>, { control, signal }: { control?: boolean, signal?: AbortSignal } = {}): Promise<T> {
    if (connection.failed)
      throw new FileEngineError('FILE_ENGINE_INTERRUPTED')
    await connection.ready.promise
    if (!control)
      signal?.throwIfAborted()
    if (connection.failed)
      throw new FileEngineError('FILE_ENGINE_INTERRUPTED')
    if (connection.pending.size >= 128 && !control)
      throw new FileEngineError('FILE_ENGINE_BUSY')
    const id = ++this.#sequence
    const frame = `${JSON.stringify({ id, command })}\n`
    if (Buffer.byteLength(frame) > 128 * 1024 * 1024)
      throw new FileEngineError('FILE_INVALID_REQUEST')
    const response = new Promise<unknown>((resolve, reject) => {
      connection.pending.set(id, { resolve, reject })
      try {
        connection.child.stdin.write(frame, error => error && this.#fail(connection))
      }
      catch { this.#fail(connection) }
    })
    const value = await (signal ? this.#awaitResponse(connection, response, signal) : response)
    try {
      return schema.parse(value)
    }
    catch {
      this.#fail(connection)
      await connection.closed.promise
      throw new FileEngineError('FILE_ENGINE_INTERRUPTED')
    }
  }

  #receive(connection: FileEngineConnection, chunk: Buffer): void {
    if (connection.failed || connection !== this.#connection)
      return
    connection.buffer = Buffer.concat([connection.buffer, chunk])
    if (connection.buffer.length > 128 * 1024 * 1024) {
      this.#fail(connection)
      return
    }
    for (let end = connection.buffer.indexOf(10); end !== -1; end = connection.buffer.indexOf(10)) {
      const frame = connection.buffer.subarray(0, end)
      connection.buffer = connection.buffer.subarray(end + 1)
      try {
        const value: unknown = JSON.parse(frame.toString('utf8'))
        if (!connection.extensions) {
          connection.extensions = fileEngineReady.parse(value)
          clearTimeout(connection.startupTimer)
          connection.ready.resolve()
          continue
        }
        if (value && typeof value === 'object' && 'event' in value && value.event === 'ready')
          throw new FileEngineError('FILE_PROTOCOL_FAILED')
        const notification = notificationSchema.safeParse(value)
        if (notification.success) {
          const event = notification.data
          if (event.event === 'changed' && event.details) {
            const roots = new Set(event.roots)
            if (!connection.extensions.has('directoryVersions') || event.details.some(({ root }) => {
              const registered = this.#roots.get(root)
              return !roots.has(root) || registered?.connection !== connection || !registered.watch || this.#revoked.has(root)
            })) {
              delete event.details
            }
          }
          this.#events.fire(event)
          continue
        }
        const response = z.object({ id: z.number().int(), result: z.unknown().optional(), error: z.string().optional() }).parse(value)
        const pending = connection.pending.get(response.id)
        if (!pending)
          throw new FileEngineError('FILE_PROTOCOL_FAILED')
        connection.pending.delete(response.id)
        if (response.error)
          pending.reject(new FileEngineError(response.error, true))
        else pending.resolve(response.result)
      }
      catch {
        this.#fail(connection)
        return
      }
    }
  }

  #fail(connection: FileEngineConnection): void {
    if (connection.failed)
      return
    connection.failed = true
    clearTimeout(connection.startupTimer)
    connection.ready.reject(new FileEngineError('FILE_ENGINE_INTERRUPTED'))
    if (!connection.exited)
      connection.child.kill('SIGKILL')
  }
}
