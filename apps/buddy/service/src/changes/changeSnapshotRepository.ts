import type { DatabaseSync } from 'node:sqlite'
import { basename, dirname, relative, resolve } from 'node:path'
import { containsStoragePath } from '../../../platform/storage/storageFiles'
import { isSessionTreeLocator } from '../storage/sessionTreeRepository'
import { withTransaction } from '../storage/transaction'

export interface SnapshotRewrite {
  id: string
  side: 'before' | 'after'
  original: string
  pointer: string
  hash: string
}

export function createChangeSnapshotRepository(db: DatabaseSync) {
  if (Number(db.prepare('PRAGMA user_version').get()!.user_version) < 44)
    return undefined
  const candidates = db.prepare(`SELECT s.id FROM run_change_sets s JOIN conversations conv ON conv.id = s.conversation_id
    WHERE s.status = 'completed' AND conv.deleted_at IS NULL AND s.id > ? AND (
      EXISTS (SELECT 1 FROM change_snapshot_cleanup WHERE change_set_id = s.id) OR
      EXISTS (SELECT 1 FROM run_file_change_captures c WHERE c.change_set_id = s.id AND
        (c.before_snapshot_path GLOB '*.txt' OR c.after_snapshot_path GLOB '*.txt')))
    ORDER BY s.id LIMIT ?`)
  const visible = db.prepare(`SELECT 1 FROM run_change_sets s JOIN conversations conv ON conv.id = s.conversation_id
    WHERE s.id = ? AND s.status = 'completed' AND conv.deleted_at IS NULL`)
  const update = (side: 'before' | 'after') => db.prepare(`UPDATE run_file_change_captures SET ${side}_snapshot_path = ? WHERE id = ? AND change_set_id = ? AND ${side}_snapshot_path = ?`)
  const updates = { before: update('before'), after: update('after') }
  const enqueue = db.prepare('INSERT OR IGNORE INTO change_snapshot_cleanup (change_set_id, name, content_hash) VALUES (?, ?, ?)')
  const cleanup = db.prepare('SELECT name, content_hash FROM change_snapshot_cleanup WHERE change_set_id = ?')
  const complete = db.prepare('DELETE FROM change_snapshot_cleanup WHERE change_set_id = ? AND name = ?')
  const referenced = db.prepare(`SELECT 1 FROM run_file_change_captures WHERE before_snapshot_path = ? COLLATE NOCASE
    UNION ALL SELECT 1 FROM run_file_change_captures WHERE after_snapshot_path = ? COLLATE NOCASE LIMIT 1`)
  const resourcePaths = db.prepare(`SELECT stored_path AS path, 0 AS tree FROM attachments
    UNION ALL SELECT path, 0 FROM managed_files WHERE state <> 'deleted'
    UNION ALL SELECT pi_session_file, 0 FROM runs WHERE pi_session_file IS NOT NULL
    UNION ALL SELECT session_file, 0 FROM conversation_pi_trees
    UNION ALL SELECT session_file, 0 FROM execution_thread_bindings
    UNION ALL SELECT current_path, kind = 'directory' FROM artifacts`)
  return {
    protectedNames(directory: string) {
      const names = new Set<string>()
      for (const row of resourcePaths.iterate()) {
        if (typeof row.path !== 'string' || isSessionTreeLocator(row.path))
          continue
        const path = resolve(row.path)
        if (row.tree && containsStoragePath(path, directory))
          return null
        if (!relative(dirname(path), directory))
          names.add(basename(path).toLowerCase())
      }
      return names
    },
    list(afterId: string, limit: number) { return candidates.all(afterId, limit).map(row => String(row.id)) },
    commit(setId: string, rewrites: SnapshotRewrite[]) {
      return withTransaction(db, () => {
        if (!visible.get(setId))
          return false
        for (const item of rewrites) {
          if (!updates[item.side].run(item.pointer, item.id, setId, item.original).changes)
            throw new Error('CHANGE_SNAPSHOT_REFERENCE_CHANGED')
          enqueue.run(setId, basename(item.original), item.hash)
        }
        return true
      })
    },
    cleanup(setId: string) { return cleanup.all(setId).map(row => ({ name: String(row.name), hash: String(row.content_hash) })) },
    referenced(path: string) { return !!referenced.get(path, path) },
    complete(setId: string, names: string[]) {
      withTransaction(db, () => {
        for (const name of names) complete.run(setId, name)
      })
    },
  }
}

export type ChangeSnapshotRepository = NonNullable<ReturnType<typeof createChangeSnapshotRepository>>
