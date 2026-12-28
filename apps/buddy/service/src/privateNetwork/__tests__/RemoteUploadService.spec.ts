import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createBuddyUserContent } from '../../../../shared/conversation/buddyUserContent'
import { DEFAULT_NETWORK_PERMISSIONS } from '../../../../shared/permissions/networkPermissions'
import { REMOTE_UPLOAD_POLICY } from '../../../../shared/privateNetwork/uploads'
import { DEFAULT_RUNTIME_PREFERENCES } from '../../../../shared/runtime/runtimePreferences'
import { startBuddyService } from '../../BuddyService'
import { ComposerDraftService } from '../../chat/ComposerDraftService'
import { CommandAdmissionService, createLocalCommandPrincipal } from '../../commands/CommandAdmissionService'
import { SqliteRunEventLog } from '../../events/SqliteRunEventLog'
import { createRpcRuntimePlatform } from '../../platform/createRpcRuntimePlatform'
import { ProductContentReferences } from '../../productProtocol/ProductContentReferences'
import { ProductReadViews } from '../../productProtocol/ProductReadViews'
import { createServiceConnection } from '../../rpc/__tests__/serviceConnectionHarness'
import { seedSqliteRun } from '../../storage/__tests__/sqliteRunFixture'
import { createAttachmentPersistenceRepository } from '../../storage/attachmentPersistenceRepository'
import { createAttachmentRepository } from '../../storage/attachmentRepository'
import { createChatQueueRepository } from '../../storage/chatQueueRepository'
import { createComposerDraftRepository } from '../../storage/composerDraftRepository'
import { createConversationRepository } from '../../storage/conversationRepository'
import { openBuddyMigrationCandidate } from '../../storage/database'
import { RemoteUploadService } from '../RemoteUploadService'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'lexora-upload-'))
  const database = openBuddyMigrationCandidate({ databasePath: join(root, 'buddy.sqlite3') })
  database.exec('UPDATE storage_profile SET authority = \'sqlite\', migration_state = \'ready\'')
  const repository = createComposerDraftRepository(database)
  const draft = repository.open({ draftId: 'draft', scope: { kind: 'task', draftId: 'draft', spaceId: null }, initialContent: createBuddyUserContent('保留输入'), initialExecutionConfig: { approvalPolicy: 'policy', executionProfile: 'read_only' }, initialModelSelection: null, now: new Date().toISOString() })
  const drafts = new ComposerDraftService(repository, async () => {})
  const local = createLocalCommandPrincipal(database)
  let active = true
  const principal = { actorId: local.actorId, assertAuthenticated: () => {
    if (!active)
      throw new Error('REVOKED')
    local.assertAuthenticated()
  } }
  const admission = new CommandAdmissionService({ database, principal, sourceInstanceId: 'instance' })
  let service = new RemoteUploadService({ database, root, instanceId: 'instance', drafts })
  const commands = () => service.commands(principal, admission)
  const envelope = (commandId: string, intent: unknown) => ({ dataGeneration: database.prepare('SELECT data_generation FROM storage_profile').get()!.data_generation, expectedServiceInstanceId: 'instance', commandId, intent })
  const create = async (bytes: Uint8Array, id = 'create') => {
    const result = await commands().execute('uploads.create', envelope(id, { draftId: 'draft', expectedRevision: repository.findById('draft')!.revision, file: { name: '示例.txt', mimeType: 'text/plain', sizeBytes: bytes.length, sha256: hash(bytes) } }))
    return String(result.receipt.result.uploadId)
  }
  const stage = (file: { name: string, mimeType: string, sizeBytes: number, sha256: string }) => commands().execute('uploads.stage', envelope(`stage-${file.name}`, { inputId: 'mobile-input', file }))
  const server = createServer((request, response) => {
    void service.bytes(request, response, principal).catch((error) => {
      response.statusCode = 409
      response.end(JSON.stringify({ error: error.code ?? error.message }))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address() as { port: number }
  const put = async (id: string, bytes: Uint8Array, start: number, total: number, digest = hash(bytes)) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/v1/uploads/${id}`, { method: 'PUT', headers: { 'Content-Range': `bytes ${start}-${start + bytes.length - 1}/${total}`, 'Content-Length': String(bytes.length), 'X-Content-SHA256': digest }, body: Buffer.from(bytes) })
    return { status: response.status, body: await response.json() }
  }
  const restart = async () => {
    await service.close()
    createAttachmentPersistenceRepository(database).recover('next')
    service = new RemoteUploadService({ database, root, instanceId: 'next', drafts })
  }
  cleanups.push(async () => {
    await service.close()
    await admission.dispose()
    await drafts.dispose()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    database.close()
    await rm(root, { recursive: true, force: true })
  })
  return { root, database, repository, draft, commands, envelope, create, stage, put, restart, service: () => service, revoke: () => active = false }
}

async function reopenCore(f: Awaited<ReturnType<typeof fixture>>, baseUrl = 'http://127.0.0.1:1/v1') {
  await f.service().close()
  const peer = createServiceConnection()
  const events = new SqliteRunEventLog({ database: f.database })
  cleanups.push(async () => {
    await events.close()
    peer.close()
  })
  for (const method of ['extensions.agent.list', 'extensions.skills.list', 'host.extensions.shells.list'])
    peer.client.onRequest(method, () => [])
  peer.client.onRequest('host.networkPermissions.get', () => DEFAULT_NETWORK_PERMISSIONS)
  peer.client.onRequest('host.images.preferences', () => ({}))
  peer.client.onRequest('host.runtimePreferences.get', () => ({ ...DEFAULT_RUNTIME_PREFERENCES, cacheWarming: 'off' }))
  peer.client.onRequest('host.credentials.list', () => ({ ok: true, providers: [] }))
  peer.client.onRequest('host.credentials.read', () => ({ ok: true, value: null }))
  const core = await startBuddyService({ buddyHome: f.root, database: f.database, serviceInstanceId: 'instance', productIdentity: { serviceId: 'test-service', profileId: 'test-profile' }, eventLog: events, platform: createRpcRuntimePlatform(peer.server), builtinSkillsDirectories: [] })
  cleanups.push(() => core.dispose())
  core.connectClient('management', peer.server)
  await peer.client.request('providers.createCustom', { id: 'offline', displayName: 'Offline', api: 'openai-completions', authentication: 'none', baseUrl, enabled: true, models: [{ id: 'offline-model', name: 'Offline model' }] })
  const scope = { conversationId: 'task-1', branchId: 'branch-task-1' }
  const executionConfig = { approvalPolicy: 'policy', executionProfile: 'workspace_write' } as const
  createConversationRepository(f.database).create({ id: scope.conversationId, branchId: scope.branchId, title: null, spaceId: null, createdAt: new Date().toISOString(), ...executionConfig })
  return { commands: core.commands!, scope, executionConfig }
}

describe('durable remote uploads', () => {
  it('acknowledges exact chunks, resumes only the proven prefix, and publishes the same immutable resource on replay', async () => {
    const f = await fixture()
    const bytes = Buffer.from('first second')
    const id = await f.create(bytes)
    expect(await f.put(id, bytes.subarray(0, 6), 0, bytes.length)).toMatchObject({ status: 200, body: { confirmedBytes: 6 } })
    expect(await f.put(id, bytes.subarray(0, 6), 0, bytes.length)).toMatchObject({ status: 200, body: { confirmedBytes: 6 } })
    expect((await f.put(id, Buffer.from('other '), 0, bytes.length)).status).toBe(409)
    const path = String(f.database.prepare('SELECT temporary_path FROM managed_files').get()!.temporary_path)
    await appendFile(path, 'unconfirmed')
    await f.restart()
    expect(await f.commands().get(id)).toMatchObject({ state: 'receiving', confirmedBytes: 6 })
    expect(await readFile(path, 'utf8')).toBe('first ')
    expect((await f.put(id, bytes.subarray(6), 6, bytes.length)).status).toBe(200)
    const envelope = f.envelope('complete', { uploadId: id })
    const ready = await f.commands().execute('uploads.complete', envelope)
    expect(ready.receipt.decision).toBe('accepted')
    expect(await f.commands().execute('uploads.complete', envelope)).toEqual({ created: false, receipt: ready.receipt })
    expect(await f.commands().get(id)).toMatchObject({ state: 'ready', contentVersion: hash(bytes) })
    expect(f.database.prepare('SELECT state FROM file_preparations').get()!.state).toBe('settled')
    expect(createAttachmentPersistenceRepository(f.database).listCandidatePaths()).toEqual([])
  })

  it('stages input attachments without creating or modifying a composer draft and releases cancelled bytes', async () => {
    const f = await fixture()
    const before = f.repository.findById('draft')
    const bytes = Buffer.from('Local input attachment 😀')
    const request = f.envelope('stage-local', { inputId: 'local-input', file: { name: 'local.txt', mimeType: 'text/plain', sizeBytes: bytes.length, sha256: hash(bytes) } })
    const created = await f.commands().execute('uploads.stage', request)
    const id = String(created.receipt.result.uploadId)
    expect(await f.commands().execute('uploads.stage', request)).toEqual({ created: false, receipt: created.receipt })
    expect((await f.put(id, bytes, 0, bytes.length)).status).toBe(200)
    await f.commands().execute('uploads.complete', f.envelope('complete-local', { uploadId: id }))
    const ready = await f.commands().get(id)
    expect(ready).toMatchObject({ state: 'ready', inputId: 'local-input', confirmedBytes: bytes.length, contentVersion: hash(bytes) })
    expect(ready.attachmentId).toBeTruthy()
    const owner = createLocalCommandPrincipal(f.database).actorId
    const ownViews = new ProductReadViews(f.database, owner, new ProductContentReferences(f.database, owner))
    const otherViews = new ProductReadViews(f.database, 'another-device', new ProductContentReferences(f.database, 'another-device'))
    expect(ownViews.resource(`attachment:${ready.attachmentId}`)).toMatchObject({ availability: 'ready' })
    expect(otherViews.resource(`attachment:${ready.attachmentId}`)).toBeNull()
    expect(() => f.repository.open({ ...f.draft, draftId: ready.draftId, scope: { kind: 'task', draftId: ready.draftId, spaceId: null }, initialContent: createBuddyUserContent('collision'), initialModelSelection: null, initialExecutionConfig: f.draft.executionConfig, now: new Date().toISOString() })).toThrow('draft revision conflicts')
    expect(f.repository.findById('draft')).toEqual(before)
    expect(f.database.prepare('SELECT count(*) AS count FROM composer_drafts').get()).toEqual({ count: 1 })
    expect(f.database.prepare('SELECT draft_id FROM composer_resources WHERE id = ?').get(ready.resourceId)).toEqual({ draft_id: ready.draftId })
    const forbidden = await f.commands().execute('uploads.adopt', f.envelope('wrong-adoption', { uploadId: id, draftId: 'draft', expectedRevision: 0 }))
    expect(forbidden.receipt).toMatchObject({ decision: 'rejected', errorCode: 'DRAFT_CONFLICT' })
    await f.commands().execute('uploads.cancel', f.envelope('cancel-local', { uploadId: id }))
    f.service().sweep()
    expect(createAttachmentRepository(f.database).findById(ready.attachmentId!)).toBeNull()
    expect(f.database.prepare('SELECT id FROM composer_resources WHERE id = ?').get(ready.resourceId)).toBeUndefined()
    expect(f.repository.findById('draft')).toEqual(before)
  })

  it('adopts staged ZIP and uncommon binary MIME files into the submitted queue item without changing bytes', async () => {
    const f = await fixture()
    const files = [
      { name: 'empty.zip', mimeType: 'application/zip', bytes: Buffer.from(`504b0506${'00'.repeat(18)}`, 'hex') },
      { name: 'scan.fits', mimeType: 'image/fits', bytes: Buffer.from([0, 255, 128, 13, 10, 0]) },
    ]
    const ready = []
    for (const { name, mimeType, bytes } of files) {
      const staged = await f.stage({ name, mimeType, sizeBytes: bytes.length, sha256: hash(bytes) })
      const id = String(staged.receipt.result.uploadId)
      expect(await f.put(id, bytes, 0, bytes.length)).toMatchObject({ status: 200, body: { confirmedBytes: bytes.length } })
      const complete = await f.commands().execute('uploads.complete', f.envelope(`complete-${name}`, { uploadId: id }))
      expect(complete.receipt).toMatchObject({ decision: 'accepted', result: { contentVersion: hash(bytes) } })
      const upload = await f.commands().get(id)
      expect(upload).toMatchObject({ state: 'ready', inputId: 'mobile-input' })
      ready.push(upload)
    }
    const { commands, scope, executionConfig } = await reopenCore(f)
    seedSqliteRun(f.database, 'stopped-run', { conversationId: scope.conversationId })
    f.database.prepare('UPDATE runs SET status = \'cancelled\' WHERE id = ?').run('stopped-run')
    const input = {
      inputId: 'mobile-input',
      scope: { kind: 'conversation_branch', ...scope },
      content: { ...createBuddyUserContent('Keep these originals'), panelResourceIds: ready.map(({ resourceId }) => resourceId!) },
      executionConfig,
      modelSelection: { providerId: 'offline', modelId: 'offline-model', reasoning: null, serviceTier: null },
    }
    const envelope = f.envelope('submit-binary', { operation: 'enqueue', input })
    const accepted = await commands.input.execute('chat.submitInput', envelope)
    expect(accepted.receipt).toMatchObject({ decision: 'accepted', target: scope })
    expect(await commands.input.execute('chat.submitInput', envelope)).toEqual({ created: false, receipt: accepted.receipt })
    const queueId = accepted.receipt.target.queueId
    expect(createChatQueueRepository(f.database).list(scope)).toMatchObject([{ id: queueId, attachments: files.map(({ name, mimeType, bytes }) => ({ name, mimeType, sizeBytes: bytes.length })) }])
    for (const [index, upload] of ready.entries()) {
      expect(await commands.uploads.get(upload.uploadId)).toMatchObject({ state: 'adopted' })
      const attachment = createAttachmentRepository(f.database).findById(upload.attachmentId!)!
      expect(attachment.draftId).toBe(queueId)
      expect(await readFile(attachment.storedPath)).toEqual(files[index]!.bytes)
    }
  })

  it('delivers a staged mobile attachment to the current run once, without a desktop draft', async () => {
    const f = await fixture()
    const bytes = Buffer.from('Supplemental notes')
    const staged = await f.stage({ name: 'notes.txt', mimeType: 'text/plain', sizeBytes: bytes.length, sha256: hash(bytes) })
    const uploadId = String(staged.receipt.result.uploadId)
    expect((await f.put(uploadId, bytes, 0, bytes.length)).status).toBe(200)
    await f.commands().execute('uploads.complete', f.envelope('complete-notes', { uploadId }))
    const ready = await f.commands().get(uploadId)

    let streaming = false
    const provider = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders()
      streaming = true
    })
    provider.listen(0, '127.0.0.1')
    await once(provider, 'listening')
    cleanups.push(async () => {
      provider.closeAllConnections()
      await new Promise<void>(resolve => provider.close(() => resolve()))
    })
    const { commands, scope, executionConfig } = await reopenCore(f, `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1`)
    const input = { inputId: 'initial-input', scope: { kind: 'conversation_branch', ...scope }, executionConfig, modelSelection: { providerId: 'offline', modelId: 'offline-model', reasoning: null, serviceTier: null }, content: createBuddyUserContent('Start the task') }
    const started = await commands.input.execute('chat.submitInput', f.envelope('start', { operation: 'start', input }))
    const runId = String(started.receipt.target.runId)
    await expect.poll(() => streaming).toBe(true)
    const envelope = f.envelope('supplement', { operation: 'enqueue', delivery: { mode: 'current', actorId: 'default', target: { runId, rootRunId: runId } }, input: { ...input, inputId: 'mobile-input', content: { ...createBuddyUserContent('See attached notes'), panelResourceIds: [ready.resourceId] } } })
    const accepted = await commands.input.execute('chat.submitInput', envelope)
    expect(accepted.receipt).toMatchObject({ decision: 'accepted', target: scope })
    const queueId = String(accepted.receipt.target.queueId)
    await expect.poll(() => f.database.prepare('SELECT state, run_id FROM chat_queue WHERE id = ?').get(queueId)).toEqual({ state: 'sent', run_id: runId })
    expect(await commands.input.execute('chat.submitInput', envelope)).toEqual({ created: false, receipt: accepted.receipt })
    expect(await commands.uploads.get(uploadId)).toMatchObject({ state: 'adopted' })
    const attachment = createAttachmentRepository(f.database).findById(ready.attachmentId!)!
    expect(attachment).toMatchObject({ messageId: queueId, draftId: null })
    expect(await readFile(attachment.storedPath)).toEqual(bytes)
  })

  it('reserves opaque files up to the total byte limit while retaining the lower limits for recognized types', async () => {
    const f = await fixture()
    const bytes = Buffer.from([0, 128, 255])
    for (const [name, mimeType, limit] of [
      ['large.zip', 'application/zip', REMOTE_UPLOAD_POLICY.maxBytes],
      ['large.txt', 'text/plain; charset=utf-8', REMOTE_UPLOAD_POLICY.textBytes],
      ['large.png', 'IMAGE/PNG', REMOTE_UPLOAD_POLICY.mediaBytes],
    ] as const) {
      await expect(f.stage({ name, mimeType, sizeBytes: limit + 1, sha256: hash(bytes) })).rejects.toThrow()
    }
    expect(f.database.prepare('SELECT count(*) AS count FROM file_preparations').get()).toEqual({ count: 0 })
    const boundary = await f.stage({ name: 'boundary.zip', mimeType: 'application/zip', sizeBytes: REMOTE_UPLOAD_POLICY.maxBytes, sha256: hash(bytes) })
    expect(boundary.receipt.decision).toBe('accepted')
    expect(await f.commands().get(String(boundary.receipt.result.uploadId))).toMatchObject({ state: 'receiving', sizeBytes: REMOTE_UPLOAD_POLICY.maxBytes, confirmedBytes: 0 })
  })

  it('never publishes binary content with a mismatched digest', async () => {
    const f = await fixture()
    const bytes = Buffer.from([0, 128, 255])
    const staged = await f.stage({ name: 'data.bin', mimeType: 'application/octet-stream', sizeBytes: bytes.length, sha256: hash(Buffer.from('bad')) })
    const id = String(staged.receipt.result.uploadId)
    expect((await f.put(id, bytes, 0, bytes.length)).status).toBe(200)
    const complete = await f.commands().execute('uploads.complete', f.envelope('wrong-digest', { uploadId: id }))
    expect(complete.receipt).toMatchObject({ decision: 'rejected', errorCode: 'RESOURCE_UNAVAILABLE' })
    expect(await f.commands().get(id)).toMatchObject({ state: 'failed', resourceId: null, attachmentId: null })
  })

  it('keeps ready bytes on draft conflict and adopts once without overwriting text', async () => {
    const f = await fixture()
    const bytes = Buffer.from('attached')
    const id = await f.create(bytes)
    await f.put(id, bytes, 0, bytes.length)
    await f.commands().execute('uploads.complete', f.envelope('complete', { uploadId: id }))
    f.repository.save({ draftId: 'draft', expectedRevision: 0, content: createBuddyUserContent('新输入'), executionConfig: f.draft.executionConfig, modelSelection: null, now: new Date().toISOString() })
    const conflict = await f.commands().execute('uploads.adopt', f.envelope('stale', { uploadId: id, draftId: 'draft', expectedRevision: 0 }))
    expect(conflict.receipt).toMatchObject({ decision: 'rejected', errorCode: 'DRAFT_CONFLICT' })
    expect(await f.commands().get(id)).toMatchObject({ state: 'ready' })
    const envelope = f.envelope('adopt', { uploadId: id, draftId: 'draft', expectedRevision: 1 })
    const adopted = await f.commands().execute('uploads.adopt', envelope)
    expect(adopted.receipt).toMatchObject({ decision: 'accepted', result: { revision: 2 } })
    expect(await f.commands().execute('uploads.adopt', envelope)).toEqual({ created: false, receipt: adopted.receipt })
    expect(f.repository.findById('draft')!.content).toEqual(createBuddyUserContent('新输入'))
    const attachment = createAttachmentRepository(f.database).findById(String(adopted.receipt.result.attachmentId))!
    expect(await readFile(attachment.storedPath)).toEqual(bytes)
    await f.commands().execute('uploads.cancel', f.envelope('cancel', { uploadId: id }))
    expect(await f.commands().get(id)).toMatchObject({ state: 'adopted' })
    expect(createAttachmentPersistenceRepository(f.database).listCandidatePaths()).toEqual([])
  })

  it('rejects a corrupt confirmed prefix on restart and releases only its own file to GC', async () => {
    const f = await fixture()
    const bytes = Buffer.from('original')
    const id = await f.create(bytes)
    await f.put(id, bytes, 0, bytes.length)
    const path = String(f.database.prepare('SELECT temporary_path FROM managed_files').get()!.temporary_path)
    await writeFile(path, 'corrupt!')
    await f.restart()
    await expect(f.commands().get(id)).rejects.toThrow('RESOURCE_UNAVAILABLE')
    expect(await f.commands().get(id)).toMatchObject({ state: 'failed' })
    expect(createAttachmentPersistenceRepository(f.database).listCandidatePaths()).toEqual([f.database.prepare('SELECT path FROM managed_files').get()!.path])
    expect(f.database.prepare('SELECT reserved_bytes FROM file_preparations').get()!.reserved_bytes).toBe(0)
  })

  it('keeps bytes but confirms no prefix if the chunk transaction fails', async () => {
    const f = await fixture()
    const bytes = Buffer.from('transaction')
    const id = await f.create(bytes)
    f.database.exec('CREATE TRIGGER fail_chunk BEFORE INSERT ON remote_upload_chunks BEGIN SELECT RAISE(ABORT, \'fixture\'); END')
    expect((await f.put(id, bytes, 0, bytes.length)).status).toBe(409)
    expect(f.database.prepare('SELECT confirmed_bytes FROM remote_uploads').get()!.confirmed_bytes).toBe(0)
    f.database.exec('DROP TRIGGER fail_chunk')
    await f.restart()
    expect(await f.commands().get(id)).toMatchObject({ confirmedBytes: 0 })
    expect((await f.put(id, bytes, 0, bytes.length)).status).toBe(200)
  })

  it('bounds reservations, rejects foreign owners and refuses acceptance after authorization loss', async () => {
    const f = await fixture()
    const bytes = Buffer.from('small')
    const ids = await Promise.all([0, 1, 2, 3].map(index => f.create(bytes, `create-${index}`)))
    await expect(f.create(bytes, 'overflow')).rejects.toThrow('LIMIT_EXCEEDED')
    const reservation = f.database.prepare('SELECT SUM(reserved_bytes) AS bytes FROM file_preparations WHERE state = \'preparing\'').get()!.bytes
    expect(reservation).toBe(20)
    await f.commands().execute('uploads.cancel', f.envelope('cancel', { uploadId: ids[0] }))
    await f.create(bytes, 'replacement')
    f.revoke()
    expect((await f.put(ids[1]!, bytes, 0, bytes.length)).status).toBe(409)
    await expect(f.commands().execute('uploads.complete', f.envelope('revoked', { uploadId: ids[1] }))).rejects.toThrow()
    expect(f.database.prepare('SELECT 1 FROM command_receipts WHERE command_id = \'revoked\'').get()).toBeUndefined()
  })
})
