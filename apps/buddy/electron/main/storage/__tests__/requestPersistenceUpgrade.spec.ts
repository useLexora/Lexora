import type { DesktopStorage } from '../storageBootstrap'
import { spawnSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { expect, it } from 'vitest'
import { StorageLocationStore } from '../../../../platform/storage/StorageLocationStore'
import { openBuddyDatabase, openBuddySqliteDatabase } from '../../../../service/src/storage/database'
import { snapshotDatabaseVersion } from '../../../../service/src/storage/snapshotDatabase'
import { requestPersistenceUpgrade } from '../requestPersistenceUpgrade'

it.each(['legacy_jsonl', 'sqlite'] as const)('requests a separate upgrade only for legacy data without rewriting the %s database', async (authority) => {
  const root = await createTemporaryDirectory('desktop-persistence-upgrade-')
  const databasePath = join(root, 'buddy/buddy.sqlite3')
  const open = authority === 'sqlite' ? openBuddySqliteDatabase : openBuddyDatabase
  open({ databasePath }).close()
  const original = await readFile(databasePath)
  const store = new StorageLocationStore(join(root, 'bootstrap/location.json'), root)
  const storage: DesktopStorage = {
    store,
    state: await store.read(),
    bootstrapRoot: join(root, 'bootstrap'),
    leaseDirectory: join(root, 'leases'),
    legacySources: [],
    protection: { sensitiveRoots: [], sandboxRoots: [] },
  }
  await requestPersistenceUpgrade(storage)
  const result = await store.read()
  if (authority === 'legacy_jsonl') {
    expect(result.pending).toMatchObject({ kind: 'upgrade', source: root, target: root, phase: 'pending' })
    storage.state = result
    await requestPersistenceUpgrade(storage)
    expect(await store.read()).toEqual(result)
  }
  else {
    expect(result.pending).toBeNull()
  }
  expect(await readFile(databasePath)).toEqual(original)
})

it.each(['WAL', 'DELETE'])('keeps a crashed %s writer recoverable across repeated launcher preflights', async (mode) => {
  const root = await createTemporaryDirectory('desktop-interrupted-write-')
  const databasePath = join(root, 'buddy/buddy.sqlite3')
  openBuddySqliteDatabase({ databasePath }).close()
  const version = snapshotDatabaseVersion(databasePath)
  const interrupted = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite'
    const db = new DatabaseSync(process.argv[1])
    db.exec('PRAGMA journal_mode=${mode}; PRAGMA synchronous=FULL; PRAGMA cache_size=8; BEGIN IMMEDIATE; PRAGMA user_version=1; CREATE TABLE interrupted(data BLOB); WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<256) INSERT INTO interrupted SELECT zeroblob(4096) FROM n;')
    process.exit(23)
  `, databasePath], { timeout: 10_000 })
  expect(interrupted.status).toBe(23)
  if (mode === 'DELETE')
    expect(() => snapshotDatabaseVersion(databasePath)).toThrow(expect.objectContaining({ errcode: 776 }))
  const sidecar = `${databasePath}-${mode === 'DELETE' ? 'journal' : 'wal'}`
  const [data, log] = await Promise.all([readFile(databasePath), readFile(sidecar)])
  const store = new StorageLocationStore(join(root, 'bootstrap/location.json'), root)
  const storage = { store, state: await store.read() } as DesktopStorage
  await requestPersistenceUpgrade(storage)
  await requestPersistenceUpgrade(storage)
  expect((await store.read()).pending).toBeNull()
  expect((await readFile(databasePath)).equals(data)).toBe(true)
  expect((await readFile(sidecar)).equals(log)).toBe(true)
  const reopened = openBuddySqliteDatabase({ databasePath })
  try {
    expect(reopened.prepare('PRAGMA user_version').get()?.user_version).toBe(version)
    expect(reopened.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok')
    expect(reopened.prepare('SELECT 1 FROM sqlite_master WHERE name=\'interrupted\'').get()).toBeUndefined()
  }
  finally { reopened.close() }
})

it('does not treat an invalid database as an interrupted rollback or start an upgrade', async () => {
  const root = await createTemporaryDirectory('desktop-invalid-db-')
  const databasePath = join(root, 'buddy/buddy.sqlite3')
  openBuddySqliteDatabase({ databasePath }).close()
  const data = 'invalid'.repeat(100)
  await writeFile(databasePath, data)
  const store = new StorageLocationStore(join(root, 'bootstrap/location.json'), root)
  await expect(requestPersistenceUpgrade({ state: await store.read(), store } as DesktopStorage)).rejects.toMatchObject({ errcode: 26 })
  expect(await readFile(databasePath, 'utf8')).toBe(data)
  expect((await store.read()).pending).toBeNull()
})
