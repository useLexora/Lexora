import type { LocalSpaceDirectoryPage, LocalSpaceFilePreview, SpaceDirectoryRequest, SpaceFileMutation, SpaceFileOperation, SpaceFilesChange, SpaceFileTarget, SpaceSaveDocument, SpaceSaveResult, SpaceTextDocument } from '../../../shared/spaces/spaceFileApi'
import type { FileAction, NativeFileEngine, NativeFileOperation } from '../files/NativeFileEngine'
import type { SpaceRepository } from '../storage/spaceRepository'
import type { WslWorkspaceRuntime } from './WslWorkspaceRuntime'
import { Buffer } from 'node:buffer'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, posix, relative, resolve, sep } from 'node:path'
import { BoundedFileReadError } from '../../../platform/filesystem/boundedFile'
import bootstrap from '../../../platform/wsl/workspace-runtime.sh?raw'
import { isPrivateWslPath, resolveWslDirectory } from '../../../platform/wsl/workspaceDirectories'
import { statWslPath } from '../../../platform/wsl/workspaceRuntime'
import { Emitter } from '../../../shared/events/Emitter'
import { inferFileMimeType, isImageMimeType, mediaKindForMimeType } from '../../../shared/files/fileMimeTypes'
import { FILE_IMAGE_PREVIEW_MAX_BYTES } from '../../../shared/files/filePreview'
import { FileReadError } from '../../../shared/files/fileReadError'
import { spaceFileMediaUrl } from '../../../shared/files/mediaPreview'
import { decodeText } from '../changes/changeFileContent'
import { GrantedPathError, resolveGrantedPath } from '../directories/resolveGrantedPath'
import { readFilePreview } from '../files/readFilePreview'
import { resolveMediaPreview } from '../files/resolveMediaPreview'
import { createSensitivePathMatcher } from '../permissions/sensitivePaths'
import { BuddyServiceError } from '../rpc/runtimeRequest'
import { requireActiveSpace } from './requireActiveSpace'

export type SpaceFileChange = SpaceFilesChange

export class SpaceFileService {
  readonly #spaces: Pick<SpaceRepository, 'findById'>
  readonly #engine: NativeFileEngine
  readonly #changes = new Emitter<SpaceFileChange>(() => console.error('SPACE_FILE_OBSERVER_FAILED'))
  readonly onDidChange = this.#changes.event
  readonly #roots = new Map<string, SpaceFileTarget>()
  readonly #operations = new Map<string, SpaceFileTarget>()
  readonly #pending = new Set<Promise<unknown>>()
  readonly #subscriptions = new Map<NativeFileEngine, { dispose: () => void }>()
  readonly #rootEngines = new Map<string, NativeFileEngine>()
  readonly #wslRuntime?: WslWorkspaceRuntime
  #revision = 0
  #disposed = false

  constructor(spaces: Pick<SpaceRepository, 'findById'>, engine: NativeFileEngine, wslRuntime?: WslWorkspaceRuntime) {
    this.#wslRuntime = wslRuntime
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
          if (!input)
            continue
          try {
            this.requireDirectory(input)
            this.publish(input, '', 'changed')
          }
          catch { void engine.revoke(key).catch(() => {}) }
        }
      }
    })
    this.#subscriptions.set(engine, subscription)
  }

  private async engine(input: SpaceFileTarget) {
    const target = requireActiveSpace(this.#spaces.findById(input.spaceId)).wsl
    if (!target)
      return this.#engine
    if (!this.#wslRuntime)
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    const engine = await this.#wslRuntime.files(target)
    this.subscribe(engine)
    return engine
  }

  async wslShellTarget(input: SpaceFileTarget) {
    const workspace = requireActiveSpace(this.#spaces.findById(input.spaceId)).wsl
    if (!workspace || !this.#wslRuntime)
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    const runtime = await this.#wslRuntime.prepare(workspace)
    this.requireDirectory(input)
    return { runtime, workspace, bootstrap }
  }

  async list(input: SpaceDirectoryRequest): Promise<LocalSpaceDirectoryPage> {
    const root = await this.root(input)
    const result = await (await this.engine(input)).list(root, input.path, input.cursor)
    this.requireDirectory(input)
    const directory = this.requireDirectory(input)
    const wsl = this.#spaces.findById(input.spaceId)?.wsl
    if (wsl)
      return { ...result, entries: result.entries.filter(entry => !isPrivateWslPath(wsl, posix.join(directory.canonicalRoot, entry.path))) }
    const sensitive = createSensitivePathMatcher()
    return { ...result, entries: result.entries.filter(entry => !sensitive.matches(resolve(directory.canonicalRoot, entry.path))) }
  }

  async read(input: SpaceFileTarget): Promise<LocalSpaceFilePreview> {
    const target = await this.resolve(input).catch(rethrowMissingFile)
    this.requireDirectory(input)
    const url = spaceFileMediaUrl(input)
    const wsl = this.#spaces.findById(input.spaceId)?.wsl
    if (wsl) {
      const { size, kind } = await statWslPath(wsl, target.path, bootstrap)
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
      const bytes = await (await this.engine(input)).readBytes(target.root, target.path, maximum)
      this.requireDirectory(input)
      const text = decodeText(bytes)
      return { ...base, sizeBytes: bytes.length, kind: text === null ? 'binary' : 'text', text }
    }
    const preview = await readFilePreview(target.root, target.path, { image: url, media: url }).catch(error => rethrowMissingFile(error, target.path))
    this.requireDirectory(input)
    return preview
  }

  async resolveMedia(input: SpaceFileTarget) {
    const target = await this.resolve(input).catch(rethrowMissingFile)
    const wsl = this.#spaces.findById(input.spaceId)?.wsl
    if (wsl) {
      const mimeType = inferFileMimeType(target.path)
      const metadata = await statWslPath(wsl, target.path, bootstrap)
      if (!this.#wslRuntime || metadata.kind !== 'file' || (!isImageMimeType(mimeType) && !mediaKindForMimeType(mimeType)))
        throw new FileReadError('FILE_UNSUPPORTED')
      if (isImageMimeType(mimeType) && metadata.size > FILE_IMAGE_PREVIEW_MAX_BYTES)
        throw new FileReadError('FILE_TOO_LARGE')
      const runtime = await this.#wslRuntime.prepare(wsl)
      this.requireDirectory(input)
      return { ...target, mimeType, identity: metadata.identity, sizeBytes: metadata.size, wsl: { distributionId: wsl.distributionId, uid: wsl.uid, version: runtime.release.version, sha256: runtime.release.sha256 } }
    }
    const preview = await resolveMediaPreview(target.root, target.path, { imageBytesLimit: FILE_IMAGE_PREVIEW_MAX_BYTES }).catch(error => rethrowMissingFile(error, target.path))
    const current = await this.resolve(input).catch(rethrowMissingFile)
    if (current.path !== preview.path || current.root !== preview.root)
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    return preview
  }

  async locate(input: SpaceFileTarget): Promise<{ path: string, shellPath?: string, kind: 'directory' | 'file' }> {
    const target = await this.resolve(input)
    const wsl = this.#spaces.findById(input.spaceId)?.wsl
    if (wsl) {
      const { kind } = await statWslPath(wsl, target.path, bootstrap)
      this.requireDirectory(input)
      return { path: target.path, kind, shellPath: wslExplorerPath(wsl.distributionName, target.path) }
    }
    const metadata = await stat(target.path)
    this.requireDirectory(input)
    if (!metadata.isDirectory() && !metadata.isFile())
      throw new BuddyServiceError('VALIDATION_FAILED')
    return { path: target.path, kind: metadata.isDirectory() ? 'directory' : 'file' }
  }

  async readDocument(input: SpaceFileTarget): Promise<SpaceTextDocument> {
    const root = await this.root(input, 'existing').catch(rethrowMissingFile)
    const result = await (await this.engine(input)).read(root, input.path)
    this.requireDirectory(input)
    if (Buffer.byteLength(result.text) > 1024 * 1024)
      throw new BuddyServiceError('VALIDATION_FAILED')
    return { text: result.text, etag: result.etag }
  }

  saveDocument(input: SpaceSaveDocument): Promise<SpaceSaveResult> {
    return this.track(async () => {
      if (Buffer.byteLength(input.text) > 1024 * 1024)
        throw new BuddyServiceError('VALIDATION_FAILED')
      const root = await this.root(input)
      let result: NativeFileOperation
      try {
        result = await (await this.engine(input)).mutate({ root, path: input.path, operationId: input.operationId, action: { kind: 'write', text: input.text, expected: input.etag } })
      }
      catch (error) {
        if (!(error instanceof Error) || error.message !== 'FILE_CONFLICT')
          throw error
        this.publish(input, input.operationId, 'conflict')
        return { status: 'conflict', document: await this.readDocument(input) }
      }
      this.requireDirectory(input)
      if (result.status === 'not-applied' && result.error === 'FILE_CONFLICT')
        return { status: 'conflict', document: await this.readDocument(input) }
      if (result.status !== 'applied' || typeof result.receipt?.etag !== 'string')
        throw new Error(result.error ?? 'FILE_RECOVERY_REQUIRED')
      this.publish(input, input.operationId, 'saved')
      try {
        this.requireDirectory(input)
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
      this.requireDirectory(input)
      this.#operations.set(input.operationId, input)
      try {
        const root = await this.root(input)
        if (input.action.kind === 'rename')
          await this.resolve({ ...input, path: input.action.destination }, 'create')
        if ((input.action.kind === 'copy' || input.action.kind === 'move') && await this.engine(input) !== await this.engine(input.action.destination))
          throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
        const action: FileAction = input.action.kind === 'copy' || input.action.kind === 'move'
          ? { kind: input.action.kind, destinationRoot: await this.root(input.action.destination), destination: input.action.destination.path }
          : input.action
        if (action.kind === 'restore') {
          const original = await this.query({ ...input, operationId: action.originalOperationId })
          if (!original?.restorable || original.path !== input.path)
            throw new Error('FILE_INVALID_REQUEST')
        }
        const record = await (await this.engine(input)).mutate({ root, path: input.path, operationId: input.operationId, action })
        this.requireDirectory(input)
        if (input.action.kind === 'copy' || input.action.kind === 'move')
          this.requireDirectory(input.action.destination)
        this.publish(input, input.operationId, 'changed')
        return this.present(input, record)
      }
      finally { this.#operations.delete(input.operationId) }
    })
  }

  async history(input: SpaceFileTarget): Promise<SpaceFileOperation[]> {
    const records = await (await this.engine(input)).history(await this.root(input))
    return records.map(record => this.present(input, record))
  }

  async query(input: SpaceFileTarget & { operationId: string }): Promise<SpaceFileOperation | null> {
    await this.root(input)
    const record = await (await this.engine(input)).query(input.operationId)
    return record ? this.present(input, record) : null
  }

  async acknowledge(input: SpaceFileTarget & { operationId: string }): Promise<SpaceFileOperation> {
    const root = await this.root(input)
    const record = await (await this.engine(input)).acknowledge(root, input.operationId)
    await this.root(input)
    this.publish(input, input.operationId, 'changed')
    return this.present(input, record)
  }

  async cancel(input: SpaceFileTarget & { operationId: string }): Promise<null> {
    this.requireDirectory(input)
    const active = this.#operations.get(input.operationId)
    if (active && active.spaceId === input.spaceId && active.directoryId === input.directoryId && active.revision === input.revision)
      return (await this.engine(input)).cancel(input.operationId)
    await this.query(input)
    return null
  }

  revoke(directoryIds: readonly string[]): void {
    for (const [key, input] of this.#roots) {
      if (directoryIds.includes(input.directoryId)) {
        void this.#rootEngines.get(key)?.revoke(key).catch(() => {})
        this.#rootEngines.delete(key)
        this.#roots.delete(key)
      }
    }
  }

  async dispose(): Promise<void> {
    this.#disposed = true
    await Promise.allSettled(this.#pending)
    for (const subscription of this.#subscriptions.values())
      subscription.dispose()
    await this.#wslRuntime?.dispose()
    this.#changes.dispose()
  }

  private track<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#disposed)
      return Promise.reject(new Error('SPACE_FILES_STOPPED'))
    const pending = operation().finally(() => this.#pending.delete(pending))
    this.#pending.add(pending)
    return pending
  }

  private async root(input: SpaceFileTarget, mode: 'existing' | 'create' = 'create'): Promise<string> {
    const directory = this.requireDirectory(input)
    await this.resolve(input, mode)
    const key = JSON.stringify([directory.id, directory.revision])
    const engine = await this.engine(input)
    await engine.register(key, directory.canonicalRoot, true)
    this.#rootEngines.set(key, engine)
    this.requireDirectory(input)
    this.#roots.set(key, { ...input })
    return key
  }

  private present(input: SpaceFileTarget, record: NativeFileOperation): SpaceFileOperation {
    const directory = this.requireDirectory(input)
    const wsl = this.#spaces.findById(input.spaceId)?.wsl
    const within = (path: string | null) => {
      if (path === null)
        return null
      if (wsl) {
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

  private requireDirectory(input: SpaceFileTarget) {
    const space = requireActiveSpace(this.#spaces.findById(input.spaceId))
    const directory = [space.primaryDirectory, ...space.additionalDirectories].find(directory => directory?.id === input.directoryId)
    if (!directory || directory.revision !== input.revision || directory.revokedAt)
      throw new BuddyServiceError('VALIDATION_FAILED')
    return directory
  }

  private async resolve(input: SpaceFileTarget, mode: 'existing' | 'create' = 'existing'): Promise<{ path: string, root: string }> {
    const directory = this.requireDirectory(input)
    if (isAbsolute(input.path) || input.path.includes('\\') || input.path.split('/').includes('..'))
      throw new BuddyServiceError('VALIDATION_FAILED')
    const wsl = this.#spaces.findById(input.spaceId)?.wsl
    if (wsl) {
      const { canonicalRoot } = await resolveWslDirectory(wsl, directory.root)
      const path = posix.join(canonicalRoot, input.path)
      if (canonicalRoot !== directory.canonicalRoot || isPrivateWslPath(wsl, path))
        throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
      this.requireDirectory(input)
      return { path, root: canonicalRoot }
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
    this.requireDirectory(input)
    return { path: target.canonicalPath, root: directory.canonicalRoot }
  }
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
