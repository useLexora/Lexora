import type { Buffer } from 'node:buffer'
import type { ImageContent } from '../agent/contracts/ai'
import type { CapturedFileWriter } from '../changes/CapturedFileWriter'
import type { DirectoryGrant } from '../directories/resolveGrantedPath'
import type { LinuxSessionWorkspace } from '../spaces/LinuxSessionWorkspace'
import type {
  ArtifactRecord,
  ArtifactRepository,
} from '../storage/artifactRepository'
import type { BuddyDataPaths } from '../storage/BuddyDataPaths'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, mkdir, open, realpath, rmdir, stat, unlink } from 'node:fs/promises'
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  posix,
  resolve,
  sep,
} from 'node:path'
import { readBoundedFile } from '../../../platform/filesystem/boundedFile'
import { relativeCanonicalPath } from '../../../platform/filesystem/filePaths'
import { fileStorage } from '../../../platform/filesystem/fileStorage'
import { Emitter } from '../../../shared/events/Emitter'
import { copyEventSnapshot } from '../../../shared/events/eventSnapshot'
import { inferFileMimeType, isImageMimeType } from '../../../shared/files/fileMimeTypes'
import { validFileName } from '../../../shared/files/fileName'
import { FileReadError } from '../../../shared/files/fileReadError'
import { resolveGrantedPath } from '../directories/resolveGrantedPath'
import { resolveMediaFile } from '../files/resolveMediaPreview'
import { runNativeImage } from '../images/runNativeImage'
import { readArtifactFile, resolveArtifactFile } from './ArtifactFileAccess'

export const BUDDY_ARTIFACT_COUNT_LIMIT = 512
export const BUDDY_ARTIFACT_TOTAL_BYTES_LIMIT = 32 * 1024 * 1024
export const BUDDY_ARTIFACT_TEXT_BYTES_LIMIT = 2 * 1024 * 1024
const GENERATED_FILE_BYTES_LIMIT = 64 * 1024 * 1024

export interface GeneratedArtifactImage {
  bytes: Uint8Array
  mimeType: string
}

export type ArtifactResource = Omit<ArtifactRecord, 'currentPath' | 'directoryRoot'>

export interface ConversationArtifactLocation {
  linuxSnapshot?: true
  canonicalPath: string
  canonicalRoot: string
  resource: ArtifactResource
}

export interface ArtifactBatchReceipt {
  readonly operationId: string
  readonly conversationId: string
  readonly cause: 'presentation' | 'generated' | 'recovery'
  readonly requested: number
  readonly written: number
  readonly unconfirmedWrites: number
  readonly artifactIds: readonly string[]
  readonly stage: 'validation' | 'file' | 'catalogue'
  readonly outcome: 'pending' | 'completed' | 'partial' | 'failed'
}

export interface ArtifactEvent {
  readonly sourceId: string
  readonly revision: number
  readonly kind: 'file-written' | 'catalogue-committed' | 'batch-settled'
  readonly receipt: ArtifactBatchReceipt
  readonly artifactId?: string
  readonly created?: boolean
  readonly errorCode?: 'ARTIFACT_PUBLICATION_FAILED'
}

interface ArtifactBatch {
  operationId: string
  conversationId: string
  cause: ArtifactBatchReceipt['cause']
  requested: number
  written: number
  unconfirmedWrites: number
  artifactIds: string[]
  stage: ArtifactBatchReceipt['stage']
}

interface PresentOutputsInput {
  conversationId: string
  cwd: string
  grants: readonly DirectoryGrant[]
  paths: readonly string[]
  sourceArtifactId?: string | null
}

export interface PresentLinuxOutputsInput {
  conversationId: string
  paths: readonly string[]
  workspace: Pick<LinuxSessionWorkspace, 'bytes'>
  signal?: AbortSignal
}

interface ManagedSnapshot {
  name: string
  bytes: Uint8Array | AsyncIterable<Uint8Array>
  size: number
}

interface SnapshotFile {
  path: string
  size: number
  dev: bigint
  ino: bigint
}

interface GeneratedImagesInput {
  conversationId: string
  cwd: string
  grants: readonly DirectoryGrant[]
  images: readonly GeneratedArtifactImage[]
  outputPath: string
  sourceArtifactId: string | null
}

export class ArtifactService {
  readonly #repository: ArtifactRepository
  readonly #paths?: BuddyDataPaths
  readonly #sourceId = randomUUID()
  readonly #changes: Emitter<ArtifactEvent>
  readonly onDidChange
  readonly #pending = new Set<Promise<unknown>>()
  #revision = 0
  #disposed = false

  constructor(options: { repository: ArtifactRepository, paths?: BuddyDataPaths, onListenerError?: (error: unknown) => void }) {
    this.#repository = options.repository
    this.#paths = options.paths
    this.#changes = new Emitter(options.onListenerError ?? (() => console.error('ARTIFACT_OBSERVER_FAILED')))
    this.onDidChange = this.#changes.event
  }

  presentOutputs(input: PresentOutputsInput): Promise<ArtifactRecord[]> {
    const request = copyEventSnapshot({ conversationId: input.conversationId, cwd: input.cwd, grants: input.grants, paths: input.paths, sourceArtifactId: input.sourceArtifactId })
    return this.#batch(request.conversationId, 'presentation', request.paths.length, batch => this.#presentOutputs(request, batch))
  }

  presentLinuxOutputs({ conversationId, paths, workspace, signal }: PresentLinuxOutputsInput): Promise<ArtifactRecord[]> {
    const requested = [...paths]
    return this.#batch(conversationId, 'presentation', requested.length, async (batch) => {
      if (!this.#paths || !requested.length || requested.length > BUDDY_ARTIFACT_COUNT_LIMIT)
        throw new ArtifactError('VALIDATION_FAILED')
      const snapshots = []
      let remaining = BUDDY_ARTIFACT_TOTAL_BYTES_LIMIT
      for (const path of requested) {
        signal?.throwIfAborted()
        const name = posix.basename(path)
        if (!validFileName(name, 'win32') || path.endsWith('/'))
          throw new ArtifactError('VALIDATION_FAILED')
        const bytes = await workspace.bytes(path, Math.max(1, remaining), signal)
        if (bytes.byteLength > remaining)
          throw new ArtifactError('FILE_TOO_LARGE')
        remaining -= bytes.byteLength
        snapshots.push({ name, bytes, size: bytes.byteLength })
      }
      return this.#presentSnapshots(batch, snapshots, signal)
    })
  }

  registerGeneratedSnapshot({ conversationId, name, size, bytes, assertCurrent, signal }: {
    conversationId: string
    name: string
    size: number
    bytes: AsyncIterable<Uint8Array>
    assertCurrent: () => Promise<void>
    signal: AbortSignal
  }): Promise<ArtifactRecord> {
    return this.#batch(conversationId, 'generated', 1, async (batch) => {
      if (!validFileName(name, 'win32'))
        throw new ArtifactError('VALIDATION_FAILED')
      if (!Number.isSafeInteger(size) || size < 0 || size > GENERATED_FILE_BYTES_LIMIT)
        throw new ArtifactError('ARTIFACT_SIZE_LIMIT')
      signal.throwIfAborted()
      await assertCurrent()
      const [record] = await this.#presentSnapshots(batch, [{ name, size, bytes: checkedSnapshotBytes(bytes, size) }], signal, assertCurrent)
      return record!
    })
  }

  async #presentSnapshots(batch: ArtifactBatch, snapshots: readonly ManagedSnapshot[], signal?: AbortSignal, assertCurrent?: () => Promise<void>): Promise<ArtifactRecord[]> {
    if (!this.#paths)
      throw new ArtifactError('VALIDATION_FAILED')
    signal?.throwIfAborted()
    const { conversationId } = batch
    const cwd = await prepareArtifactDirectory(this.#paths, conversationId)
    const grants: DirectoryGrant[] = []
    const files: SnapshotFile[] = []
    try {
      for (const { name, bytes, size } of snapshots) {
        signal?.throwIfAborted()
        const grantId = randomUUID()
        const root = join(cwd, `linux-${grantId}`)
        await mkdir(root, { mode: 0o700 })
        grants.push({ root, canonicalRoot: root, grantId, kind: 'workspace' })
        const path = join(root, name)
        if (await realpath(root) !== root)
          throw new ArtifactError('FILE_CHANGED')
        batch.stage = 'file'
        batch.unconfirmedWrites++
        const handle = await open(path, 'wx', 0o600)
        try {
          const { dev, ino } = await handle.stat({ bigint: true })
          files.push({ path, size, dev, ino })
          await handle.writeFile(bytes, { signal })
          await handle.sync()
        }
        finally {
          await handle.close()
        }
        await fileStorage.syncDirectory(root)
        batch.unconfirmedWrites--
        batch.written++
        this.#publish(batch, 'file-written')
      }
      await fileStorage.syncDirectory(cwd)
      return await this.#presentOutputs({ conversationId, cwd, grants, paths: files.map(file => file.path) }, batch, { files, assertCurrent, signal })
    }
    catch (error) {
      await Promise.allSettled(grants.map(async ({ root }, index) => {
        if (await realpath(root) !== root)
          return
        const file = files[index]
        if (file) {
          if (batch.stage === 'catalogue' && this.#repository.findByCurrentPath(conversationId, file.path))
            return
          const actual = await lstat(file.path, { bigint: true }).catch((failure: NodeJS.ErrnoException) => {
            if (failure.code !== 'ENOENT')
              throw failure
          })
          if (actual?.dev === file.dev && actual.ino === file.ino)
            await unlink(file.path)
        }
        await rmdir(root)
      }))
      throw error
    }
  }

  registerGeneratedImages(input: GeneratedImagesInput, writeFiles?: CapturedFileWriter): Promise<ArtifactRecord[]> {
    const request = { ...copyEventSnapshot({ conversationId: input.conversationId, cwd: input.cwd, grants: input.grants, outputPath: input.outputPath, sourceArtifactId: input.sourceArtifactId }), images: input.images.map(image => ({ bytes: Uint8Array.from(image.bytes), mimeType: image.mimeType })) }
    return this.#batch(request.conversationId, 'generated', request.images.length, batch => this.#registerGeneratedImages(request, batch, writeFiles))
  }

  registerGeneratedFile(input: { conversationId: string, cwd: string, grants: readonly DirectoryGrant[], outputPath: string, bytes: Uint8Array | AsyncIterable<Uint8Array>, size?: number, assertCurrent: () => void | Promise<void> }, writeFiles?: CapturedFileWriter): Promise<ArtifactRecord> {
    const bytes = input.bytes instanceof Uint8Array ? Uint8Array.from(input.bytes) : input.bytes
    const size = bytes instanceof Uint8Array ? bytes.byteLength : input.size
    if (!Number.isSafeInteger(size) || size! < 0 || size! > GENERATED_FILE_BYTES_LIMIT)
      return Promise.reject(new ArtifactError('ARTIFACT_SIZE_LIMIT'))
    const request = copyEventSnapshot({ conversationId: input.conversationId, cwd: input.cwd, grants: input.grants, outputPath: input.outputPath })
    return this.#batch(request.conversationId, 'generated', 1, async (batch) => {
      await input.assertCurrent()
      const location = await resolveArtifactLocation(request.grants, request.outputPath, 'create')
      if (!writeFiles)
        throw new ArtifactError('ARTIFACT_PUBLICATION_FAILED')
      await writeFiles([location.canonicalPath], async (publish) => {
        batch.stage = 'file'
        batch.unconfirmedWrites++
        await publish({ path: location.canonicalPath, bytes, size: size!, assertCurrent: input.assertCurrent })
        batch.unconfirmedWrites--
        batch.written++
        this.#publish(batch, 'file-written')
      })
      await input.assertCurrent()
      batch.stage = 'catalogue'
      const [record] = await this.#presentOutputs({ ...request, paths: [location.canonicalPath] }, batch)
      return record!
    })
  }

  recoverLegacyRecords(records: readonly ArtifactRecord[]): Promise<number> {
    const request = copyEventSnapshot(records)
    if (!request.length)
      return Promise.resolve(0)
    return this.#batch(request[0]!.conversationId, 'recovery', request.length, async (batch) => {
      for (const record of request) {
        if (record.conversationId !== batch.conversationId)
          throw new ArtifactError('VALIDATION_FAILED')
        const existing = this.#repository.findById(record.id)
        const path = this.#repository.findByCurrentPath(record.conversationId, record.currentPath)
        if (existing || path) {
          if (existing?.conversationId !== record.conversationId || existing.currentPath !== record.currentPath || path?.id !== record.id)
            throw new ArtifactError('VALIDATION_FAILED')
          continue
        }
        batch.stage = 'catalogue'
        this.#repository.save(record)
        batch.artifactIds.push(record.id)
        this.#publish(batch, 'catalogue-committed', { artifactId: record.id, created: true })
      }
      return batch.artifactIds.length
    })
  }

  async whenIdle(): Promise<void> {
    while (this.#pending.size)
      await Promise.allSettled([...this.#pending])
  }

  async dispose(): Promise<void> {
    this.#disposed = true
    await this.whenIdle()
    this.#changes.dispose()
  }

  #batch<T>(conversationId: string, cause: ArtifactBatchReceipt['cause'], requested: number, operation: (batch: ArtifactBatch) => Promise<T>): Promise<T> {
    if (this.#disposed)
      return Promise.reject(new ArtifactError('ARTIFACT_SERVICE_STOPPED'))
    const batch: ArtifactBatch = { conversationId, cause, requested, operationId: randomUUID(), written: 0, unconfirmedWrites: 0, artifactIds: [], stage: 'validation' }
    const pending = Promise.resolve().then(() => operation(batch)).then((result) => {
      this.#publish(batch, 'batch-settled', {}, 'completed')
      return result
    }, (error: unknown) => {
      const outcome = batch.written || batch.unconfirmedWrites || batch.artifactIds.length ? 'partial' : 'failed'
      const receipt = this.#publish(batch, 'batch-settled', { errorCode: 'ARTIFACT_PUBLICATION_FAILED' }, outcome)
      throw new ArtifactPublicationError(error, receipt)
    }).finally(() => this.#pending.delete(pending))
    this.#pending.add(pending)
    return pending
  }

  #publish(batch: ArtifactBatch, kind: ArtifactEvent['kind'], details: Pick<ArtifactEvent, 'artifactId' | 'created' | 'errorCode'> = {}, outcome: ArtifactBatchReceipt['outcome'] = 'pending'): ArtifactBatchReceipt {
    const receipt = copyEventSnapshot({ ...batch, outcome })
    this.#changes.fire(copyEventSnapshot({ sourceId: this.#sourceId, revision: ++this.#revision, kind, receipt, ...details }))
    return receipt
  }

  async #presentOutputs(input: PresentOutputsInput, batch: ArtifactBatch, managed?: { files: readonly SnapshotFile[], assertCurrent?: () => Promise<void>, signal?: AbortSignal }): Promise<ArtifactRecord[]> {
    if (
      input.paths.length === 0
      || input.paths.length > BUDDY_ARTIFACT_COUNT_LIMIT
      || input.paths.some(path => !path.trim())
    ) {
      throw new ArtifactError('VALIDATION_FAILED')
    }
    const sourceArtifactId = input.sourceArtifactId ?? null
    if (sourceArtifactId)
      this.#requireConversationArtifact(input.conversationId, sourceArtifactId)

    const candidates = await Promise.all(input.paths.map(async (requestedPath, index) => {
      const absolutePath = isAbsolute(requestedPath)
        ? requestedPath
        : resolve(input.cwd, requestedPath)
      const location = await resolveArtifactLocation(input.grants, absolutePath)
      const metadata = await stat(location.canonicalPath, { bigint: true })
      const file = managed?.files[index]
      if (file && (location.canonicalPath !== file.path || !metadata.isFile() || metadata.nlink !== 1n || metadata.size !== BigInt(file.size) || metadata.dev !== file.dev || metadata.ino !== file.ino))
        throw new ArtifactError('FILE_CHANGED')
      if (!metadata.isFile() && !metadata.isDirectory())
        throw new ArtifactError('VALIDATION_FAILED')
      return {
        kind: metadata.isDirectory() ? 'directory' as const : 'file' as const,
        location,
        mimeType: metadata.isDirectory()
          ? 'inode/directory'
          : inferArtifactMimeType(location.canonicalPath),
        sizeBytes: metadata.isFile() ? Number(metadata.size) : 0,
      }
    }))
    if (managed?.assertCurrent)
      await managed.assertCurrent()
    managed?.signal?.throwIfAborted()
    const uniqueCandidates = [...new Map(
      candidates.map(candidate => [candidate.location.canonicalPath, candidate]),
    ).values()]

    return uniqueCandidates.map((candidate) => {
      const existing = this.#repository.findByCurrentPath(
        input.conversationId,
        candidate.location.canonicalPath,
      )
      const normalizedSourceArtifactId = sourceArtifactId === existing?.id
        ? existing.sourceArtifactId
        : sourceArtifactId || existing?.sourceArtifactId || null
      const now = new Date().toISOString()
      batch.stage = 'catalogue'
      const record = this.#repository.save({
        conversationId: input.conversationId,
        createdAt: existing?.createdAt ?? now,
        currentPath: candidate.location.canonicalPath,
        directoryGrantId: candidate.location.grant.grantId,
        directoryRoot: candidate.location.grant.canonicalRoot,
        id: existing?.id ?? randomUUID(),
        kind: candidate.kind,
        mimeType: candidate.mimeType,
        name: basename(candidate.location.canonicalPath),
        relativePath: candidate.location.relativePath,
        sizeBytes: candidate.sizeBytes,
        sourceArtifactId: normalizedSourceArtifactId,
        updatedAt: now,
      })
      batch.artifactIds.push(record.id)
      this.#publish(batch, 'catalogue-committed', { artifactId: record.id, created: !existing })
      return record
    })
  }

  async #registerGeneratedImages(input: GeneratedImagesInput, batch: ArtifactBatch, writeFiles?: CapturedFileWriter): Promise<ArtifactRecord[]> {
    if (
      input.images.length === 0
      || input.images.length > BUDDY_ARTIFACT_COUNT_LIMIT
      || !input.outputPath.trim()
    ) {
      throw new ArtifactError('VALIDATION_FAILED')
    }
    const totalBytes = input.images.reduce(
      (total, image) => total + image.bytes.byteLength,
      0,
    )
    if (totalBytes > BUDDY_ARTIFACT_TOTAL_BYTES_LIMIT)
      throw new ArtifactError('ARTIFACT_SIZE_LIMIT')
    if (input.images.some(image => (
      image.bytes.byteLength === 0 || !image.mimeType.startsWith('image/')
    ))) {
      throw new ArtifactError('VALIDATION_FAILED')
    }
    if (input.sourceArtifactId)
      this.#requireConversationArtifact(input.conversationId, input.sourceArtifactId)

    const basePath = isAbsolute(input.outputPath)
      ? input.outputPath
      : resolve(input.cwd, input.outputPath)
    const outputPaths = input.images.map((image, index) => (
      generatedImagePath(basePath, index, image.mimeType)
    ))
    if (new Set(outputPaths).size !== outputPaths.length)
      throw new ArtifactError('VALIDATION_FAILED')

    if (!writeFiles)
      throw new ArtifactError('ARTIFACT_PUBLICATION_FAILED')
    await writeFiles(outputPaths, async (publish) => {
      for (const [index, image] of input.images.entries()) {
        const location = await resolveArtifactLocation(input.grants, outputPaths[index]!, 'create')
        batch.stage = 'file'
        batch.unconfirmedWrites += 1
        await publish({ path: location.canonicalPath, bytes: image.bytes, size: image.bytes.byteLength, overwrite: true })
        batch.unconfirmedWrites -= 1
        batch.written += 1
        this.#publish(batch, 'file-written')
      }
    })
    batch.stage = 'catalogue'
    return this.#presentOutputs({
      conversationId: input.conversationId,
      cwd: input.cwd,
      grants: input.grants,
      paths: outputPaths,
      sourceArtifactId: input.sourceArtifactId,
    }, batch)
  }

  listRecentArtifactLocations(conversationId: string): ConversationArtifactLocation[] {
    return this.#repository.listRecentForConversation(conversationId, BUDDY_ARTIFACT_COUNT_LIMIT)
      .map(artifact => this.#artifactLocation(artifact))
  }

  resolveConversationArtifactLocations(conversationId: string, ids: readonly string[]): ConversationArtifactLocation[] {
    const records = new Map(this.#repository.listForConversation(conversationId, ids).map(record => [record.id, record]))
    return ids.map((id) => {
      const artifact = records.get(id)
      if (!artifact || artifact.conversationId !== conversationId)
        throw new ArtifactError('ARTIFACT_NOT_FOUND')
      return this.#artifactLocation(artifact)
    })
  }

  resolveConversationArtifactLocation(
    conversationId: string,
    artifactId: string,
  ): ConversationArtifactLocation {
    return this.#artifactLocation(this.#requireConversationArtifact(conversationId, artifactId))
  }

  #artifactLocation(artifact: ArtifactRecord): ConversationArtifactLocation {
    const linuxSnapshot = artifact.kind === 'file'
      && dirname(artifact.directoryRoot) === this.#paths?.conversationArtifactsDirectory(artifact.conversationId)
      && basename(artifact.directoryRoot) === `linux-${artifact.directoryGrantId}`
      && dirname(artifact.currentPath) === artifact.directoryRoot
    return {
      ...(linuxSnapshot ? { linuxSnapshot: true } : {}),
      canonicalPath: artifact.currentPath,
      canonicalRoot: artifact.directoryRoot,
      resource: toArtifactResource(artifact),
    }
  }

  async materializeConversationArtifact(
    conversationId: string,
    artifactId: string,
  ): Promise<{ bytes: Buffer, resource: ArtifactResource }> {
    const artifact = this.#requireConversationArtifact(conversationId, artifactId)
    if (artifact.kind !== 'file')
      throw new ArtifactError('VALIDATION_FAILED')
    const bytes = await readArtifactFile(artifact, BUDDY_ARTIFACT_TOTAL_BYTES_LIMIT)
    return {
      bytes,
      resource: toArtifactResource(artifact),
    }
  }

  async resolveBrowserEntry(
    conversationId: string,
    artifactId: string,
  ): Promise<{ entryPath: string, rootPath: string }> {
    const artifact = this.#requireConversationArtifact(conversationId, artifactId)
    const extension = extname(artifact.name).toLowerCase()
    if (
      artifact.kind !== 'file'
      || artifact.mimeType !== 'text/html'
      || (extension !== '.htm' && extension !== '.html')
    ) {
      throw new ArtifactError('VALIDATION_FAILED')
    }
    const target = await resolveArtifactFile(artifact)
    if (target.kind !== 'file')
      throw new FileReadError('FILE_UNSUPPORTED')
    return { entryPath: target.path, rootPath: artifact.directoryRoot === target.path ? dirname(target.path) : artifact.directoryRoot }
  }

  async resolvePreview(id: string): Promise<{ mimeType: string, path: string }> {
    const preview = await this.resolveMedia(id)
    if (!isImageMimeType(preview.mimeType))
      throw new FileReadError('FILE_UNSUPPORTED')
    return { mimeType: preview.mimeType, path: preview.path }
  }

  async locate(id: string): Promise<{ path: string, kind: 'file' | 'directory' }> {
    const artifact = this.#requireVisibleArtifact(id)
    const target = await resolveArtifactFile(artifact)
    return { path: target.path, kind: target.kind }
  }

  async resolveInlineImage(conversationId: string, branchId: string, id: string) {
    const artifact = this.#requireConversationArtifact(conversationId, id)
    if (!this.#repository.isPublishedOnBranch(conversationId, branchId, id))
      throw new ArtifactError('ARTIFACT_NOT_FOUND')
    if (artifact.kind !== 'file' || !isImageMimeType(artifact.mimeType))
      throw new FileReadError('FILE_UNSUPPORTED')
    const target = await resolveArtifactFile(artifact)
    if (target.kind !== 'file')
      throw new FileReadError('FILE_UNSUPPORTED')
    return resolveMediaFile(target.root, target.path, { mimeType: artifact.mimeType })
  }

  async resolveMedia(id: string) {
    const artifact = this.#requireVisibleArtifact(id)
    const target = await resolveArtifactFile(artifact)
    if (target.kind !== 'file')
      throw new FileReadError('FILE_UNSUPPORTED')
    return resolveMediaFile(target.root, target.path, isImageMimeType(artifact.mimeType) ? { mimeType: artifact.mimeType } : {})
  }

  async readText(id: string): Promise<{
    artifactId: string
    language: string | null
    text: string
  }> {
    const artifact = this.#requireVisibleArtifact(id)
    if (
      artifact.kind !== 'file'
      || (!isTextArtifact(artifact.mimeType) && !['text/markdown', 'image/svg+xml'].includes(inferArtifactMimeType(artifact.name)))
    ) {
      throw new FileReadError('FILE_UNSUPPORTED')
    }
    const bytes = await readArtifactFile(artifact, BUDDY_ARTIFACT_TEXT_BYTES_LIMIT)
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    }
    catch {
      throw new FileReadError('FILE_UNSUPPORTED')
    }
    return {
      artifactId: artifact.id,
      language: languageFromArtifactName(artifact.name),
      text,
    }
  }

  async materializeConversationImages(
    conversationId: string,
    ids?: readonly string[],
    access?: { cwd: string, grants: readonly DirectoryGrant[], signal?: AbortSignal },
  ): Promise<{ images: ImageContent[], records: ArtifactRecord[] }> {
    if (!access)
      throw new ArtifactError('DIRECTORY_NOT_AUTHORIZED')
    const available = this.#repository.listForConversation(conversationId, ids)
      .filter(record => record.conversationId === conversationId && record.kind === 'file' && record.mimeType.startsWith('image/'))
    let selected: ArtifactRecord[]
    if (ids === undefined) {
      selected = available.slice(-1)
    }
    else {
      const byId = new Map(available.map(record => [record.id, record]))
      selected = ids.map((id) => {
        const artifact = byId.get(id)
        if (!artifact)
          throw new ArtifactError('ARTIFACT_NOT_FOUND')
        return artifact
      })
    }
    const images = await Promise.all(selected.map(async (artifact): Promise<ImageContent> => {
      access.signal?.throwIfAborted()
      const location = await resolveGrantedPath(access.grants, resolve(access.cwd, artifact.currentPath), 'existing')
      if (location.canonicalPath !== artifact.currentPath)
        throw new ArtifactError('DIRECTORY_NOT_AUTHORIZED')
      const bytes = await readBoundedFile(location.root, location.canonicalPath, BUDDY_ARTIFACT_TOTAL_BYTES_LIMIT, access.signal)
      await runNativeImage(bytes, { operation: 'validate', options: { mimeType: artifact.mimeType } }, access.signal)
      return { data: bytes.toString('base64'), mimeType: artifact.mimeType, type: 'image' }
    }))
    return { images, records: selected }
  }

  #requireVisibleArtifact(id: string): ArtifactRecord {
    const artifact = this.#repository.findVisibleById(id)
    if (!artifact)
      throw new ArtifactError('ARTIFACT_NOT_FOUND')
    return artifact
  }

  #requireConversationArtifact(conversationId: string, artifactId: string): ArtifactRecord {
    const artifact = this.#requireVisibleArtifact(artifactId)
    if (artifact.conversationId !== conversationId)
      throw new ArtifactError('ARTIFACT_NOT_FOUND')
    return artifact
  }
}

export class ArtifactError extends Error {
  readonly code: string

  constructor(code: string, options?: ErrorOptions) {
    super('Lexora Buddy artifact operation failed', options)
    this.name = 'ArtifactError'
    this.code = code
  }
}

export class ArtifactPublicationError extends ArtifactError {
  readonly receipt: ArtifactBatchReceipt

  constructor(error: unknown, receipt: ArtifactBatchReceipt) {
    const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code)
      ? error.code
      : 'ARTIFACT_PUBLICATION_FAILED'
    super(code, { cause: error })
    this.name = 'ArtifactPublicationError'
    this.receipt = copyEventSnapshot(receipt)
  }
}

async function* checkedSnapshotBytes(bytes: AsyncIterable<Uint8Array>, size: number) {
  let remaining = size
  for await (const chunk of bytes) {
    remaining -= chunk.byteLength
    if (remaining < 0)
      throw new ArtifactError('ARTIFACT_SIZE_LIMIT')
    yield chunk
  }
  if (remaining !== 0)
    throw new ArtifactError('FILE_CHANGED')
}

async function prepareArtifactDirectory(paths: BuddyDataPaths, conversationId: string) {
  const root = paths.conversationArtifactsDirectory(conversationId)
  for (const directory of [paths.conversationsDirectory, paths.conversationDirectory(conversationId), root]) {
    await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST')
        throw error
    })
    if (!(await lstat(directory)).isDirectory() || await realpath(directory) !== directory)
      throw new ArtifactError('FILE_CHANGED')
  }
  return root
}

interface ArtifactLocation {
  canonicalPath: string
  grant: DirectoryGrant
  relativePath: string
}

async function resolveArtifactLocation(
  grants: readonly DirectoryGrant[],
  path: string,
  mode: 'create' | 'existing' = 'existing',
): Promise<ArtifactLocation> {
  if (!isAbsolute(path))
    throw new ArtifactError('VALIDATION_FAILED')
  const resolution = await resolveGrantedPath(grants, path, mode)
  const grant = grants.find(candidate => candidate.grantId === resolution.grantId)
  if (!grant)
    throw new ArtifactError('PATH_OUTSIDE_GRANTED_DIRECTORY')
  const child = relativeCanonicalPath(grant.canonicalRoot, resolution.canonicalPath)
  if (child === null)
    throw new ArtifactError('PATH_OUTSIDE_GRANTED_DIRECTORY')
  return {
    canonicalPath: resolution.canonicalPath,
    grant,
    relativePath: child ? child.split(sep).join('/') : '.',
  }
}

export async function preflightGeneratedImageOutput(input: Pick<GeneratedImagesInput, 'cwd' | 'grants' | 'outputPath'>, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  if (!input.outputPath.trim())
    throw new ArtifactError('VALIDATION_FAILED')
  const basePath = isAbsolute(input.outputPath) ? input.outputPath : resolve(input.cwd, input.outputPath)
  const location = await resolveArtifactLocation(input.grants, generatedImagePath(basePath, 0, 'image/png'), 'create')
  signal?.throwIfAborted()
  const target = await stat(location.canonicalPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT')
      throw error
    return null
  })
  if (target) {
    if (!target.isFile())
      throw new ArtifactError('VALIDATION_FAILED')
    await access(location.canonicalPath, constants.R_OK | constants.W_OK)
  }
  let parent = dirname(location.canonicalPath)
  while (true) {
    signal?.throwIfAborted()
    const metadata = await stat(parent).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' || dirname(parent) === parent)
        throw error
      return null
    })
    if (metadata) {
      if (!metadata.isDirectory())
        throw new ArtifactError('VALIDATION_FAILED')
      await access(parent, constants.W_OK | constants.X_OK)
      signal?.throwIfAborted()
      return
    }
    parent = dirname(parent)
  }
}

function generatedImagePath(basePath: string, index: number, mimeType: string): string {
  const expectedExtension = extensionForImageMimeType(mimeType)
  const extension = extname(basePath).toLowerCase()
  if (extension && !matchingImageExtension(extension, expectedExtension))
    throw new ArtifactError('VALIDATION_FAILED')
  const pathWithoutExtension = extension ? basePath.slice(0, -extension.length) : basePath
  const suffix = index === 0 ? '' : `-${index + 1}`
  return `${pathWithoutExtension}${suffix}${extension || expectedExtension}`
}

function matchingImageExtension(actual: string, expected: string): boolean {
  return actual === expected
    || (expected === '.jpg' && actual === '.jpeg')
}

function extensionForImageMimeType(mimeType: string): string {
  const extension = new Map([
    ['image/gif', '.gif'],
    ['image/jpeg', '.jpg'],
    ['image/png', '.png'],
    ['image/webp', '.webp'],
  ]).get(mimeType)
  if (!extension)
    throw new ArtifactError('VALIDATION_FAILED')
  return extension
}

export function inferArtifactMimeType(path: string): string {
  return inferFileMimeType(path)
}

function isTextArtifact(mimeType: string): boolean {
  return mimeType.startsWith('text/') || [
    'application/json',
    'application/toml',
    'application/xml',
    'application/yaml',
  ].includes(mimeType)
}

function languageFromArtifactName(name: string): string | null {
  return new Map([
    ['css', 'css'],
    ['html', 'html'],
    ['js', 'javascript'],
    ['json', 'javascript'],
    ['md', 'markdown'],
    ['markdown', 'markdown'],
    ['py', 'python'],
    ['rs', 'rust'],
    ['scss', 'scss'],
    ['ts', 'typescript'],
    ['tsx', 'typescript'],
    ['vue', 'html'],
    ['xml', 'xml'],
    ['yaml', 'yaml'],
    ['yml', 'yaml'],
  ]).get(name.split('.').at(-1)?.toLowerCase() ?? '') ?? null
}

function toArtifactResource(record: ArtifactRecord): ArtifactResource {
  const { currentPath: _, directoryRoot: __, ...resource } = record
  return resource
}
