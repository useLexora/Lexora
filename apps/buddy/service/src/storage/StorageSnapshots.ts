import type { StorageCopyPlan, StorageEntry, StorageReporter } from '../../../platform/storage/storageTree'
import type { BackupCollectionPolicy, BackupOptions } from '../../../shared/storage/backupScope'
import type { SnapshotManifest } from '../../../shared/storage/snapshot'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { ensurePrivateDirectories } from '../../../platform/filesystem/privateDirectories'
import { rawFsPromises } from '../../../platform/storage/rawFs'
import { packSnapshotFile } from '../../../platform/storage/snapshotFile'
import { readSnapshotManifest, writeSnapshotManifest } from '../../../platform/storage/SnapshotRepository'
import { isMissing, readStorageJson, storageError, syncStorageDirectory, syncStorageFile } from '../../../platform/storage/storageFiles'
import { copyStorageTree, hashStorageFile, syncStorageDirectories, walkStorage } from '../../../platform/storage/storageTree'
import { verifySnapshotFiles } from '../../../platform/storage/verifySnapshotFiles'
import { summarizeStorageBackupCategories } from '../../../shared/diagnostics/storageBackupFailure'
import { backupCollectionAllowed, backupScopes, isBackupVolatilePath } from '../../../shared/storage/backupScope'
import { SNAPSHOT_MAX_ENTRIES, snapshotManifestSchema } from '../../../shared/storage/snapshot'
import { selectBackupDatabase } from './backupDatabase'
import { portableSettings } from './backupSettings'
import { prepareNotificationSoundBackup } from './notificationSoundBackup'
import { sanitizeRestoredDatabase } from './restorePolicy'
import { BUDDY_MIGRATION_SCHEMA_VERSION } from './schema'
import { migratedSessionPaths, readSnapshotCollectionOwnership } from './snapshotCollectionOwnership'
import { rewriteIsolatedSnapshotDatabase } from './snapshotDatabase'

const { lstat, readFile, rename, rm, writeFile } = rawFsPromises
const databaseSidecar = /^buddy\/buddy\.sqlite3-(?:wal|shm|journal)$/

async function readActivePluginRevisions(indexPath: string): Promise<ReadonlyMap<string, ReadonlySet<string>> | undefined> {
  try {
    const raw = await readStorageJson(indexPath)
    if (!raw || typeof raw !== 'object' || !('installed' in raw))
      return undefined
    const installed = (raw as { installed?: unknown }).installed
    if (!installed || typeof installed !== 'object' || Array.isArray(installed))
      return undefined
    const revisions = new Map<string, Set<string>>()
    for (const [id, entry] of Object.entries(installed as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object')
        continue
      const record = entry as { current?: { revision?: unknown }, pending?: { revision?: unknown } | null }
      const set = new Set<string>()
      if (typeof record.current?.revision === 'string' && record.current.revision)
        set.add(record.current.revision)
      if (typeof record.pending?.revision === 'string' && record.pending.revision)
        set.add(record.pending.revision)
      if (set.size)
        revisions.set(id, set)
    }
    return revisions
  }
  catch {
    return undefined
  }
}

function pruneEmptyDraftDirectories(entries: StorageEntry[], draftIds?: ReadonlySet<string>): StorageEntry[] {
  if (!draftIds)
    return entries
  const retained = new Set(Array.from(draftIds, id => id.toLowerCase()))
  for (const entry of entries) {
    if (!entry.path.startsWith('buddy/drafts/'))
      continue
    const [, , id, child, descendant] = entry.path.split('/', 5)
    if (!entry.directory || descendant || (child && child !== 'attachments'))
      retained.add(id!.toLowerCase())
  }
  return entries.filter(entry => !entry.directory || !entry.path.startsWith('buddy/drafts/') || retained.has(entry.path.split('/', 3)[2]!.toLowerCase()))
}

export interface StagedStorageSnapshot {
  copiedHashes: Map<string, string>
  createdAt: string
  id: string
  root: string
  dataId: string
  stage: string
  excludedLinks: number
  paths: string[]
  options: BackupOptions & { automatic?: string }
  hasEncryptedCredentials: boolean
}

export function snapshotDirectory(root: string, id: string): string {
  return join(root, 'exports', 'snapshots', id)
}

export async function stageStorageSnapshot(root: string, dataId: string, signal: AbortSignal, report: StorageReporter, privateDirectoriesExecutable?: string, options: BackupOptions & { automatic?: string } = { scopes: [...backupScopes], credentials: false }, encryptedCredentials?: Uint8Array): Promise<StagedStorageSnapshot> {
  signal.throwIfAborted()
  const id = randomUUID()
  const stage = snapshotDirectory(root, `.storage-${id}`)
  let excludedLinks = 0
  await ensurePrivateDirectories([stage], privateDirectoriesExecutable)
  try {
    signal.throwIfAborted()
    const ownership = await readSnapshotCollectionOwnership(root, options.scopes)
    const policy: BackupCollectionPolicy = {
      ...ownership,
      ...(options.scopes.includes('plugins') ? { activePluginRevisions: await readActivePluginRevisions(join(root, 'buddy', 'extensions', 'installed.json')) } : {}),
    }
    const allowed = (path: string) => backupCollectionAllowed(path, options.scopes, policy) || databaseSidecar.test(path)
    const rawEntries: StorageEntry[] = []
    const paths: string[] = []
    for await (const entry of walkStorage(root, path => !allowed(path))) {
      signal.throwIfAborted()
      paths.push(entry.path)
      if (entry.link !== null) {
        if (databaseSidecar.test(entry.path))
          throw storageError('SNAPSHOT_DATABASE_INVALID')
        excludedLinks++
        continue
      }
      rawEntries.push(entry)
      if (rawEntries.length % 128 === 0)
        report({ phase: 'preparing', completedBytes: 0, totalBytes: null, files: rawEntries.length, error: null })
    }
    const entries = pruneEmptyDraftDirectories(rawEntries, ownership.draftIds)
    const manifestEntries = entries.filter(entry => !databaseSidecar.test(entry.path))
    const estimatedEntries = manifestEntries.length + (encryptedCredentials ? 1 : 0)
    if (estimatedEntries > SNAPSHOT_MAX_ENTRIES) {
      throw storageError('SNAPSHOT_ENTRY_LIMIT_EXCEEDED', {
        count: estimatedEntries,
        limit: SNAPSHOT_MAX_ENTRIES,
        topCategories: summarizeStorageBackupCategories(manifestEntries, !!encryptedCredentials),
      })
    }
    const copyPlan: StorageCopyPlan = {
      entries,
      totalBytes: entries.reduce((sum, entry) => sum + entry.size, 0),
    }
    const copiedHashes = new Map<string, string>()
    await copyStorageTree(root, join(stage, 'files'), { signal, report, privateDirectoriesExecutable, plan: copyPlan, deferCopyVerification: (path, digest) => copiedHashes.set(path, digest) })
    signal.throwIfAborted()
    if (!(await lstat(join(stage, 'files', 'buddy', 'buddy.sqlite3')).catch((error) => {
      if (isMissing(error))
        throw storageError('SNAPSHOT_DATABASE_MISSING')
      throw error
    })).isFile()) {
      throw storageError('SNAPSHOT_DATABASE_MISSING')
    }
    if (encryptedCredentials)
      await writeFile(join(stage, 'files', 'credentials.enc'), encryptedCredentials, { mode: 0o600, flush: true })
    return {
      id,
      root,
      createdAt: new Date().toISOString(),
      copiedHashes,
      dataId,
      stage,
      excludedLinks,
      paths,
      options,
      hasEncryptedCredentials: !!encryptedCredentials,
    }
  }
  catch (error) {
    await rm(stage, { recursive: true, force: true })
    throw error
  }
}

export async function finalizeStorageSnapshot(staged: StagedStorageSnapshot, signal: AbortSignal, report: StorageReporter): Promise<SnapshotManifest> {
  const { id, root, dataId, stage, excludedLinks, paths, options, hasEncryptedCredentials } = staged
  const directory = snapshotDirectory(root, id)
  try {
    signal.throwIfAborted()
    report({ phase: 'verifying', completedBytes: 0, totalBytes: null, files: 0, error: null })
    for (const [path, digest] of staged.copiedHashes) {
      if (await hashStorageFile(join(stage, 'files', path), signal) !== digest)
        throw storageError('STORAGE_COPY_INVALID')
    }
    report({ phase: 'converting', completedBytes: 0, totalBytes: null, files: 0, error: null })
    const policy: BackupCollectionPolicy = {}
    const databaseVersion = await rewriteIsolatedSnapshotDatabase(join(stage, 'files', 'buddy', 'buddy.sqlite3'), (database) => {
      sanitizeRestoredDatabase(database, hasEncryptedCredentials)
      selectBackupDatabase(database, options.scopes, paths)
      policy.migratedSessionPaths = migratedSessionPaths(database)
      if (Object.values(database.prepare('PRAGMA quick_check').get() ?? {})[0] !== 'ok' || database.prepare('PRAGMA foreign_key_check').all().length)
        throw storageError('SNAPSHOT_DATABASE_INVALID')
      database.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE)')
      return Number(database.prepare('PRAGMA user_version').get()!.user_version)
    }, { referenceRoot: root, includeSessions: options.scopes.includes('tasks') })
    await syncStorageFile(join(stage, 'files', 'buddy', 'buddy.sqlite3'))
    if (options.scopes.includes('settings')) {
      const path = join(stage, 'files', 'config.toml')
      const text = await readFile(path, 'utf8').catch((error) => {
        if (error.code === 'ENOENT')
          return null
        throw error
      })
      await prepareNotificationSoundBackup(join(stage, 'files', 'buddy'), text ?? '', signal)
      if (text !== null)
        await writeFile(path, portableSettings(text), { mode: 0o600, flush: true })
    }
    const stagedEntries: StorageEntry[] = []
    let totalBytes = 0
    // A WAL or a pre-v51 source can require staging the journals. Once the
    // isolated database has been upgraded, never pack a second copy.
    for await (const entry of walkStorage(join(stage, 'files'))) {
      signal.throwIfAborted()
      if (!entry.directory && isBackupVolatilePath(entry.path, policy)) {
        await rm(join(stage, 'files', entry.path))
        continue
      }
      stagedEntries.push(entry)
      if (!entry.directory)
        totalBytes += entry.size
    }
    const files: SnapshotManifest['files'] = []
    let completedBytes = 0
    let packedFiles = 0
    let lastReport = 0
    for (const entry of stagedEntries) {
      signal.throwIfAborted()
      if (entry.directory) {
        files.push({ kind: 'directory', path: entry.path })
        continue
      }
      if (entry.link !== null)
        throw storageError('SNAPSHOT_INVALID_LINK')
      files.push({ kind: 'file', path: entry.path, executable: entry.executable, ...await packSnapshotFile(join(stage, 'files', entry.path), entry.size, entry.executable, signal) })
      completedBytes += entry.size
      packedFiles++
      if (Date.now() - lastReport >= 120 || completedBytes === totalBytes) {
        lastReport = Date.now()
        report({ phase: 'converting', completedBytes, totalBytes, files: packedFiles, error: null })
      }
    }
    const manifest = snapshotManifestSchema.parse({ version: 4, ...(options.automatic ? { automatic: options.automatic } : {}), scopes: options.scopes, credentials: hasEncryptedCredentials, id, dataId, sourceRoot: root, createdAt: staged.createdAt, databaseVersion, files, excludedLinks })
    report({ phase: 'verifying', completedBytes: 0, totalBytes: null, files: packedFiles, error: null })
    await verifySnapshotFiles(stage, manifest, signal)
    await writeSnapshotManifest(stage, manifest)
    await syncStorageDirectories(stage)
    signal.throwIfAborted()
    await rename(stage, directory)
    await syncStorageDirectory(join(root, 'exports', 'snapshots'))
    return manifest
  }
  catch (error) {
    await rm(stage, { recursive: true, force: true })
    throw error
  }
}

export async function createStorageSnapshot(root: string, dataId: string, signal: AbortSignal, report: StorageReporter, privateDirectoriesExecutable?: string, options: BackupOptions & { automatic?: string } = { scopes: [...backupScopes], credentials: false }, encryptedCredentials?: Uint8Array): Promise<SnapshotManifest> {
  const staged = await stageStorageSnapshot(root, dataId, signal, report, privateDirectoriesExecutable, options, encryptedCredentials)
  return finalizeStorageSnapshot(staged, signal, report)
}
export async function verifyStorageSnapshot(directory: string, signal: AbortSignal): Promise<SnapshotManifest> {
  const manifest = await readSnapshotManifest(directory)
  if (manifest.databaseVersion > BUDDY_MIGRATION_SCHEMA_VERSION)
    throw storageError('SNAPSHOT_NEWER_VERSION')
  await verifySnapshotFiles(directory, manifest, signal)
  return manifest
}
