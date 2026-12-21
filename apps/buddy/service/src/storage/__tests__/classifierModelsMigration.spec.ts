import type { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { openBuddyDatabase } from '../database'
import { BUDDY_SCHEMA_VERSION } from '../schema'
import { MIGRATION_TEST_TIMEOUT } from './migrationFixture'

const databases: DatabaseSync[] = []
const directories: string[] = []

afterEach(() => {
  for (const database of databases.splice(0))
    database.close()
  for (const directory of directories.splice(0))
    rmSync(directory, { force: true, recursive: true })
})

function track(database: DatabaseSync): DatabaseSync {
  databases.push(database)
  return database
}

function providerModelSchema(database: DatabaseSync): unknown[] {
  return database.prepare(`
    SELECT type, name, sql FROM sqlite_master
    WHERE tbl_name = 'provider_model_states'
    ORDER BY type, name
  `).all()
}

function schemaVersion(database: DatabaseSync): number {
  return (database.prepare('PRAGMA schema_version').get() as { schema_version: number }).schema_version
}

function removeClassifierAllowance(database: DatabaseSync): void {
  const table = database.prepare(`
    SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'provider_model_states'
  `).get() as { sql: string }
  const dependents = database.prepare(`
    SELECT sql FROM sqlite_master
    WHERE tbl_name = 'provider_model_states' AND name != 'provider_model_states' AND sql IS NOT NULL
    ORDER BY type, name
  `).all() as Array<{ sql: string }>
  const columns = (database.prepare('PRAGMA table_info(provider_model_states)').all() as Array<{ name: string }>).map(column => column.name)
  expect(table.sql).toContain(`, 'classifier'`)
  expect(columns).toHaveLength(31)
  expect(columns).toContain('resolution_json')
  const columnList = columns.join(', ')
  const nextSql = table.sql
    .replaceAll(`, 'classifier'`, '')
    .replace('provider_model_states', 'provider_model_states_next')
  database.exec('PRAGMA foreign_keys = OFF')
  database.exec('BEGIN IMMEDIATE')
  try {
    database.exec(nextSql)
    database.exec(`
      INSERT INTO provider_model_states_next (${columnList})
      SELECT ${columnList} FROM provider_model_states
    `)
    database.exec(`
      DROP TABLE provider_model_states;
      ALTER TABLE provider_model_states_next RENAME TO provider_model_states;
    `)
    for (const dependent of dependents)
      database.exec(dependent.sql)
    database.exec('COMMIT')
  }
  catch (error) {
    if (database.isTransaction)
      database.exec('ROLLBACK')
    throw error
  }
  database.exec('PRAGMA foreign_keys = ON')
  const downgraded = database.prepare(`
    SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'provider_model_states'
  `).get() as { sql: string }
  expect(downgraded.sql).not.toContain(`'classifier'`)
  expect(downgraded.sql).toContain('resolution_json')
}

it('accepts classifier model rows on a fresh database without bumping the schema version', () => {
  const database = track(openBuddyDatabase({ databasePath: ':memory:' }))
  expect(database.prepare('PRAGMA user_version').get()).toEqual({ user_version: BUDDY_SCHEMA_VERSION })
  expect((database.prepare(`
    SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'provider_model_states'
  `).get() as { sql: string }).sql).toContain(`'classifier'`)
  database.exec(`
    INSERT INTO provider_model_states (
      provider_id, model_id, display_name, api, input_json, reasoning, cost_json, source, enabled, available,
      created_at, updated_at, model_type, type_override, context_window, max_tokens
    ) VALUES (
      'service', 'classifier', 'Classifier', 'openai-completions', '["text"]', 0, '{}', 'manual', 1, 1,
      'created', 'updated', 'classifier', 'classifier', NULL, NULL
    )
  `)
  expect(database.prepare(`
    SELECT model_type, type_override, context_window, max_tokens
    FROM provider_model_states WHERE model_id = 'classifier'
  `).get()).toEqual({
    model_type: 'classifier',
    type_override: 'classifier',
    context_window: null,
    max_tokens: null,
  })
})

it('upgrades an existing current database to classifier idempotently and preserves resolution triggers', () => {
  const directory = mkdtempSync(join(tmpdir(), 'buddy-classifier-model-type-'))
  directories.push(directory)
  const databasePath = join(directory, 'buddy.sqlite3')
  const created = openBuddyDatabase({ databasePath })
  created.exec(`
    INSERT INTO provider_model_states (
      provider_id, model_id, display_name, api, input_json, reasoning, cost_json, context_window, max_tokens,
      source, enabled, available, created_at, updated_at, resolution_json, catalog_selection_json, service_metadata_json
    ) VALUES (
      'service', 'kept', 'Kept', 'openai-completions', '["text"]', 0, '{}', 32000, 4096,
      'synced', 1, 1, 'created', 'updated', '{"kind":"resolved"}', '{"providerId":"catalog","modelId":"kept"}', '{}'
    );
    INSERT INTO provider_resolution_checkpoints (provider_id, input_fingerprint) VALUES ('service', 'kept');
  `)
  const before = created.prepare('SELECT * FROM provider_model_states').all()
  const version = created.prepare('PRAGMA user_version').get()
  try {
    removeClassifierAllowance(created)
  }
  finally {
    created.close()
  }

  const upgraded = openBuddyDatabase({ databasePath })
  let settledSchemaVersion = 0
  let rows: unknown[] = []
  let schemaAfterUse: unknown[] = []
  try {
    expect(upgraded.prepare('PRAGMA user_version').get()).toEqual(version)
    expect(version).toEqual({ user_version: BUDDY_SCHEMA_VERSION })
    expect(upgraded.prepare('SELECT * FROM provider_model_states').all()).toEqual(before)
    expect(upgraded.prepare('SELECT * FROM provider_resolution_checkpoints').all()).toEqual([
      { provider_id: 'service', input_fingerprint: 'kept' },
    ])
    const upgradedSchema = providerModelSchema(upgraded)
    expect(upgradedSchema).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'provider_model_override_pair_insert' }),
      expect.objectContaining({ name: 'provider_model_override_pair_update' }),
      expect.objectContaining({ name: 'provider_resolution_invalidate_insert' }),
      expect.objectContaining({ name: 'provider_resolution_invalidate_update' }),
      expect.objectContaining({ name: 'provider_resolution_invalidate_delete' }),
      expect.objectContaining({ name: 'idx_provider_model_states_provider' }),
    ]))
    settledSchemaVersion = schemaVersion(upgraded)

    upgraded.exec(`
      UPDATE provider_model_states
      SET model_type = 'classifier', type_override = 'classifier', context_window = NULL, max_tokens = NULL
      WHERE model_id = 'kept'
    `)
    expect(upgraded.prepare('SELECT * FROM provider_resolution_checkpoints').all()).toEqual([])
    upgraded.exec(`INSERT INTO provider_resolution_checkpoints (provider_id, input_fingerprint) VALUES ('service', 'after-update')`)
    upgraded.exec(`
      INSERT INTO provider_model_states (
        provider_id, model_id, display_name, api, input_json, reasoning, cost_json, source, enabled, available,
        created_at, updated_at, model_type, type_override
      ) VALUES (
        'service', 'added', 'Added', 'openai-completions', '["text"]', 0, '{}', 'manual', 1, 1,
        'created', 'updated', 'classifier', 'classifier'
      )
    `)
    expect(upgraded.prepare('SELECT * FROM provider_resolution_checkpoints').all()).toEqual([])
    upgraded.exec(`INSERT INTO provider_resolution_checkpoints (provider_id, input_fingerprint) VALUES ('service', 'after-insert')`)
    upgraded.exec(`DELETE FROM provider_model_states WHERE model_id = 'added'`)
    expect(upgraded.prepare('SELECT * FROM provider_resolution_checkpoints').all()).toEqual([])

    upgraded.exec(`INSERT INTO provider_resolution_checkpoints (provider_id, input_fingerprint) VALUES ('service', 'stable')`)
    expect(() => upgraded.exec(`
      INSERT INTO provider_model_states (
        provider_id, model_id, display_name, api, input_json, reasoning, cost_json, source, enabled, available,
        created_at, updated_at, model_type, override_context_window
      ) VALUES (
        'service', 'bad-insert', 'Bad', 'openai-completions', '["text"]', 0, '{}', 'manual', 1, 1,
        'created', 'updated', 'classifier', 100
      )
    `)).toThrow(/provider model parameter override must be a valid pair/)
    expect(() => upgraded.exec(`UPDATE provider_model_states SET override_max_tokens = 50 WHERE model_id = 'kept'`)).toThrow(/provider model parameter override must be a valid pair/)
    expect(upgraded.prepare('SELECT model_id FROM provider_model_states').all()).toEqual([{ model_id: 'kept' }])
    expect(upgraded.prepare(`
      SELECT model_type, type_override, context_window, max_tokens, override_context_window, override_max_tokens, resolution_json
      FROM provider_model_states WHERE model_id = 'kept'
    `).get()).toEqual({
      model_type: 'classifier',
      type_override: 'classifier',
      context_window: null,
      max_tokens: null,
      override_context_window: null,
      override_max_tokens: null,
      resolution_json: '{"kind":"resolved"}',
    })
    expect(upgraded.prepare('SELECT * FROM provider_resolution_checkpoints').all()).toEqual([
      { provider_id: 'service', input_fingerprint: 'stable' },
    ])
    rows = upgraded.prepare('SELECT * FROM provider_model_states ORDER BY model_id').all()
    schemaAfterUse = providerModelSchema(upgraded)
    expect(schemaAfterUse).toEqual(upgradedSchema)
  }
  finally {
    if (upgraded.isOpen)
      upgraded.close()
  }

  const reopened = track(openBuddyDatabase({ databasePath }))
  expect(reopened.prepare('PRAGMA user_version').get()).toEqual(version)
  expect(schemaVersion(reopened)).toBe(settledSchemaVersion)
  expect(providerModelSchema(reopened)).toEqual(schemaAfterUse)
  expect(reopened.prepare('SELECT * FROM provider_model_states ORDER BY model_id').all()).toEqual(rows)
  expect(reopened.prepare('SELECT * FROM provider_resolution_checkpoints').all()).toEqual([
    { provider_id: 'service', input_fingerprint: 'stable' },
  ])
  expect(reopened.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
}, MIGRATION_TEST_TIMEOUT)
