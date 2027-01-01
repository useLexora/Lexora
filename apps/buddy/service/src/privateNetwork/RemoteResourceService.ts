import type { Buffer } from 'node:buffer'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import type { z } from 'zod'
import type { resourcePrepareImageSchema, resourcePrepareSchema } from '../../../shared/privateNetwork/resources'
import type { ArtifactService } from '../artifacts/ArtifactService'
import type { TrustedCommandPrincipal } from '../commands/CommandAdmissionService'
import type { ProductReadViews } from '../productProtocol/ProductReadViews'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, stat, statfs, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileStorage } from '../../../platform/filesystem/fileStorage'
import { fileReadErrorCode } from '../../../shared/files/fileReadError'
import { PRIVATE_NETWORK_LIMITS as limits } from '../../../shared/privateNetwork/limits'
import { PrivateNetworkError } from '../../../shared/privateNetwork/pairing'
import { resourceDownloadSchema, resourceImageDownloadSchema } from '../../../shared/privateNetwork/resources'
import { ProductProtocolError } from '../../../shared/productProtocol/errors'
import { createAttachmentPersistenceRepository } from '../storage/attachmentPersistenceRepository'
import { createAttachmentRepository } from '../storage/attachmentRepository'
import { withTransaction } from '../storage/transaction'
import { ResourceConcurrency } from './ResourceConcurrency'
import { prepareResourceImage } from './resourceImage'
import { indexSnapshot, snapshotFile, snapshotIdentity, verifiedRange } from './resourceSnapshot'

type PrepareRequest = z.infer<typeof resourcePrepareSchema>
type PrepareImageRequest = z.infer<typeof resourcePrepareImageSchema>

interface ExportRow {
  id: string
  actor_id: string
  source_id: string
  source_version: string
  file_id: string
  path: string
  temporary_path: string | null
  size_bytes: number
  sha256: string | null
  name: string
  mime_type: string
  file_state: string
  state: 'preparing' | 'ready' | 'expired' | 'failed'
  expires_ms: number
}
interface Options {
  database: DatabaseSync
  root: string
  instanceId: string
  views: (actorId: string) => ProductReadViews
  artifacts: Pick<ArtifactService, 'locate'>
}
// 图片按需读取，保留短时重试窗口与一组显式下载名额。
const imageLifetimeMs = 60_000
const imageExportLimit = limits.resourceExportsPerDevice - limits.resourceStreamsPerDevice
const invalidExportGrant = `e.data_generation <> (SELECT data_generation FROM storage_profile WHERE id = 1)
  OR NOT EXISTS (SELECT 1 FROM storage_actors a WHERE a.id = e.actor_id AND a.state = 'active')
  OR EXISTS (SELECT 1 FROM remote_devices d WHERE d.id = e.actor_id AND (d.state <> 'active' OR d.grant_generation <> e.grant_generation))`

export class RemoteResourceService {
  readonly #options: Options
  readonly #files: ReturnType<typeof createAttachmentPersistenceRepository>
  readonly #active = new Map<string, number>()
  readonly #operations = new Set<Promise<unknown>>()
  readonly #proofs = new Map<string, { identity: string, blocks: string[] }>()
  readonly #reviews = new Map<string, number>()
  readonly #controllers = new Set<AbortController>()
  readonly #timer: ReturnType<typeof setInterval>
  readonly #concurrency = new ResourceConcurrency()

  constructor(options: Options) {
    this.#options = options
    this.#files = createAttachmentPersistenceRepository(options.database)
    options.database.prepare('UPDATE remote_exports SET state = \'failed\' WHERE state = \'preparing\'').run()
    this.sweep()
    this.#timer = setInterval(() => {
      try {
        this.sweep()
      }
      catch {}
    }, 1000)
    this.#timer.unref()
  }

  hasReview(actorId: string, approvalId: string, version: string): boolean {
    return (this.#reviews.get(`${actorId}:review:${approvalId}:${version}`) ?? 0) > this.#now()
  }

  async prepare(input: PrepareRequest, principal: TrustedCommandPrincipal) {
    const { download } = await this.#schedule(input, principal)
    return resourceDownloadSchema.parse(download)
  }

  async prepareImage(input: PrepareImageRequest, principal: TrustedCommandPrincipal) {
    try {
      const { download, variant } = await this.#schedule(input, principal, input.variant)
      return resourceImageDownloadSchema.parse({ ...download, variant })
    }
    catch (error) {
      const code = fileReadErrorCode(error)
      if (code === 'FILE_CHANGED')
        throw new PrivateNetworkError('VERSION_CHANGED')
      if (code === 'FILE_NOT_FOUND' || code === 'FILE_ACCESS_DENIED')
        throw new PrivateNetworkError('RESOURCE_UNAVAILABLE')
      throw error
    }
  }

  #schedule(input: PrepareRequest, principal: TrustedCommandPrincipal, variant?: PrepareImageRequest['variant']) {
    const operation = this.#concurrency.prepare(signal => this.#prepare(input, principal, signal, variant))
      .finally(() => this.#operations.delete(operation))
    this.#operations.add(operation)
    return operation
  }

  bytes(request: IncomingMessage, response: ServerResponse, principal: TrustedCommandPrincipal): Promise<boolean> {
    const operation = this.#bytes(request, response, principal).finally(() => this.#operations.delete(operation))
    this.#operations.add(operation)
    return operation
  }

  async #bytes(request: IncomingMessage, response: ServerResponse, principal: TrustedCommandPrincipal): Promise<boolean> {
    const match = /^\/v1\/resources\/([\w-]{1,128})$/.exec(request.url ?? '')
    if (!match)
      return false
    if (!['GET', 'HEAD'].includes(request.method ?? ''))
      throw new PrivateNetworkError('INVALID_REQUEST')
    if (response.destroyed)
      return true
    const controller = new AbortController()
    const disconnect = () => {
      if (!response.writableFinished)
        controller.abort()
    }
    response.once('close', disconnect)
    this.#controllers.add(controller)
    try {
      await this.#concurrency.transfer(principal.actorId, controller.signal, () => this.#stream(match[1]!, request, response, principal, controller))
      return true
    }
    finally {
      this.#controllers.delete(controller)
      response.off('close', disconnect)
    }
  }

  async #stream(id: string, request: IncomingMessage, response: ServerResponse, principal: TrustedCommandPrincipal, controller: AbortController) {
    const row = this.#row(id)
    this.#authorize(row, principal)
    if (row.file_state !== 'ready' || row.state !== 'ready' || row.expires_ms <= this.#now() || !row.sha256)
      throw new PrivateNetworkError('RESOURCE_UNAVAILABLE')
    if (request.headers['if-match'] !== `"${row.sha256}"`)
      throw new PrivateNetworkError('VERSION_CHANGED')
    let start = 0
    let end = row.size_bytes - 1
    if (request.headers.range) {
      const range = /^bytes=(0|[1-9]\d*)-(0|[1-9]\d*)?$/.exec(request.headers.range)
      if (!range)
        throw new PrivateNetworkError('RANGE_INVALID')
      start = Number(range[1])
      end = range[2] === undefined ? end : Number(range[2])
      if (![start, end].every(Number.isSafeInteger) || start > end || end >= row.size_bytes)
        throw new PrivateNetworkError('RANGE_INVALID')
    }
    this.#active.set(id, (this.#active.get(id) ?? 0) + 1)
    const timeout = setTimeout(() => controller.abort(), 60_000)
    const authorization = setInterval(() => {
      try {
        this.#authorize(row, principal)
      }
      catch { controller.abort() }
    }, 250)
    let source: Awaited<ReturnType<typeof open>> | undefined
    try {
      if (row.source_id.startsWith('artifact:') && (await this.#options.artifacts.locate(row.source_id.slice('artifact:'.length))).kind !== 'file')
        throw new PrivateNetworkError('RESOURCE_UNAVAILABLE')
      source = await open(row.path, constants.O_RDONLY | constants.O_NOFOLLOW)
      const before = await source.stat({ bigint: true })
      if (!before.isFile() || before.size !== BigInt(row.size_bytes))
        throw new PrivateNetworkError('RESOURCE_UNAVAILABLE')
      const corrupt = (): never => {
        this.#files.unavailable(row.path)
        throw new PrivateNetworkError('VERSION_CHANGED')
      }
      const check = () => {
        controller.signal.throwIfAborted()
        timeout.refresh()
      }
      const identity = snapshotIdentity(before)
      let proof = this.#proofs.get(id)
      if (!proof || proof.identity !== identity) {
        const indexed = await indexSnapshot(source, row.size_bytes, check)
        if (indexed.sha256 !== row.sha256 || snapshotIdentity(await source.stat({ bigint: true })) !== identity)
          corrupt()
        proof = { identity, blocks: indexed.blocks }
        this.#proofs.set(id, proof)
      }
      check()
      this.#authorize(row, principal)
      response.setHeader('Content-Type', row.mime_type)
      response.setHeader('Content-Disposition', `attachment; filename="resource"; filename*=UTF-8''${encodeURIComponent(row.name)}`)
      response.setHeader('ETag', `"${row.sha256}"`)
      response.setHeader('Accept-Ranges', 'bytes')
      response.setHeader('Content-Length', Math.max(0, end - start + 1))
      if (request.headers.range) {
        response.statusCode = 206
        response.setHeader('Content-Range', `bytes ${start}-${end}/${row.size_bytes}`)
      }
      if (request.method === 'HEAD' || !row.size_bytes)
        response.end()
      else await pipeline(verifiedRange(source, row.size_bytes, proof.blocks, start, end, check, corrupt), response, { signal: controller.signal })
      if (request.method === 'GET' && start === 0 && end === row.size_bytes - 1 && row.source_id.startsWith('review:')) {
        if (this.#reviews.size >= 128)
          this.#reviews.delete(this.#reviews.keys().next().value!)
        this.#reviews.set(`${principal.actorId}:${row.source_id}`, row.expires_ms)
      }
    }
    finally {
      await source?.close()
      clearTimeout(timeout)
      clearInterval(authorization)
      const remaining = this.#active.get(id)! - 1
      if (remaining)
        this.#active.set(id, remaining)
      else this.#active.delete(id)
      this.sweep()
    }
  }

  sweep(): void {
    const { database } = this.#options
    withTransaction(database, () => {
      database.prepare(`UPDATE remote_exports AS e SET state = 'expired' WHERE state IN ('preparing','ready') AND (expires_ms <= ? OR ${invalidExportGrant})`).run(this.#now())
      for (const entry of database.prepare(`SELECT id FROM remote_exports e WHERE state IN ('expired','failed') AND (
        EXISTS (SELECT 1 FROM file_references f WHERE f.kind = 'export' AND f.owner_id = e.id)
        OR EXISTS (SELECT 1 FROM file_preparations p WHERE p.id = e.file_id AND p.state IN ('preparing','published'))) LIMIT 128`).all()) {
        const id = String(entry.id)
        if (this.#active.has(id))
          continue
        const row = this.#row(id)
        this.#proofs.delete(id)
        this.#files.releaseReference({ kind: 'export', ownerId: id, bindingId: id })
        this.#files.settle([row.path], 'rollback')
      }
    })
    for (const [id, expires] of this.#reviews) {
      if (expires <= this.#now())
        this.#reviews.delete(id)
    }
  }

  async close(): Promise<void> {
    this.#concurrency.close()
    clearInterval(this.#timer)
    for (const controller of this.#controllers) controller.abort()
    await Promise.allSettled(this.#operations)
  }

  #assertCapacity(actorId: string, size: number, countLimit: number) {
    const totals = this.#options.database.prepare('SELECT COALESCE(SUM(size_bytes),0) AS bytes, COALESCE(SUM(actor_id = ?),0) AS count FROM remote_exports WHERE state IN (\'preparing\',\'ready\')').get(actorId)!
    if (Number(totals.count) >= countLimit || Number(totals.bytes) + size > limits.resourceReservedBytes)
      throw new ProductProtocolError('RESOURCE_EXPORT_LIMIT')
  }

  async #prepare(input: PrepareRequest, principal: TrustedCommandPrincipal, signal: AbortSignal, variant?: PrepareImageRequest['variant']) {
    const check = () => {
      if (signal.aborted)
        throw new PrivateNetworkError('RESOURCE_UNAVAILABLE')
      principal.assertAuthenticated()
    }
    this.sweep()
    check()
    const { database } = this.#options
    const views = this.#options.views(principal.actorId)
    const resource = views.resource(input.resourceId)
    if (!resource || resource.availability === 'unavailable')
      throw new PrivateNetworkError('RESOURCE_UNAVAILABLE')
    if (resource.revision !== input.expectedVersion)
      throw new PrivateNetworkError('VERSION_CHANGED')
    const sourceSize = Number(resource.sizeBytes)
    const isFile = resource.kind === 'artifact' || resource.kind === 'attachment'
    if (variant && !isFile)
      throw new ProductProtocolError('CONTENT_UNSUPPORTED')
    const maxBytes = isFile ? limits.resourceFileBytes : limits.resourceDocumentBytes
    if (!Number.isSafeInteger(sourceSize) || sourceSize < 0 || sourceSize > maxBytes)
      throw new ProductProtocolError('FILE_TOO_LARGE')
    const directory = join(this.#options.root, 'managed-files', 'exports')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const id = randomUUID()
    const selected = resource.kind === 'attachment' ? createAttachmentRepository(database).findVisibleById(input.resourceId.slice('attachment:'.length)) : null
    if (resource.kind === 'attachment' && !selected)
      throw new PrivateNetworkError('RESOURCE_UNAVAILABLE')
    let sourcePath: string | undefined
    let document: ReturnType<ProductReadViews['document']> = null
    if (resource.kind === 'artifact') {
      const location = await this.#options.artifacts.locate(input.resourceId.slice('artifact:'.length))
      if (location.kind !== 'file')
        throw new PrivateNetworkError('RESOURCE_UNAVAILABLE')
      sourcePath = location.path
    }
    else if (!selected) {
      document = views.document(input.resourceId)
      if (!document || document.revision !== input.expectedVersion || document.bytes.length !== sourceSize)
        throw new PrivateNetworkError('VERSION_CHANGED')
    }
    const assertSource = () => {
      check()
      const current = views.resource(input.resourceId)
      if (current?.revision !== input.expectedVersion)
        throw new PrivateNetworkError('VERSION_CHANGED')
      if (current.availability === 'unavailable')
        throw new PrivateNetworkError('RESOURCE_UNAVAILABLE')
    }
    if (variant) {
      assertSource()
      // 满额时不启动转换；按产物实际字节数在下方事务内预留。
      this.#assertCapacity(principal.actorId, 1, imageExportLimit)
    }
    const image = variant ? await prepareResourceImage(resource, sourcePath ?? selected!.storedPath, variant, check, signal) : null
    // 自动看图即便复用小原件的字节，也不要让导出票据占用会话附件、阻挡任务清理。
    const attachment = image ? null : selected
    const size = image?.bytes.length ?? sourceSize
    const capacity = await statfs(directory)
    const available = Math.min(Number.MAX_SAFE_INTEGER, capacity.bavail * capacity.bsize)
    const row = withTransaction(database, () => {
      assertSource()
      this.#assertCapacity(principal.actorId, size, image ? imageExportLimit : limits.resourceExportsPerDevice)
      const file = attachment ? this.#files.get(attachment.storedPath)! : this.#files.prepare({ actorId: principal.actorId, operationId: id, availableBytes: available, stagingDirectory: join(directory, 'staging'), ownerInstance: this.#options.instanceId, kind: 'export', targetOwnerId: id, path: join(directory, id), sizeBytes: size })
      if (attachment && (!file || file.state !== 'ready' || file.sha256 !== input.expectedVersion))
        throw new PrivateNetworkError('RESOURCE_UNAVAILABLE')
      const generation = database.prepare('SELECT data_generation FROM storage_profile WHERE id = 1').get()!.data_generation
      const grant = Number(database.prepare('SELECT grant_generation FROM remote_devices WHERE id = ?').get(principal.actorId)?.grant_generation ?? 0)
      database.prepare(`INSERT INTO remote_exports (id,actor_id,data_generation,grant_generation,source_id,source_version,file_id,name,mime_type,size_bytes,state,expires_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, principal.actorId, generation, grant, input.resourceId, input.expectedVersion, file.id, image?.name ?? resource.name, image?.mimeType ?? resource.mimeType, size, attachment ? 'ready' : 'preparing', this.#now() + (image ? imageLifetimeMs : limits.resourceLifetimeMs))
      if (attachment)
        this.#files.reference(file.id, { kind: 'export', ownerId: id, bindingId: id })
      return this.#row(id)
    })
    this.#active.set(id, 1)
    try {
      if (!attachment) {
        await mkdir(dirname(row.temporary_path!), { recursive: true, mode: 0o700 })
        const fileProof = sourcePath && !image ? await snapshotFile(sourcePath, row.temporary_path!, size, check) : undefined
        const digest = fileProof?.sha256 ?? await snapshotDocument((image ?? document)!.bytes, row.temporary_path!, image?.sourceDigest)
        check()
        if (sourcePath && (await this.#options.artifacts.locate(input.resourceId.slice('artifact:'.length))).path !== sourcePath)
          throw new PrivateNetworkError('VERSION_CHANGED')
        await fileStorage.replace(row.temporary_path!, row.path)
        const identity = fileProof && snapshotIdentity(await stat(row.path, { bigint: true }))
        await fileStorage.syncDirectory(dirname(row.path))
        await fileStorage.syncDirectory(dirname(row.temporary_path!))
        if (image)
          await image.assertCurrent()
        withTransaction(database, () => {
          this.#authorize(row, principal)
          assertSource()
          if (this.#row(id).state !== 'preparing')
            throw new PrivateNetworkError('VERSION_CHANGED')
          this.#files.publish(row.path, { sizeBytes: size, sha256: digest, durability: fileStorage.durability })
          this.#files.reference(row.file_id, { kind: 'export', ownerId: id, bindingId: id })
          this.#files.settle([row.path], 'commit')
          database.prepare('UPDATE remote_exports SET state = \'ready\' WHERE id = ?').run(id)
        })
        if (fileProof && identity)
          this.#proofs.set(id, { identity, blocks: fileProof.blocks })
      }
      const current = this.#row(id)
      const download = { downloadId: id, resourceId: current.source_id, contentVersion: current.sha256, sizeBytes: String(size), mimeType: current.mime_type, name: current.name, expiresAt: new Date(current.expires_ms).toISOString() }
      return { download, variant: image?.variant ?? 'original' }
    }
    catch (error) {
      withTransaction(database, () => database.prepare('UPDATE remote_exports SET state = \'failed\' WHERE id = ? AND state = \'preparing\'').run(id))
      throw error
    }
    finally {
      this.#active.delete(id)
      this.sweep()
    }
  }

  #authorize(row: ExportRow, principal: TrustedCommandPrincipal) {
    principal.assertAuthenticated()
    if (row.actor_id !== principal.actorId)
      throw new PrivateNetworkError('NOT_AUTHORIZED')
    if (row.expires_ms <= this.#now() || !this.#options.database.prepare(`SELECT 1 FROM remote_exports e WHERE id = ? AND state IN ('preparing','ready') AND NOT (${invalidExportGrant})`).get(row.id))
      throw new PrivateNetworkError('RESOURCE_UNAVAILABLE')
    if (!this.#options.views(principal.actorId).resource(row.source_id))
      throw new PrivateNetworkError('RESOURCE_UNAVAILABLE')
  }

  #row(id: string): ExportRow {
    const row = this.#options.database.prepare('SELECT e.*, f.path, f.temporary_path, f.sha256, f.state AS file_state FROM remote_exports e JOIN managed_files f ON f.id = e.file_id WHERE e.id = ?').get(id)
    if (!row)
      throw new PrivateNetworkError('RESOURCE_UNAVAILABLE')
    return row as unknown as ExportRow
  }

  #now() { return Math.max(Date.now(), Number(this.#options.database.prepare('SELECT last_observed_ms FROM private_network_state WHERE id = 1').get()!.last_observed_ms)) }
}

async function snapshotDocument(bytes: Buffer, path: string, verifiedDigest?: string) {
  await writeFile(path, bytes, { flag: 'wx', mode: 0o600, flush: true })
  return verifiedDigest ?? createHash('sha256').update(bytes).digest('hex')
}
