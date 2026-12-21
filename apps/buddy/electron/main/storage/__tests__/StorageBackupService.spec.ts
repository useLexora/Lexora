import type { DesktopRuntimeHost } from '../../app/DesktopRuntimeHost'
import type { DesktopEnvironment } from '../../app/typing'
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { expect, it, vi } from 'vitest'
import { resolveBuddyPrivateDirectories } from '../../../../platform/native/nativeHost'
import { writeSnapshotManifest } from '../../../../platform/storage/SnapshotRepository'
import { snapshotWorkerFailure } from '../../../../platform/storage/storageBackupDiagnostic'
import { readStorageErrorDetail, storageError } from '../../../../platform/storage/storageFiles'
import { copyStorageTree, planStorageCopy } from '../../../../platform/storage/storageTree'
import { applicationLogRecordSchema } from '../../../../shared/diagnostics/applicationLog'
import { summarizeStorageBackupCategories } from '../../../../shared/diagnostics/storageBackupFailure'
import { LexoraConfigStore } from '../../config/LexoraConfigStore'
import { DesktopDiagnosticLogger } from '../../desktopDiagnostics'
import { startSnapshotWorker } from '../runStorageWorker'
import { StorageBackupService } from '../StorageBackupService'

vi.mock('electron', () => ({ safeStorage: {} }))
vi.mock('../runStorageWorker', () => ({
  startSnapshotWorker: vi.fn(),
}))

async function retentionFixture() {
  const root = await createTemporaryDirectory('lexora-backup-retention-')
  const configStore = new LexoraConfigStore({ configPath: join(root, 'config.toml') })
  let pending: { snapshotId: string } | null = null
  const environment = {
    paths: { lexoraHome: root },
    storage: {
      privateDirectoriesExecutable: resolveBuddyPrivateDirectories({ appPath: process.cwd(), resourcesPath: '', isPackaged: false }),
      store: { read: async () => ({ pending }) },
    },
    diagnostics: { record: () => {} },
  } as unknown as DesktopEnvironment
  const backups = new StorageBackupService(environment, () => null, { configStore } as DesktopRuntimeHost)
  async function add(day: number, automatic?: string, directory?: string) {
    const id = randomUUID()
    const target = directory ?? backups.snapshots.directory(id)
    const bytes = Buffer.from(`snapshot-${day}`)
    const hash = createHash('sha256').update(bytes).digest('hex')
    await mkdir(join(target, 'files/buddy'), { recursive: true })
    await writeFile(join(target, 'files/buddy/buddy.sqlite3'), bytes)
    await writeSnapshotManifest(target, {
      version: 3,
      id,
      dataId: randomUUID(),
      createdAt: new Date(Date.UTC(2026, 0, day)).toISOString(),
      sourceRoot: root,
      databaseVersion: 29,
      scopes: ['tasks'],
      credentials: false,
      excludedLinks: 0,
      ...(automatic ? { automatic } : {}),
      files: [{ kind: 'directory', path: 'buddy' }, { kind: 'file', path: 'buddy/buddy.sqlite3', size: bytes.length, hash, chunks: [{ hash, size: bytes.length }], executable: false }],
    })
    return id
  }
  return {
    root,
    backups,
    configStore,
    add,
    setPending: (id: string | null) => {
      pending = id ? { snapshotId: id } : null
    },
  }
}

it('writes only classified backup failures to JSONL without changing the worker or caller error codes', async () => {
  const root = await createTemporaryDirectory('lexora-backup-diagnostics-')
  const privateId = 'private-owner-fixture'
  const relative = `buddy/conversations/${privateId}/changes/private-file.txt`
  const source = join(root, 'source')
  const signal = new AbortController().signal
  const copy = { signal, report: () => {} }
  await mkdir(join(source, 'buddy/conversations', privateId, 'changes'), { recursive: true })
  await writeFile(join(source, relative), 'planned')
  const plan = await planStorageCopy(source, copy)
  await writeFile(join(source, relative), 'changed after planning')
  const changed = await copyStorageTree(source, join(root, 'copy'), { ...copy, plan }).catch(error => error)
  const changedDetail = { category: 'changes', stage: 'before_open' }
  expect(readStorageErrorDetail(changed)).toEqual(changedDetail)

  const topCategories = summarizeStorageBackupCategories([
    { path: relative },
    { path: 'buddy/conversations/another-owner/changes/another-file' },
    { path: `buddy/spaces/${privateId}/workspace/private-file` },
  ], true)
  expect(topCategories).toEqual([{ category: 'changes', entries: 2 }, { category: 'credentials', entries: 1 }, { category: 'workspace', entries: 1 }])
  const logger = new DesktopDiagnosticLogger({ directory: join(root, 'logs'), appVersion: 'fixture', userHome: root })
  const workerErrors = [
    storageError('SNAPSHOT_ENTRY_LIMIT_EXCEEDED', { count: 4, limit: 3, topCategories }),
    changed,
    Object.assign(new Error(`open: ${relative}`), { code: 'ENOENT', path: relative }),
    storageError('STORAGE_SPECIAL_FILE', { category: 'other', path: relative, owner: privateId }),
    storageError('PRIVATE_OWNER_FIXTURE', { path: relative }),
    new Error('SNAPSHOT_RUNTIME_BUSY'),
  ]
  const environment = { paths: { lexoraHome: root }, storage: { store: { read: async () => ({}) } }, diagnostics: logger } as unknown as DesktopEnvironment
  const rejectBackup = (error: Error) => {
    const runtime = { service: { request: async () => false }, withStoppedStorage: () => Promise.reject(error) } as unknown as DesktopRuntimeHost
    return new StorageBackupService(environment, () => null, runtime).create({ scopes: ['tasks'], credentials: false })
  }
  try {
    for (const [index, workerError] of workerErrors.entries()) {
      const message = snapshotWorkerFailure(workerError)
      if (index === 2)
        expect(message).toEqual({ error: 'SNAPSHOT_FAILED', detail: { diagnosticCode: 'ENOENT' } })
      expect(JSON.stringify(message.detail)).not.toEqual(expect.stringContaining(privateId))
      const error = storageError(message.error, message.detail)
      await expect(rejectBackup(error)).rejects.toBe(error)
    }
    vi.spyOn(logger, 'record').mockImplementationOnce(() => {
      throw new Error('logger unavailable')
    })
    const error = new Error('SNAPSHOT_DATABASE_INVALID')
    await expect(rejectBackup(error)).rejects.toBe(error)
  }
  finally { await logger.close() }
  const log = await readFile(join(root, 'logs/application.jsonl'), 'utf8')
  for (const secret of [privateId, 'PRIVATE_OWNER_FIXTURE', 'private-file', 'another-owner', root])
    expect(log).not.toContain(secret)
  const records = log.trimEnd().split('\n').map(line => applicationLogRecordSchema.parse(JSON.parse(line)))
  expect(records.map(record => [record.event, record.errorCode, record.count, record.failure])).toEqual([
    ['storage.backup.failed', 'SNAPSHOT_ENTRY_LIMIT_EXCEEDED', 4, { kind: 'storage_backup', limit: 3, topCategories }],
    ['storage.backup.failed', 'STORAGE_SOURCE_CHANGED', undefined, { kind: 'storage_backup', ...changedDetail }],
    ['storage.backup.failed', 'ENOENT', undefined, undefined],
    ['storage.backup.failed', 'STORAGE_SPECIAL_FILE', undefined, { kind: 'storage_backup', category: 'other' }],
    ['storage.backup.failed', 'OPERATION_FAILED', undefined, undefined],
  ])
})

it('applies the shared limit to manual and all cloud copies only when cleanup is requested', async () => {
  const f = await retentionFixture()
  const ids = [await f.add(1), await f.add(2, randomUUID()), await f.add(3, randomUUID()), await f.add(4)]
  await f.backups.run(() => f.backups.prune())
  expect((await f.backups.catalog()).snapshots.map(item => item.id)).toEqual(ids.slice(1).reverse())
  await f.configStore.update({ desktop: { localBackupLimit: 1 } })
  expect((await f.backups.catalog()).snapshots).toHaveLength(3)
  await f.backups.run(() => f.backups.prune())
  expect((await f.backups.catalog()).snapshots.map(item => item.id)).toEqual([ids[3]])
})

it('retains pending uploads, restores, unreadable backups and exported copies', async () => {
  const f = await retentionFixture()
  const ids = [await f.add(1), await f.add(2), await f.add(3), await f.add(4)]
  const unreadable = randomUUID()
  await mkdir(f.backups.snapshots.directory(unreadable), { recursive: true })
  await writeFile(join(f.backups.snapshots.directory(unreadable), 'manifest.json'), '{damaged')
  const exported = join(f.root, 'exported-copy')
  await f.add(1, undefined, exported)
  f.backups.protectedSnapshots = () => new Set([ids[0]!])
  f.setPending(ids[1]!)
  await f.configStore.update({ desktop: { localBackupLimit: 1 } })
  await f.backups.run(() => f.backups.prune())
  expect((await f.backups.catalog()).snapshots.map(item => item.id)).toEqual([ids[3], ids[1], ids[0]])
  expect((await f.backups.catalog()).unreadableIds).toEqual([unreadable])
  expect(await readFile(join(exported, 'files/buddy/buddy.sqlite3'), 'utf8')).toBe('snapshot-1')
  f.backups.protectedSnapshots = () => {
    throw new Error('BACKUP_SCHEDULE_UNAVAILABLE')
  }
  await expect(f.backups.run(() => f.backups.prune())).rejects.toThrow('BACKUP_SCHEDULE_UNAVAILABLE')
  expect((await f.backups.catalog()).snapshots).toHaveLength(3)
  f.backups.protectedSnapshots = () => new Set()
  f.setPending(null)
  await f.backups.run(() => f.backups.prune())
  expect((await f.backups.catalog()).snapshots.map(item => item.id)).toEqual([ids[3]])
})

it('keeps an older imported backup within the limit and never prunes for a failed import', async () => {
  const f = await retentionFixture()
  const latest = await f.add(5)
  await f.add(4)
  await f.add(3)
  const imported = join(f.root, 'incoming')
  const importedId = await f.add(1, undefined, imported)
  await f.backups.run(() => f.backups.import(imported))
  expect((await f.backups.catalog()).snapshots.map(item => item.id)).toEqual([latest, expect.any(String), importedId])
  const before = (await f.backups.catalog()).snapshots.map(item => item.id)
  const corrupt = join(f.root, 'corrupt')
  await f.add(2, undefined, corrupt)
  await writeFile(join(corrupt, 'files/buddy/buddy.sqlite3'), 'corrupt')
  await expect(f.backups.run(() => f.backups.import(corrupt))).rejects.toThrow()
  expect((await f.backups.catalog()).snapshots.map(item => item.id)).toEqual(before)
})

it('preserves a newly imported backup when old-copy removal fails and reports recoverable cleanup status', async () => {
  const f = await retentionFixture()
  await f.add(1)
  await f.configStore.update({ desktop: { localBackupLimit: 1 } })
  const incoming = join(f.root, 'incoming')
  const id = await f.add(2, undefined, incoming)
  const remove = f.backups.snapshots.remove.bind(f.backups.snapshots)
  f.backups.snapshots.remove = async () => {
    throw new Error('EACCES')
  }
  expect(await f.backups.run(() => f.backups.import(incoming))).toMatchObject({ id })
  expect(await f.backups.catalog()).toMatchObject({ cleanupError: true, snapshots: expect.arrayContaining([expect.objectContaining({ id })]) })
  f.backups.snapshots.remove = remove
  await f.backups.run(() => f.backups.prune())
  expect(await f.backups.catalog()).toMatchObject({ cleanupError: false, snapshots: [expect.objectContaining({ id })] })
})

it('deletes only the selected backup and protects pending uploads and restores', async () => {
  const f = await retentionFixture()
  const id = await f.add(1)
  const neighbor = await f.add(2)
  f.backups.protectedSnapshots = () => new Set([id])
  await expect(f.backups.run(() => f.backups.remove(id))).rejects.toThrow('SNAPSHOT_IN_USE')
  f.backups.protectedSnapshots = () => new Set()
  f.setPending(id)
  await expect(f.backups.run(() => f.backups.remove(id))).rejects.toThrow('SNAPSHOT_IN_USE')
  f.setPending(null)
  await expect(f.backups.run(() => f.backups.remove('../escape'))).rejects.toThrow()
  await f.backups.run(() => f.backups.remove(id))
  await expect(access(f.backups.snapshots.directory(id))).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(join(f.backups.snapshots.directory(neighbor), 'files/buddy/buddy.sqlite3'), 'utf8')).toBe('snapshot-2')
})

it('resumes runtime immediately after stage completes and cleans orphan stage directories during prune', async () => {
  const f = await retentionFixture()
  const orphanStage = join(f.backups.snapshots.root, `.storage-${randomUUID()}`)
  const existingId = await f.add(1)
  await mkdir(orphanStage, { recursive: true })
  await writeFile(join(orphanStage, 'partial'), 'temp')
  await f.backups.run(() => f.backups.prune())
  await expect(access(orphanStage)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(access(f.backups.snapshots.directory(existingId))).resolves.toBeUndefined()

  const events: string[] = []
  const staged = Promise.withResolvers<void>()
  const completed = Promise.withResolvers<Awaited<ReturnType<typeof f.backups.snapshots.read>>>()
  vi.mocked(startSnapshotWorker).mockImplementationOnce(() => ({
    staged: staged.promise,
    completed: completed.promise,
  }))
  const runtime = {
    configStore: f.configStore,
    service: { request: async () => false },
    withStoppedStorage: async <T>(operation: () => Promise<T>): Promise<T> => {
      events.push('stopped')
      try {
        return await operation()
      }
      finally {
        events.push('resumed')
      }
    },
  } as unknown as DesktopRuntimeHost
  const environment = {
    paths: { lexoraHome: f.root, buddyHome: join(f.root, 'buddy') },
    storage: {
      state: { identity: { dataId: randomUUID() } },
      privateDirectoriesExecutable: resolveBuddyPrivateDirectories({ appPath: process.cwd(), resourcesPath: '', isPackaged: false }),
      store: { read: async () => ({ pending: null }) },
    },
    diagnostics: { record: () => {} },
  } as unknown as DesktopEnvironment
  const service = new StorageBackupService(environment, () => null, runtime)
  const createPromise = service.create({ scopes: ['tasks'], credentials: false })
  await vi.waitFor(() => expect(events).toEqual(['stopped']))
  staged.resolve()
  await vi.waitFor(() => expect(events).toEqual(['stopped', 'resumed']))

  const manifest = await f.backups.snapshots.read(existingId)
  completed.resolve(manifest)
  expect(await createPromise).toMatchObject({ id: existingId })
})
