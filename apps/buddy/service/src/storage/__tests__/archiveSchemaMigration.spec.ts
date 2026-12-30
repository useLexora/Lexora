import type { BuddySchemaMigration } from '../schema'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { installDeliveryCapture } from '../../delivery/captureDelivery'
import { openBuddyDatabase, openBuddyMigrationCandidate, openBuddySqliteDatabase } from '../database'
import { createDeliveryRepository } from '../deliveryRepository'
import { BUDDY_PERSISTENCE_SCHEMA_LINEAGE } from '../migrations/v43Persistence'
import { BUDDY_MIGRATION_SCHEMA_VERSION, BUDDY_SCHEMA_MIGRATIONS } from '../schema'
import { createSpaceRepository } from '../spaceRepository'
import { MIGRATION_TEST_TIMEOUT, openMigrationFixtureDatabase } from './migrationFixture'
import { seedSqliteRun } from './sqliteRunFixture'

const roots: string[] = []
const databases: DatabaseSync[] = []
const now = '2026-11-09T00:00:00.000Z'

afterEach(() => {
  for (const database of databases.splice(0)) {
    if (database.isOpen)
      database.close()
  }
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'lexora-archive-schema-'))
  roots.push(root)
  const databasePath = join(root, 'buddy.sqlite3')
  const database = openMigrationFixtureDatabase(databasePath)
  databases.push(database)
  apply(database, BUDDY_SCHEMA_MIGRATIONS.filter(migration => migration.version <= 41))
  return { root, databasePath, database }
}

function apply(database: DatabaseSync, migrations: readonly BuddySchemaMigration[]) {
  for (const migration of migrations) {
    database.exec(migration.sql)
    database.exec(`PRAGMA user_version = ${migration.version}`)
  }
}

function snapshot(database: DatabaseSync, columns?: Record<string, string[]>) {
  const names = columns ?? Object.fromEntries(database.prepare('SELECT name FROM sqlite_master WHERE type = \'table\' AND name NOT LIKE \'sqlite_%\' ORDER BY name').all().map(({ name }) => [String(name), database.prepare(`PRAGMA table_info("${name}")`).all().map(column => String(column.name))]))
  return {
    columns: names,
    rows: Object.fromEntries(Object.entries(names).map(([table, fields]) => [table, database.prepare(`SELECT ${fields.map(field => `"${field}"`).join(', ')} FROM "${table}"`).all().map(row => JSON.stringify(row)).sort()])),
  }
}

function seed(database: DatabaseSync, sessionFile: string) {
  database.exec(`
    INSERT INTO conversations (id, title, deleted_at, created_at, updated_at) VALUES
      ('task', 'Keep task', NULL, '${now}', '${now}'),
      ('removed', 'Legacy tombstone', '${now}', '${now}', '${now}');
    INSERT INTO conversation_branches (id, conversation_id, created_at) VALUES ('branch', 'task', '${now}');
    UPDATE conversations SET active_branch_id = 'branch' WHERE id = 'task';
    INSERT INTO conversation_members (conversation_id, actor_id, joined_at) VALUES ('task', 'default', '${now}');
    INSERT INTO messages (id, conversation_id, branch_id, role, content_json, created_at)
      VALUES ('input', 'task', 'branch', 'user', '{"text":"Keep input"}', '${now}');
    INSERT INTO runs (id, conversation_id, branch_id, triggering_message_id, provider, model, purpose, status, started_at)
      VALUES ('run', 'task', 'branch', 'input', 'fixture', 'fixture', 'chat', 'completed', '${now}');
    INSERT INTO extension_invocations (id, extension_id, action_id, conversation_id, trigger, status, started_at)
      VALUES ('invocation', 'fixture', 'fixture', 'task', 'user', 'completed', '${now}');
    INSERT INTO usage_records (id, run_id, invocation_id, source_entry_id, provider, model, purpose,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens,
      input_cost, output_cost, cache_read_cost, cache_write_cost, total_cost, created_at)
      VALUES ('usage-run', 'run', NULL, 'entry', 'fixture', 'fixture', 'chat', 1, 2, 3, 4, 10, 1, 2, 3, 4, 10, '${now}'),
        ('usage-action', NULL, 'invocation', 'entry', 'fixture', 'fixture', 'extension.action', 1, 2, 3, 4, 10, 1, 2, 3, 4, 10, '${now}');
  `)
  database.prepare('UPDATE runs SET pi_session_file = ?').run(sessionFile)
  database.prepare('INSERT INTO conversation_pi_trees (conversation_id, session_file, root_entry_id) VALUES (?, ?, ?)').run('task', sessionFile, 'root')
}

function readyV50() {
  const f = fixture()
  seed(f.database, '/synthetic/session.jsonl')
  apply(f.database, BUDDY_SCHEMA_MIGRATIONS.filter(migration => migration.version >= 42 && migration.version <= 50))
  f.database.exec(`
    UPDATE storage_profile SET authority = 'sqlite', migration_state = 'ready';
    UPDATE runs SET next_event_sequence = 19;
    INSERT INTO command_receipts
      (data_generation, actor_id, command_id, method, fingerprint_version, fingerprint, source_instance_id, decision, target_json, result_json, decided_at)
      SELECT data_generation, local_actor_id, 'v50-command', 'fixture.command', 1, 'fingerprint', 'instance', 'accepted', '{}', '{"kept":true}', '${now}' FROM storage_profile;
  `)
  return f
}

function open(databasePath: string) {
  const database = openBuddyDatabase({ databasePath })
  databases.push(database)
  return database
}

describe('archive schema lineage', { timeout: MIGRATION_TEST_TIMEOUT }, () => {
  it('upgrades the real v41 database in place without importing JSONL, altering external files or scheduling old tombstones', () => {
    const { root, databasePath, database: previous } = fixture()
    const external = mkdtempSync(join(tmpdir(), 'lexora-archive-external-'))
    roots.push(external)
    mkdirSync(join(root, 'runs'))
    const eventFile = join(root, 'runs', 'run.jsonl')
    const sessionFile = join(external, 'session.jsonl')
    writeFileSync(eventFile, '{"sequence":1,"type":"run.completed"}\n')
    writeFileSync(sessionFile, '{"id":"root","type":"session","preserved":true}\n')
    seed(previous, sessionFile)
    const before = snapshot(previous)
    previous.close()
    const inode = statSync(databasePath).ino
    const files = [eventFile, sessionFile].map(path => ({ path, bytes: readFileSync(path), mtime: statSync(path).mtimeMs }))
    const upgraded = open(databasePath)
    expect(upgraded.prepare('PRAGMA user_version').get()?.user_version).toBe(42)
    expect(statSync(databasePath).ino).toBe(inode)
    expect(snapshot(upgraded, before.columns)).toEqual(before)
    expect(upgraded.prepare('SELECT name FROM sqlite_master WHERE name IN (\'storage_profile\', \'managed_files\', \'product_content_references\')').all()).toEqual([])
    expect(upgraded.prepare('SELECT archived_at, metadata_revision FROM conversations').all()).toEqual([{ archived_at: null, metadata_revision: 0 }, { archived_at: null, metadata_revision: 0 }])
    expect(upgraded.prepare('SELECT * FROM conversation_archive_policy').all()).toEqual([{ id: 1, days: 0 }])
    expect(upgraded.prepare('SELECT * FROM conversation_deletion_jobs').all()).toEqual([])
    expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(upgraded.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok')
    for (const file of files) {
      expect(readFileSync(file.path)).toEqual(file.bytes)
      expect(statSync(file.path).mtimeMs).toBe(file.mtime)
    }
    expect(readdirSync(external)).toEqual(['session.jsonl'])
  })

  it.each([42, 43, 44, 50, BUDDY_MIGRATION_SCHEMA_VERSION])('upgrades or reopens v%s preserving identity, receipts and revisions', (version) => {
    const { databasePath, database: previous } = fixture()
    seed(previous, '/synthetic/session.jsonl')
    apply(previous, BUDDY_SCHEMA_MIGRATIONS.filter(migration => migration.version >= 42 && migration.version <= version))
    previous.exec(`UPDATE conversations SET archived_at = '${now}' WHERE id = 'task'`)
    previous.prepare('INSERT INTO spaces (id, name, memory_scope, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('local-space', 'Existing space', 'space_only', now, now)
    const identity = version >= 43 ? previous.prepare('SELECT * FROM storage_profile').get() : undefined
    if (identity) {
      previous.exec(`INSERT INTO command_receipts
        (data_generation, actor_id, command_id, method, fingerprint_version, fingerprint, source_instance_id, decision, target_json, result_json, decided_at)
        SELECT data_generation, local_actor_id, 'preserved-command', 'fixture.command', 1, 'fingerprint', 'instance', 'accepted', '{}', '{"kept":true}', '${now}' FROM storage_profile`)
    }
    const receipts = identity ? previous.prepare('SELECT * FROM command_receipts').all() : []
    if (identity)
      previous.exec('UPDATE product_query_revisions SET revision = 9007199254740993')
    const revisions = identity
      ? previous.prepare('SELECT table_name, scope, CAST(revision AS TEXT) AS revision FROM product_query_revisions').all()
      : []
    previous.close()
    const candidate = openBuddyMigrationCandidate({ databasePath })
    databases.push(candidate)
    expect(candidate.prepare('PRAGMA user_version').get()?.user_version).toBe(BUDDY_MIGRATION_SCHEMA_VERSION)
    expect(candidate.prepare('SELECT lineage FROM buddy_schema_lineage').get()?.lineage).toBe(BUDDY_PERSISTENCE_SCHEMA_LINEAGE)
    expect(candidate.prepare('SELECT archived_at, metadata_revision FROM conversations WHERE id = \'task\'').get()).toEqual({ archived_at: now, metadata_revision: 1 })
    expect(candidate.prepare('SELECT name, wsl_workspace, ssh_workspace FROM spaces WHERE id = ?').get('local-space')).toEqual({ name: 'Existing space', wsl_workspace: null, ssh_workspace: null })
    expect(candidate.prepare('SELECT authority FROM storage_profile').get()?.authority).toBe('legacy_jsonl')
    if (identity)
      expect(candidate.prepare('SELECT * FROM storage_profile').get()).toEqual(identity)
    expect(candidate.prepare('SELECT * FROM command_receipts').all()).toEqual(receipts)
    for (const row of revisions)
      expect(candidate.prepare('SELECT CAST(revision AS TEXT) AS revision FROM product_query_revisions WHERE table_name = ? AND scope = ?').get(row.table_name!, row.scope!)).toEqual({ revision: row.revision })
    expect(candidate.prepare('SELECT name FROM sqlite_master WHERE name IN (\'managed_files\', \'product_content_reference_owners\')').all()).toHaveLength(2)
    expect(candidate.prepare('SELECT * FROM conversation_deletion_jobs').all()).toEqual([])
    expect(candidate.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('upgrades a ready v50 database without changing any existing row or replaying completed runs', () => {
    const { databasePath, database } = readyV50()
    const before = snapshot(database)
    database.close()
    const upgraded = openBuddySqliteDatabase({ databasePath })
    databases.push(upgraded)
    expect(upgraded.prepare('PRAGMA user_version').get()).toEqual({ user_version: 51 })
    expect(snapshot(upgraded, before.columns)).toEqual(before)
    expect(upgraded.prepare('SELECT * FROM delivery_rules').all()).toEqual([])
    expect(upgraded.prepare('SELECT * FROM delivery_records').all()).toEqual([])
    expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(upgraded.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok')
    const stop = installDeliveryCapture(upgraded)
    const rule = createDeliveryRepository(upgraded).save({ scope: 'global', trigger: 'completed', content: 'status', enabled: true, targets: [{ targetId: 'target', bindingId: 'binding' }], expectedRevision: null })
    upgraded.exec(`UPDATE runs SET status = 'completed' WHERE id = 'run'`)
    stop()
    upgraded.close()
    expect(() => openBuddyDatabase({ databasePath })).toThrow('newer schema version')
    const reopened = openBuddySqliteDatabase({ databasePath })
    databases.push(reopened)
    expect(createDeliveryRepository(reopened).listRules({})).toEqual([rule])
    expect(reopened.prepare('SELECT * FROM delivery_records').all()).toEqual([])
  })

  it('enforces one rule per subject and event, deduplicates by source/event/target and removes history only with its source', () => {
    const db = openBuddySqliteDatabase({ databasePath: ':memory:' })
    databases.push(db)
    seedSqliteRun(db, 'live')
    const targets = JSON.stringify([{ targetId: 'target', bindingId: 'binding' }])
    const save = db.prepare(`INSERT INTO delivery_rules
      (id, revision, data_generation, scope, run_id, include_manual, enabled, trigger, content, targets_json)
      SELECT ?, 1, data_generation, 'run', 'live', 0, 1, ?, 'result', ? FROM storage_profile`)
    save.run('rule', 'completed', targets)
    expect(() => save.run('duplicate', 'completed', targets)).toThrow('UNIQUE')
    expect(() => save.run('invalid', 'failed', '[]')).toThrow('CHECK')
    expect(() => save.run('invalid', 'approval', targets)).toThrow('CHECK')
    save.run('failure', 'failed', targets)
    const freeze = db.prepare(`INSERT INTO delivery_records
      (id, data_generation, rule_id, rule_revision, scope, source_key, trigger, content, target_id, binding_id, run_id, status, attempt, created_at, updated_at)
      SELECT ?, data_generation, ?, 1, 'run', 'run:live', ?, 'result', ?, ?, 'live', 'unknown', 1, '${now}', '${now}' FROM storage_profile`)
    freeze.run('first', 'rule', 'completed', 'target', 'binding')
    expect(() => freeze.run('duplicate', 'replacement', 'completed', 'target', 'new-binding')).toThrow('UNIQUE')
    freeze.run('second', 'rule', 'completed', 'other', 'other-binding')
    freeze.run('third', 'failure', 'failed', 'target', 'binding')
    db.exec(`DELETE FROM delivery_rules WHERE id = 'rule'`)
    expect(db.prepare('SELECT id FROM delivery_records').all()).toHaveLength(3)
    db.exec(`DELETE FROM runs WHERE id = 'live'`)
    expect(db.prepare('SELECT id FROM delivery_records').all()).toEqual([])
    expect(db.prepare('SELECT id FROM delivery_rules').all()).toEqual([])
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it.each(['index collision', 'foreign key violation'])('rolls v51 back to a recoverable v50 after a late %s', (fault) => {
    const { databasePath, database } = readyV50()
    const before = snapshot(database)
    if (fault === 'index collision')
      database.exec('CREATE INDEX delivery_records_created ON conversations(created_at, id)')
    else
      database.exec(`PRAGMA foreign_keys = OFF; CREATE TABLE fault (id TEXT REFERENCES runs(id)); INSERT INTO fault VALUES ('missing')`)
    database.close()
    expect(() => openBuddySqliteDatabase({ databasePath })).toThrow(fault === 'index collision' ? 'already exists' : 'inconsistent schema')
    const failed = new DatabaseSync(databasePath)
    databases.push(failed)
    expect(failed.prepare('PRAGMA user_version').get()).toEqual({ user_version: 50 })
    expect(failed.prepare(`SELECT name FROM sqlite_schema WHERE tbl_name IN ('delivery_rules', 'delivery_records')`).all()).toEqual([])
    expect(snapshot(failed, before.columns)).toEqual(before)
    failed.exec(fault === 'index collision' ? 'DROP INDEX delivery_records_created' : 'DROP TABLE fault')
    failed.close()
    const recovered = openBuddySqliteDatabase({ databasePath })
    databases.push(recovered)
    expect(recovered.prepare('PRAGMA user_version').get()).toEqual({ user_version: 51 })
    expect(snapshot(recovered, before.columns)).toEqual(before)
  })

  it.each([
    'DROP TABLE delivery_rules',
    'ALTER TABLE delivery_records RENAME COLUMN binding_id TO missing_binding',
    'DROP INDEX delivery_rules_global_trigger',
    'DROP INDEX delivery_records_source; CREATE INDEX delivery_records_source ON delivery_records(source_key, trigger, target_id)',
  ])('rejects damaged delivery constraints before writable open: %s', (damage) => {
    const { databasePath, database } = readyV50()
    apply(database, BUDDY_SCHEMA_MIGRATIONS.filter(migration => migration.version === 51))
    database.exec(damage)
    database.close()
    const before = readFileSync(databasePath)
    for (const opener of [openBuddyMigrationCandidate, openBuddySqliteDatabase])
      expect(() => opener({ databasePath })).toThrow('incomplete delivery schema')
    expect(readFileSync(databasePath)).toEqual(before)
  })

  it('keeps local and WSL targets, trusted roots and grants intact when adding SSH to v49', () => {
    const { database, databasePath } = fixture()
    apply(database, BUDDY_SCHEMA_MIGRATIONS.filter(migration => migration.version >= 42 && migration.version <= 49))
    database.exec('UPDATE storage_profile SET authority = \'sqlite\', migration_state = \'ready\'')
    const spaces = createSpaceRepository(database)
    const wsl = { distributionId: '4b15bbcb-76fe-4c80-883e-82d39658b854', distributionName: 'Example', uid: 1000, user: 'dev', home: '/home/dev' }
    for (const id of ['local', 'linux']) {
      spaces.create({
        id,
        name: id,
        wsl: id === 'linux' ? wsl : undefined,
        memoryScope: 'space_only',
        createdAt: now,
        primaryDirectory: { id: `${id}-main`, root: '/work', canonicalRoot: '/work', accessGrantedAt: now, resourcesTrustedAt: now },
        additionalDirectories: [{ id: `${id}-extra`, root: '/extra', canonicalRoot: '/extra', accessGrantedAt: now }],
      })
    }
    const before = spaces.list()
    database.close()
    const upgraded = openBuddySqliteDatabase({ databasePath })
    databases.push(upgraded)
    expect(upgraded.prepare('PRAGMA user_version').get()?.user_version).toBe(BUDDY_MIGRATION_SCHEMA_VERSION)
    expect(createSpaceRepository(upgraded).list()).toEqual(before)
    expect(upgraded.prepare('SELECT id FROM spaces WHERE ssh_workspace IS NOT NULL').all()).toEqual([])
    expect(() => upgraded.exec('UPDATE spaces SET wsl_workspace = NULL WHERE id = \'linux\'')).toThrow('SPACE_WORKSPACE_IMMUTABLE')
    expect(upgraded.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok')
    upgraded.close()
    const reopened = openBuddySqliteDatabase({ databasePath })
    databases.push(reopened)
    expect(createSpaceRepository(reopened).list()).toEqual(before)
  })

  it('refuses an incomplete SSH schema before opening a writable database', () => {
    const { database, databasePath } = fixture()
    apply(database, BUDDY_SCHEMA_MIGRATIONS.filter(migration => migration.version >= 42 && migration.version <= 49))
    database.exec('PRAGMA user_version = 50')
    database.close()
    const before = readFileSync(databasePath)
    expect(() => openBuddyMigrationCandidate({ databasePath })).toThrow('incomplete SSH space schema')
    expect(readFileSync(databasePath)).toEqual(before)
  })

  it.each([false, true])('rejects a mismatched lineage (live WAL=%s) before changing database bytes or version', (wal) => {
    const { databasePath, database } = fixture()
    seed(database, '/synthetic/session.jsonl')
    apply(database, BUDDY_SCHEMA_MIGRATIONS.filter(migration => migration.version === 42))
    database.exec(`PRAGMA user_version = ${BUDDY_MIGRATION_SCHEMA_VERSION}`)
    if (wal) {
      database.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0')
      database.exec('UPDATE conversations SET title = \'Keep committed WAL data\' WHERE id = \'task\'')
    }
    else {
      database.close()
    }
    const paths = wal ? [databasePath, `${databasePath}-wal`] : [databasePath]
    const original = paths.map(path => readFileSync(path))
    for (const opener of [openBuddyDatabase, openBuddyMigrationCandidate, openBuddySqliteDatabase]) {
      expect(() => opener({ databasePath })).toThrowError(expect.objectContaining({ name: 'BuddyDatabaseVersionError', reason: 'incompatible schema lineage' }))
      paths.forEach((path, index) => expect(readFileSync(path).equals(original[index]!)).toBe(true))
    }
    const check = new DatabaseSync(databasePath, { readOnly: true })
    databases.push(check)
    expect(check.prepare('PRAGMA user_version').get()?.user_version).toBe(BUDDY_MIGRATION_SCHEMA_VERSION)
    expect(check.prepare('SELECT title FROM conversations WHERE id = \'task\'').get()?.title).toBe(wal ? 'Keep committed WAL data' : 'Keep task')
  })
})
