import type { DatabaseSync } from 'node:sqlite'
import { closeSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync as CacheDatabase } from 'node:sqlite'
import { withTransaction } from './transaction'

const schema = `
CREATE TABLE identity (generation TEXT NOT NULL);
CREATE TABLE tasks (id TEXT PRIMARY KEY, revision TEXT NOT NULL);
CREATE TABLE entries (id INTEGER PRIMARY KEY, task TEXT NOT NULL, source TEXT NOT NULL);
CREATE INDEX entries_task ON entries(task);
CREATE VIRTUAL TABLE terms USING fts5(value, content='', contentless_delete=1, detail=none, tokenize='trigram case_sensitive 1');
CREATE TRIGGER remove_terms AFTER DELETE ON entries BEGIN
  DELETE FROM terms WHERE rowid = OLD.id;
END;`

const revisions = `
SELECT c.id, json_array(m.revision, p.revision, r.revision, v.revision) AS revision
FROM conversations c
LEFT JOIN product_query_revisions m ON m.table_name = 'messages' AND m.scope = json_array('task', c.id)
LEFT JOIN product_query_revisions p ON p.table_name = 'publication_summaries' AND p.scope = json_array('task', c.id)
LEFT JOIN product_query_revisions r ON r.table_name = 'run_history' AND r.scope = json_array('task', c.id)
LEFT JOIN product_query_revisions v ON v.table_name = 'conversation_visibility' AND v.scope = json_array('task', c.id)
WHERE c.deleted_at IS NULL`

interface PendingTask {
  id: string
  revision: string
  after: number
}

interface Cache {
  path: string
  file?: DatabaseSync
  pending: PendingTask[]
  onFailure: () => void
}
const caches = new WeakMap<DatabaseSync, Cache>()

export function registerHistorySearchCache(database: DatabaseSync, directory: string, onFailure: () => void) {
  const cache: Cache = { path: join(directory, 'messages.sqlite3'), pending: [], onFailure }
  caches.set(database, cache)
  return () => {
    caches.delete(database)
    if (cache.file?.isOpen)
      cache.file.close()
  }
}

function disable(database: DatabaseSync, cache: Cache) {
  caches.delete(database)
  if (cache.file?.isOpen)
    cache.file.close()
  cache.onFailure()
}

function openCache(cache: Cache) {
  const directory = dirname(cache.path)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (!lstatSync(directory).isDirectory())
    throw new Error('Invalid search directory')
  const stat = lstatSync(cache.path, { throwIfNoEntry: false })
  if (!stat)
    closeSync(openSync(cache.path, 'wx', 0o600))
  else if (!stat.isFile() || stat.nlink !== 1)
    throw new Error('Invalid search file')
  const file = new CacheDatabase(cache.path)
  cache.file = file
  file.exec('PRAGMA trusted_schema = OFF; PRAGMA synchronous = NORMAL')
  return file
}

function checkIdentity(file: DatabaseSync, generation: string) {
  withTransaction(file, () => {
    if (!file.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'identity'`).get()) {
      file.exec(schema)
      file.prepare('INSERT INTO identity VALUES (?)').run(generation)
    }
    else if (file.prepare('SELECT generation FROM identity').get()?.generation !== generation) {
      file.exec('DELETE FROM tasks; DELETE FROM entries')
      file.prepare('UPDATE identity SET generation = ?').run(generation)
    }
  })
}

export function resumeHistorySearch(database: DatabaseSync) {
  const cache = caches.get(database)
  if (!cache)
    return null
  const generation = String(database.prepare('SELECT data_generation FROM storage_profile WHERE id = 1').get()!.data_generation)
  const current = database.prepare(revisions).all()
  try {
    const file = cache.file ?? openCache(cache)
    checkIdentity(file, generation)
    const stored = new Map(file.prepare('SELECT id, revision FROM tasks').all().map(row => [row.id, row.revision]))
    cache.pending = []
    for (const task of current) {
      if (stored.get(task.id) !== task.revision)
        cache.pending.push({ id: String(task.id), revision: String(task.revision), after: 0 })
      stored.delete(task.id)
    }
    if (stored.size) {
      withTransaction(file, () => {
        const remove = file.prepare('DELETE FROM entries WHERE task = ?')
        const forget = file.prepare('DELETE FROM tasks WHERE id = ?')
        for (const id of stored.keys()) {
          remove.run(id!)
          forget.run(id!)
        }
      })
    }
    return { changed: cache.pending.length < current.length ? cache.pending.map(item => item.id) : null }
  }
  catch {
    disable(database, cache)
    return null
  }
}

export function historySearchCandidates(database: DatabaseSync, phrase: string, conversationId?: string) {
  const cache = caches.get(database)
  if (!cache?.file)
    return null
  try {
    const row = cache.file.prepare(`SELECT json_group_array(DISTINCT e.source) AS sources
      FROM terms(?) f CROSS JOIN entries e ON e.id = f.rowid WHERE (? IS NULL OR e.task = ?)`)
      .get(phrase, conversationId ?? null, conversationId ?? null)
    return row?.sources as string
  }
  catch {
    disable(database, cache)
    return null
  }
}

export function hasHistorySearchBacklog(database: DatabaseSync) {
  return !!caches.get(database)?.pending.length
}

// A task is reusable only after its last batch commits together with its source revision.
export function persistHistorySearchBatch(database: DatabaseSync, frame: (text: string) => string) {
  const cache = caches.get(database)
  const file = cache?.file
  if (!cache || !file || !cache.pending.length)
    return false
  const covered = database.prepare('UPDATE history_search_documents SET indexed = 1 WHERE id = ?')
  const rows = database.prepare(`SELECT id, source, folded FROM history_search_documents
    WHERE conversation_id = ? AND kind = 'message' AND id > ? ORDER BY id LIMIT 128`)
  try {
    return withTransaction(file, () => {
      const deadline = performance.now() + 6
      const insert = file.prepare('INSERT INTO entries(task, source) VALUES (?, ?)')
      const terms = file.prepare('INSERT INTO terms(rowid, value) VALUES (?, ?)')
      const stamp = file.prepare('INSERT OR REPLACE INTO tasks(id, revision) VALUES (?, ?)')
      const remove = file.prepare('DELETE FROM entries WHERE task = ?')
      do {
        const task = cache.pending.at(-1)!
        if (!task.after) {
          stamp.run(task.id, '')
          remove.run(task.id)
        }
        const batch = rows.all(task.id, task.after)
        for (const row of batch) {
          const result = insert.run(task.id, row.source!)
          terms.run(result.lastInsertRowid, frame(String(row.folded)))
          covered.run(row.id!)
          task.after = Number(row.id)
          if (performance.now() >= deadline)
            return true
        }
        if (batch.length < 128) {
          stamp.run(task.id, task.revision)
          cache.pending.pop()
        }
      } while (cache.pending.length && performance.now() < deadline)
      return cache.pending.length > 0
    })
  }
  catch {
    disable(database, cache)
    return false
  }
}
