import { createHash, randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterEach, expect, it } from 'vitest'
import { resolveBuddyPrivateDirectories } from '../../../../platform/native/nativeHost'
import { extractSnapshotFiles } from '../../../../platform/storage/extractSnapshotFiles'
import { writeStorageJson } from '../../../../platform/storage/storageFiles'
import { StorageLocationStore } from '../../../../platform/storage/StorageLocationStore'
import { createBuddyUserContent } from '../../../../shared/conversation/buddyUserContent'
import { backupDirectoryAllowed, backupScopes } from '../../../../shared/storage/backupScope'
import { AutomationService } from '../../automations/AutomationService'
import { createAutomationRepositories } from '../automationRepository'
import { createComposerDraftRepository } from '../composerDraftRepository'
import { openBuddyDatabase, openBuddyMigrationCandidate } from '../database'
import { runStorageMigration } from '../StorageMigration'
import { createStorageSnapshot, finalizeStorageSnapshot, snapshotDirectory, stageStorageSnapshot, verifyStorageSnapshot } from '../StorageSnapshots'

const privateDirectoriesExecutable = resolveBuddyPrivateDirectories({ appPath: process.cwd(), resourcesPath: '', isPackaged: false })
const directories: string[] = []
function saveDraft(database: ReturnType<typeof openBuddyDatabase>, draftId: string) {
  createComposerDraftRepository(database).open({ draftId, scope: { kind: 'task', draftId, spaceId: null }, initialContent: createBuddyUserContent('Draft without attachments'), initialExecutionConfig: { approvalPolicy: 'policy', executionProfile: 'workspace_write' }, initialModelSelection: null, now: new Date().toISOString() })
}
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})
it('creates portable snapshots without credentials or recursive backups and restores in place with a recovery copy', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lexora-snapshot-'))
  directories.push(directory)
  const root = join(directory, 'original')
  const identity = { version: 1 as const, layoutVersion: 1 as const, dataId: randomUUID(), generation: randomUUID() }
  await writeStorageJson(join(root, 'storage.json'), identity)
  await mkdir(join(root, 'buddy', 'conversations', 'fixture', 'workspace'), { recursive: true })
  const asset = 'buddy/conversations/fixture/workspace/result.txt'
  await writeFile(join(root, asset), 'result')
  await writeStorageJson(join(root, 'buddy', 'secrets', 'fixture.json'), { value: 'synthetic-secret' })
  await writeStorageJson(join(root, 'device', 'fixture.json'), { browser: 'synthetic-session' })
  const external = join(directory, 'external.txt')
  await writeFile(external, 'external-private')
  await symlink(external, join(root, 'buddy', 'conversations', 'fixture', 'workspace', 'link'))
  const database = openBuddyDatabase({ databasePath: join(root, 'buddy', 'buddy.sqlite3') })
  database.prepare('INSERT INTO provider_states (provider_id, enabled, created_at, updated_at, request_headers_json) VALUES (?, 1, ?, ?, ?)').run('fixture', 'now', 'now', '[{"name":"Authorization","value":"synthetic-token"}]')
  const automations = new AutomationService({ repositories: createAutomationRepositories(database) })
  const automation = automations.create({ requestId: randomUUID(), draft: { executionProfile: 'workspace_write', model: { mode: 'default' }, name: 'Fixture', spaceId: null, prompt: 'Fixture task', timing: { activeFrom: null, activeUntil: null, schedule: { cadence: 'daily', kind: 'calendar', localTime: '09:30' }, timezone: 'UTC' } } })
  const occurrence = automations.runNow({ automationId: automation.id, expectedRevision: 1, requestId: randomUUID() }).occurrence
  database.prepare('UPDATE automation_occurrences SET lease_owner = ?, lease_expires_at = ? WHERE id = ?').run('old-scheduler', '2099-01-01T00:00:00Z', occurrence.id)
  database.close()
  const signal = new AbortController().signal
  const snapshot = await createStorageSnapshot(root, identity.dataId, signal, () => { }, privateDirectoriesExecutable)
  expect(snapshot.excludedLinks).toBe(1)
  expect(snapshot.files.every(entry => !/secrets|device\/fixture|exports/.test(entry.path))).toBe(true)
  expect(await verifyStorageSnapshot(snapshotDirectory(root, snapshot.id), signal)).toEqual(snapshot)
  const extracted = join(directory, 'snapshot-files')
  await extractSnapshotFiles(snapshotDirectory(root, snapshot.id), extracted, snapshot, { signal, report: () => {}, privateDirectoriesExecutable })
  const copy = openBuddyDatabase({ databasePath: join(extracted, 'buddy', 'buddy.sqlite3') })
  expect(copy.prepare('SELECT request_headers_json FROM provider_states').get()?.request_headers_json).toBe('[]')
  const restoredAutomations = new AutomationService({ repositories: createAutomationRepositories(copy) })
  expect(restoredAutomations.get(automation.id)?.status).toBe('paused')
  expect(restoredAutomations.getOccurrence(occurrence.id)?.status).toBe('cancelled')
  expect(restoredAutomations.leaseQueued({ owner: 'new-scheduler', now: '2100-01-01T00:00:00Z', leaseExpiresAt: '2100-01-01T00:01:00Z', limit: 10 })).toEqual([])
  expect(copy.prepare('SELECT lease_owner, lease_expires_at FROM automation_occurrences WHERE id = ?').get(occurrence.id)).toMatchObject({ lease_owner: null, lease_expires_at: null })
  copy.close()
  const original = openBuddyDatabase({ databasePath: join(root, 'buddy', 'buddy.sqlite3') })
  expect(original.prepare('SELECT status FROM automation_occurrences WHERE id = ?').get(occurrence.id)?.status).toBe('queued')
  original.close()
  const store = new StorageLocationStore(join(directory, 'bootstrap', 'location.json'), root)
  await store.write({ version: 1, activeRoot: root, identity, pending: null, history: [] })
  const target = root
  await writeFile(join(root, asset), 'newer result')
  await store.request('restore', target, [], snapshot.id)
  await runStorageMigration({ locationPath: store.path, defaultRoot: root, leaseDirectory: join(directory, 'locks'), privateDirectoriesExecutable, legacySources: [] }, signal, () => { })
  expect((await store.read()).activeRoot).toBe(target)
  expect(await readFile(join(target, asset), 'utf8')).toBe('result')
  const retained = (await store.read()).history.at(-1)!.retainedTarget!
  expect(await readFile(join(retained, asset), 'utf8')).toBe('newer result')
})

it.each(['DELETE', 'WAL'] as const)('does not modify the frozen source database or create sidecars in %s mode', async (journalMode) => {
  const root = await mkdtemp(join(tmpdir(), 'lexora-snapshot-readonly-'))
  directories.push(root)
  const home = join(root, 'buddy')
  const path = join(home, 'buddy.sqlite3')
  const database = openBuddyDatabase({ databasePath: path })
  database.exec(`PRAGMA journal_mode = ${journalMode}`)
  database.close()
  const digest = async () => createHash('sha256').update(await readFile(path)).digest('hex')
  const before = await digest()
  const dataId = randomUUID()
  await expect(createStorageSnapshot(root, dataId, AbortSignal.abort(), () => {}, privateDirectoriesExecutable)).rejects.toMatchObject({ name: 'AbortError' })
  expect(await readdir(root)).toEqual(['buddy'])
  await createStorageSnapshot(root, dataId, new AbortController().signal, () => {}, privateDirectoriesExecutable)
  expect(await digest()).toBe(before)
  expect(await readdir(home)).toEqual(['buddy.sqlite3'])
})

it('does not discard draft roots using stale metadata when committed rows are still in the WAL', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lexora-snapshot-wal-'))
  directories.push(directory)
  const root = join(directory, 'profile')
  const path = join(root, 'buddy/buddy.sqlite3')
  const writerPath = join(directory, 'writer.sqlite3')
  const draftId = 'wal-draft'
  await mkdir(join(root, 'buddy/drafts', draftId, 'attachments'), { recursive: true })
  const writer = openBuddyDatabase({ databasePath: writerPath })
  try {
    writer.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    saveDraft(writer, draftId)
    await copyFile(writerPath, path)
    await copyFile(`${writerPath}-wal`, `${path}-wal`)
  }
  finally { writer.close() }
  const wal = await readFile(`${path}-wal`)
  expect(wal.length).toBeGreaterThan(0)
  const manifest = await createStorageSnapshot(root, randomUUID(), new AbortController().signal, () => {}, privateDirectoriesExecutable)
  expect(manifest.files.some(entry => entry.path === `buddy/drafts/${draftId}/attachments`)).toBe(true)
  expect(await readFile(`${path}-wal`)).toEqual(wal)
  expect(await readdir(join(root, 'buddy'))).not.toContain('buddy.sqlite3-shm')
})

it('excludes regenerable workspace caches, web-cache, retired sqlite events, unused plugin revisions, and empty drafts while keeping deliverables and legacy manifest compatibility', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lexora-snapshot-filter-'))
  directories.push(directory)
  const root = join(directory, 'profile')
  const identity = { version: 1 as const, layoutVersion: 1 as const, dataId: randomUUID(), generation: randomUUID() }
  await writeStorageJson(join(root, 'storage.json'), identity)
  await mkdir(join(root, 'buddy', 'conversations', 'task-1', 'workspace', 'node_modules', 'pkg'), { recursive: true })
  await mkdir(join(root, 'buddy', 'conversations', 'task-1', 'workspace', '.playwright', 'runs', 'run-1'), { recursive: true })
  await mkdir(join(root, 'buddy', 'conversations', 'task-1', 'workspace', '.playwright', 'scripts'), { recursive: true })
  await mkdir(join(root, 'buddy', 'conversations', 'task-1', 'web-cache'), { recursive: true })
  await mkdir(join(root, 'buddy', 'conversations', 'task-1', 'events'), { recursive: true })
  await mkdir(join(root, 'buddy', 'drafts', 'empty-draft', 'attachments'), { recursive: true })
  await mkdir(join(root, 'buddy', 'drafts', 'active-draft', 'attachments'), { recursive: true })
  await mkdir(join(root, 'buddy', 'drafts', 'saved-empty', 'attachments'), { recursive: true })
  const activeRevision = 'a'.repeat(64)
  const staleRevision = 'b'.repeat(64)
  await mkdir(join(root, 'buddy', 'extensions', 'packages', 'demo.plugin', activeRevision), { recursive: true })
  await mkdir(join(root, 'buddy', 'extensions', 'packages', 'demo.plugin', staleRevision), { recursive: true })
  await writeFile(join(root, 'buddy', 'conversations', 'task-1', 'workspace', 'node_modules', 'pkg', 'index.js'), 'dep')
  await writeFile(join(root, 'buddy', 'conversations', 'task-1', 'workspace', '.playwright', 'runs', 'run-1', 'trace.zip'), 'trace')
  await writeFile(join(root, 'buddy', 'conversations', 'task-1', 'workspace', '.playwright', 'scripts', 'check.mjs'), 'script')
  await writeFile(join(root, 'buddy', 'conversations', 'task-1', 'workspace', 'deliverable.asar'), 'asar-binary-payload')
  await writeFile(join(root, 'buddy', 'conversations', 'task-1', 'web-cache', 'cached.txt'), 'cached')
  await writeFile(join(root, 'buddy', 'conversations', 'task-1', 'events', 'legacy-run.jsonl'), '{}\n')
  await writeFile(join(root, 'buddy', 'drafts', 'active-draft', 'attachments', 'note.txt'), 'draft-file')
  await writeFile(join(root, 'buddy', 'extensions', 'packages', 'demo.plugin', activeRevision, 'main.js'), 'active')
  await writeFile(join(root, 'buddy', 'extensions', 'packages', 'demo.plugin', staleRevision, 'main.js'), 'stale')
  await writeStorageJson(join(root, 'buddy', 'extensions', 'installed.json'), {
    version: 1,
    installed: {
      'demo.plugin': { current: { revision: activeRevision }, pending: null, enabled: true },
    },
  })
  const database = openBuddyMigrationCandidate({ databasePath: join(root, 'buddy', 'buddy.sqlite3') })
  database.exec('UPDATE storage_profile SET authority = \'sqlite\', migration_state = \'ready\'')
  saveDraft(database, 'saved-empty')
  database.close()

  const signal = new AbortController().signal
  const snapshot = await createStorageSnapshot(root, identity.dataId, signal, () => {}, privateDirectoriesExecutable)
  const paths = new Set(snapshot.files.map(entry => entry.path))

  expect(paths.has('buddy/conversations/task-1/workspace/.playwright/scripts/check.mjs')).toBe(true)
  expect(paths.has('buddy/conversations/task-1/workspace/deliverable.asar')).toBe(true)
  expect(paths.has('buddy/drafts/active-draft/attachments/note.txt')).toBe(true)
  expect(paths.has('buddy/drafts/saved-empty/attachments')).toBe(true)
  expect(paths.has(`buddy/extensions/packages/demo.plugin/${activeRevision}/main.js`)).toBe(true)

  expect(paths.has('buddy/conversations/task-1/workspace/node_modules/pkg/index.js')).toBe(false)
  expect(paths.has('buddy/conversations/task-1/workspace/.playwright/runs/run-1/trace.zip')).toBe(false)
  expect(paths.has('buddy/conversations/task-1/web-cache/cached.txt')).toBe(false)
  expect(paths.has('buddy/conversations/task-1/events/legacy-run.jsonl')).toBe(false)
  expect(paths.has('buddy/drafts/empty-draft')).toBe(false)
  expect(paths.has(`buddy/extensions/packages/demo.plugin/${staleRevision}/main.js`)).toBe(false)

  // Legacy manifests containing those paths remain valid for restore.
  expect(backupDirectoryAllowed('buddy/conversations/task-1/workspace/node_modules/pkg/index.js', backupScopes)).toBe(true)
  expect(backupDirectoryAllowed('buddy/conversations/task-1/events/legacy-run.jsonl', backupScopes)).toBe(true)
  expect(backupDirectoryAllowed('buddy/conversations/task-1/web-cache/cached.txt', backupScopes)).toBe(true)
})

it('finalizes a staged snapshot independently from live writes and cleans up stage on background abort', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lexora-snapshot-two-phase-'))
  directories.push(directory)
  const root = join(directory, 'profile')
  const identity = { version: 1 as const, layoutVersion: 1 as const, dataId: randomUUID(), generation: randomUUID() }
  await writeStorageJson(join(root, 'storage.json'), identity)
  await mkdir(join(root, 'buddy', 'conversations', 'task-1', 'workspace'), { recursive: true })
  const liveFile = join(root, 'buddy', 'conversations', 'task-1', 'workspace', 'note.txt')
  await writeFile(liveFile, 'frozen-version')
  const database = openBuddyDatabase({ databasePath: join(root, 'buddy', 'buddy.sqlite3') })
  database.close()

  const controller = new AbortController()
  const phases: string[] = []
  const staged = await stageStorageSnapshot(root, identity.dataId, controller.signal, progress => phases.push(progress.phase), privateDirectoriesExecutable)

  // Live writes after stage completes must not corrupt or alter the finalized snapshot.
  await writeFile(liveFile, 'mutated-after-stage')
  const manifest = await finalizeStorageSnapshot(staged, controller.signal, progress => phases.push(progress.phase))
  expect(await verifyStorageSnapshot(snapshotDirectory(root, manifest.id), controller.signal)).toEqual(manifest)
  expect(phases).toContain('converting')
  expect(phases).toContain('verifying')

  const extracted = join(directory, 'extracted')
  await extractSnapshotFiles(snapshotDirectory(root, manifest.id), extracted, manifest, { signal: controller.signal, report: () => {}, privateDirectoriesExecutable })
  expect(await readFile(join(extracted, 'buddy', 'conversations', 'task-1', 'workspace', 'note.txt'), 'utf8')).toBe('frozen-version')
  expect((await readdir(join(root, 'exports', 'snapshots'))).filter(name => name.startsWith('.storage-'))).toEqual([])

  const damaged = await stageStorageSnapshot(root, identity.dataId, controller.signal, () => {}, privateDirectoriesExecutable)
  await writeFile(join(damaged.stage, 'files', 'buddy', 'conversations', 'task-1', 'workspace', 'note.txt'), 'corrupt-stage')
  await expect(finalizeStorageSnapshot(damaged, controller.signal, () => {})).rejects.toThrow('STORAGE_COPY_INVALID')
  expect(await readdir(join(root, 'exports', 'snapshots'))).toEqual([manifest.id])

  // Aborting during background finalize cleans up the temporary stage directory.
  const abortedController = new AbortController()
  const secondStage = await stageStorageSnapshot(root, identity.dataId, abortedController.signal, () => {}, privateDirectoriesExecutable)
  abortedController.abort()
  await expect(finalizeStorageSnapshot(secondStage, abortedController.signal, () => {})).rejects.toMatchObject({ name: 'AbortError' })
  expect((await readdir(join(root, 'exports', 'snapshots'))).filter(name => name.startsWith('.storage-'))).toEqual([])
})
