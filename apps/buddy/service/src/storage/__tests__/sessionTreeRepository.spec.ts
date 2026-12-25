import type { DatabaseSync } from 'node:sqlite'
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { backup, DatabaseSync as Sqlite } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { extractSnapshotFiles } from '../../../../platform/storage/extractSnapshotFiles'
import { mergeBackupDatabase, selectBackupDatabase } from '../backupDatabase'
import { openBuddySqliteDatabase } from '../database'
import { relocateDatabaseReferences, relocateJournalRecord, verifyProfileReferences } from '../relocateProfileReferences'
import { BUDDY_MIGRATION_SCHEMA_VERSION } from '../schema'
import { createSessionTreeRepository, isSessionTreeLocator } from '../sessionTreeRepository'
import { readSnapshotCollectionOwnership } from '../snapshotCollectionOwnership'
import { rewriteIsolatedSnapshotDatabase } from '../snapshotDatabase'
import { createStorageSnapshot, snapshotDirectory } from '../StorageSnapshots'
import { createThreadBindingRepository } from '../threadBindingRepository'
import { withTransaction } from '../transaction'

const roots: string[] = []
const databases: DatabaseSync[] = []
const header = { type: 'session', version: 3, id: 'session' }
const root = {
  type: 'custom',
  customType: 'lexora.conversation.root.v1',
  data: { conversationId: 'task', threadId: 'thread' },
  id: 'root',
  parentId: null,
}
const first = { type: 'message', id: 'first', parentId: 'root', message: { role: 'user', content: '你好\nworld' } }
const second = { type: 'message', id: 'second', parentId: 'root', message: { role: 'user', content: 'another branch' } }
const seed = [header, root]
const branch = [first, second]
const content = [...seed, ...branch].map(entry => JSON.stringify(entry)).join('\n')

function open(databasePath: string) {
  const database = openBuddySqliteDatabase({ databasePath })
  databases.push(database)
  return database
}

function fixture(encoding?: 'UTF-16le' | 'UTF-16be') {
  const profile = mkdtempSync(join(tmpdir(), 'lexora-session-sqlite-'))
  roots.push(profile)
  const databasePath = join(profile, 'buddy/buddy.sqlite3')
  if (encoding) {
    mkdirSync(dirname(databasePath))
    const empty = new Sqlite(databasePath)
    empty.exec(`PRAGMA encoding = '${encoding}'; CREATE TABLE tmp(id); DROP TABLE tmp`)
    empty.close()
  }
  const database = open(databasePath)
  database.exec(`
    INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('task', 'Test', '2026-01-01', '2026-01-01');
    INSERT INTO execution_threads (id, conversation_id, actor_id, kind, created_at) VALUES ('thread', 'task', 'default', 'actor', '2026-01-01');
  `)
  const repository = createThreadBindingRepository(database).sessionTrees!
  return { profile, databasePath, database, repository }
}

function legacyFixture() {
  const { profile, databasePath, database } = fixture()
  const path = join(profile, 'buddy/conversations/task/session/threads', createHash('sha256').update('thread').digest('hex'), 'tree.jsonl')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  database.exec(`
    DROP TABLE session_entries;
    DROP TABLE session_trees;
    PRAGMA user_version = 50;
    INSERT INTO conversation_branches (id, conversation_id, created_at) VALUES ('branch', 'task', '2026-01-01');
    UPDATE conversations SET active_branch_id = 'branch';
    INSERT INTO messages (id, conversation_id, branch_id, role, content_json, created_at)
      VALUES ('input', 'task', 'branch', 'user', '{}', '2026-01-01');
    INSERT INTO runs (id, conversation_id, branch_id, triggering_message_id, provider, model, purpose, status, started_at, thread_id, next_event_sequence)
      VALUES ('run', 'task', 'branch', 'input', 'fixture', 'fixture', 'chat', 'completed', '2026-01-01', 'thread', 1);
  `)
  database.prepare('UPDATE runs SET pi_session_file = ?').run(path)
  database.prepare('INSERT INTO execution_thread_bindings VALUES (\'thread\', ?, \'root\')').run(path)
  database.prepare('INSERT INTO conversation_pi_trees VALUES (\'task\', ?, \'root\')').run(path)
  database.close()
  return { profile, databasePath, path }
}

afterEach(() => {
  for (const db of databases.splice(0)) {
    if (db.isOpen)
      db.close()
  }
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true })
})

describe('sQLite session trees', () => {
  it('round-trips native batches, including branches, and rejects stale or uncommitted writes', () => {
    const { database, databasePath, repository } = fixture()
    const locator = repository.create('task', 'thread', root.id, seed)
    const other = createSessionTreeRepository(open(databasePath))
    expect(isSessionTreeLocator(locator)).toBe(true)
    expect(JSON.parse(other.read('task', 'thread', locator)!)).toEqual(seed)
    expect(() => repository.append(locator, JSON.stringify(branch), 1, 'foreign')).toThrow('Stale')
    repository.append(locator, JSON.stringify(branch), 1, root.id)
    expect(() => other.append(locator, JSON.stringify(branch), 1)).toThrow('Stale')
    expect(() => withTransaction(database, () => repository.append(locator, JSON.stringify(branch), 3))).toThrow('active transaction')
    expect(JSON.parse(other.read('task', 'thread', locator)!)).toEqual([...seed, ...branch])
    expect(() => other.read('task', 'someone-else', locator)).toThrow('different thread')
    expect(() => other.read('different', undefined, locator)).toThrow('different thread')
    expect(other.read('task', 'thread', 'sqlite:session:missing')).toBeNull()
  })

  it('prepares only requested operations before BEGIN and reuses batch SQL across writes', () => {
    const { database, repository } = fixture()
    const prepare = database.prepare.bind(database)
    const queries: string[] = []
    database.prepare = (sql) => {
      expect(database.isTransaction).toBe(false)
      queries.push(sql)
      return prepare(sql)
    }
    const locator = repository.create('task', 'thread', root.id, seed)
    repository.append(locator, JSON.stringify([first]), 1, root.id)
    repository.append(locator, JSON.stringify(second), 2, root.id, 'record')
    expect(queries.filter(sql => sql.includes('json_each'))).toHaveLength(1)
    expect(queries.join(' ')).not.toMatch(/group_concat|main\.encoding|actor_public_cursors/)
    const expected = JSON.stringify([...seed, ...branch])
    expect(repository.read('task', 'thread', locator)).toBe(expected)
    const count = queries.length
    expect(queries.filter(sql => sql.includes('group_concat'))).toHaveLength(1)
    expect(repository.read('task', 'thread', locator)).toBe(expected)
    expect(queries).toHaveLength(count)
  })

  it.each([undefined, 'UTF-16le', 'UTF-16be'] as const)('reads independent UTF-8 snapshots without losing integer tokens in a %s database', (encoding) => {
    const { database, repository } = fixture(encoding)
    expect(database.prepare('PRAGMA encoding').get()?.encoding).toBe(encoding ?? 'UTF-8')
    const locator = repository.create('task', 'thread', root.id, seed)
    const entry = '{"type":"custom","id":"1","parentId":"root","customType":"测试🧭","data":9007199254740993}'
    repository.append(locator, `[${entry}]`, 1, root.id, 'single')
    const expected = `[${JSON.stringify(header)},${JSON.stringify(root)},${entry}]`
    const snapshot = repository.readBytes('task', 'thread', locator)!
    expect(Buffer.from(snapshot)).toEqual(Buffer.from(expected))
    snapshot.fill(0)
    expect(repository.read('task', 'thread', locator)).toBe(expected)
    expect(repository.readBytes('task', 'thread', 'sqlite:session:missing')).toBeNull()
  })

  it('checks ownership and committed state on native reads, including shared legacy trees', () => {
    const { database, repository } = fixture()
    const locator = repository.create('task', 'thread', root.id, seed)
    expect(() => repository.readBytes('other', undefined, locator)).toThrow('different thread')
    expect(() => repository.readBytes('task', 'other', locator)).toThrow('different thread')
    expect(() => withTransaction(database, () => repository.readBytes('task', 'thread', locator))).toThrow('active transaction')
    database.prepare('UPDATE session_trees SET thread_id = NULL WHERE session_file = ?').run(locator)
    expect(repository.readBytes('task', 'thread', locator)).not.toBeNull()
    expect(() => repository.readBytes('task', 'other', locator)).toThrow('different thread')
  })

  it('rejects surplus rows even when the stored count is zero', () => {
    const { database, repository } = fixture()
    const locator = repository.create('task', 'thread', root.id, seed)
    database.prepare('UPDATE session_trees SET entry_count = 0 WHERE session_file = ?').run(locator)
    expect(() => repository.readBytes('task', 'thread', locator)).toThrow('Incomplete session tree')
    expect(() => repository.read('task', 'thread', locator)).toThrow('Incomplete session tree')
  })

  it.each(['session_trees', 'execution_thread_bindings'])('rolls back creation when a trigger silently skips %s', (table) => {
    const { database, repository } = fixture()
    database.exec(`CREATE TEMP TRIGGER reject_create BEFORE INSERT ON ${table} BEGIN SELECT RAISE(IGNORE); END`)
    expect(() => repository.create('task', 'thread', root.id, seed)).toThrow('Missing session')
    for (const target of ['session_trees', 'session_entries', 'execution_thread_bindings'])
      expect(database.prepare(`SELECT 1 FROM ${target}`).get()).toBeUndefined()
  })

  it('rolls back failed bindings and partial batches, then cascades purge', () => {
    const { database, repository } = fixture()
    expect(() => repository.create('wrong', 'thread', root.id, seed)).toThrow('different conversation')
    expect(() => repository.create('task', 'thread', 'missing', seed)).toThrow('Missing session root')
    const locator = repository.create('task', 'thread', root.id, seed)
    expect(() => repository.create('task', 'thread', root.id, seed)).toThrow()
    expect(() => repository.append(locator, JSON.stringify([first, null]), 1)).toThrow()
    expect(() => repository.append(locator, JSON.stringify({ 0: first }), 1)).toThrow()
    expect(database.prepare('SELECT entry_count FROM session_trees').all()).toEqual([{ entry_count: 1 }])
    expect(JSON.parse(repository.read('task', 'thread', locator)!)).toEqual(seed)
    database.exec('DELETE FROM execution_thread_bindings')
    expect(() => repository.append(locator, JSON.stringify(branch), 1)).toThrow('detached')
    database.exec('DELETE FROM conversations')
    expect(database.prepare('SELECT * FROM session_trees').get()).toBeUndefined()
    expect(database.prepare('SELECT * FROM session_entries').get()).toBeUndefined()
  })

  it('upgrades a shared journal once, repoints all three references and never consults the file again', async () => {
    const { databasePath, profile, path } = legacyFixture()
    const db = open(databasePath)
    const binding = createThreadBindingRepository(db).findBinding('thread')!
    expect(isSessionTreeLocator(binding.sessionFile)).toBe(true)
    expect(db.prepare('SELECT pi_session_file FROM runs').get()?.pi_session_file).toBe(binding.sessionFile)
    expect(db.prepare('SELECT session_file FROM conversation_pi_trees').get()?.session_file).toBe(binding.sessionFile)
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(BUDDY_MIGRATION_SCHEMA_VERSION)
    expect(db.prepare('SELECT entry_count FROM session_trees').all()).toEqual([{ entry_count: 3 }])
    expect(readFileSync(path, 'utf8')).toBe(content)
    db.close()
    expect((await readSnapshotCollectionOwnership(profile, ['tasks'])).migratedSessionPaths?.size).toBe(1)
    rmSync(path)
    const reopened = open(databasePath)
    const records = createSessionTreeRepository(reopened).read('task', 'thread', binding.sessionFile)!
    expect(JSON.parse(records)).toEqual([...seed, ...branch])
    await verifyProfileReferences(reopened, profile, profile)
  })

  it('keeps the old version and references on malformed input and retries safely', () => {
    const { databasePath, path } = legacyFixture()
    writeFileSync(path, `${content}\n{"type":"message","id":"duplicate","parentId":"missing"}`)
    expect(() => open(databasePath)).toThrow('MIGRATION_PI_CORRUPTED')
    const previous = new Sqlite(databasePath)
    expect(previous.prepare('PRAGMA user_version').get()?.user_version).toBe(50)
    expect(previous.prepare('SELECT pi_session_file FROM runs').get()?.pi_session_file).toBe(path)
    expect(previous.prepare('SELECT 1 FROM sqlite_schema WHERE name = \'session_trees\'').get()).toBeUndefined()
    previous.close()
    writeFileSync(path, content)
    expect(open(databasePath).prepare('SELECT entry_count FROM session_trees').get()?.entry_count).toBe(3)
  })

  it.each([1, 2])('converts v%i once and keeps its IDs and large integers across reopens', (version) => {
    const { databasePath, profile } = legacyFixture()
    const path = join(profile, 'buddy/conversations/task/session/legacy.jsonl')
    const old = new Sqlite(databasePath)
    old.exec('DELETE FROM conversation_pi_trees; DELETE FROM execution_thread_bindings')
    old.prepare('UPDATE runs SET thread_id = NULL, pi_session_file = ?').run(path)
    old.close()
    writeFileSync(path, [
      `{"type":"session","id":"session","version":${version},"opaque":9007199254740993}`,
      '{"type":"message","id":"a","parentId":null,"message":{"role":"user","content":"hello","opaque":9007199254740995}}',
      '{"type":"message","id":"b","parentId":"a","message":{"role":"user","content":"bye"}}',
    ].join('\n'))
    const migrated = open(databasePath)
    const locator = String(migrated.prepare('SELECT pi_session_file FROM runs').get()?.pi_session_file)
    const repository = createSessionTreeRepository(migrated)
    expect(() => repository.read('task', 'missing-thread', locator)).toThrow('different thread')
    const records = repository.read('task', 'thread', locator)!
    expect(records).toContain('9007199254740993')
    expect(records).toContain('9007199254740995')
    const [session, a, b] = JSON.parse(records)
    expect(session.version).toBe(3)
    expect(a.id).toBeTypeOf('string')
    expect(b.parentId).toBe(a.id)
    migrated.close()
    rmSync(path)
    expect(createSessionTreeRepository(open(databasePath)).read('task', 'thread', locator)).toBe(records)
  })

  it('validates large journals using Rust and preserves opaque JSON numbers', () => {
    const { databasePath, path } = legacyFixture()
    const entries = Array.from({ length: 4096 }, (_, index) =>
      `{"type":"custom","id":"item-${index}","parentId":"root","customType":"fixture","data":{"integer":9007199254740993,"text":"${'x'.repeat(256)}"}}`)
    writeFileSync(path, [content, ...entries].join('\n'))
    const database = open(databasePath)
    const locator = createThreadBindingRepository(database).findBinding('thread')!.sessionFile
    const records = createSessionTreeRepository(database).read('task', 'thread', locator)!
    expect(records).toContain('9007199254740993')
    expect(JSON.parse(records)).toHaveLength(4100)
  })

  it('rejects foreign conversation roots and never guesses an alternative session', () => {
    const { databasePath, path } = legacyFixture()
    writeFileSync(path, content.replace('"conversationId":"task"', '"conversationId":"another"'))
    expect(() => open(databasePath)).toThrow('MIGRATION_PI_BINDING_MISSING')
    rmSync(path)
    expect(() => open(databasePath)).toThrow('MIGRATION_PI_SOURCE_MISSING')
  })

  it('upgrades a staged old snapshot without writing the live profile or dropping orphan files', async () => {
    const { profile, databasePath, path } = legacyFixture()
    writeFileSync(join(dirname(path), 'orphan.jsonl'), 'unreferenced bytes')
    const before = readFileSync(databasePath)
    const signal = new AbortController().signal
    const report = () => {}
    const manifest = await createStorageSnapshot(profile, randomUUID(), signal, report, undefined, { scopes: ['tasks'], credentials: false })
    expect(manifest.files.some(file => file.path.endsWith('/tree.jsonl'))).toBe(false)
    expect(manifest.files.some(file => file.path.endsWith('/orphan.jsonl'))).toBe(true)
    expect(readFileSync(databasePath)).toEqual(before)
    expect(readFileSync(path, 'utf8')).toBe(content)
    const extracted = join(profile, 'extracted')
    await extractSnapshotFiles(snapshotDirectory(profile, manifest.id), extracted, manifest, { signal, report })
    const database = open(join(extracted, 'buddy/buddy.sqlite3'))
    const locator = createThreadBindingRepository(database).findBinding('thread')!.sessionFile
    expect(JSON.parse(createSessionTreeRepository(database).read('task', 'thread', locator)!)).toEqual([...seed, ...branch])
    const migrated = open(databasePath)
    expect(createThreadBindingRepository(migrated).findBinding('thread')?.sessionFile).toBe(locator)
    migrated.close()
    await rewriteIsolatedSnapshotDatabase(databasePath, db => mergeBackupDatabase(db, database, ['tasks']))
    const merged = open(databasePath)
    expect(merged.prepare('SELECT entry_count FROM session_trees').all()).toEqual([{ entry_count: 3 }])
  })

  it('preserves opaque numbers in the same record as a relocated path in both storage formats', async () => {
    const { profile, database, databasePath, repository } = fixture()
    const locator = repository.create('task', 'thread', root.id, seed)
    const old = join(profile, 'data')
    const next = join(profile, 'moved')
    const payload = `{"type":"custom","id":"large","parentId":"root","data":{"path":${JSON.stringify(old)},"n":9007199254740993}}`
    const expected = payload.replace(JSON.stringify(old), JSON.stringify(next))
    expect(relocateJournalRecord(payload, old, next)).toBe(expected)
    repository.append(locator, `[${payload}]`, 1, root.id)
    database.close()
    await rewriteIsolatedSnapshotDatabase(databasePath, db => relocateDatabaseReferences(db, old, next))
    expect(createSessionTreeRepository(open(databasePath)).read('task', 'thread', locator)).toContain(expected)
  })

  it('keeps a native backup self contained and prevents shorter snapshots from truncating a session', async () => {
    const { profile, database, databasePath, repository } = fixture()
    const locator = repository.create('task', 'thread', root.id, [{ ...header, cwd: join(profile, 'workspace') }, root])
    const copy = join(profile, 'snapshot.sqlite3')
    await backup(database, copy)
    repository.append(locator, JSON.stringify(branch), 1)
    database.close()
    await rewriteIsolatedSnapshotDatabase(copy, db => selectBackupDatabase(db, ['tasks']))
    const snapshot = open(copy)
    await rewriteIsolatedSnapshotDatabase(databasePath, db => mergeBackupDatabase(db, snapshot, ['tasks']))
    const merged = open(databasePath)
    expect(JSON.parse(createSessionTreeRepository(merged).read('task', 'thread', locator)!)).toHaveLength(4)
    merged.close()
    snapshot.close()
    await rewriteIsolatedSnapshotDatabase(copy, db => relocateDatabaseReferences(db, profile, join(profile, 'moved')))
    const moved = open(copy)
    expect(JSON.parse(createSessionTreeRepository(moved).read('task', 'thread', locator)!)[0].cwd).toBe(join(profile, 'moved', 'workspace'))
    moved.close()
    await rewriteIsolatedSnapshotDatabase(copy, db => selectBackupDatabase(db, ['providers']))
    const filtered = open(copy)
    expect(filtered.prepare('SELECT * FROM session_entries').all()).toEqual([])
    expect(filtered.prepare('SELECT * FROM session_trees').all()).toEqual([])
  })
})
