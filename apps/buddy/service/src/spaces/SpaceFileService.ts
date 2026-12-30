import type { LinuxUploadSource } from '../../../platform/linuxWorkspace/fileUpload'
import type { LinuxFileReadVersion } from '../../../platform/linuxWorkspace/workspaceRuntime'
import type { LinuxWorkspace } from '../../../shared/spaces/linuxWorkspace'
import type { FileSearch, FileSearchResult, LocalSpaceDirectoryPage, LocalSpaceFilePreview, SpaceDirectoryRequest, SpaceDirectoryValidation, SpaceFileMutation, SpaceFileOperation, SpaceFilesChange, SpaceFileTarget, SpaceSaveDocument, SpaceSaveResult, SpaceTextDocument, WorkspaceProgramRequest } from '../../../shared/spaces/spaceFileApi'
import type { FileAction, NativeFileEngine, NativeFileOperation } from '../files/NativeFileEngine'
import type { SpaceRepository } from '../storage/spaceRepository'
import type { ProjectResources } from './LinuxProjectResources'
import type { LinuxFileSearch, LinuxWorkspaceRuntime } from './LinuxWorkspaceRuntime'
import type { DirectoryAccess, FileRoute, RegistrationRequest, RoutedTarget } from './SpaceDirectorySession'
import type { ChangeScope, EntryChange } from './spaceFileChanges'
import { Buffer } from 'node:buffer'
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
import { linuxWorkspaceOf, sameLinuxWorkspace } from '../../../shared/spaces/linuxWorkspace'
import { workspaceRelativePathSchema } from '../../../shared/spaces/workspaceProgram'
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
import { directoryKey, SpaceDirectorySession, waitForFileAccess } from './SpaceDirectorySession'
import { matchesSpaceExecutionContext } from './spaceExecutionContext'
import { changeScope, publicEntry } from './spaceFileChanges'
import { executeWorkspaceProgram } from './workspaceProgram'

export type SpaceFileChange = SpaceFilesChange
type LinuxFileRuntime = Pick<LinuxWorkspaceRuntime, 'authorize' | 'prepare' | 'files' | 'searchFiles' | 'dispose'>
interface ResolvedFile extends FileRoute { path: string, access?: DirectoryAccess }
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
  readonly #sessions = new Map<string, SpaceDirectorySession>()
  readonly #detached = new WeakSet<NativeFileEngine>()
  readonly #operations = new Map<string, { input: SpaceFileTarget, target: FileRoute, engine: NativeFileEngine }>()
  readonly #pending = new Set<Promise<unknown>>()
  readonly #programs = new Map<AbortController, string>()
  readonly #programSlots = new BoundedSemaphore(4, 16)
  readonly #subscriptions = new Map<NativeFileEngine, { dispose: () => void }>()
  readonly #resourceSlots = new BoundedSemaphore(4, 32)
  readonly #resourceFiles = new Map<string, { binding: string, files: LinuxProjectResources }>()
  readonly #linuxRuntime?: LinuxFileRuntime
  #revision = 0
  #disposed = false

  constructor(spaces: Pick<SpaceRepository, 'findById'>, engine: NativeFileEngine, linuxRuntime?: LinuxFileRuntime) {
    this.#linuxRuntime = linuxRuntime
    this.#spaces = spaces
    this.#engine = engine
  }

  private subscribe(engine: NativeFileEngine) {
    if (this.#subscriptions.has(engine))
      return
    const subscription = engine.onDidChange(async (event) => {
      if (event.event !== 'changed')
        return
      const generation = observedGeneration(engine)
      if (!generation)
        return
      const details = new Map(event.details?.map(({ root, changes }) => [root, changes]))
      const sessions = new Set<SpaceDirectorySession>()
      for (const key of event.roots) {
        const session = this.#sessions.get(key)
        if (session?.engine === engine && session.watching) {
          session.invalidate()
          sessions.add(session)
        }
      }
      let authorized: LinuxWorkspace | undefined
      for (const session of sessions) {
        const { key, target } = session
        const { workspace } = target.expected
        if (workspace && !sameLinuxWorkspace(workspace, authorized)) {
          try {
            await this.linuxRuntime().authorize(workspace)
            authorized = workspace
          }
          catch {
            continue
          }
        }
        if (!workspace && session.requestedRoot !== target.expected.root && await realpath(session.requestedRoot).catch(() => null) !== target.expected.root)
          continue
        if (this.#disposed || this.#sessions.get(key) !== session || observedGeneration(engine) !== generation)
          continue
        try {
          session.check(target, this.route(target))
        }
        catch (error) {
          if (error instanceof BuddyServiceError)
            this.release(session, true, error)
          continue
        }
        const scope = changeScope(target.expected, session.registered?.generation === generation ? details.get(key) : undefined)
        if (scope)
          this.publish(target, '', 'changed', scope)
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
    const engine = await (signal ? waitForFileAccess(pending, signal) : pending)
    if (engine === this.#engine || this.#detached.has(engine) || this.#disposed)
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    this.route(input, target)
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
    for (const { target: input, registered } of this.#sessions.values()) {
      if (!registered || input.expected.root !== path || !sameLinuxWorkspace(input.expected.workspace, workspace))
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
    const session = this.session(input)
    const access = await this.acquire(session, input, { watch: false, upload: false }, true).catch((error: unknown) => {
      if (error instanceof Error && ['FILE_PERMISSION_REVOKED', 'FILE_IO_FAILED', 'FILE_NOT_FOUND'].includes(error.message))
        throw new Error('WSL_WORKSPACE_DIRECTORY_UNAVAILABLE', { cause: error })
      throw error
    })
    await this.authorize(input, { root, workspace, access })
    return { key: session.key, engine: access.engine, workspace, root, access }
  }

  async linuxProjectResources(input: LinuxFileTarget): Promise<ProjectResources> {
    const trusted = () => {
      const primary = this.#spaces.findById(input.spaceId)?.primaryDirectory
      if (!primary?.resourcesTrustedAt || primary.id !== input.directoryId)
        throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
      return primary.resourcesTrustedAt
    }
    const trust = trusted()
    const { key, engine, workspace, root, access } = await this.checkLinuxDirectory(input)
    if (trusted() !== trust)
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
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
      recheckRoot: async () => {
        // Only a registration started after the legacy probe can validate its result.
        await access.session.waitForPendingRegistration()
        this.route(input, { root, workspace, access })
        await this.acquire(access.session, input, { watch: false, upload: false }, true)
      },
      validate: async () => {
        await this.authorize(input, { root, workspace, access })
        if (trusted() !== trust)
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
            if (expected.root !== expected.directory.root)
              throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
            const session = this.session({ ...target, expected })
            const registered = session.current(true)
            if (registered) {
              const access = { session, ...registered }
              await this.authorize(target, { ...expected, access })
              active.throwIfAborted()
              return { root: session.key, engine: registered.engine, access }
            }
          }
          const registered = await this.root({ ...target, expected }, 'program', active)
          active.throwIfAborted()
          return registered
        }
        const { root, engine, access } = await register()
        const authorize = async () => {
          if (!workspace)
            return register()
          active.throwIfAborted()
          await this.authorize(target, { ...expected, access })
          active.throwIfAborted()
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
    const { root, engine, target } = await this.root(input, 'inspect')
    const { workspace } = target
    const result = await engine.search(root, input, workspace ? privateRoots(workspace) : resolveSensitivePathRoots())
    await this.authorize(input, target)
    const visible = publicEntry(target)
    return { ...result, hits: result.hits.filter(({ path }) => workspaceRelativePathSchema.safeParse(path).success && visible(path)) }
  }

  async list(input: SpaceDirectoryRequest & RoutedTarget): Promise<LocalSpaceDirectoryPage> {
    const { target, access } = await this.root(input, 'list')
    // Agent ls can trim a page to its output budget and continue from the last visible name.
    const result = await access.session.list(access, input.path, input.cursor, !input.expected?.binding)
    await this.authorize(input, target)
    const visible = publicEntry(target)
    const entries = result.entries.filter(entry => visible(entry.path))
    // Only old helpers use a file name as the cursor. A snapshot cursor is opaque.
    const nextCursor = !result.version && result.nextCursor && entries.length ? entries.at(-1)!.name : result.nextCursor
    return { ...result, entries, nextCursor }
  }

  async revalidateDirectories({ directories, ...binding }: SpaceDirectoryValidation) {
    const input = { ...binding, path: '' }
    const visible = publicEntry(this.route(input))
    if (directories.some(({ path }) => (path !== '' && !workspaceRelativePathSchema.safeParse(path).success) || !visible(path)))
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    const { root, engine, target } = await this.root(input, 'list')
    const matches = await engine.checkDirectories(root, directories)
    await this.authorize(input, target)
    return { changed: directories.filter((_, index) => matches[index] !== true).map(({ path }) => path) }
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
      const { root, engine, target, access } = await this.root(input, 'linux-upload', signal)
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
          // A lost upload reply can still be reconciled by operation ID on the next generation.
          await this.linuxRuntime().authorize(workspace)
          this.assertSession(access.session, input)
        },
        changed: (operationId, path) => this.changed(input, target, operationId, [{ path, kind: 'structure' }]),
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
        changed: (operationId, path, kind) => this.changed(input, target, operationId, [{ path, kind }]),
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
    const { root, engine, target } = await this.root(input, 'read').catch(rethrowMissingFile)
    const result = await engine.read(root, input.path)
    await this.authorize(input, target)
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
        let destination: { input: SpaceFileTarget, target: ResolvedFile } | undefined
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
        await this.authorize(input, target)
        if (destination)
          this.route(destination.input, destination.target)
        const changes: EntryChange[] = []
        if (action.kind !== 'copy')
          changes.push({ path: input.path, kind: 'structure' })
        if (action.kind === 'rename')
          changes.push({ path: action.destination, kind: 'structure' })
        if (destination) {
          const entry = { path: destination.input.path, kind: 'structure' } as const
          if (directoryKey(destination.input) === root) {
            changes.push(entry)
          }
          else {
            this.changed(destination.input, destination.target, input.operationId, [entry])
            if (action.kind === 'copy')
              changes.push({ path: input.path, kind: 'content' })
          }
        }
        this.changed(input, target, input.operationId, changes)
        return this.present(input, record)
      }
      finally { this.#operations.delete(input.operationId) }
    })
  }

  async history(input: SpaceFileTarget): Promise<SpaceFileOperation[]> {
    const { root, engine, target } = await this.root(input, 'inspect')
    const records = await engine.history(root)
    await this.authorize(input, target)
    return records.map(record => this.present(input, record))
  }

  async query(input: SpaceFileTarget & { operationId: string }): Promise<SpaceFileOperation | null> {
    const { engine, target } = await this.root(input, 'inspect')
    const record = await engine.query(input.operationId)
    await this.authorize(input, target)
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

  private release(session: SpaceDirectorySession, revoke: boolean, reason?: Error) {
    const { engine, key } = session
    if (this.#sessions.get(key) !== session)
      return
    this.#sessions.delete(key)
    this.#resourceFiles.delete(key)
    session.close(reason)
    if (engine && revoke)
      void engine.revoke(key).catch(() => {})
    if (engine && this.#subscriptions.has(engine) && ![...this.#sessions.values()].some(other => other.engine === engine && other.watching)) {
      this.#subscriptions.get(engine)?.dispose()
      this.#subscriptions.delete(engine)
    }
  }

  detach(engine: NativeFileEngine) {
    this.#detached.add(engine)
    this.#subscriptions.get(engine)?.dispose()
    this.#subscriptions.delete(engine)
    for (const session of this.#sessions.values()) {
      if (session.engine === engine)
        this.release(session, false)
    }
  }

  revoke(directoryIds: readonly string[]): void {
    if (!directoryIds.length)
      return
    for (const [controller, directoryId] of this.#programs) {
      if (directoryIds.includes(directoryId))
        controller.abort(new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED'))
    }
    for (const session of this.#sessions.values()) {
      if (directoryIds.includes(session.target.directoryId))
        this.release(session, true)
    }
  }

  async dispose(): Promise<void> {
    this.#disposed = true
    this.#resourceFiles.clear()
    for (const controller of this.#programs.keys()) controller.abort()
    for (const session of this.#sessions.values()) session.close()
    await Promise.allSettled(this.#pending)
    for (const subscription of this.#subscriptions.values())
      subscription.dispose()
    this.#subscriptions.clear()
    this.#sessions.clear()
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

  private session(input: RoutedTarget) {
    if (this.#disposed)
      throw new Error('SPACE_FILES_STOPPED')
    const route = this.route(input)
    const existing = this.#sessions.get(directoryKey(input))
    if (existing) {
      existing.check(input, route)
      return existing
    }
    const session = new SpaceDirectorySession(input, route)
    this.#sessions.set(session.key, session)
    return session
  }

  private assertSession(session: SpaceDirectorySession, input: RoutedTarget = session.target) {
    if (this.#disposed || this.#sessions.get(session.key) !== session)
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    try {
      session.check(input, this.route(input))
    }
    catch (error) {
      // An expired execution binding is not the same thing as revoking this directory.
      if (input === session.target && error instanceof BuddyServiceError)
        this.release(session, true, error)
      throw error
    }
  }

  private async acquire(session: SpaceDirectorySession, input: RoutedTarget, request: RegistrationRequest, force: boolean, signal?: AbortSignal): Promise<DirectoryAccess> {
    const { target } = session
    const { workspace } = target.expected
    if (workspace)
      await this.linuxRuntime().authorize(workspace)
    signal?.throwIfAborted()
    this.assertSession(session, input)
    const current = !force && session.current(request.watch)
    // Legacy Linux helpers check the open directory's identity, not its current canonical name.
    if (current && (!workspace || current.engine.resourceSession.directoryVersions))
      return { session, ...current }
    const result = await session.acquire(request, (demand, shared) => this.track(() =>
      waitForFileAccess(this.register(session, demand, shared), shared)), signal)
    const access = { session, ...result }
    this.route(input, { ...target.expected, access })
    return access
  }

  private async register(session: SpaceDirectorySession, demand: RegistrationRequest, signal: AbortSignal) {
    const { key, target } = session
    const { root, workspace } = target.expected
    this.assertSession(session)
    const engine = session.engine ?? await this.engine(target, target.expected)
    signal.throwIfAborted()
    this.assertSession(session)
    if (this.#detached.has(engine))
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    session.engine = engine
    const watch = session.registered?.watch || (!demand.upload && demand.watch)
    if (demand.upload) {
      await engine.registerLinuxWriteRoot(key, root)
    }
    else {
      const registered = await engine.register(key, root, watch, workspace ? signal : undefined)
      if (workspace ? registered.path !== root : filePaths.sensitiveKey(registered.path) !== filePaths.sensitiveKey(root)) {
        const error = workspace ? new Error('WSL_WORKSPACE_DIRECTORY_UNAVAILABLE') : new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
        this.release(session, true, error)
        throw error
      }
    }
    signal.throwIfAborted()
    this.assertSession(session)
    const generation = engine.resourceSession.id
    if (watch) {
      session.watching = true
      this.subscribe(engine)
    }
    if (generation !== session.registered?.generation)
      this.#resourceFiles.delete(key)
    return { engine, generation, watch }
  }

  private async root(input: RoutedTarget, mode: 'existing' | 'create' | 'linux-upload' | 'list' | 'read' | 'inspect' | 'program' = 'create', signal?: AbortSignal) {
    const session = this.session(input)
    const { expected } = session.target
    const browse = mode === 'list' || mode === 'read'
    // Program views and working copies observe changes independently of the file explorer.
    const watch = mode === 'program' || (browse && !input.expected?.binding)
    const target = (browse || mode === 'inspect') && expected.workspace && session.requestedRoot === expected.root
      ? linuxTarget(input, expected.root, expected.workspace)
      : await this.resolve(input, mode === 'existing' || mode === 'program' || mode === 'read' ? 'existing' : 'create', signal)
    const access = await this.acquire(session, input, { watch, upload: mode === 'linux-upload' }, !browse, signal)
    return { root: session.key, engine: access.engine, target: { ...target, access }, access }
  }

  private async authorize(input: SpaceFileTarget, target: FileRoute & { access: DirectoryAccess }) {
    if (target.workspace)
      await this.linuxRuntime().authorize(target.workspace)
    this.route(input, target)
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

  private changed(input: SpaceFileTarget, target: ResolvedFile, operationId: string, changes: EntryChange[]) {
    // A notification must never turn a committed operation into a lost receipt.
    try {
      this.route(input, target)
    }
    catch {
      return
    }
    this.publish(input, operationId, 'changed', changeScope(target, changes))
  }

  private publish(input: SpaceFileTarget, operationId: string, kind: SpaceFilesChange['kind'], scope?: ChangeScope): void {
    this.#sessions.get(directoryKey(input))?.invalidate()
    this.#changes.fire({ revision: ++this.#revision, operationId, spaceId: input.spaceId, directoryId: input.directoryId, directoryRevision: input.revision, kind, ...scope })
  }

  private route(input: RoutedTarget, expected: (FileRoute & { access?: DirectoryAccess }) | undefined = input.expected) {
    const space = requireActiveSpace(this.#spaces.findById(input.spaceId))
    const directory = [space.primaryDirectory, ...space.additionalDirectories].find(directory => directory?.id === input.directoryId)
    if (!directory || directory.revision !== input.revision || directory.revokedAt)
      throw new BuddyServiceError('VALIDATION_FAILED')
    const workspace = linuxWorkspaceOf(space)
    if (expected && (directory.canonicalRoot !== expected.root || !sameLinuxWorkspace(workspace, expected.workspace)))
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    if (input.expected?.binding && !matchesSpaceExecutionContext(space, input.expected.binding))
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    if (expected?.access) {
      const { session, generation, engine } = expected.access
      if (this.#disposed || this.#sessions.get(session.key) !== session || directory.root !== session.requestedRoot)
        throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
      if (engine.resourceSession.id !== generation)
        throw Object.assign(new Error('FILE_ENGINE_INTERRUPTED'), { code: 'FILE_ENGINE_INTERRUPTED' })
    }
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
    if (workspace) {
      const target = linuxTarget(input, directory.canonicalRoot, workspace)
      await this.linuxRuntime().authorize(workspace)
      this.route(input, route)
      signal?.throwIfAborted()
      const { canonicalRoot } = await resolveLinuxDirectory(workspace, directory.root, signal)
      if (canonicalRoot !== directory.canonicalRoot)
        throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
      this.route(input, route)
      return target
    }
    if (isAbsolute(input.path) || input.path.includes('\\') || input.path.includes('\0') || input.path.split('/').includes('..'))
      throw new BuddyServiceError('VALIDATION_FAILED')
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

function observedGeneration(engine: NativeFileEngine) {
  try {
    return engine.resourceSession.id
  }
  catch {
    // The next successful connection invalidates all watched roots without details.
    return undefined
  }
}

function linuxTarget(input: SpaceFileTarget, root: string, workspace: LinuxWorkspace) {
  if (posix.isAbsolute(input.path) || /^[a-z]:/i.test(input.path) || input.path.includes('\\') || input.path.includes('\0') || input.path.split('/').includes('..'))
    throw new BuddyServiceError('VALIDATION_FAILED')
  const path = posix.resolve(root, input.path)
  if (!posix.isAbsolute(root) || isPrivateLinuxPath(workspace, path))
    throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
  return { path, root, workspace }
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
