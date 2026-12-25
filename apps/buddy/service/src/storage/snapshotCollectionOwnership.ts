import type { BackupCollectionPolicy, BackupScope } from '../../../shared/storage/backupScope'
import { isAbsolute, join, relative, sep } from 'node:path'
import process from 'node:process'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { rawFsPromises } from '../../../platform/storage/rawFs'
import { isMissing } from '../../../platform/storage/storageFiles'
import { backupPathScope } from '../../../shared/storage/backupScope'

interface CollectionOwnership extends BackupCollectionPolicy {
  draftIds?: ReadonlySet<string>
}

function workspaceArtifacts(database: DatabaseSync, root: string): (path: string) => boolean {
  const ancestors = new Set<string>()
  const directories = new Set<string>()
  const key = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path
  for (const { current_path: file, kind } of database.prepare('SELECT current_path, kind FROM artifacts').iterate()) {
    if (typeof file !== 'string' || !isAbsolute(file))
      continue
    let path = key(relative(root, file).split(sep).join('/'))
    if (backupPathScope(path) !== 'workspaces')
      continue
    if (kind === 'directory')
      directories.add(path)
    while (path.includes('/')) {
      ancestors.add(path)
      path = path.slice(0, path.lastIndexOf('/'))
    }
  }
  return (path) => {
    let current = key(path)
    if (ancestors.has(current))
      return true
    while (current.includes('/')) {
      current = current.slice(0, current.lastIndexOf('/'))
      if (directories.has(current))
        return true
    }
    return false
  }
}

// Only files verified and imported by an upgrade can be omitted. Other
// session artifacts may have no database owner and must stay in the backup.
export function migratedSessionPaths(database: DatabaseSync): Set<string> {
  const paths = new Set<string>()
  if (Number(database.prepare('PRAGMA user_version').get()?.user_version) >= 51) {
    for (const row of database.prepare('SELECT migrated_from FROM session_trees WHERE migrated_from IS NOT NULL').iterate())
      paths.add(String(row.migrated_from))
  }
  return paths
}

export async function readSnapshotCollectionOwnership(root: string, scopes: readonly BackupScope[]): Promise<CollectionOwnership> {
  const tasks = scopes.includes('tasks')
  const workspaces = scopes.includes('workspaces')
  if (!tasks && !workspaces)
    return {}
  const databasePath = join(root, 'buddy', 'buddy.sqlite3')
  try {
    if (!(await rawFsPromises.lstat(join(root, 'buddy'))).isDirectory() || !(await rawFsPromises.lstat(databasePath)).isFile())
      return {}
    // An immutable reader never creates source sidecars, but cannot see uncheckpointed changes.
    for (const suffix of ['-wal', '-journal']) {
      const sidecar = await rawFsPromises.lstat(databasePath + suffix).catch((error) => {
        if (isMissing(error))
          return null
        throw error
      })
      if (sidecar && (!sidecar.isFile() || sidecar.size > 0))
        return {}
    }
    const canonicalRoot = await rawFsPromises.realpath(root)
    const uri = pathToFileURL(databasePath)
    uri.searchParams.set('immutable', '1')
    const database = new DatabaseSync(uri.href, { readOnly: true })
    try {
      const ownership: CollectionOwnership = {}
      if (workspaces)
        ownership.keepWorkspaceArtifact = workspaceArtifacts(database, canonicalRoot)
      if (tasks) {
        ownership.draftIds = new Set(database.prepare('SELECT id FROM composer_drafts UNION SELECT draft_id AS id FROM attachments WHERE draft_id IS NOT NULL').all().map(row => String(row.id)))
        if (database.prepare('SELECT 1 FROM sqlite_schema WHERE type = \'table\' AND name = \'storage_profile\'').get()) {
          const profile = database.prepare('SELECT authority, migration_state FROM storage_profile WHERE id = 1').get()
          ownership.sqliteAuthority = profile?.authority === 'sqlite' && profile.migration_state === 'ready'
          if (ownership.sqliteAuthority)
            ownership.migratedSessionPaths = migratedSessionPaths(database)
        }
      }
      return ownership
    }
    finally { database.close() }
  }
  catch {
    return {}
  }
}
