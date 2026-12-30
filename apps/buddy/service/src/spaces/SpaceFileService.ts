import type { LinuxUploadSource } from '../../../platform/linuxWorkspace/fileUpload'
import type { LinuxFileReadVersion } from '../../../platform/linuxWorkspace/workspaceRuntime'
import type { SpaceExecutionContext } from '../../../shared/conversation/space'
import type { LinuxWorkspace } from '../../../shared/spaces/linuxWorkspace'
import type { FileSearch, FileSearchResult, LocalSpaceDirectoryPage, LocalSpaceFilePreview, SpaceDirectoryRequest, SpaceFileMutation, SpaceFileOperation, SpaceFilesChange, SpaceFileTarget, SpaceSaveDocument, SpaceSaveResult, SpaceTextDocument, WorkspaceProgramRequest } from '../../../shared/spaces/spaceFileApi'
import type { FileAction, NativeFileEngine, NativeFileOperation } from '../files/NativeFileEngine'
import type { SpaceRepository } from '../storage/spaceRepository'
import type { ProjectResources } from './LinuxProjectResources'
import type { LinuxFileSearch, LinuxWorkspaceRuntime } from './LinuxWorkspaceRuntime'
import { Buffer } from 'node:buffer'
import { addAbortListener } from 'node:events'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, posix, relative, resolve, sep } from 'node:path'
import { BoundedFileReadError } from '../../../platform/filesystem/boundedFile'
import { containsCanonicalPath, filePaths } from '../../../platform/filesystem/filePaths'
import { validateLinuxUploadSource } from '../../../platform/linuxWorkspace/fileUpload'
import bootstrap from '../../../platform/linuxWorkspace/workspace-runtime.sh?raw'
import { containsPrivateLinuxPath, isPrivateLinuxPath, privateRoots, resolveLinuxDirectory } from '../../../platform/linuxWorkspace/workspaceDirectories'
import { statLinuxPath } from '../../../platform/linuxWorkspace/workspaceRuntime'
import { BoundedSemaphore } from '../../../shared/async/BoundedSemaphore'
import { Emitter } from '../../../shared/events/Emitter'
import { inferFileMimeType, isImageMimeType, mediaKindForMimeType } from '../../../shared/files/fileMimeTypes'
import { FILE_IMAGE_PREVIEW_MAX_BYTES } from '../../../shared/files/filePreview'
import { FileReadError } from '../../../shared/files/fileReadError'
import { spaceFileMediaUrl } from '../../../shared/files/mediaPreview'
import { linuxWorkspaceKey, linuxWorkspaceOf, sameLinuxWorkspace } from '../../../shared/spaces/linuxWorkspace'
import { decodeText } from '../changes/changeFileContent'
import { GrantedPathError, resolveGrantedPath } from '../directories/resolveGrantedPath'
import { readFilePreview } from '../files/readFilePreview'
import { resolveMediaPreview } from '../files/resolveMediaPreview'
import { createSensitivePathMatcher, resolveSensitivePathRoots } from '../permissions/sensitivePaths'
import { BuddyServiceError } from '../rpc/runtimeRequest'
import { createLinuxBinaryFile, validateLinuxBinaryWrite } from './linuxBinaryWrite'
import { isLinuxFileMissing, mutateLinuxText } from './linuxFileMutation'
import { LinuxProjectResources } from './LinuxProjectResources'
import { requireActiveSpace } from './requireActiveSpace'
import { matchesSpaceExecutionContext } from './spaceExecutionContext'
import { executeWorkspaceProgram } from './workspaceProgram'

export type SpaceFileChange = SpaceFilesChange
type LinuxFileRuntime = Pick<LinuxWorkspaceRuntime, 'authorize' | 'prepare' | 'files' | 'searchFiles' | 'dispose'>
interface FileRoute { root: string, workspace?: LinuxWorkspace, binding?: SpaceExecutionContext }
interface ResolvedFile extends FileRoute { path: string }
export type LinuxFileTarget = SpaceFileTarget & { expected: Required<FileRoute> }
export interface LinuxFileSource extends Pick<LinuxFileReadVersion, 'identity' | 'size'> {
  path: string
  read: (start: number, length: number) => Promise<Buffer>
}

export class SpaceFileService {
  readonly #spaces: Pick<SpaceRepository, 'findById'>
  readonly #engine: NativeFileEngine
  readonly #changes = new Emitter<SpaceFileChange>(() => console.error('SPACE_FILE_OBSERVER_FAILED'))
  readonly onDidChange = this.#changes.event
  readonly #roots = new Map<string, SpaceFileTarget & { expected: FileRoute }>()
  readonly #operations = new Map<string, { input: SpaceFileTarget, target: FileRoute, engine: NativeFileEngine }>()
  readonly #pending = new Set<Promise<unknown>>()
  readonly #programs = new Map<AbortController, string>()
  readonly #programSlots = new BoundedSemaphore(4, 16)
  readonly #subscriptions = new Map<NativeFileEngine, { dispose: () => void }>()
  readonly #rootEngines = new Map<string, NativeFileEngine>()
  readonly #resourceSlots = new BoundedSemaphore(4, 32)
  readonly #resourceFiles = new Map<string, { binding: string, files: LinuxProjectResources }>()
  readonly #checking = new Map<string, Promise<NativeFileEngine>>()
  readonly #linuxRuntime?: LinuxFileRuntime
  #revision = 0
  #disposed = false

  constructor(spaces: Pick<SpaceRepository, 'findById'>, engine: NativeFileEngine, linuxRuntime?: LinuxFileRuntime) {
    this.#linuxRuntime = linuxRuntime
    this.#spaces = spaces
    this.#engine = engine
    this.subscribe(engine)
  }

  private subscribe(engine: NativeFileEngine) {
    if (this.#subscriptions.has(engine))
      return
    const subscription = engine.onDidChange((event) => {
      if (event.event === 'changed') {
        for (const key of event.roots) {
          const input = this.#roots.get(key)
          if (!input || this.#rootEngines.get(key) !== engine)
            continue
          try {
            this.route(input)
            this.#resourceFiles.delete(key)
            this.publish(input, '', 'changed')
          }
          catch { void engine.revoke(key).catch(() => {}) }
        }
      }
    })
    this.#subscriptions.set(engine, subscription)
  }

  private linuxRuntime() {
    if (!this.#linuxRuntime)
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    return this.#linuxRuntime
  }

  private async engine(input: SpaceFileTarget, target: FileRoute, signal?: AbortSignal) {
    this.route(input, target)
    if (!target.workspace)
      return this.#engine
    const pending = this.linuxRuntime().files(target.workspace)
    const engine = await (signal ? waitForLinuxEngine(pending, signal) : pending)
    if (engine === this.#engine)
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    this.route(input, target)
    this.subscribe(engine)
    return engine
  }

  async runtimeBinding(input: Omit<SpaceFileTarget, 'path'>, signal?: AbortSignal) {
    const target = { ...input, path: '' }
    const route = await this.resolve(target, 'existing', signal)
    if (!route.workspace)
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    return {
      workspace: route.workspace,
      detach: (engine: NativeFileEngine) => this.detach(engine),
      validate: () => {
        this.route(target, route)
      },
    }
  }

  async checkRegisteredWorkspace(workspace: LinuxWorkspace, path: string) {
    for (const input of this.#roots.values()) {
      if (input.expected.root !== path || !sameLinuxWorkspace(input.expected.workspace, workspace))
        continue
      const space = this.#spaces.findById(input.spaceId)
      if (space?.primaryDirectory?.id !== input.directoryId || space.revokedAt || space.primaryDirectory.revision !== input.revision)
        continue
      const target = { ...input, expected: { root: path, workspace } }
      await this.checkLinuxDirectory(target)
      return true
    }
    return false
  }

  async checkLinuxDirectory(input: SpaceFileTarget & { expected: FileRoute & { workspace: LinuxWorkspace } }) {
    const { workspace, root, directory } = this.route(input)
    if (!workspace || input.path || directory.root !== root || !posix.isAbsolute(root) || isPrivateLinuxPath(workspace, root))
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    const key = JSON.stringify([input.directoryId, input.revision])
    const check = JSON.stringify([key, input.spaceId, root, linuxWorkspaceKey(workspace), input.expected.binding])
    let pending = this.#checking.get(check)
    if (!pending) {
      pending = this.track(async () => {
        const engine = await this.engine(input, { root, workspace })
        const registered = await engine.register(key, root).catch((error: unknown) => {
          if (error instanceof Error && ['FILE_PERMISSION_REVOKED', 'FILE_IO_FAILED', 'FILE_NOT_FOUND'].includes(error.message))
            throw new Error('WSL_WORKSPACE_DIRECTORY_UNAVAILABLE', { cause: error })
          throw error
        })
        if (registered.path !== root) {
          await engine.revoke(key)
          throw new Error('WSL_WORKSPACE_DIRECTORY_UNAVAILABLE')
        }
        await this.linuxRuntime().authorize(workspace)
        this.route(input)
        if (this.#disposed || !this.#subscriptions.has(engine))
          throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
        this.#roots.set(key, { ...input, expected: { root, workspace } })
        this.#rootEngines.set(key, engine)
        return engine
      }).finally(() => this.#checking.delete(check))
      this.#checking.set(check, pending)
    }
    const engine = await pending
    this.route(input)
    return { key, engine, workspace, root }
  }

  async linuxProjectResources(input: LinuxFileTarget): Promise<ProjectResources> {
    const trusted = () => {
      const primary = this.#spaces.findById(input.spaceId)?.primaryDirectory
      if (!primary?.resourcesTrustedAt || primary.id !== input.directoryId)
        throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
      return primary.resourcesTrustedAt
    }
    const trust = trusted()
    const { key, engine, workspace, root } = await this.checkLinuxDirectory(input)
    const binding = JSON.stringify([input.expected.binding, trust])
    const cached = this.#resourceFiles.get(key)
    if (cached?.binding === binding && cached.files.current)
      return cached.files
    const files = new LinuxProjectResources({
      key,
      engine,
      workspace,
      root,
      slots: this.#resourceSlots,
      prepare: () => this.linuxRuntime().prepare(workspace),
      validate: async () => {
        await this.linuxRuntime().authorize(workspace)
        this.route(input)
        if (this.#disposed || this.#rootEngines.get(key) !== engine || trusted() !== trust)
          throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
      },
    })
    this.#resourceFiles.set(key, { binding, files })
    if (this.#resourceFiles.size > 8)
      this.#resourceFiles.delete(this.#resourceFiles.keys().next().value!)
    return files
  }

  async linuxShellTarget(input: LinuxFileTarget) {
    const { workspace } = this.route(input)
    if (!workspace)
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    const service = this.linuxRuntime()
    const { connectionSignal: signal, ...runtime } = await service.prepare(workspace)
    await this.resolve(input)
    const authorizeDispatch = async () => {
      await service.authorize(workspace)
      this.route(input)
    }
    return { runtime, workspace, bootstrap, authorizeDispatch, signal }
  }

  workspaceProgram(input: WorkspaceProgramRequest, signal?: AbortSignal) {
    return this.track(async () => {
      const { target } = input
      const expected = this.route(target)
      const { workspace } = expected
      if (target.path !== '' || expected.root.startsWith('\\\\') || (workspace && input.remoteAllowed !== true))
        throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
      const controller = new AbortController()
      const active = AbortSignal.any([controller.signal, AbortSignal.timeout(25_000), ...(signal ? [signal] : [])])
      this.#programs.set(controller, target.directoryId)
      let release: (() => void) | undefined
      try {
        release = await this.#programSlots.acquire(active)
        const register = async () => {
          active.throwIfAborted()
          requirePublicRoot(expected)
          if (workspace) {
            const existing = this.registeredProgramRoot(target, expected)
            if (existing) {
              await this.linuxRuntime().authorize(workspace)
              active.throwIfAborted()
              this.route(target, expected)
              return existing
            }
          }
          const registered = await this.root({ ...target, expected }, 'existing', active)
          active.throwIfAborted()
          return registered
        }
        const { root, engine } = await register()
        const authorize = async () => {
          if (!workspace)
            return register()
          active.throwIfAborted()
          await this.linuxRuntime().authorize(workspace)
          active.throwIfAborted()
          const current = this.route(target, expected)
          if (current.directory.root !== expected.root || this.#rootEngines.get(root) !== engine)
            throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
        }
        const result = await executeWorkspaceProgram(input, {
          root,
          remote: Boolean(workspace),
          cwd: expected.root,
          requestedRoot: expected.directory.root,
          engine,
          signal: active,
          authorize,
        })
        await authorize()
        if (input.operation.kind === 'run' && input.operation.write?.length && typeof result === 'object' && 'code' in result && result.code !== -1)
          this.publish(target, '', 'changed')
        return result
      }
      finally {
        release?.()
        this.#programs.delete(controller)
      }
    })
  }

  async search(input: FileSearch): Promise<FileSearchResult> {
    const { root, engine, target } = await this.root(input)
    const { workspace } = target
    const result = await engine.search(root, input, workspace ? privateRoots(workspace) : resolveSensitivePathRoots())
    if (workspace)
      await this.linuxRuntime().authorize(workspace)
    this.route(input, target)
    const sensitive = workspace ? undefined : createSensitivePathMatcher()
    return {
      ...result,
      hits: result.hits.filter(({ path }) => !path.includes('\\') && !path.startsWith('/') && !path.split('/').includes('..')
        && !(workspace ? isPrivateLinuxPath(workspace, posix.join(target.root, path)) : sensitive?.matches(resolve(target.root, path)))),
    }
  }

  async list(input: SpaceDirectoryRequest): Promise<LocalSpaceDirectoryPage> {
    const { root, engine, target } = await this.root(input)
    const result = await engine.list(root, input.path, input.cursor)
    const { workspace } = target
    if (workspace)
      await this.linuxRuntime().authorize(workspace)
    this.route(input, target)
    if (workspace) {
      const entries = result.entries.filter(entry => !isPrivateLinuxPath(workspace, posix.join(target.root, entry.path)))
      return { entries, nextCursor: result.nextCursor && entries.length ? entries.at(-1)!.name : result.nextCursor }
    }
    const sensitive = createSensitivePathMatcher()
    return { ...result, entries: result.entries.filter(entry => !sensitive.matches(resolve(target.root, entry.path))) }
  }

  async inspectLinuxResource(input: SpaceFileTarget) {
    if (!this.route(input).workspace)
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    const target = await this.resolve(input)
    const { kind, size } = await this.linuxStat(input, target)
    return { path: target.path, kind, sizeBytes: kind === 'directory' ? 0 : size }
  }

  async read(input: SpaceFileTarget): Promise<LocalSpaceFilePreview> {
    const target = await this.resolve(input).catch(rethrowMissingFile)
    const url = spaceFileMediaUrl(input)
    if (target.workspace) {
      const metadata = await this.linuxStat(input, target)
      const { size, kind } = metadata
      if (kind !== 'file')
        throw new BuddyServiceError('VALIDATION_FAILED')
      const mime = inferFileMimeType(target.path)
      const media = mediaKindForMimeType(mime)
      const image = isImageMimeType(mime)
      const maximum = image ? FILE_IMAGE_PREVIEW_MAX_BYTES : 1024 * 1024
      const base = { sizeBytes: size, text: null, imageUrl: null }
      if (media)
        return { ...base, kind: media, mediaUrl: url }
      if (size > maximum)
        return { ...base, kind: 'oversized' }
      if (image)
        return { ...base, kind: 'image', imageUrl: url }
      const bytes = await this.linuxBytes(input, target, metadata, maximum)
      const text = decodeText(bytes)
      return { ...base, sizeBytes: bytes.length, kind: text === null ? 'binary' : 'text', text }
    }
    const preview = await readFilePreview(target.root, target.path, { image: url, media: url }).catch(error => rethrowMissingFile(error, target.path))
    this.route(input, target)
    return preview
  }

  private async linuxFile(input: LinuxFileTarget, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const target = await this.resolve(input, 'existing', signal)
    const metadata = await this.linuxStat(input, target, signal)
    signal?.throwIfAborted()
    if (metadata.kind !== 'file')
      throw new FileReadError('FILE_UNSUPPORTED')
    return { target, metadata }
  }

  async openLinuxFile(input: LinuxFileTarget, signal?: AbortSignal): Promise<LinuxFileSource> {
    const { target, metadata } = await this.linuxFile(input, signal)
    return {
      path: target.path,
      identity: metadata.identity,
      size: metadata.size,
      read: (start, length) => this.linuxBytes(input, target, { ...metadata, range: { start, length } }, length, signal),
    }
  }

  async readLinuxBytes(input: LinuxFileTarget, maxBytes: number, signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 64 * 1024 * 1024)
      throw new BuddyServiceError('VALIDATION_FAILED')
    const { target, metadata } = await this.linuxFile(input, signal)
    if (metadata.size > maxBytes)
      throw new FileReadError('FILE_TOO_LARGE')
    return this.linuxBytes(input, target, metadata, maxBytes, signal)
  }

  async searchLinuxFiles(input: LinuxFileTarget, query: LinuxFileSearch, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const target = await this.resolve(input)
    if (!target.workspace)
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    const metadata = await this.linuxStat(input, target)
    if (query.kind === 'find' && metadata.kind !== 'directory')
      throw new Error('FILE_UNSUPPORTED: Expected a directory.')
    signal?.throwIfAborted()
    const result = await this.linuxRuntime().searchFiles(target.workspace, target.root, target.path, query, signal)
    await this.linuxRuntime().authorize(target.workspace)
    signal?.throwIfAborted()
    this.route(input, target)
    return result
  }

  async writeLinuxBytes(input: LinuxFileTarget, bytes: Uint8Array, signal?: AbortSignal) {
    if (!(bytes instanceof Uint8Array))
      throw new Error('FILE_INVALID_REQUEST')
    return this.writeLinuxBinary(input, bytes, signal)
  }

  async writeLinuxStream(input: LinuxFileTarget, source: LinuxUploadSource, signal?: AbortSignal) {
    return this.writeLinuxBinary(input, validateLinuxUploadSource(source), signal)
  }

  private writeLinuxBinary(input: LinuxFileTarget, source: Uint8Array | LinuxUploadSource, signal?: AbortSignal) {
    return this.track(async () => {
      signal?.throwIfAborted()
      validateLinuxBinaryWrite(input.path, source)
      if (!input.expected?.workspace || !input.expected.binding || !this.route(input).workspace)
        throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
      const { root, engine, target } = await this.root(input, 'linux-upload', signal)
      const { workspace } = target
      if (!workspace)
        throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
      await createLinuxBinaryFile({
        root,
        engine,
        directory: target.root,
        path: input.path,
        source,
        signal,
        authorize: async () => {
          await this.linuxRuntime().authorize(workspace)
          this.route(input, target)
        },
        changed: operationId => this.publish(input, operationId, 'changed'),
      })
    })
  }

  writeLinuxText(input: LinuxFileTarget, content: string | ((original: string) => string), signal?: AbortSignal) {
    return this.track(async () => {
      signal?.throwIfAborted()
      const { root, engine, target } = await this.root(input, typeof content === 'string' ? 'create' : 'existing')
      const { workspace } = target
      if (!workspace)
        throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
      await mutateLinuxText({
        root,
        engine,
        target: input,
        content,
        signal,
        authorize: () => this.linuxRuntime().authorize(workspace),
        assertCurrent: () => this.route(input, target),
        changed: operationId => this.publish(input, operationId, 'changed'),
        directoryExists: async (path) => {
          const metadata = await this.linuxStat(input, { ...target, path: posix.join(target.root, path) }).catch((error: unknown) => {
            if (isLinuxFileMissing(error))
              return null
            throw error
          })
          if (metadata?.kind === 'file')
            throw new Error('FILE_INVALID_REQUEST')
          return metadata !== null
        },
      })
    })
  }

  async resolveMedia(input: SpaceFileTarget) {
    const target = await this.resolve(input).catch(rethrowMissingFile)
    const { workspace, path, root } = target
    if (workspace) {
      const mimeType = inferFileMimeType(path)
      const metadata = await this.linuxStat(input, target)
      if (metadata.kind !== 'file' || (!isImageMimeType(mimeType) && !mediaKindForMimeType(mimeType)))
        throw new FileReadError('FILE_UNSUPPORTED')
      if (isImageMimeType(mimeType) && metadata.size > FILE_IMAGE_PREVIEW_MAX_BYTES)
        throw new FileReadError('FILE_TOO_LARGE')
      const { release: { version, sha256 } } = await this.linuxRuntime().prepare(workspace)
      this.route(input, target)
      const media = { root, path, mimeType, identity: metadata.identity, sizeBytes: metadata.size }
      return 'alias' in workspace
        ? { ...media, ssh: { workspace, version, sha256 } }
        : { ...media, wsl: { distributionId: workspace.distributionId, uid: workspace.uid, version, sha256 } }
    }
    const preview = await resolveMediaPreview(target.root, target.path, { imageBytesLimit: FILE_IMAGE_PREVIEW_MAX_BYTES }).catch(error => rethrowMissingFile(error, target.path))
    const current = await this.resolve(input).catch(rethrowMissingFile)
    if (current.workspace || current.path !== preview.path || current.root !== preview.root)
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    return preview
  }

  async locate(input: SpaceFileTarget): Promise<{ path: string, shellPath?: string | null, kind: 'directory' | 'file' }> {
    const target = await this.resolve(input)
    const { workspace } = target
    if (workspace) {
      const { kind } = await this.linuxStat(input, target)
      return { path: target.path, kind, shellPath: 'alias' in workspace ? null : wslExplorerPath(workspace.distributionName, target.path) }
    }
    const metadata = await stat(target.path)
    this.route(input, target)
    if (!metadata.isDirectory() && !metadata.isFile())
      throw new BuddyServiceError('VALIDATION_FAILED')
    return { path: target.path, kind: metadata.isDirectory() ? 'directory' : 'file' }
  }

  async readDocument(input: SpaceFileTarget): Promise<SpaceTextDocument> {
    const { root, engine, target } = await this.root(input, 'existing').catch(rethrowMissingFile)
    const result = await engine.read(root, input.path)
    this.route(input, target)
    if (Buffer.byteLength(result.text) > 1024 * 1024)
      throw new BuddyServiceError('VALIDATION_FAILED')
    return { text: result.text, etag: result.etag }
  }

  saveDocument(input: SpaceSaveDocument): Promise<SpaceSaveResult> {
    return this.track(async () => {
      if (Buffer.byteLength(input.text) > 1024 * 1024)
        throw new BuddyServiceError('VALIDATION_FAILED')
      const { root, engine, target } = await this.root(input)
      let result: NativeFileOperation
      try {
        result = await engine.mutate({ root, path: input.path, operationId: input.operationId, action: { kind: 'write', text: input.text, expected: input.etag } })
      }
      catch (error) {
        if (!(error instanceof Error) || error.message !== 'FILE_CONFLICT')
          throw error
        this.publish(input, input.operationId, 'conflict')
        this.route(input, target)
        return { status: 'conflict', document: await this.readDocument(input) }
      }
      this.route(input, target)
      if (result.status === 'not-applied' && result.error === 'FILE_CONFLICT')
        return { status: 'conflict', document: await this.readDocument(input) }
      if (result.status !== 'applied' || typeof result.receipt?.etag !== 'string')
        throw new Error(result.error ?? 'FILE_RECOVERY_REQUIRED')
      this.publish(input, input.operationId, 'saved')
      try {
        this.route(input, target)
      }
      catch (error) {
        this.publish(input, input.operationId, 'response-denied')
        throw error
      }
      return { status: 'saved', document: { text: input.text, etag: result.receipt.etag } }
    })
  }

  mutate(input: SpaceFileMutation): Promise<SpaceFileOperation> {
    return this.track(async () => {
      const { root, engine, target } = await this.root(input)
      this.#operations.set(input.operationId, { input, target, engine })
      try {
        if (input.action.kind !== 'createFile' && input.action.kind !== 'createDirectory')
          requirePublicTree(target)
        if (input.action.kind === 'rename') {
          const renamed = { ...input, path: input.action.destination, expected: target }
          requirePublicTree(await this.resolve(renamed, 'create'))
        }
        let action: FileAction
        let destination: { input: SpaceFileTarget, target: FileRoute } | undefined
        if (input.action.kind === 'copy' || input.action.kind === 'move') {
          const other = input.action.destination
          if (!sameLinuxWorkspace(target.workspace, this.route(other).workspace))
            throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
          const registered = await this.root(other)
          requirePublicTree(registered.target)
          if (registered.engine !== engine)
            throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
          destination = { input: other, target: registered.target }
          action = { kind: input.action.kind, destinationRoot: registered.root, destination: other.path }
        }
        else { action = input.action }
        if (action.kind === 'restore') {
          const original = await this.query({ ...input, operationId: action.originalOperationId })
          if (!original?.restorable || original.path !== input.path)
            throw new Error('FILE_INVALID_REQUEST')
        }
        this.route(input, target)
        const record = await engine.mutate({ root, path: input.path, operationId: input.operationId, action })
        this.route(input, target)
        if (destination)
          this.route(destination.input, destination.target)
        this.publish(input, input.operationId, 'changed')
        return this.present(input, record)
      }
      finally { this.#operations.delete(input.operationId) }
    })
  }

  async history(input: SpaceFileTarget): Promise<SpaceFileOperation[]> {
    const { root, engine, target } = await this.root(input)
    const records = await engine.history(root)
    this.route(input, target)
    return records.map(record => this.present(input, record))
  }

  async query(input: SpaceFileTarget & { operationId: string }): Promise<SpaceFileOperation | null> {
    const { engine, target } = await this.root(input)
    const record = await engine.query(input.operationId)
    this.route(input, target)
    return record ? this.present(input, record) : null
  }

  async acknowledge(input: SpaceFileTarget & { operationId: string }): Promise<SpaceFileOperation> {
    const { root, engine, target } = await this.root(input)
    const record = await engine.acknowledge(root, input.operationId)
    this.route(input, target)
    await this.root(input)
    this.publish(input, input.operationId, 'changed')
    return this.present(input, record)
  }

  async cancel(input: SpaceFileTarget & { operationId: string }): Promise<null> {
    const active = this.#operations.get(input.operationId)
    if (active && active.input.spaceId === input.spaceId && active.input.directoryId === input.directoryId && active.input.revision === input.revision) {
      this.route(input, active.target)
      return active.engine.cancel(input.operationId)
    }
    await this.query(input)
    return null
  }

  detach(engine: NativeFileEngine) {
    this.#subscriptions.get(engine)?.dispose()
    this.#subscriptions.delete(engine)
    for (const [key, registered] of this.#rootEngines) {
      if (registered === engine) {
        this.#resourceFiles.delete(key)
        this.#roots.delete(key)
        this.#rootEngines.delete(key)
      }
    }
  }

  revoke(directoryIds: readonly string[]): void {
    for (const [controller, directoryId] of this.#programs) {
      if (directoryIds.includes(directoryId))
        controller.abort(new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED'))
    }
    for (const [key, input] of this.#roots) {
      if (directoryIds.includes(input.directoryId)) {
        this.#resourceFiles.delete(key)
        void this.#rootEngines.get(key)?.revoke(key).catch(() => {})
        this.#rootEngines.delete(key)
        this.#roots.delete(key)
      }
    }
  }

  async dispose(): Promise<void> {
    this.#disposed = true
    this.#resourceFiles.clear()
    for (const controller of this.#programs.keys()) controller.abort()
    await Promise.allSettled(this.#pending)
    for (const subscription of this.#subscriptions.values())
      subscription.dispose()
    await this.#linuxRuntime?.dispose()
    this.#changes.dispose()
  }

  private track<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#disposed)
      return Promise.reject(new Error('SPACE_FILES_STOPPED'))
    const pending = operation().finally(() => this.#pending.delete(pending))
    this.#pending.add(pending)
    return pending
  }

  private registeredProgramRoot(input: SpaceFileTarget, expected: FileRoute & { directory: { root: string } }) {
    if (expected.directory.root !== expected.root)
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    const root = JSON.stringify([input.directoryId, input.revision])
    const registered = this.#roots.get(root)
    const engine = this.#rootEngines.get(root)
    if (registered?.spaceId !== input.spaceId || !engine?.hasRegisteredRoot(root, expected.root))
      return
    this.route(registered)
    return { root, engine }
  }

  private async root(input: SpaceFileTarget & { expected?: FileRoute }, mode: 'existing' | 'create' | 'linux-upload' = 'create', signal?: AbortSignal) {
    const target = await this.resolve(input, mode === 'linux-upload' ? 'create' : mode, signal)
    const key = JSON.stringify([input.directoryId, input.revision])
    const engine = await this.engine(input, target, signal)
    if (mode === 'linux-upload')
      await engine.registerLinuxWriteRoot(key, target.root)
    else
      await engine.register(key, target.root, true, target.workspace ? signal : undefined)
    this.route(input, target)
    this.#rootEngines.set(key, engine)
    const { spaceId, directoryId, revision } = input
    const registered = { spaceId, directoryId, revision, path: '', expected: target }
    this.#roots.set(key, registered)
    return { root: key, engine, target }
  }

  private present(input: SpaceFileTarget, record: NativeFileOperation): SpaceFileOperation {
    const { directory, workspace } = this.route(input)
    const within = (path: string | null) => {
      if (path === null)
        return null
      if (workspace) {
        if (!posix.isAbsolute(path) || isPrivateLinuxPath(workspace, path))
          return null
        const result = posix.relative(directory.canonicalRoot, path)
        return posix.isAbsolute(result) || result === '..' || result.startsWith('../') ? null : result
      }
      const result = relative(directory.canonicalRoot, path)
      return isAbsolute(result) || result === '..' || result.startsWith(`..${sep}`) ? null : result.split(sep).join('/')
    }
    const path = within(record.source)
    const destination = within(record.destination)
    if (path === null && destination === null)
      throw new Error('FILE_PERMISSION_REVOKED')
    return { operationId: record.operationId, kind: record.kind, path, destination, status: record.status, error: record.error, createdAt: record.createdAt, updatedAt: record.updatedAt, temporaryPath: typeof record.receipt?.staging === 'string' ? within(record.receipt.staging) : null, restorable: record.kind === 'trash' && record.status === 'applied' && !!record.receipt && !record.receipt.restoredBy }
  }

  private publish(input: SpaceFileTarget, operationId: string, kind: SpaceFilesChange['kind']): void {
    this.#changes.fire({ revision: ++this.#revision, operationId, spaceId: input.spaceId, directoryId: input.directoryId, directoryRevision: input.revision, kind })
  }

  private route(input: SpaceFileTarget & { expected?: FileRoute }, expected = input.expected) {
    const space = requireActiveSpace(this.#spaces.findById(input.spaceId))
    const directory = [space.primaryDirectory, ...space.additionalDirectories].find(directory => directory?.id === input.directoryId)
    if (!directory || directory.revision !== input.revision || directory.revokedAt)
      throw new BuddyServiceError('VALIDATION_FAILED')
    const workspace = linuxWorkspaceOf(space)
    if (expected && (directory.canonicalRoot !== expected.root || !sameLinuxWorkspace(workspace, expected.workspace)))
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    if (input.expected?.binding && !matchesSpaceExecutionContext(space, input.expected.binding))
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    return { directory, workspace, root: directory.canonicalRoot }
  }

  private async linuxStat(input: SpaceFileTarget, target: ResolvedFile, signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (!target.workspace)
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    await this.linuxRuntime().authorize(target.workspace)
    signal?.throwIfAborted()
    this.route(input, target)
    try {
      return await statLinuxPath(target.workspace, target.path, bootstrap, signal)
    }
    finally {
      await this.linuxRuntime().authorize(target.workspace)
      this.route(input, target)
    }
  }

  private async linuxBytes(input: SpaceFileTarget, target: ResolvedFile, metadata: LinuxFileReadVersion, maximum: number, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const engine = await this.engine(input, target, signal)
    signal?.throwIfAborted()
    const bytes = await engine.readBytes(target.root, target.path, maximum, signal, metadata)
    signal?.throwIfAborted()
    const current = await this.linuxStat(input, target, signal)
    signal?.throwIfAborted()
    if (bytes.length !== (metadata.range?.length ?? metadata.size) || bytes.length > maximum || current.kind !== 'file' || current.identity !== metadata.identity || current.size !== metadata.size)
      throw new FileReadError('FILE_CHANGED')
    return bytes
  }

  private async resolve(input: SpaceFileTarget, mode: 'existing' | 'create' = 'existing', signal?: AbortSignal): Promise<ResolvedFile> {
    const route = this.route(input)
    const { directory, workspace } = route
    if ((workspace ? posix.isAbsolute(input.path) || /^[a-z]:/i.test(input.path) : isAbsolute(input.path)) || input.path.includes('\\') || input.path.includes('\0') || input.path.split('/').includes('..'))
      throw new BuddyServiceError('VALIDATION_FAILED')
    if (workspace) {
      if (!posix.isAbsolute(directory.canonicalRoot))
        throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
      const path = posix.resolve(directory.canonicalRoot, input.path)
      if (isPrivateLinuxPath(workspace, path))
        throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
      await this.linuxRuntime().authorize(workspace)
      this.route(input, route)
      signal?.throwIfAborted()
      const { canonicalRoot } = await resolveLinuxDirectory(workspace, directory.root, signal)
      if (canonicalRoot !== directory.canonicalRoot)
        throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
      this.route(input, route)
      return { path, root: canonicalRoot, workspace }
    }
    if (await realpath(directory.root) !== directory.canonicalRoot)
      throw new BuddyServiceError('VALIDATION_FAILED')
    const requestedPath = resolve(directory.canonicalRoot, input.path)
    const target = await resolveGrantedPath([{
      canonicalRoot: directory.canonicalRoot,
      grantId: directory.id,
      kind: 'workspace',
      root: directory.root,
    }], requestedPath, mode)
    const sensitive = createSensitivePathMatcher()
    if (sensitive.matches(directory.root) || sensitive.matches(requestedPath) || sensitive.matches(target.canonicalPath))
      throw new BuddyServiceError('VALIDATION_FAILED')
    this.route(input, route)
    return { path: target.canonicalPath, root: directory.canonicalRoot }
  }
}

async function waitForLinuxEngine(pending: Promise<NativeFileEngine>, signal: AbortSignal) {
  const cancelled = Promise.withResolvers<never>()
  const subscription = addAbortListener(signal, () => cancelled.reject(signal.reason))
  try {
    return await Promise.race([pending, cancelled.promise])
  }
  finally {
    subscription[Symbol.dispose]()
  }
}

function requirePublicRoot({ workspace, root }: FileRoute) {
  if (workspace ? containsPrivateLinuxPath(workspace, root) : resolveSensitivePathRoots().some(path => containsCanonicalPath(filePaths.sensitiveKey(root), filePaths.sensitiveKey(path))))
    throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
}

function requirePublicTree(target: ResolvedFile) {
  if (target.workspace && containsPrivateLinuxPath(target.workspace, target.path))
    throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
}

function rethrowMissingFile(error: unknown, targetPath?: string): never {
  if (error instanceof GrantedPathError && error.code === 'PATH_NOT_FOUND')
    throw new BuddyServiceError('FILE_NOT_FOUND')
  const failure = (error instanceof BoundedFileReadError && error.code === 'BOUNDED_FILE_READ_FAILED' ? error.cause : error) as NodeJS.ErrnoException | undefined
  if (targetPath && failure?.path === targetPath && (failure.code === 'ENOENT' || failure.code === 'ENOTDIR'))
    throw new BuddyServiceError('FILE_NOT_FOUND')
  throw error
}

function wslExplorerPath(name: string, path: string): string {
  return `\\\\wsl.localhost\\${name}${path.replaceAll('/', '\\')}`
}
