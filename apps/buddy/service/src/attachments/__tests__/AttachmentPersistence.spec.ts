import type { DatabaseSync } from 'node:sqlite'
import type { InputModel } from '../../providers/modelCapabilities'
import { Buffer } from 'node:buffer'
import { Hash } from 'node:crypto'
import { link, mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createAssistantMessageEventStream, normalizeContext } from '@earendil-works/pi-ai'
import { convertToLlm, SessionManager } from '@earendil-works/pi-coding-agent'
import { PhotonImage } from '@silvia-odwyer/photon-node'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as boundedFile from '../../../../platform/filesystem/boundedFile'
import { createBuddyInputReference, createBuddyInputReferenceMessage } from '../../agent/context/BuddyInputReference'
import { recoverMissingHistoryInput } from '../../agent/context/recoverMissingHistoryInput'
import { PiRequestMaterializer } from '../../agent/sessions/PiRequestMaterializer'
import { ChatInputValidationService } from '../../chat/ChatInputValidationService'
import { createAttachmentRepository } from '../../storage/attachmentRepository'
import { BuddyDataPaths } from '../../storage/BuddyDataPaths'
import { createConversationRepository } from '../../storage/conversationRepository'
import { openBuddyMigrationCandidate } from '../../storage/database'
import { withTransaction } from '../../storage/transaction'
import { AttachmentService } from '../AttachmentService'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'lexora-persistent-attachments-'))
  const databasePath = join(root, 'data.sqlite3')
  let database = openBuddyMigrationCandidate({ databasePath })
  database.exec('UPDATE storage_profile SET authority = \'sqlite\', migration_state = \'ready\'')
  const paths = new BuddyDataPaths(join(root, 'profile'))
  let repository = createAttachmentRepository(database)
  let service = new AttachmentService({ paths, repository })
  cleanups.push(async () => {
    await service.dispose()
    database.close()
    await rm(root, { recursive: true, force: true })
  })
  return {
    root,
    paths,
    get database() { return database },
    get repository() { return repository },
    get service() { return service },
    async reopen() {
      await service.dispose()
      database.close()
      database = openBuddyMigrationCandidate({ databasePath })
      repository = createAttachmentRepository(database)
      service = new AttachmentService({ paths, repository })
    },
    async upload() {
      const [record] = await service.registerUploads('draft-1', [{ name: 'source.txt', mimeType: 'text/plain', bytes: Buffer.from('source bytes') }])
      return record!
    },
  }
}

function message(database: DatabaseSync) {
  createConversationRepository(database).create({ id: 'conversation-1', branchId: 'branch-1', createdAt: '2026-10-01T00:00:00.000Z', spaceId: null, title: null, approvalPolicy: 'manual', executionProfile: 'read_only' })
  database.prepare(`INSERT INTO messages (id, conversation_id, branch_id, role, content_json, created_at)
    VALUES ('message-1', 'conversation-1', 'branch-1', 'user', '{}', '2026-10-01T00:00:00.000Z')`).run()
}

async function prepare(fixture: Awaited<ReturnType<typeof setup>>) {
  const record = await fixture.upload()
  const prepared = await fixture.service.prepareMessageAttachments({ attachmentIds: [record.id], conversationId: 'conversation-1', draftId: 'draft-1', messageId: 'message-1' })
  return { record, prepared, target: prepared.bindings[0]!.storedPath }
}

function bind(database: DatabaseSync, path: string, id: string) {
  return database.prepare('UPDATE attachments SET draft_id = NULL, message_id = \'message-1\', stored_path = ? WHERE id = ?').run(path, id)
}

describe('persistent managed attachment lifecycle', () => {
  it('keeps empty directories for every persisted draft and protected managed file, not just local draft slots', async () => {
    const { database, paths, service, repository } = await setup()
    database.exec(`INSERT INTO storage_actors VALUES ('device-1', 'device', 'active', '2026-10-01');
      INSERT INTO composer_drafts (id, owner_actor_id, scope_kind, content_json, approval_policy, execution_profile, created_at, updated_at)
        VALUES ('local-draft', 'desktop-local', 'global', '{}', 'policy', 'workspace_write', '2026-10-01', '2026-10-01'),
               ('remote-draft', 'device-1', 'global', '{}', 'policy', 'workspace_write', '2026-10-01', '2026-10-01')`)
    for (const id of ['local-draft', 'remote-draft', 'exported', 'orphan'])
      await mkdir(paths.draftAttachments(id), { recursive: true })
    const file = repository.persistence!.adopt({ path: join(paths.draftAttachments('exported'), 'file.txt'), sizeBytes: 0, sha256: '0'.repeat(64) })
    repository.persistence!.reference(file.id, { kind: 'export', ownerId: 'export', bindingId: 'snapshot' })

    await service.reconcileStorage()
    for (const id of ['local-draft', 'remote-draft', 'exported'])
      expect(await readdir(paths.draftAttachments(id))).toEqual([])
    await expect(readdir(dirname(paths.draftAttachments('orphan')))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('protects source and destination through preparation and atomically changes ownership', async () => {
    const fixture = await setup()
    const { record, prepared, target } = await prepare(fixture)
    const persistence = fixture.repository.persistence!
    message(fixture.database)
    expect(await fixture.service.release([record.id])).toEqual([])
    expect(persistence.claim(record.storedPath)).toBeNull()
    expect(persistence.claim(target)).toBeNull()
    expect(() => withTransaction(fixture.database, () => {
      bind(fixture.database, target, record.id)
      throw new Error('abort command')
    })).toThrow('abort command')
    expect(fixture.repository.findById(record.id)?.storedPath).toBe(record.storedPath)
    expect(fixture.database.prepare('SELECT kind FROM file_references').all()).toEqual([{ kind: 'draft' }])
    withTransaction(fixture.database, () => bind(fixture.database, target, record.id))
    await prepared.commit()
    expect(persistence.get(record.storedPath)?.state).toBe('deleted')
    expect(fixture.database.prepare('SELECT kind, owner_id FROM file_references').all()).toEqual([{ kind: 'message', owner_id: 'message-1' }])
    expect((await readFile(target)).toString()).toBe('source bytes')
    await expect(readFile(record.storedPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('conditionally transfers only unchanged, visible, committed photo previews', async () => {
    const f = await setup()
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0ZkAAAAASUVORK5CYII=', 'base64')
    const [record] = await f.service.registerUploads('draft-1', [{ name: 'photo.png', mimeType: 'image/png', bytes }])
    const id = record!.id
    expect(await f.service.readPreview(id, null)).toEqual({ mimeType: 'image/png', data: bytes.toString('base64') })
    const prepared = await f.service.prepareMessageAttachments({ attachmentIds: [id], conversationId: 'conversation-1', draftId: 'draft-1', messageId: 'message-1' })
    message(f.database)
    const path = prepared.bindings[0]!.storedPath
    bind(f.database, path, id)
    await prepared.commit()
    const updates = vi.spyOn(Hash.prototype, 'update')
    const original = await f.service.readPreview(id, null)
    expect(original).toMatchObject({ version: expect.any(String), data: bytes.toString('base64') })
    if (!('version' in original) || !original.version)
      throw new Error('Missing attachment version')
    const version = original.version
    expect(await f.service.readPreview(id, version)).toEqual({ unchanged: version })
    f.database.exec('UPDATE conversations SET deleted_at = \'2026-10-01\' WHERE id = \'conversation-1\'')
    await expect(f.service.readPreview(id, version)).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    f.database.exec('UPDATE conversations SET deleted_at = NULL WHERE id = \'conversation-1\'')
    expect(updates.mock.calls.every(([data]) => typeof data === 'string')).toBe(true)
    await writeFile(path, Buffer.alloc(bytes.byteLength))
    await expect(f.service.readPreview(id, version)).rejects.toMatchObject({ code: 'ATTACHMENT_INVALID' })
  })

  it('replays the managed image preview without loading the original or repeatedly hashing the blob', async () => {
    const f = await setup()
    const image = new PhotonImage(new Uint8Array(96 * 48 * 4).fill(255), 96, 48)
    const bytes = Buffer.from(image.get_bytes())
    image.free()
    const [record] = await f.service.registerUploads('draft-1', [{ name: 'source.png', mimeType: 'image/png', bytes }])
    const id = record!.id
    const prepared = await f.service.prepareMessageAttachments({ attachmentIds: [id], conversationId: 'conversation-1', draftId: 'draft-1', messageId: 'message-1' })
    message(f.database)
    const path = prepared.bindings[0]!.storedPath
    bind(f.database, path, id)
    await prepared.commit()
    const model: InputModel = { api: 'openai-completions', id: 'vision', name: 'Vision', provider: 'fixture', baseUrl: 'https://example.test', contextWindow: 128000, maxTokens: 1024, input: ['text', 'image'], reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, inputLimits: { images: { resize: { maxWidth: 48, maxHeight: 24, maxBytes: 4096 } } } }
    const preview = () => f.service.prepareInputImages([{ attachmentId: id, mimeType: 'image/png' }], 'conversation-1', model)
    const read = boundedFile.readBoundedFile
    let sourceBytes = 0
    vi.spyOn(boundedFile, 'readBoundedFile').mockImplementation(async (...args) => {
      const content = await read(...args)
      if (args[1] === path)
        sourceBytes += content.length
      return content
    })
    const updates = vi.spyOn(Hash.prototype, 'update')
    const original = await preview()
    const encoded = original.get(id)!.image.data
    const previewBytes = Buffer.from(encoded, 'base64')
    expect(previewBytes.equals(bytes)).toBe(false)
    expect(sourceBytes).toBe(bytes.length)
    expect(updates.mock.calls.map(([chunk]) => chunk)).toEqual([previewBytes])
    await f.reopen()
    updates.mockClear()
    sourceBytes = 0
    expect(await preview()).toEqual(original)
    expect(await preview()).toEqual(original)
    expect(sourceBytes).toBe(0)
    expect(updates.mock.calls.map(([chunk]) => chunk)).toEqual([previewBytes])
    const replacement = Buffer.from(bytes)
    replacement[replacement.length - 1] = replacement[replacement.length - 1]! ^ 1
    await writeFile(path, replacement)
    await expect(f.service.materializeConversationImages('conversation-1', [id])).rejects.toMatchObject({ code: 'ATTACHMENT_INVALID' })
    await expect(preview()).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
  })

  it('keeps a missing historical snapshot isolated across validation, native projection and restart without relaxing ownership or corruption checks', async () => {
    const f = await setup()
    const image = new PhotonImage(new Uint8Array(32 * 16 * 4).fill(255), 32, 16)
    const bytes = Buffer.from(image.get_bytes())
    image.free()
    const records = await f.service.registerUploads('draft-1', [
      { name: 'lost.png', mimeType: 'image/png', bytes },
      { name: 'kept.png', mimeType: 'image/png', bytes },
      { name: 'notes.txt', mimeType: 'text/plain', bytes: Buffer.from('original note') },
      { name: 'book.pdf', mimeType: 'application/pdf', bytes: Buffer.from('%PDF-1.7\nbook\n%%EOF\n') },
    ])
    const attachmentIds = records.map(record => record.id)
    const conversationId = 'conversation-1'
    const prepared = await f.service.prepareMessageAttachments({ attachmentIds, conversationId, draftId: 'draft-1', messageId: 'message-1' })
    message(f.database)
    withTransaction(f.database, () => prepared.bindings.forEach(item => bind(f.database, item.storedPath, item.id)))
    await prepared.commit()
    const prompt = 'Compare [IMAGE#1] and [IMAGE#2].\n[FILE#1] "notes.txt" (TEXT)\noriginal note\n[FILE#2] book.pdf'
    const { images, documents } = await f.service.resolveInputReferences(attachmentIds, conversationId, prompt)
    const old = createBuddyInputReferenceMessage(createBuddyInputReference({ messageId: 'message-1', attachmentIds, images, documents, prompt }), 1)
    const history = SessionManager.inMemory(f.root)
    history.appendMessage(old)
    const model: InputModel = { api: 'openai-responses', id: 'vision', name: 'Vision', provider: 'fixture', baseUrl: 'https://example.test', contextWindow: 128000, maxTokens: 1024, input: ['text', 'image'], pdfInput: true, reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }
    const validate = (scope = conversationId) => new ChatInputValidationService({
      attachments: f.service,
      models: { resolveAvailable: async () => model },
      paths: f.paths,
      sessions: { getReady: () => null },
      tree: { preview: async () => history, snapshot: async () => history },
      runs: { findById: () => null },
      runInputs: { findByMessageId: () => null },
    }).validate({ actorId: 'default', branchId: 'branch-1', conversationId: scope, modelId: model.id, providerId: model.provider, contextWindow: null, maxTokens: null, prompt: 'New question', attachments: [] })
    const requests: string[] = []
    const materializer = new PiRequestMaterializer({
      convertToLlm,
      hasPendingInput: () => false,
      streamFunction: (_model, context) => {
        requests.push(JSON.stringify(context.messages))
        return createAssistantMessageEventStream()
      },
      onRequest: () => {},
      getInputMetadata: ids => f.service.getInputMetadata(ids, conversationId),
      recoverMissingHistoryInput: input => recoverMissingHistoryInput(input, f.service, conversationId),
      prepareInputImages: (images, model) => f.service.prepareInputImages(images, conversationId, model),
      materializeDocuments: input => f.service.materializeDocumentInputs(input.documents!, conversationId),
      materializeInput: async (input, prepared) => [
        { type: 'text', text: input.prompt },
        { type: 'text', text: await f.service.materializeInputResources(input, conversationId, undefined, undefined, {
          canUse: () => true,
          resolveSource: (id, sourceMessageId) => ({ sourceMessageId, referenceId: `ref-${id}` }),
        }) },
        ...input.images.map(item => prepared!.get(item.attachmentId)!.image),
      ],
    })
    async function send(messageId: string) {
      await validate()
      history.appendMessage(createBuddyInputReferenceMessage(createBuddyInputReference({ messageId, prompt: `New question: ${messageId}`, images: [] }), 2))
      const messages = await materializer.convert(history.buildSessionContext().messages, model, new Set([messageId]))
      return materializer.stream(model, normalizeContext({ messages }))
    }
    await send('baseline')
    expect(requests[0]).toContain('lost.png')
    const lost = prepared.bindings[0]!
    await unlink(lost.storedPath)
    for (const id of ['follow', 'again']) {
      await send(id)
      const request = requests.at(-1)!
      expect(request).toContain(`New question: ${id}`)
      expect(request).toContain('Historical attachment snapshots unavailable: [IMAGE#1]')
      expect(request).not.toContain('lost.png')
      expect(request).not.toContain(lost.id)
      expect(request).not.toContain(f.root)
      expect(request).toContain('original note')
      expect(request).toContain(`ref-${attachmentIds[1]}`)
      expect(request).toContain(`Native attachment: ${attachmentIds[3]}`)
      expect(request.match(/"type":"image"/g)).toHaveLength(1)
      const manifest = JSON.parse(request)[0].content[1].text.split('\n')[1]
      expect(JSON.parse(manifest)).toMatchObject([
        { name: 'kept.png', label: '[IMAGE#2]', content: 'native', snapshotReference: { sourceMessageId: 'message-1', referenceId: `ref-${attachmentIds[1]}` } },
        { name: 'notes.txt', label: '[FILE#1]' },
        { name: 'book.pdf', label: '[FILE#2]', content: 'native' },
      ])
      expect(f.repository.persistence!.get(lost.storedPath)?.state).toBe('unavailable')
      expect(() => f.service.getInputMetadata([lost.id], conversationId)).toThrow(expect.objectContaining({ code: 'ATTACHMENT_NOT_FOUND' }))
      if (id === 'follow')
        await f.reopen()
    }
    await expect(validate('different-conversation')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    const registered = f.repository.persistence!.get(lost.storedPath)!
    await writeFile(lost.storedPath, Buffer.alloc(bytes.length, 1))
    const replaced = await send('wrong-bytes')
    expect(await replaced.result()).toMatchObject({ stopReason: 'error', errorMessage: 'RESOURCE_MATERIALIZATION_FAILED' })
    expect(f.repository.persistence!.get(lost.storedPath)).toEqual(registered)
    await writeFile(lost.storedPath, bytes)
    for (const id of ['after-repair', 'one-more']) {
      await send(id)
      const request = requests.at(-1)!
      expect(request).toContain(`New question: ${id}`)
      expect(request).toContain('lost.png')
      expect(request.match(/"type":"image"/g)).toHaveLength(2)
      expect(request).not.toContain('Historical attachment snapshots unavailable')
      expect(f.repository.persistence!.get(lost.storedPath)).toEqual({ ...registered, state: 'ready' })
    }
    await unlink(lost.storedPath)
    await writeFile(prepared.bindings[1]!.storedPath, 'damaged')
    const failure = await send('damaged')
    expect(await failure.result()).toMatchObject({ stopReason: 'error', errorMessage: 'RESOURCE_MATERIALIZATION_FAILED' })
    expect(requests).toHaveLength(5)
    expect(old.buddyInput.attachmentIds).toEqual(attachmentIds)
    expect(f.database.prepare('SELECT count(*) AS count FROM file_references').get()?.count).toBe(4)
  })

  it('does not promote reappearing legacy bytes without a registered digest', async () => {
    const f = await setup()
    message(f.database)
    const path = join(f.root, 'legacy.txt')
    f.database.exec(`UPDATE storage_profile SET authority = 'legacy_jsonl', migration_state = 'pending'`)
    f.repository.create({ id: 'legacy', messageId: 'message-1', conversationId: 'conversation-1', draftId: null, storedPath: path, name: 'legacy.txt', sizeBytes: 4, mimeType: 'text/plain', createdAt: new Date().toISOString() })
    f.repository.persistence!.adopt({ path, sizeBytes: 4, sha256: null })
    f.database.exec(`UPDATE storage_profile SET authority = 'sqlite', migration_state = 'ready'`)
    await writeFile(path, 'data')
    const input = createBuddyInputReference({ messageId: 'message-1', attachmentIds: ['legacy'], prompt: 'Earlier text', images: [] })
    const result = await recoverMissingHistoryInput(input, f.service, 'conversation-1')
    expect(result).toMatchObject({ input: { attachmentIds: [], prompt: 'Earlier text' }, notice: expect.stringContaining('unavailable: [FILE#1]') })
    expect(f.repository.persistence!.get(path)).toMatchObject({ state: 'unavailable', sha256: null })
    await expect(f.service.readSnapshotBytes('legacy', 'conversation-1')).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
  })

  it('refuses even matching bytes behind a second link or a lost message binding', async () => {
    const f = await setup()
    const { prepared, record, target } = await prepare(f)
    message(f.database)
    bind(f.database, target, record.id)
    await prepared.commit()
    const input = createBuddyInputReference({ messageId: 'message-1', attachmentIds: [record.id], prompt: 'Earlier text', images: [] })
    const persistence = f.repository.persistence!
    persistence.unavailable(target)
    const other = join(f.root, 'second-link')
    await link(target, other)
    await expect(recoverMissingHistoryInput(input, f.service, 'conversation-1')).rejects.toMatchObject({ code: 'ATTACHMENT_INVALID' })
    expect(persistence.get(target)?.state).toBe('unavailable')
    await unlink(other)
    f.database.prepare('DELETE FROM file_references WHERE binding_id = ?').run(record.id)
    await expect(recoverMissingHistoryInput(input, f.service, 'conversation-1')).rejects.toThrow('FILE_SOURCE_CHANGED')
    expect(persistence.get(target)?.state).toBe('unavailable')
  })

  it('rejects a late binding after the source owner or actor changes', async () => {
    const fixture = await setup()
    const { record, prepared, target } = await prepare(fixture)
    message(fixture.database)
    fixture.database.prepare('UPDATE attachments SET draft_id = \'other\' WHERE id = ?').run(record.id)
    expect(() => withTransaction(fixture.database, () => bind(fixture.database, target, record.id))).toThrow('FILE_SOURCE_CHANGED')
    fixture.database.prepare('UPDATE attachments SET draft_id = \'draft-1\' WHERE id = ?').run(record.id)
    fixture.database.exec('UPDATE storage_actors SET state = \'revoked\'')
    expect(() => withTransaction(fixture.database, () => bind(fixture.database, target, record.id))).toThrow('FILE_PREPARATION_IDENTITY_CHANGED')
    await prepared.rollback()
  })

  it.each([false, true])('retains unknown outcomes until reopen determines persisted ownership: committed=%s', async (committed) => {
    const fixture = await setup()
    const { record, prepared, target } = await prepare(fixture)
    const unknown = join(dirname(record.storedPath), 'unknown.bin')
    await writeFile(unknown, 'not in catalog')
    if (committed) {
      message(fixture.database)
      withTransaction(fixture.database, () => bind(fixture.database, target, record.id))
    }
    await prepared.retain()
    expect((await fixture.service.reconcileStorage()).removedOrphanFiles).toBe(0)
    expect((await readFile(target)).toString()).toBe('source bytes')
    await fixture.reopen()
    await fixture.service.reconcileStorage()
    expect(fixture.repository.persistence!.get(target)?.state).toBe(committed ? 'ready' : 'deleted')
    expect(fixture.repository.persistence!.get(record.storedPath)?.state).toBe(committed ? 'deleted' : 'ready')
    expect((await readFile(unknown)).toString()).toBe('not in catalog')
  })

  it('keeps references and reports missing and damaged inputs across reconciliation batches', async () => {
    const { database, repository, service } = await setup()
    const records = []
    for (let i = 0; i < 3; i++) {
      records.push(...await service.registerUploads(`draft-${i}`, Array.from({ length: 12 }, (_, j) => ({
        name: `${i}-${j}.txt`,
        bytes: Buffer.from('valid'),
        mimeType: 'text/plain',
      }))))
    }
    const missing = [records[0]!, records.at(-1)!]
    const damaged = [records[2]!, records.at(-3)!]
    for (const file of missing) await unlink(file.storedPath)
    for (const file of damaged) await writeFile(file.storedPath, 'shortened')
    const expected = {
      missingAttachmentIds: missing.map(item => item.id).sort(),
      invalidAttachmentIds: damaged.map(item => item.id).sort(),
      removedOrphanFiles: 0,
    }
    expect(await service.reconcileStorage()).toEqual(expected)
    expect(await service.reconcileStorage()).toEqual(expected)
    expect(database.prepare('SELECT COUNT(*) AS n FROM file_references').get()?.n).toBe(records.length)
    for (const record of records) {
      const state = missing.includes(record) || damaged.includes(record) ? 'unavailable' : 'ready'
      expect(repository.persistence!.get(record.storedPath)?.state).toBe(state)
    }
  })

  it('rejects an incomplete migrated catalogue before collecting unreferenced files', async () => {
    const { database, service, repository } = await setup()
    const file = await service.registerUploads('draft', [{ name: 'owned.txt', bytes: Buffer.from('keep'), mimeType: 'text/plain' }])
    repository.removeDraft(file[0]!.id)
    database.exec(`DROP TRIGGER attachments_file_ready_insert;
      INSERT INTO attachments (id, draft_id, stored_path, name, mime_type, size_bytes, created_at)
        VALUES ('partial', 'draft', 'not-catalogued', 'test.txt', 'text/plain', 1, '2026-01-01')`)
    await expect(service.reconcileStorage()).rejects.toThrow('ATTACHMENT_CATALOG_INCOMPLETE')
    expect(await readFile(file[0]!.storedPath, 'utf8')).toBe('keep')
  })

  it('recovers a deletion claim after unlink without allowing references or path reuse', async () => {
    const fixture = await setup()
    const record = await fixture.upload()
    const persistence = fixture.repository.persistence!
    fixture.repository.removeDraft(record.id)
    const claimed = persistence.claim(record.storedPath)!
    expect(claimed.state).toBe('deleting')
    expect(() => persistence.reference(claimed.id, { kind: 'export', ownerId: 'export-1', bindingId: 'download' })).toThrow('FILE_NOT_READY')
    await unlink(record.storedPath)
    await fixture.reopen()
    await fixture.service.reconcileStorage()
    expect(fixture.repository.persistence!.get(record.storedPath)?.state).toBe('deleted')
    expect(() => fixture.repository.persistence!.prepare({ operationId: 'new', availableBytes: 100, stagingDirectory: join(fixture.root, 'staging'), ownerInstance: 'new', kind: 'import', targetOwnerId: 'draft-2', path: record.storedPath, sizeBytes: 12 })).toThrow()
  })

  it('projects retained snapshots without reading bodies and checks same-size changes only on exact delivery', async () => {
    const f = await setup()
    message(f.database)
    const archive = Buffer.alloc(5807129, 65)
    const text = Buffer.alloc(63897, 66)
    const records = await f.service.registerUploads('draft-1', [
      { name: 'guide.zip', mimeType: 'application/zip', bytes: archive },
      { name: 'notes.md', mimeType: 'text/markdown', bytes: text },
    ])
    const prepared = await f.service.prepareMessageAttachments({ attachmentIds: records.map(item => item.id), conversationId: 'conversation-1', draftId: 'draft-1', messageId: 'message-1' })
    withTransaction(f.database, () => prepared.bindings.forEach(item => bind(f.database, item.storedPath, item.id)))
    await prepared.commit()
    let readBytes = 0
    const readBoundedFile = boundedFile.readBoundedFile
    vi.spyOn(boundedFile, 'readBoundedFile').mockImplementation(async (...args) => {
      const bytes = await readBoundedFile(...args)
      readBytes += bytes.length
      return bytes
    })
    const service = new AttachmentService({ paths: f.paths, repository: f.repository, readFile: (async (path: string) => {
      const bytes = await readFile(path)
      readBytes += bytes.length
      return bytes
    }) as typeof readFile })
    cleanups.push(() => service.dispose())
    const ids = prepared.bindings.map(item => item.id)
    const reference = createBuddyInputReference({ messageId: 'message-1', prompt: 'Inspect', attachmentIds: ids, images: [] })
    const history = [createBuddyInputReferenceMessage(reference, 1)]
    const materializer = new PiRequestMaterializer({
      convertToLlm,
      hasPendingInput: () => false,
      streamFunction: () => { throw new Error('offline') },
      onRequest: () => {},
      getInputMetadata: keys => service.getInputMetadata(keys, 'conversation-1'),
      materializeInput: async input => [{ type: 'text', text: await service.materializeInputResources(input, 'conversation-1', undefined) }],
    })
    const project = () => materializer.convert([...history, { role: 'user', content: 'continue', timestamp: 2 }], {
      id: 'test',
      name: 'test',
      api: 'openai-completions',
      provider: 'fixture',
      baseUrl: 'https://example.test',
      contextWindow: 128000,
      maxTokens: 8192,
      input: ['text'],
      reasoning: false,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    })
    const updates = vi.spyOn(Hash.prototype, 'update')
    expect(JSON.stringify(await project())).toContain('guide.zip')
    expect(readBytes).toBe(0)
    expect((await service.readSnapshotBytes(ids[0]!, 'conversation-1')).equals(archive)).toBe(true)
    expect(await service.readText(ids[1]!, null, 'conversation-1')).toBe(text.toString())
    expect(readBytes).toBe(archive.length + text.length)
    readBytes = 0
    const target = prepared.bindings[0]!.storedPath
    await writeFile(target, Buffer.alloc(archive.length, 67))
    expect(JSON.stringify(await project())).toContain('notes.md')
    expect(readBytes).toBe(0)
    const replaced = await service.readSnapshotBytes(ids[0]!, 'conversation-1')
    expect(replaced[0]).toBe(67)
    expect(updates.mock.calls).toHaveLength(0)
    const signal = new AbortController().signal
    const delivery = await service.prepareSnapshotDelivery(ids[0]!, 'conversation-1', signal)
    await expect(delivery.read(signal)).rejects.toMatchObject({ code: 'ATTACHMENT_INVALID' })
    expect(updates.mock.calls.map(([chunk]) => Buffer.byteLength(chunk))).toEqual([archive.length])
    expect(f.repository.persistence!.get(target)?.state).toBe('unavailable')
    await expect(service.materializeInputResources(reference, 'conversation-1', undefined)).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
  })

  it('protects active reads and marks truncated originals unavailable while retaining references', async () => {
    const fixture = await setup()
    const record = await fixture.upload()
    let release!: () => void
    let reading!: () => void
    const started = new Promise<void>((resolve) => {
      reading = resolve
    })
    const waiting = new Promise<void>((resolve) => {
      release = resolve
    })
    const service = new AttachmentService({ paths: fixture.paths, repository: fixture.repository, readFile: (async (path: string) => {
      reading()
      await waiting
      return readFile(path)
    }) as typeof readFile })
    const pending = service.preparePrompt([record.id], '', null, 'draft-1')
    await started
    expect(await service.release([record.id])).toEqual([])
    release()
    await pending
    await service.dispose()
    await writeFile(record.storedPath, 'short')
    await expect(fixture.service.readText(record.id, 'draft-1', null)).rejects.toMatchObject({ code: 'ATTACHMENT_INVALID' })
    expect(fixture.repository.persistence!.get(record.storedPath)?.state).toBe('unavailable')
    expect(fixture.database.prepare('SELECT count(*) AS count FROM file_references').get()?.count).toBe(1)
    expect(fixture.repository.findById(record.id)).not.toBeNull()
  })

  it('cleans only cataloged interrupted publications and never adopts partial bytes as ready', async () => {
    const fixture = await setup()
    const path = join(fixture.paths.draftAttachments('interrupted'), 'partial.txt')
    await mkdir(dirname(path), { recursive: true })
    const prepared = fixture.repository.persistence!.prepare({ operationId: 'interrupted', availableBytes: 100, stagingDirectory: join(fixture.root, 'staging'), ownerInstance: 'old', kind: 'import', targetOwnerId: 'interrupted', path, sizeBytes: 12 })
    await mkdir(dirname(prepared.temporaryPath!), { recursive: true })
    await writeFile(prepared.temporaryPath!, 'partial')
    await expect(fixture.service.reconcileStorage()).resolves.toMatchObject({ removedOrphanFiles: 1 })
    expect(fixture.repository.persistence!.get(path)?.state).toBe('deleted')
    await expect(readFile(prepared.temporaryPath!)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('copies a draft into independently owned bytes in the caller transaction', async () => {
    const fixture = await setup()
    const source = await fixture.upload()
    const prepared = await fixture.service.prepareDraftCopy({ sourceDraftId: 'draft-1', targetDraftId: 'draft-2', attachmentIds: [source.id] })
    const target = prepared.records[0]!
    expect(target.id).not.toBe(source.id)
    expect(target.storedPath).not.toBe(source.storedPath)
    expect(fixture.repository.findById(target.id)).toBeNull()
    expect(await fixture.service.release([source.id])).toEqual([])
    expect(() => withTransaction(fixture.database, () => {
      prepared.validate()
      fixture.repository.create(target)
      throw new Error('draft command rolled back')
    })).toThrow('draft command rolled back')
    expect(fixture.repository.findById(target.id)).toBeNull()
    withTransaction(fixture.database, () => {
      prepared.validate()
      fixture.repository.create(target)
    })
    await prepared.commit()
    expect(await fixture.service.release([source.id])).toEqual([source.id])
    expect((await readFile(target.storedPath)).toString()).toBe('source bytes')
    expect(fixture.database.prepare('SELECT kind, owner_id FROM file_references').all()).toEqual([{ kind: 'draft', owner_id: 'draft-2' }])
  })

  it('leaves an uncertain draft copy protected until the reopened owner can verify its reference', async () => {
    const fixture = await setup()
    const source = await fixture.upload()
    const prepared = await fixture.service.prepareDraftCopy({ sourceDraftId: 'draft-1', targetDraftId: 'draft-2', attachmentIds: [source.id] })
    const target = prepared.records[0]!
    await prepared.retain()
    expect(await fixture.service.release([source.id])).toEqual([])
    await fixture.reopen()
    await fixture.service.reconcileStorage()
    expect(fixture.repository.persistence!.get(source.storedPath)?.state).toBe('ready')
    expect(fixture.repository.persistence!.get(target.storedPath)?.state).toBe('deleted')
  })
})
