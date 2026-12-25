import type { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join, posix, win32 } from 'node:path'
import { NativeJournal } from '../../agent/native/binding'
import { insertSessionTree, isSessionTreeLocator } from '../sessionTreeRepository'
import { PersistenceMigrationError } from './legacyRunHistory'

export interface SessionSource {
  dataRoot: string
  referenceRoot: string
}

interface SessionOwner {
  conversationId: string
  threadId: string | null
  rootId: string | null
}

export function legacySessionFiles(database: DatabaseSync): Map<string, SessionOwner[]> {
  const files = new Map<string, SessionOwner[]>()
  const references = database.prepare(`
    SELECT pi_session_file AS path, conversation_id AS conversationId, thread_id AS threadId, NULL AS rootId
      FROM runs WHERE pi_session_file IS NOT NULL
    UNION SELECT session_file, conversation_id, NULL, root_entry_id FROM conversation_pi_trees
    UNION SELECT b.session_file, t.conversation_id, b.thread_id, b.root_entry_id
      FROM execution_thread_bindings b JOIN execution_threads t ON t.id = b.thread_id
  `)
  for (const row of references.iterate() as Iterable<SessionOwner & { path: string }>) {
    if (isSessionTreeLocator(row.path)) {
      // A v42 candidate can resume after importing part of its manifest.
      if (!database.prepare('SELECT 1 FROM session_trees WHERE session_file = ? AND conversation_id = ? AND (thread_id IS NULL OR ? IS NULL OR thread_id = ?)').get(row.path, row.conversationId, row.threadId, row.threadId))
        throw new PersistenceMigrationError('MIGRATION_PI_BINDING_MISSING')
      continue
    }
    const owners = files.get(row.path) ?? []
    owners.push(row)
    files.set(row.path, owners)
  }
  return files
}

// Live v43-v50 databases and staged snapshots run this inside the v51 DDL
// transaction. Resolve the old absolute reference only against the staged copy.
export function migrateSessionTrees(database: DatabaseSync, { dataRoot, referenceRoot }: SessionSource): void {
  const flavor = posix.isAbsolute(referenceRoot) ? posix : win32
  for (const [path, owners] of legacySessionFiles(database)) {
    const name = flavor.relative(referenceRoot, path).split(flavor.sep).join('/')
    if (!flavor.isAbsolute(path) || !isOwnedJournal(name, owners))
      throw new PersistenceMigrationError('MIGRATION_REFERENCE_OUTSIDE')
    const file = join(dataRoot, name)
    let content: string
    try {
      const before = lstatSync(file, { bigint: true })
      if (!before.isFile() || realpathSync(file) !== join(realpathSync(dataRoot), name))
        throw new PersistenceMigrationError('MIGRATION_SOURCE_NOT_REGULAR')
      content = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file))
      const after = lstatSync(file, { bigint: true })
      if (before.ino !== after.ino || before.size !== after.size || before.ctimeNs !== after.ctimeNs)
        throw new PersistenceMigrationError('MIGRATION_SOURCE_CHANGED')
    }
    catch (cause) {
      if (cause instanceof PersistenceMigrationError)
        throw cause
      throw new PersistenceMigrationError('MIGRATION_PI_SOURCE_MISSING', { cause })
    }
    importSessionTree(database, path, owners, name, content)
  }
}

function isOwnedJournal(name: string, owners: SessionOwner[]) {
  const match = /^buddy\/conversations\/([^/]+)\/session\/.+\.jsonl$/.exec(name)
  return !!match && !name.includes('\\') && !name.split('/').includes('..')
    && owners.every(owner => owner.conversationId === match[1])
}

export function importSessionTree(database: DatabaseSync, path: string, owners: SessionOwner[], name: string, content: string): number {
  if (!isOwnedJournal(name, owners))
    throw new PersistenceMigrationError('MIGRATION_REFERENCE_OUTSIDE')
  const conversation = owners[0]!.conversationId
  const threads = new Set(owners.map(owner => owner.threadId).filter(id => id !== null))
  const thread = threads.size === 1 ? [...threads][0]! : null
  if ((threads.size > 1 && owners.some(owner => owner.threadId && owner.rootId))
    || (thread && !database.prepare('SELECT 1 FROM execution_threads WHERE id = ? AND conversation_id = ?').get(thread, conversation))) {
    throw new PersistenceMigrationError('MIGRATION_PI_BINDING_MISSING')
  }
  const threadPath = /\/session\/threads\/([^/]+)\//.exec(name)
  if (threadPath && (!thread || threadPath[1] !== createHash('sha256').update(thread).digest('hex')))
    throw new PersistenceMigrationError('MIGRATION_PI_BINDING_MISSING')
  const lines = content.split('\n').filter(line => line.trim())
  let headerId: string
  let headerJson: string
  let entriesJson: string
  try {
    const header = JSON.parse(lines[0]!) as { type?: unknown, version?: unknown, id?: unknown, cwd?: unknown }
    if (header.type !== 'session' || typeof header.id !== 'string')
      throw new Error('Missing session header')
    headerId = header.id
    // Use the runtime's exact reader for validation. Keep both old versions
    // (with IDs and parent links assigned by Rust) and v3 in JSON text so that
    // provider payloads never lose integer precision crossing the JS boundary.
    const cwd = JSON.stringify(typeof header.cwd === 'string' ? header.cwd : '.')
    const journal = new NativeJournal(`{"mode":"memory","cwd":${cwd},"entries":[${lines.join(',')}]}`)
    headerJson = header.version === 3 ? lines[0]! : journal.call('header')
    entriesJson = header.version === 3 ? `[${lines.slice(1).join(',')}]` : journal.call('entries')
  }
  catch (cause) {
    throw new PersistenceMigrationError('MIGRATION_PI_CORRUPTED', { cause })
  }
  // The same journal in an older backup must resolve to the same locator
  // even if the profile moved between migration and restore.
  const id = createHash('sha256').update(name).update('\0').update(headerId).digest('hex')
  const locator = insertSessionTree(database, conversation, thread, headerJson, entriesJson, { id, sourcePath: name })
  const find = database.prepare(`
    SELECT 1 FROM session_entries WHERE session_file = ? AND json_extract(entry_json, '$.id') = ?
      AND (? IS NULL OR (json_extract(entry_json, '$.type') = 'custom'
        AND json_extract(entry_json, '$.customType') = 'lexora.conversation.root.v1'
        AND json_extract(entry_json, '$.data.threadId') = ?))
  `)
  if (owners.some(owner => owner.rootId !== null && !find.get(locator, owner.rootId, owner.threadId, owner.threadId)))
    throw new PersistenceMigrationError('MIGRATION_PI_BINDING_MISSING')
  if (database.prepare(`
    SELECT 1 FROM session_entries WHERE session_file = ?
      AND json_extract(entry_json, '$.customType') = 'lexora.conversation.root.v1'
      AND (json_extract(entry_json, '$.data.conversationId') IS NOT ?
        OR (json_type(entry_json, '$.data.threadId') IS NOT NULL AND json_extract(entry_json, '$.data.threadId') IS NOT ?))
  `).get(locator, conversation, thread)) {
    throw new PersistenceMigrationError('MIGRATION_PI_BINDING_MISSING')
  }
  database.prepare('UPDATE runs SET pi_session_file = ? WHERE pi_session_file = ?').run(locator, path)
  database.prepare('UPDATE execution_thread_bindings SET session_file = ? WHERE session_file = ?').run(locator, path)
  database.prepare('UPDATE conversation_pi_trees SET session_file = ? WHERE session_file = ?').run(locator, path)
  return lines.length
}
