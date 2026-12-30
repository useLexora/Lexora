import type { BackupScope } from '../../../../shared/storage/backupScope'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { copySnapshot } from '../../../../platform/storage/copySnapshot'
import { extractSnapshotFiles } from '../../../../platform/storage/extractSnapshotFiles'
import { createBuddyUserContent } from '../../../../shared/conversation/buddyUserContent'
import { deviceBearer } from '../../../../shared/privateNetwork/pairing'
import { backupScopes } from '../../../../shared/storage/backupScope'
import { AutomationService } from '../../automations/AutomationService'
import { installDeliveryCapture } from '../../delivery/captureDelivery'
import { DeviceAuthorizationService } from '../../privateNetwork/DeviceAuthorizationService'
import { createAttachmentPersistenceRepository } from '../attachmentPersistenceRepository'
import { createAttachmentRepository } from '../attachmentRepository'
import { createAutomationRepositories } from '../automationRepository'
import { CommandCommitter } from '../CommandCommitter'
import { createComposerDraftRepository } from '../composerDraftRepository'
import { openBuddyDatabase, openBuddyMigrationCandidate } from '../database'
import { createDeliveryRepository } from '../deliveryRepository'
import { relocateDatabaseReferences } from '../relocateProfileReferences'
import { prepareBackupRestore } from '../restoreBackup'
import { BUDDY_MIGRATION_SCHEMA_VERSION } from '../schema'
import { openSnapshotDatabase, rewriteIsolatedSnapshotDatabase } from '../snapshotDatabase'
import { createSpaceRepository } from '../spaceRepository'
import { createStorageSnapshot, snapshotDirectory } from '../StorageSnapshots'

const directories: string[] = []
const signal = new AbortController().signal
const now = '2026-11-07T00:00:00.000Z'
function report() {}
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})
async function fixture(legacy = false) {
  const directory = await mkdtemp(join(tmpdir(), 'lexora-persistence-backup-'))
  directories.push(directory)
  const root = join(directory, 'profile')
  await mkdir(join(root, 'buddy'), { recursive: true })
  const path = join(root, 'buddy/buddy.sqlite3')
  const database = legacy ? openBuddyDatabase({ databasePath: path }) : openBuddyMigrationCandidate({ databasePath: path })
  if (!legacy)
    database.exec('UPDATE storage_profile SET authority = \'sqlite\', migration_state = \'ready\'')
  database.close()
  return { root, path, directory, open: () => openSnapshotDatabase(path), snapshot: (scopes: BackupScope[]) => createStorageSnapshot(root, randomUUID(), signal, report, undefined, { scopes, credentials: false }) }
}
const ssh = { alias: 'build', identity: 'a'.repeat(64), uid: 1000, user: 'dev', home: '/home/dev' }
function seedSpace(database: ReturnType<typeof openSnapshotDatabase>, id: string, remote: boolean) {
  const root = '/old/work'
  return createSpaceRepository(database).create({
    id,
    name: id,
    ssh: remote ? ssh : undefined,
    createdAt: now,
    memoryScope: 'space_only',
    primaryDirectory: { id: `${id}-main`, root, canonicalRoot: root, accessGrantedAt: now, resourcesTrustedAt: now },
    additionalDirectories: [],
  })
}
function seedDraft(database: ReturnType<typeof openSnapshotDatabase>, id: string) {
  return createComposerDraftRepository(database).open({ draftId: id, scope: { kind: 'task', draftId: id, spaceId: null }, initialContent: createBuddyUserContent('Keep this draft'), initialExecutionConfig: { approvalPolicy: 'policy', executionProfile: 'workspace_write' }, initialModelSelection: null, now })
}
function receipt(database: ReturnType<typeof openSnapshotDatabase>) {
  const generation = String(database.prepare('SELECT data_generation FROM storage_profile').get()!.data_generation)
  return new CommandCommitter(database).accept({ dataGeneration: generation, actorId: 'desktop-local', commandId: 'receipt', method: 'composerDrafts.save', fingerprint: 'fingerprint', fingerprintVersion: 1, sourceInstanceId: 'old-instance' }, () => ({ target: { draftId: 'saved-draft' }, result: { revision: 1 } })).receipt
}

function seedDeliveries(database: ReturnType<typeof openSnapshotDatabase>) {
  const automations = new AutomationService({ repositories: createAutomationRepositories(database) })
  const stop = installDeliveryCapture(database)
  try {
    const automation = automations.create({
      requestId: randomUUID(),
      draft: {
        name: 'Scheduled task',
        prompt: 'Example',
        spaceId: null,
        executionProfile: 'workspace_write',
        model: { mode: 'default' },
        timing: { activeFrom: null, activeUntil: null, schedule: { cadence: 'daily', kind: 'calendar', localTime: '09:30' }, timezone: 'UTC' },
      },
    })
    const delivery = createDeliveryRepository(database)
    const targets = Array.from({ length: 4 }, () => ({ targetId: randomUUID(), bindingId: randomUUID() }))
    const rule = delivery.save({ scope: 'automation', trigger: 'failed', content: 'status', enabled: true, targets, automationId: automation.id, automationRevision: automation.revision, expectedRevision: null })
    automations.block({ automationId: automation.id, expectedRevision: automation.revision, reason: 'AUTOMATION_SPACE_UNAVAILABLE' })
    const queued = delivery.queued()
    expect(queued).toHaveLength(4)
    delivery.finish(delivery.claim(queued[0]!)!.item, { status: 'unknown' })
    delivery.finish(delivery.claim(queued[1]!)!.item, { status: 'failed' })
    delivery.claim(queued[2]!)
    return rule
  }
  finally {
    stop()
    automations.dispose()
  }
}

describe('sQLite authority snapshot compatibility', () => {
  it('excludes delivery authorization and pending work from full backups and retires the local queue even on a providers-only restore', async () => {
    const f = await fixture()
    const source = f.open()
    const original = seedDeliveries(source)
    const generation = source.prepare('SELECT data_generation FROM storage_profile').get()
    source.close()
    const secret = 'buddy/secrets/message-channels/connections.credential'
    await mkdir(join(f.root, 'buddy/secrets/message-channels'), { recursive: true })
    await writeFile(join(f.root, secret), 'local-only fixture')
    const before = await readFile(f.path)
    const manifest = await f.snapshot([...backupScopes])
    expect(manifest.files.map(entry => entry.path)).not.toContain(secret)
    const extracted = join(f.directory, 'extracted')
    await extractSnapshotFiles(snapshotDirectory(f.root, manifest.id), extracted, manifest, { signal, report })
    const path = join(extracted, 'buddy/buddy.sqlite3')
    const bytes = await readFile(path)
    for (const target of original.targets) {
      expect(bytes.includes(target.targetId)).toBe(false)
      expect(bytes.includes(target.bindingId)).toBe(false)
    }
    const saved = openSnapshotDatabase(path)
    try {
      expect(saved.prepare('SELECT status, blocked_reason FROM automations').get()).toEqual({ status: 'paused', blocked_reason: null })
      expect(saved.prepare('SELECT * FROM delivery_rules').all()).toEqual([])
      expect(saved.prepare('SELECT * FROM delivery_records').all()).toEqual([])
    }
    finally { saved.close() }
    const stage = join(f.directory, 'restore')
    await prepareBackupRestore({ id: randomUUID(), kind: 'restore', source: f.root, target: f.root, phase: 'pending', createdAt: now, error: null, snapshotId: manifest.id, scopes: ['providers'], credentials: false }, stage, join(f.directory, 'location.json'), signal, report)
    const restored = openSnapshotDatabase(join(stage, 'profile/buddy/buddy.sqlite3'))
    try {
      expect(restored.prepare('SELECT data_generation FROM storage_profile').get()).not.toEqual(generation)
      expect(restored.prepare('SELECT status FROM automations').get()?.status).toBe('blocked')
      expect(restored.prepare('SELECT * FROM delivery_rules').all()).toEqual([])
      expect(restored.prepare('SELECT * FROM delivery_records').all()).toEqual([])
      const delivery = createDeliveryRepository(restored)
      delivery.recover()
      expect(delivery.enabled()).toBe(false)
      expect(delivery.queued()).toEqual([])
      expect(restored.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    }
    finally { restored.close() }
    expect((await readFile(f.path)).equals(before)).toBe(true)
    const unchanged = f.open()
    try {
      expect(createDeliveryRepository(unchanged).listRules({})).toEqual([original])
      expect(unchanged.prepare('SELECT status FROM delivery_records ORDER BY status').all().map(row => row.status)).toEqual(['failed', 'queued', 'sending', 'unknown'])
    }
    finally { unchanged.close() }
  })

  it('preserves autoincrement high water marks above JavaScript safe integers after deleted history', async () => {
    const f = await fixture()
    const source = f.open()
    source.exec('CREATE TABLE retained_sequence (id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT); INSERT INTO retained_sequence (id, value) VALUES (9007199254740993, \'deleted history\'); DELETE FROM retained_sequence')
    source.close()
    await rewriteIsolatedSnapshotDatabase(f.path, () => {})
    const rewritten = f.open()
    try {
      rewritten.exec('INSERT INTO retained_sequence (value) VALUES (\'new record\')')
      const statement = rewritten.prepare('SELECT id FROM retained_sequence')
      statement.setReadBigInts(true)
      expect(statement.get()?.id).toBe(9007199254740994n)
    }
    finally { rewritten.close() }
  })

  it('exports a selective snapshot with permanent receipts and valid identity while preserving source bytes and constraints', async () => {
    const f = await fixture()
    const source = f.open()
    const original = receipt(source)
    seedDraft(source, 'draft')
    source.close()
    const before = await readFile(f.path)
    const manifest = await f.snapshot(['providers'])
    expect(manifest.databaseVersion).toBe(BUDDY_MIGRATION_SCHEMA_VERSION)
    expect(await readFile(f.path)).toEqual(before)
    const extracted = join(f.directory, 'extracted')
    await extractSnapshotFiles(snapshotDirectory(f.root, manifest.id), extracted, manifest, { signal, report })
    const saved = openSnapshotDatabase(join(extracted, 'buddy/buddy.sqlite3'))
    try {
      expect(saved.prepare('SELECT * FROM composer_drafts').all()).toEqual([])
      expect(saved.prepare('SELECT * FROM managed_files').all()).toEqual([])
      expect(new CommandCommitter(saved).find(original)).toEqual(original)
      expect(saved.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      expect(() => saved.exec('DELETE FROM command_receipts')).toThrow('IMMUTABLE')
    }
    finally { saved.close() }
  })

  it('restores files, ownership and receipts into an isolated new generation without reactivating devices', async () => {
    const from = await fixture()
    const source = from.open()
    const original = receipt(source)
    seedDraft(source, 'saved-draft')
    seedSpace(source, 'remote', true)
    const file = join(from.root, 'buddy/drafts/saved-draft/file.txt')
    await mkdir(join(from.root, 'buddy/drafts/saved-draft'), { recursive: true })
    await writeFile(file, 'fixture')
    createAttachmentPersistenceRepository(source).adopt({ path: file, sizeBytes: 7, sha256: createHash('sha256').update('fixture').digest('hex') })
    createAttachmentRepository(source).create({ id: 'attachment', draftId: 'saved-draft', messageId: null, conversationId: null, name: 'file.txt', mimeType: 'text/plain', sizeBytes: 7, storedPath: file, createdAt: now })
    source.close()
    const snapshot = await from.snapshot(['tasks'])
    const to = await fixture()
    const current = to.open()
    seedDraft(current, 'unrelated-draft')
    current.exec('INSERT INTO storage_actors VALUES (\'device\', \'device\', \'active\', \'2026-11-07T00:00:00.000Z\')')
    const devices = new DeviceAuthorizationService({ database: current, serviceId: 'service', profileId: 'profile', serviceInstanceId: 'before' })
    const qr = devices.issue('https://127.0.0.1:9443', `sha256/${'A'.repeat(43)}=`)
    const { serviceId, profileId, issuerInstanceId, ticketId, ticketSecret } = qr
    const context = { serviceId, profileId, issuerInstanceId, ticketId, ticketSecret }
    const attempt = devices.prepare({ ...context, deviceName: 'Restore fixture' })
    const credential = devices.redeem({ ...context, attemptId: attempt.attemptId, recoverySecret: attempt.recoverySecret })
    devices.confirm(deviceBearer(credential))
    current.prepare('UPDATE private_network_state SET tls_pin = ? WHERE id = 1').run(qr.spkiPin)

    const oldGeneration = current.prepare('SELECT data_generation FROM storage_profile').get()!.data_generation
    current.close()
    await copySnapshot(snapshotDirectory(from.root, snapshot.id), snapshotDirectory(to.root, snapshot.id), { signal, report })
    const stage = join(to.directory, 'restore')
    await prepareBackupRestore({ id: randomUUID(), kind: 'restore', source: to.root, target: to.root, phase: 'pending', createdAt: now, error: null, snapshotId: snapshot.id, scopes: ['tasks'], credentials: false }, stage, join(to.directory, 'location.json'), signal, report)
    const restored = openSnapshotDatabase(join(stage, 'profile/buddy/buddy.sqlite3'))
    try {
      const newGeneration = restored.prepare('SELECT data_generation FROM storage_profile').get()!.data_generation
      expect(newGeneration).not.toBe(oldGeneration)
      expect(newGeneration).not.toBe(original.dataGeneration)
      expect(createSpaceRepository(restored).findById('remote')).toMatchObject({ ssh, primaryDirectory: null, additionalDirectories: [] })
      expect(restored.prepare('SELECT state FROM storage_actors WHERE id = \'device\'').get()).toEqual({ state: 'revoked' })
      expect(restored.prepare('SELECT state, grant_generation FROM remote_devices WHERE id = ?').get(credential.deviceId)).toEqual({ state: 'revoked', grant_generation: 2 })
      expect(restored.prepare('SELECT tls_pin FROM private_network_state WHERE id = 1').get()!.tls_pin).toBe(qr.spkiPin)
      const restoredDevices = new DeviceAuthorizationService({ database: restored, serviceId: 'service', profileId: 'profile', serviceInstanceId: 'after' })
      expect(() => restoredDevices.authenticate(deviceBearer(credential))).toThrow('NOT_AUTHORIZED')

      expect(restored.prepare('SELECT id, owner_actor_id FROM composer_drafts ORDER BY id').all()).toEqual([{ id: 'saved-draft', owner_actor_id: 'desktop-local' }, { id: 'unrelated-draft', owner_actor_id: 'desktop-local' }])
      expect(restored.prepare('SELECT data_generation, command_id FROM command_receipts').get()).toEqual({ data_generation: original.dataGeneration, command_id: 'receipt' })
      const stored = String(restored.prepare('SELECT path FROM managed_files').get()!.path)
      expect(stored).toBe(join(to.root, 'buddy/drafts/saved-draft/file.txt'))
      expect(await readFile(join(stage, 'profile/buddy/drafts/saved-draft/file.txt'), 'utf8')).toBe('fixture')
      expect(() => restored.exec('DELETE FROM managed_files')).toThrow('IMMUTABLE')
      expect(restored.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    }
    finally { restored.close() }
    const untouched = to.open()
    expect(untouched.prepare('SELECT data_generation FROM storage_profile').get()!.data_generation).toBe(oldGeneration)
    untouched.close()
  })

  it('converts a legacy selective snapshot through full source verification before merging into SQLite authority', async () => {
    const legacy = await fixture(true)
    const source = legacy.open()
    source.prepare('INSERT INTO provider_states (provider_id, enabled, created_at, updated_at) VALUES (?, 1, ?, ?)').run('fixture-provider', now, now)
    source.close()
    const snapshot = await legacy.snapshot(['providers'])
    const to = await fixture()
    await copySnapshot(snapshotDirectory(legacy.root, snapshot.id), snapshotDirectory(to.root, snapshot.id), { signal, report })
    const stage = join(to.directory, 'restore')
    await prepareBackupRestore({ id: randomUUID(), kind: 'restore', source: to.root, target: to.root, phase: 'pending', createdAt: now, error: null, snapshotId: snapshot.id, scopes: ['providers'], credentials: false }, stage, join(to.directory, 'location.json'), signal, report)
    const restored = openSnapshotDatabase(join(stage, 'profile/buddy/buddy.sqlite3'))
    expect(restored.prepare('SELECT enabled FROM provider_states WHERE provider_id = ?').get('fixture-provider')).toEqual({ enabled: 1 })
    expect(restored.prepare('SELECT authority, migration_state FROM storage_profile').get()).toEqual({ authority: 'sqlite', migration_state: 'ready' })
    restored.close()
    const original = legacy.open()
    expect(original.prepare('PRAGMA user_version').get()).toEqual({ user_version: 42 })
    original.close()
  })
  it('upgrades an isolated legacy target when restoring a SQLite snapshot and leaves the original target unchanged', async () => {
    const from = await fixture()
    const source = from.open()
    receipt(source)
    source.prepare('INSERT INTO provider_states (provider_id, enabled, created_at, updated_at) VALUES (?, 1, ?, ?)').run('candidate-provider', now, now)
    source.close()
    const snapshot = await from.snapshot(['providers'])
    const to = await fixture(true)
    const before = await readFile(to.path)
    await copySnapshot(snapshotDirectory(from.root, snapshot.id), snapshotDirectory(to.root, snapshot.id), { signal, report })
    const stage = join(to.directory, 'restore')
    await prepareBackupRestore({ id: randomUUID(), kind: 'restore', source: to.root, target: to.root, phase: 'pending', createdAt: now, error: null, snapshotId: snapshot.id, scopes: ['providers'], credentials: false }, stage, join(to.directory, 'location.json'), signal, report)
    const restored = openSnapshotDatabase(join(stage, 'profile/buddy/buddy.sqlite3'))
    expect(restored.prepare('PRAGMA user_version').get()).toEqual({ user_version: BUDDY_MIGRATION_SCHEMA_VERSION })
    expect(restored.prepare('SELECT command_id FROM command_receipts').all()).toEqual([{ command_id: 'receipt' }])
    restored.close()
    expect(await readFile(to.path)).toEqual(before)
  })

  it('relocates local bindings without rewriting an identical SSH path', async () => {
    const f = await fixture()
    const source = f.open()
    seedSpace(source, 'local', false)
    const remote = seedSpace(source, 'remote', true)
    const rule = seedDeliveries(source)
    const records = source.prepare('SELECT * FROM delivery_records ORDER BY id').all()
    source.close()
    await rewriteIsolatedSnapshotDatabase(f.path, database => relocateDatabaseReferences(database, '/old', '/new'))
    const relocated = f.open()
    try {
      const spaces = createSpaceRepository(relocated)
      expect(spaces.findById('local')?.primaryDirectory?.canonicalRoot).toBe(join('/new', 'work'))
      expect(spaces.findById('remote')).toEqual(remote)
      expect(createDeliveryRepository(relocated).listRules({})).toEqual([rule])
      expect(relocated.prepare('SELECT * FROM delivery_records ORDER BY id').all()).toEqual(records)
    }
    finally { relocated.close() }
  })

  it('will not overwrite a live SSH target with a local space from a backup', async () => {
    const from = await fixture()
    const source = from.open()
    seedSpace(source, 'shared-id', false)
    source.close()
    const snapshot = await from.snapshot(['tasks'])
    const to = await fixture()
    const current = to.open()
    seedSpace(current, 'shared-id', true)
    current.close()
    const before = await readFile(to.path)
    await copySnapshot(snapshotDirectory(from.root, snapshot.id), snapshotDirectory(to.root, snapshot.id), { signal, report })
    await expect(prepareBackupRestore({ id: randomUUID(), kind: 'restore', source: to.root, target: to.root, phase: 'pending', createdAt: now, error: null, snapshotId: snapshot.id, scopes: ['tasks'], credentials: false }, join(to.directory, 'restore'), join(to.directory, 'location.json'), signal, report)).rejects.toThrow('SNAPSHOT_DEPENDENCY_CONFLICT')
    expect(await readFile(to.path)).toEqual(before)
  })

  it('rejects conflicting immutable receipt identities without altering the current profile', async () => {
    const from = await fixture()
    const source = from.open()
    const original = receipt(source)
    source.close()
    const snapshot = await from.snapshot(['providers'])
    const to = await fixture()
    const current = to.open()
    current.prepare('UPDATE storage_profile SET data_generation = ?').run(original.dataGeneration)
    new CommandCommitter(current).accept({ dataGeneration: original.dataGeneration, actorId: original.actorId, commandId: original.commandId, method: original.method, fingerprint: original.fingerprint, fingerprintVersion: original.fingerprintVersion, sourceInstanceId: original.sourceInstanceId }, () => ({ target: { draftId: 'different-target' }, result: { revision: 1 } }))
    current.close()
    const before = await readFile(to.path)
    await copySnapshot(snapshotDirectory(from.root, snapshot.id), snapshotDirectory(to.root, snapshot.id), { signal, report })
    await expect(prepareBackupRestore({ id: randomUUID(), kind: 'restore', source: to.root, target: to.root, phase: 'pending', createdAt: now, error: null, snapshotId: snapshot.id, scopes: ['providers'], credentials: false }, join(to.directory, 'restore'), join(to.directory, 'location.json'), signal, report)).rejects.toThrow('SNAPSHOT_DEPENDENCY_CONFLICT')
    expect(await readFile(to.path)).toEqual(before)
  })
})
