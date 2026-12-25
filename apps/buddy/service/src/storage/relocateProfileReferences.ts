import type { DatabaseSync } from 'node:sqlite'
import { join, posix, relative, win32 } from 'node:path'
import { createInterface } from 'node:readline'
import { rawFs, rawFsPromises } from '../../../platform/storage/rawFs'
import { containsStoragePath, storageError } from '../../../platform/storage/storageFiles'
import { hashStorageFile, walkStorage } from '../../../platform/storage/storageTree'
import { isSessionTreeLocator } from './sessionTreeRepository'

const { createReadStream } = rawFs
const { lstat, open, readFile, realpath, rename, writeFile } = rawFsPromises

const pathColumns: Record<string, string[]> = {
  managed_files: ['path', 'temporary_path'],
  attachments: ['stored_path', 'source_path'],
  composer_resources: ['source_path'],
  artifacts: ['current_path', 'directory_root'],
  run_file_change_captures: ['canonical_path', 'before_snapshot_path', 'after_snapshot_path'],
  runs: ['pi_session_file'],
  conversation_pi_trees: ['session_file'],
  execution_thread_bindings: ['session_file'],
  conversation_directory_grants: ['root', 'canonical_root'],
  space_directory_bindings: ['root', 'canonical_root'],
  skill_installations: ['path'],
  skill_file_cleanup: ['path'],
  mcp_servers: ['cwd'],
}
const jsonKeys = new Set(['path', 'root', 'cwd', 'workingDirectory', 'scratchDirectory', 'scratchRoot', 'directoryRoot', 'canonicalRoot', 'canonicalPath', 'currentPath', 'storedPath', 'sourcePath', 'sessionFile', 'piSessionFile', 'snapshotPath', 'beforeSnapshotPath', 'afterSnapshotPath', 'workspaceRoot', 'entryPath', 'rootPath', 'backupPath'])
export function relocateStructuredPaths(value: unknown, source: string, target: string, key = ''): unknown {
  if (typeof value === 'string' && jsonKeys.has(key))
    return relocatePath(value, source, target)
  if (Array.isArray(value)) {
    const mapped = value.map(item => relocateStructuredPaths(item, source, target, key))
    return mapped.every((item, index) => item === value[index]) ? value : mapped
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value)
    const mapped = entries.map(([name, item]) => [name, relocateStructuredPaths(item, source, target, name)] as const)
    return mapped.every(([, item], index) => item === entries[index]![1]) ? value : Object.fromEntries(mapped)
  }
  return value
}
function relocatePath(value: string, source: string, target: string): string {
  const flavor = win32.isAbsolute(source) && !posix.isAbsolute(source) ? win32 : posix
  const suffix = flavor.relative(source, value)
  return flavor.isAbsolute(value) && !flavor.isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${flavor.sep}`) ? join(target, ...suffix.split(flavor.sep)) : value
}
// A session or run event may carry provider integers alongside a path. Use
// the original numeric token when rewriting such JSON. Older hosts without
// source access must fail the migration rather than commit rounded values.
function preserveNumber(_key: string, value: unknown, context?: { source: string }): unknown {
  if (typeof value !== 'number' || context?.source === String(value))
    return value
  if (context && 'rawJSON' in JSON && typeof JSON.rawJSON === 'function')
    return JSON.rawJSON(context.source)
  if (!Number.isSafeInteger(value))
    throw storageError('STORAGE_NUMBER_PRECISION_UNSUPPORTED')
  return value
}

export function relocateJournalRecord(line: string, source: string, target: string): string {
  if (!line.trim())
    return line
  return relocateJson(line, source, target, true)
}

function relocateJson(text: string, source: string, target: string, preserveNumbers: boolean): string {
  const parsed = JSON.parse(text, preserveNumbers ? preserveNumber : undefined)
  const relocated = relocateStructuredPaths(parsed, source, target)
  return parsed === relocated ? text : JSON.stringify(relocated)
}

export function relocateDatabaseReferences(database: DatabaseSync, source: string, target: string): void {
  const tables = database.prepare('SELECT name FROM sqlite_master WHERE type = \'table\' AND name NOT LIKE \'sqlite_%\'').all() as {
    name: string
  }[]
  const spaceColumns = database.prepare('PRAGMA table_info(spaces)').all().map(column => column.name)
  const localSpaces = ['wsl_workspace', 'ssh_workspace'].filter(name => spaceColumns.includes(name)).map(name => `${name} IS NULL`).join(' AND ')
  database.exec('BEGIN IMMEDIATE')
  try {
    for (const { name: table } of tables) {
      if (['command_receipts', 'approval_reviews', 'product_content_references', 'persistence_migration_entries', 'legacy_request_aliases'].includes(table))
        continue
      if (!/^\w+$/.test(table))
        throw storageError('STORAGE_UNKNOWN_SCHEMA')
      const columns = database.prepare(`PRAGMA table_info("${table}")`).all() as {
        name: string
      }[]
      const executionData = table === 'session_trees' || table === 'session_entries' || table === 'run_events'
      const selected = columns.filter(({ name }) => pathColumns[table]?.includes(name) || name.endsWith('_json')).map(({ name }) => name)
      if (!selected.length)
        continue
      const filter = localSpaces && (table === 'space_directory_bindings' || table === 'space_events')
        ? ` WHERE space_id IN (SELECT id FROM spaces WHERE ${localSpaces})`
        : ''
      for (const row of database.prepare(`SELECT rowid AS __storage_rowid, ${selected.map(name => `"${name}"`).join(',')} FROM "${table}"${filter}`).iterate()) {
        const changes: Array<[
          string,
          string,
        ]> = []
        for (const name of selected) {
          const original = row[name]
          if (typeof original !== 'string')
            continue
          const next = name.endsWith('_json')
            ? relocateJson(original, source, target, executionData)
            : relocatePath(original, source, target)
          if (next !== original)
            changes.push([name, next])
        }
        if (changes.length)
          database.prepare(`UPDATE "${table}" SET ${changes.map(([name]) => `"${name}" = ?`).join(',')} WHERE rowid = ?`).run(...changes.map(([, value]) => value), row.__storage_rowid!)
      }
    }
    database.exec(`
      DELETE FROM run_event_checkpoints;
      INSERT INTO run_event_maintenance (run_id) SELECT id FROM runs WHERE 1
      ON CONFLICT(run_id) DO UPDATE SET recovery_pending = 1, compaction_pending = 1, revision = revision + 1;
      DELETE FROM provider_resolution_checkpoints;
    `)
    if (database.prepare('PRAGMA foreign_key_check').all().length)
      throw storageError('STORAGE_DATABASE_INVALID')
    database.exec('COMMIT')
  }
  catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
}
export async function relocateProfileJournals(candidate: string, source: string, target: string, signal: AbortSignal, legacyJournals = true): Promise<void> {
  for await (const entry of walkStorage(candidate, path => path.startsWith('exports/') || path.startsWith('recovery/') || path.startsWith('buddy/backups/'))) {
    signal.throwIfAborted()
    const isJournal = legacyJournals && /^buddy\/conversations\/[^/]+\/(?:events|session)\/.+\.jsonl$/.test(entry.path)
    const isWorkbench = /^buddy\/workbench(?:\.previous)?\.json$/.test(entry.path)
    if (entry.directory || entry.link || (!isJournal && !isWorkbench))
      continue
    const file = join(candidate, entry.path)
    if (isJournal) {
      const temporary = `${file}.storage-tmp`
      const output = await open(temporary, 'w', 0o600)
      const input = createReadStream(file, { encoding: 'utf8', signal })
      const lines = createInterface({ input, crlfDelay: Infinity })
      try {
        for await (const line of lines) {
          signal.throwIfAborted()
          const next = relocateJournalRecord(line, source, target)
          await output.writeFile(`${next}\n`)
        }
        await output.sync()
      }
      finally {
        lines.close()
        input.destroy()
        await output.close()
      }
      await rename(temporary, file)
    }
    else {
      const text = await readFile(file, 'utf8')
      const next = JSON.stringify(relocateStructuredPaths(JSON.parse(text), source, target))
      if (next !== text)
        await writeFile(file, next, { flush: true })
    }
  }
}
export function verifySessionReferences(database: DatabaseSync): void {
  const missing = database.prepare(`
    SELECT 1 FROM session_trees t WHERE
      t.entry_count != (SELECT count(*) FROM session_entries e WHERE e.session_file = t.session_file)
      OR t.entry_count != coalesce((SELECT max(seq) FROM session_entries e WHERE e.session_file = t.session_file), 0)
    UNION ALL
    SELECT 1 FROM execution_thread_bindings b
    JOIN execution_threads x ON x.id = b.thread_id
    LEFT JOIN session_trees t ON t.session_file = b.session_file
    WHERE b.session_file GLOB 'sqlite:session:*' AND (
      t.thread_id IS NOT b.thread_id OR x.conversation_id IS NOT t.conversation_id
      OR NOT EXISTS (SELECT 1 FROM session_entries e WHERE e.session_file = t.session_file AND json_extract(entry_json, '$.id') = b.root_entry_id)
    )
    UNION ALL
    SELECT 1 FROM conversation_pi_trees c LEFT JOIN session_trees t ON t.session_file = c.session_file
    WHERE c.session_file GLOB 'sqlite:session:*' AND (t.conversation_id IS NOT c.conversation_id
      OR NOT EXISTS (SELECT 1 FROM session_entries e WHERE e.session_file = t.session_file AND json_extract(entry_json, '$.id') = c.root_entry_id))
    UNION ALL
    SELECT 1 FROM runs r LEFT JOIN session_trees t ON t.session_file = r.pi_session_file
    WHERE r.pi_session_file GLOB 'sqlite:session:*' AND (t.conversation_id IS NOT r.conversation_id
      OR (t.thread_id IS NOT NULL AND r.thread_id IS NOT NULL AND t.thread_id != r.thread_id))
    LIMIT 1
  `).get()
  if (missing)
    throw storageError('STORAGE_REFERENCE_MISSING')
}

export async function verifyProfileReferences(database: DatabaseSync, candidate: string, target: string): Promise<void> {
  const sessionTrees = database.prepare('SELECT 1 FROM sqlite_schema WHERE type = \'table\' AND name = \'session_trees\'').get()
  if (sessionTrees)
    verifySessionReferences(database)
  const required = { attachments: ['stored_path'], execution_thread_bindings: ['session_file'], conversation_pi_trees: ['session_file'], skill_installations: ['path'] }
  for (const [table, columns] of Object.entries(required)) {
    for (const column of columns) {
      for (const row of database.prepare(`SELECT "${column}" AS path FROM "${table}"${table === 'skill_installations' ? ' WHERE enabled = 1' : ''}`).iterate()) {
        const path = row.path
        if (typeof path !== 'string')
          continue
        if (sessionTrees && column === 'session_file' && isSessionTreeLocator(path))
          continue
        if (!containsStoragePath(target, path)) {
          if (table !== 'skill_installations')
            throw storageError('STORAGE_REFERENCE_OUTSIDE')
          continue
        }
        await lstat(join(candidate, relative(target, path))).catch(() => {
          throw storageError('STORAGE_REFERENCE_MISSING')
        })
      }
    }
  }
  if (database.prepare('SELECT 1 FROM sqlite_master WHERE type = \'table\' AND name = \'managed_files\'').get()) {
    const root = await realpath(candidate)
    for (const file of database.prepare('SELECT path, size_bytes, sha256 FROM managed_files WHERE state = \'ready\' AND EXISTS (SELECT 1 FROM file_references WHERE file_id = managed_files.id)').iterate()) {
      if (typeof file.path !== 'string' || !containsStoragePath(target, file.path))
        throw storageError('STORAGE_REFERENCE_OUTSIDE')
      const path = join(candidate, relative(target, file.path))
      const info = await lstat(path).catch(() => null)
      if (!info?.isFile() || !containsStoragePath(root, await realpath(path)) || info.size !== Number(file.size_bytes) || await hashStorageFile(path) !== file.sha256)
        throw storageError('STORAGE_REFERENCE_INVALID')
    }
  }
}
