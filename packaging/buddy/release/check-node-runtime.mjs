import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { backup, DatabaseSync } from 'node:sqlite'

// Run with the service binary before and after packaging. An in-memory
// database cannot exercise WAL or a snapshot of an uncheckpointed write.
async function main() {
  const [nodeVersion, sqliteVersion] = process.argv.slice(2)
  assert.equal(process.versions.node, nodeVersion, 'Unexpected service Node.js version')
  assert.equal(process.versions.sqlite, sqliteVersion, 'Unexpected service SQLite version')
  using directory = mkdtempDisposableSync(join(tmpdir(), 'lexora-node-runtime-'))
  using db = new DatabaseSync(join(directory.path, 'probe.sqlite3'))
  assert.equal(db.prepare('SELECT sqlite_version() AS version').get().version, sqliteVersion)
  assert.equal(db.prepare('PRAGMA journal_mode = WAL').get().journal_mode, 'wal')
  db.exec('PRAGMA synchronous = FULL')
  assert.equal(db.prepare('PRAGMA synchronous').get().synchronous, 2)
  db.exec('CREATE TABLE entries (id INTEGER PRIMARY KEY, entry TEXT NOT NULL CHECK(json_valid(entry))) STRICT')
  db.prepare('INSERT INTO entries SELECT key, value FROM json_each(?)').run('[{"id":"saved"}]')
  db.exec('BEGIN IMMEDIATE; DELETE FROM entries; ROLLBACK')
  const snapshot = join(directory.path, 'snapshot.sqlite3')
  await backup(db, snapshot)
  using copy = new DatabaseSync(snapshot, { readOnly: true })
  assert.equal(copy.prepare('SELECT json_extract(entry, ?) AS id FROM entries').get('$.id')?.id, 'saved')
}

process.exitCode = 1
main().then(() => {
  process.exitCode = 0
}).catch(error => console.error(error))
