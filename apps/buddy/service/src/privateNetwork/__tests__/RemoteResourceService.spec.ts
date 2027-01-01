import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PRIVATE_NETWORK_LIMITS as limits } from '../../../../shared/privateNetwork/limits'
import { projectProductError } from '../../../../shared/productProtocol/errors'
import { PRODUCT_METHODS } from '../../../../shared/productProtocol/methods'
import { ArtifactService } from '../../artifacts/ArtifactService'
import { createLocalCommandPrincipal } from '../../commands/CommandAdmissionService'
import { detectReadingImageMime } from '../../images/detectReadingImageMime'
import { ImageTransformError } from '../../images/ImageTransformError'
import * as nativeImage from '../../images/runNativeImage'
import { ProductQueries } from '../../productProtocol/ProductQueries'
import { seedSqliteRun } from '../../storage/__tests__/sqliteRunFixture'
import { createArtifactRepository } from '../../storage/artifactRepository'
import { createAttachmentPersistenceRepository } from '../../storage/attachmentPersistenceRepository'
import { createAttachmentRepository } from '../../storage/attachmentRepository'
import { BuddyDataPaths } from '../../storage/BuddyDataPaths'
import { openBuddyMigrationCandidate } from '../../storage/database'
import { RemoteResourceService } from '../RemoteResourceService'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'lexora-resources-'))
  const database = openBuddyMigrationCandidate({ databasePath: join(root, 'buddy.sqlite3') })
  database.exec('UPDATE storage_profile SET authority = \'sqlite\', migration_state = \'ready\'')
  seedSqliteRun(database, 'run')
  const local = createLocalCommandPrincipal(database)
  let active = true
  const principal = { actorId: local.actorId, assertAuthenticated: () => {
    if (!active)
      throw new Error('REVOKED')
    local.assertAuthenticated()
  } }
  const paths = new BuddyDataPaths(root)
  const workspace = paths.conversationWorkspace('task-1')
  await mkdir(workspace, { recursive: true })
  const artifacts = createArtifactRepository(database)
  async function addArtifact(id: string, bytes = Buffer.from('original bytes'), mimeType = 'text/plain') {
    const name = `${id}.${mimeType === 'text/plain' ? 'txt' : mimeType.slice('image/'.length)}`
    const source = join(workspace, name)
    await writeFile(source, bytes)
    artifacts.save({ id, conversationId: 'task-1', currentPath: source, directoryRoot: workspace, directoryGrantId: 'task-1', relativePath: name, kind: 'file', name, mimeType, sizeBytes: bytes.length, sourceArtifactId: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() })
    return source
  }
  const source = await addArtifact('artifact')
  const artifactService = new ArtifactService({ repository: artifacts })
  const views = (actor: string) => new ProductQueries(database, actor, 'instance').views
  const options = { database, root, instanceId: 'instance', views, artifacts: artifactService }
  let service = new RemoteResourceService(options)
  const restart = async () => {
    await service.close()
    service = new RemoteResourceService(options)
  }
  const input = (resourceId: string) => ({ resourceId, expectedVersion: views(local.actorId).resource(resourceId)!.revision })
  const prepare = (id = 'artifact:artifact') => service.prepare(input(id), principal)
  const prepareImage = (variant: 'thumbnail' | 'preview', id = 'artifact:image') => service.prepareImage({ ...input(id), variant }, principal)
  const server = createServer((request, response) => {
    void service.bytes(request, response, principal).catch((error) => {
      if (response.headersSent) {
        response.destroy()
      }
      else {
        response.statusCode = 409
        response.end(JSON.stringify({ error: error.code ?? error.message }))
      }
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const get = (resource: { downloadId: string, contentVersion: string }, headers: Record<string, string> = {}, method = 'GET') => fetch(`${endpoint}/v1/resources/${resource.downloadId}`, { method, headers: { 'If-Match': `"${resource.contentVersion}"`, ...headers } })
  cleanups.push(async () => {
    server.closeAllConnections()
    await service.close()
    await artifactService.dispose()
    await new Promise<void>(resolve => server.close(() => resolve()))
    database.close()
    await rm(root, { recursive: true, force: true })
  })
  return { database, root, source, service, principal, input, prepare, prepareImage, get, restart, addArtifact, revoke: () => active = false }
}

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAFElEQVR4AQEJAPb/AAD/AP//AAD/EPgD/UE7EkoAAAAASUVORK5CYII=', 'base64')

function bitmap() {
  const width = 1408
  const height = 800
  const bytes = Buffer.alloc(54 + width * height * 3)
  bytes.write('BM')
  bytes.writeUInt32LE(bytes.length, 2)
  bytes.writeUInt32LE(54, 10)
  bytes.writeUInt32LE(40, 14)
  bytes.writeUInt32LE(width, 18)
  bytes.writeUInt32LE(height, 22)
  bytes.writeUInt16LE(1, 26)
  bytes.writeUInt16LE(24, 28)
  return bytes
}

describe('authorized image downloads', () => {
  it('publishes only the requested native image bytes and keeps original, preview and thumbnail tickets distinct', async () => {
    const f = await fixture()
    const source = bitmap()
    await f.addArtifact('image', source, 'image/bmp')
    const input = f.input('artifact:image')
    const contract = PRODUCT_METHODS['resources.prepareImage']
    expect(contract).toMatchObject({ command: false, role: 'reader' })
    expect(contract.input.safeParse({ ...input, variant: 'original' }).success).toBe(false)
    expect(PRODUCT_METHODS['resources.prepare'].input.safeParse({ ...input, variant: 'preview' }).success).toBe(false)
    const thumbnail = await f.prepareImage('thumbnail')
    const preview = await f.prepareImage('preview')
    const rows = f.database.prepare('SELECT source_version, size_bytes FROM remote_exports WHERE state = \'ready\' ORDER BY size_bytes').all()
    expect(rows).toEqual([thumbnail, preview].map(ticket => ({ source_version: input.expectedVersion, size_bytes: Number(ticket.sizeBytes) })).sort((a, b) => a.size_bytes - b.size_bytes))
    const original = await f.prepare(input.resourceId)
    expect(contract.output.safeParse(original).success).toBe(false)
    expect(original.contentVersion).toBe(hash(source))
    expect(new Set([original, thumbnail, preview].map(ticket => ticket.contentVersion)).size).toBe(3)
    await f.restart()
    for (const [ticket, variant, edge] of [[thumbnail, 'thumbnail', 320], [preview, 'preview', 1280]] as const) {
      expect(ticket).toMatchObject({ resourceId: input.resourceId, variant })
      expect((await f.get(ticket, { 'If-Match': `"${original.contentVersion}"` })).status).toBe(409)
      const response = await f.get(ticket)
      expect(response.status).toBe(200)
      const bytes = Buffer.from(await response.arrayBuffer())
      expect(ticket).toMatchObject({ contentVersion: hash(bytes), sizeBytes: String(bytes.length), mimeType: detectReadingImageMime(bytes) })
      expect(response.headers.get('content-type')).toBe(ticket.mimeType)
      const dimensions = JSON.parse((await nativeImage.runNativeImage(bytes, { operation: 'validate', options: { mimeType: ticket.mimeType } })).toString())
      expect(Math.max(dimensions.width, dimensions.height)).toBeLessThanOrEqual(edge)
      expect(dimensions.width * dimensions.height).toBeLessThanOrEqual(1024 ** 2)
      const range = await f.get(ticket, { Range: 'bytes=2-7' })
      expect(range.status).toBe(206)
      expect(Buffer.from(await range.arrayBuffer())).toEqual(bytes.subarray(2, 8))
    }
    expect(Buffer.from(await (await f.get(original)).arrayBuffer()).equals(source)).toBe(true)
  })

  it('checks attachment visibility and actual source digest and does not substitute a derivative for the managed original', async () => {
    const f = await fixture()
    const attachments = createAttachmentRepository(f.database)
    const bytes = Buffer.concat([png, Buffer.alloc(128)])
    const storedPath = join(f.root, 'managed.png')
    const hiddenPath = join(f.root, 'hidden.png')
    for (const path of [storedPath, hiddenPath]) {
      await writeFile(path, bytes)
      attachments.persistence!.adopt({ path, sizeBytes: bytes.length, sha256: hash(bytes) })
    }
    const record = { name: 'managed.png', mimeType: 'image/png', sizeBytes: bytes.length, createdAt: new Date().toISOString() }
    attachments.create({ ...record, id: 'private', storedPath: hiddenPath, draftId: 'unrelated-draft', messageId: null, conversationId: null })
    await expect(f.service.prepareImage({ resourceId: 'attachment:private', expectedVersion: hash(bytes), variant: 'preview' }, f.principal)).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE' })
    attachments.create({ ...record, id: 'file', storedPath, draftId: null, messageId: 'input-run', conversationId: 'task-1' })
    const helper = vi.spyOn(nativeImage, 'runNativeImage').mockResolvedValue(png)
    const ticket = await f.prepareImage('preview', 'attachment:file')
    const original = await f.prepare('attachment:file')
    expect(ticket).toMatchObject({ variant: 'preview', contentVersion: hash(png) })
    expect(Buffer.from(await (await f.get(ticket)).arrayBuffer())).toEqual(png)
    expect(Buffer.from(await (await f.get(original)).arrayBuffer())).toEqual(bytes)
    helper.mockResolvedValueOnce(bytes)
    const reused = await f.prepareImage('thumbnail', 'attachment:file')
    expect(reused).toMatchObject({ variant: 'original', contentVersion: original.contentVersion })
    expect(Buffer.from(await (await f.get(reused)).arrayBuffer())).toEqual(bytes)
    const pinned = f.database.prepare(`SELECT e.id FROM remote_exports e JOIN managed_files m ON m.id = e.file_id
      WHERE m.path = ?`).all(storedPath)
    expect(pinned).toEqual([{ id: original.downloadId }])
    await writeFile(storedPath, Buffer.alloc(bytes.length))
    await expect(f.prepareImage('thumbnail', 'attachment:file')).rejects.toMatchObject({ code: 'VERSION_CHANGED' })
    f.database.prepare('UPDATE conversations SET deleted_at = ? WHERE id = ?').run(new Date().toISOString(), 'task-1')
    expect((await f.get(ticket)).status).toBe(409)
  })

  it.each([['thumbnail', 32 * 1024, 512 * 1024], ['preview', 256 * 1024, 5 * 1024 * 1024]] as const)('only reuses a small original after successful %s conversion and rejects oversized output', async (variant, threshold, max) => {
    const f = await fixture()
    const bytes = Buffer.concat([png, Buffer.alloc(threshold - png.length)])
    const output = Buffer.concat([bytes, Buffer.alloc(2)])
    await f.addArtifact('image', bytes, 'image/png')
    const helper = vi.spyOn(nativeImage, 'runNativeImage').mockResolvedValue(output)
    const small = await f.prepareImage(variant)
    expect(small).toMatchObject({ variant: 'original', name: 'image.png', contentVersion: hash(bytes) })
    expect(Buffer.from(await (await f.get(small)).arrayBuffer()).equals(bytes)).toBe(true)
    await f.addArtifact('large', output.subarray(0, threshold + 1), 'image/png')
    await expect(f.prepareImage(variant, 'artifact:large')).resolves.toMatchObject({ variant, contentVersion: hash(output) })
    helper.mockResolvedValueOnce(Buffer.concat([png, Buffer.alloc(max)]))
    await expect(f.prepareImage(variant)).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' })
    expect(f.database.prepare('SELECT COUNT(*) AS n FROM remote_exports').get()!.n).toBe(2)
  })

  it('rejects unsupported sources, stale revisions and conversion failures without falling back to original bytes', async () => {
    const f = await fixture()
    await f.addArtifact('image', png, 'image/png')
    await expect(f.prepareImage('preview', 'artifact:artifact')).rejects.toMatchObject({ code: 'CONTENT_UNSUPPORTED' })
    await expect(f.service.prepareImage({ resourceId: 'artifact:image', expectedVersion: 'stale', variant: 'thumbnail' }, f.principal)).rejects.toMatchObject({ code: 'VERSION_CHANGED' })
    vi.spyOn(nativeImage, 'runNativeImage')
      .mockRejectedValueOnce(new ImageTransformError('IMAGE_TRANSFORM_FAILED'))
      .mockResolvedValueOnce(Buffer.from('GIF89a'))
      .mockRejectedValueOnce(new ImageTransformError('IMAGE_TRANSFORM_OUTPUT_TOO_LARGE'))
    await expect(f.prepareImage('thumbnail')).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE' })
    await expect(f.prepareImage('preview')).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE' })
    await expect(f.prepareImage('preview')).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' })
    expect(f.database.prepare('SELECT COUNT(*) AS n FROM remote_exports').get()!.n).toBe(0)
    await expect(f.prepare('artifact:image')).resolves.toMatchObject({ contentVersion: hash(png) })
    f.database.prepare('UPDATE artifacts SET size_bytes = ? WHERE id = ?').run(32 * 1024 ** 2 + 1, 'image')
    await expect(f.prepareImage('preview')).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' })
  })

  it('does not follow a substituted source or expose a missing file as a conversion failure', async () => {
    const f = await fixture()
    const path = await f.addArtifact('image', png, 'image/png')
    const outside = join(f.root, 'outside.png')
    await rename(path, outside)
    await expect(f.prepareImage('thumbnail')).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE' })
    await symlink(outside, path)
    await expect(f.prepareImage('thumbnail')).rejects.toMatchObject({ code: 'VERSION_CHANGED' })
    expect(f.database.prepare('SELECT COUNT(*) AS n FROM remote_exports').get()!.n).toBe(0)
  })

  it('rechecks file identity, source revision and actor after conversion before issuing a ticket', async () => {
    const f = await fixture()
    const path = await f.addArtifact('image', png, 'image/png')
    vi.spyOn(nativeImage, 'runNativeImage')
      .mockImplementationOnce(async () => {
        const replacement = join(f.root, 'replacement.png')
        await writeFile(replacement, png)
        await rename(replacement, path)
        return png
      })
      .mockImplementationOnce(async () => {
        f.database.prepare('UPDATE artifacts SET updated_at = ? WHERE id = ?').run('2030-01-01T00:00:00.000Z', 'image')
        return png
      })
      .mockImplementationOnce(async () => {
        f.revoke()
        return png
      })
    await expect(f.prepareImage('preview')).rejects.toMatchObject({ code: 'VERSION_CHANGED' })
    await expect(f.prepareImage('preview')).rejects.toMatchObject({ code: 'VERSION_CHANGED' })
    await expect(f.prepareImage('preview')).rejects.toThrow('REVOKED')
    expect(f.database.prepare('SELECT COUNT(*) AS n FROM remote_exports').get()!.n).toBe(0)
  })

  it('aborts running conversion on shutdown without leaving an export reservation', async () => {
    const f = await fixture()
    await f.addArtifact('image', png, 'image/png')
    const started = Promise.withResolvers<void>()
    vi.spyOn(nativeImage, 'runNativeImage').mockImplementationOnce((_bytes, _request, signal) => new Promise<Buffer>((_, reject) => {
      signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
      started.resolve()
    }))
    const result = expect(f.prepareImage('preview')).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE' })
    await started.promise
    await f.service.close()
    await result
    expect(f.database.prepare('SELECT COUNT(*) AS n FROM remote_exports').get()!.n).toBe(0)
  })

  it('reserves only encoded bytes but refuses an image that no longer fits the shared byte quota', async () => {
    const f = await fixture()
    const seed = await f.prepare()
    f.database.prepare(`INSERT INTO remote_exports (id,actor_id,data_generation,grant_generation,source_id,source_version,file_id,name,mime_type,size_bytes,state,expires_ms)
      SELECT 'reserved',actor_id,data_generation,grant_generation,source_id,source_version,file_id,name,mime_type,?,'preparing',expires_ms FROM remote_exports LIMIT 1`)
      .run(limits.resourceReservedBytes - Number(seed.sizeBytes) - png.length - 1)
    await f.addArtifact('image', Buffer.concat([png, Buffer.alloc(4096)]), 'image/png')
    vi.spyOn(nativeImage, 'runNativeImage').mockResolvedValue(png)
    await expect(f.prepareImage('thumbnail')).resolves.toMatchObject({ variant: 'thumbnail', sizeBytes: String(png.length) })
    await expect(f.prepareImage('preview')).rejects.toMatchObject({ code: 'RESOURCE_EXPORT_LIMIT' })
  })

  it('leaves room for an explicit download and releases short-lived image tickets without expiring the original', async () => {
    const f = await fixture()
    await f.addArtifact('image', png, 'image/png')
    vi.spyOn(nativeImage, 'runNativeImage').mockResolvedValue(png)
    const first = await f.prepareImage('thumbnail')
    f.database.prepare(`WITH RECURSIVE slots(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM slots WHERE i < ?)
      INSERT INTO remote_exports (id,actor_id,data_generation,grant_generation,source_id,source_version,file_id,name,mime_type,size_bytes,state,expires_ms)
      SELECT 'busy-'||i,actor_id,data_generation,grant_generation,source_id,source_version,file_id,name,mime_type,size_bytes,state,expires_ms FROM slots, remote_exports WHERE id = ?`)
      .run(limits.resourceExportsPerDevice - limits.resourceStreamsPerDevice - 1, first.downloadId)
    await expect(f.prepareImage('thumbnail')).rejects.toMatchObject({ code: 'RESOURCE_EXPORT_LIMIT' })
    const original = await f.prepare('artifact:image')
    expect(Date.parse(first.expiresAt)).toBeLessThan(Date.parse(original.expiresAt))
    f.database.prepare('UPDATE private_network_state SET last_observed_ms = ?').run(Date.parse(first.expiresAt) + 1)
    f.service.sweep()
    expect((await f.get(first)).status).toBe(409)
    expect((await f.get(original)).status).toBe(200)
    await expect(f.prepareImage('thumbnail')).resolves.toMatchObject({ contentVersion: hash(png) })
  })
})

describe('immutable authorized resource downloads', () => {
  it('exports a registered artifact as fixed bytes and rejects mixed versions and ranges', async () => {
    const f = await fixture()
    const resource = await f.prepare()
    expect(JSON.stringify(resource)).not.toContain(f.source)
    expect(resource.contentVersion).toBe(createHash('sha256').update('original bytes').digest('hex'))
    await writeFile(f.source, 'newer content!')
    const partial = await f.get(resource, { Range: 'bytes=0-7' })
    expect(partial.status).toBe(206)
    expect(partial.headers.get('content-range')).toBe('bytes 0-7/14')
    expect(await partial.text()).toBe('original')
    const rest = await f.get(resource, { Range: 'bytes=8-' })
    expect(await rest.text()).toBe(' bytes')
    expect((await f.get(resource, { 'If-Match': '"wrong"' })).status).toBe(409)
    expect((await f.get(resource, { Range: 'bytes=0-2,5-8' })).status).toBe(409)
    expect((await f.get(resource, { Range: 'bytes=14-' })).status).toBe(409)
    const changed = await f.prepare()
    expect(changed.contentVersion).not.toBe(resource.contentVersion)
  })

  it('keeps the first range ticket usable through a burst of distinct exports and rejects only at the export quota', async () => {
    const f = await fixture()
    const first = await f.prepare()
    expect(await (await f.get(first, { Range: 'bytes=0-7' })).text()).toBe('original')
    for (let start = 1; start < 256; start += 16) {
      const ids = Array.from({ length: Math.min(16, 256 - start) }, (_, i) => `file-${start + i}`)
      await Promise.all(ids.map(id => f.addArtifact(id)))
      await Promise.all(ids.map(id => f.prepare(`artifact:${id}`)))
    }
    expect(f.database.prepare('SELECT count(*) AS count FROM remote_exports WHERE state = \'ready\'').get()?.count).toBe(256)
    await expect(f.prepare().catch(error => projectProductError(error))).resolves.toMatchObject({ code: 'RESOURCE_EXPORT_LIMIT', acceptance: 'not_accepted' })
    expect(await (await f.get(first, { Range: 'bytes=8-' })).text()).toBe(' bytes')
    f.database.prepare('UPDATE private_network_state SET last_observed_ms = ?').run(Date.parse(first.expiresAt) + 1)
    await expect(f.prepare()).resolves.toMatchObject({ contentVersion: first.contentVersion })
  })

  it('enforces the shared byte budget independently of the device count and reports stale revisions', async () => {
    const f = await fixture()
    await expect(f.service.prepare({ resourceId: 'artifact:artifact', expectedVersion: 'stale' }, createLocalCommandPrincipal(f.database))
      .catch(error => projectProductError(error))).resolves.toMatchObject({ code: 'VERSION_CHANGED' })
    await f.prepare()
    f.database.prepare(`INSERT INTO remote_exports (id,actor_id,data_generation,grant_generation,source_id,source_version,file_id,name,mime_type,size_bytes,state,expires_ms)
      SELECT 'reserved',actor_id,data_generation,grant_generation,source_id,source_version,file_id,name,mime_type,?,'preparing',expires_ms FROM remote_exports LIMIT 1`).run(limits.resourceReservedBytes - 14)
    await expect(f.prepare()).rejects.toMatchObject({ code: 'RESOURCE_EXPORT_LIMIT' })
  })

  it('does not export a substituted symlink outside the authorized workspace', async () => {
    const f = await fixture()
    const outside = join(f.root, 'outside.txt')
    await writeFile(outside, 'unpublished bytes')
    await rm(f.source)
    await symlink(outside, f.source)
    await expect(f.prepare()).rejects.toThrow()
    expect(f.database.prepare('SELECT COUNT(*) AS n FROM remote_exports').get()!.n).toBe(0)
  })

  it('protects a fixed export from GC and releases it after expiry without deleting its source', async () => {
    const f = await fixture()
    const resource = await f.prepare()
    const files = createAttachmentPersistenceRepository(f.database)
    expect(files.listCandidatePaths()).toEqual([])
    f.database.prepare('UPDATE private_network_state SET last_observed_ms = ?').run(Date.parse(resource.expiresAt) + 1)
    f.service.sweep()
    expect(files.listCandidatePaths()).toHaveLength(1)
    expect((await f.get(resource)).status).toBe(409)
    expect(await readFile(f.source, 'utf8')).toBe('original bytes')
  })

  it('checks current object visibility and authorization again before each download', async () => {
    const f = await fixture()
    const resource = await f.prepare()
    f.database.prepare('UPDATE conversations SET deleted_at = ? WHERE id = ?').run(new Date().toISOString(), 'task-1')
    expect((await f.get(resource)).status).toBe(409)
    f.database.prepare('UPDATE conversations SET deleted_at = NULL WHERE id = ?').run('task-1')
    f.revoke()
    expect((await f.get(resource)).status).toBe(409)
  })

  it('detects corruption of fixed bytes before it emits a successful response', async () => {
    const f = await fixture()
    const resource = await f.prepare()
    const path = String(f.database.prepare('SELECT f.path FROM remote_exports e JOIN managed_files f ON f.id = e.file_id').get()!.path)
    await writeFile(path, Buffer.from('tampered bytes'))
    const response = await f.get(resource)
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: 'VERSION_CHANGED' })
    expect(f.database.prepare('SELECT state FROM managed_files WHERE path = ?').get(path)!.state).toBe('unavailable')
  })
})
