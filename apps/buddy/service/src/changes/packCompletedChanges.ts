import type { BuddyDataPaths } from '../storage/BuddyDataPaths'
import type { ChangeSetRecord, FileChangeCaptureRecord } from './changeSetRepository'
import type { ChangeSnapshotPackOutcome } from './ChangeSnapshotMaintenanceService'
import type { ChangeSnapshotRepository, SnapshotRewrite } from './changeSnapshotRepository'
import { Buffer } from 'node:buffer'
import { lstat, rmdir, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { syncStorageDirectory } from '../../../platform/storage/storageFiles'
import { CHANGE_PACK_TARGET_BYTES, formatPackedSnapshotPointer, hashSnapshotText, isOwnedLooseName, parsePackedSnapshotPointer, readChangeSnapshotPack, readOwnedLooseSnapshot, writeVerifiedChangeSnapshotPack } from './changeSnapshotPack'

export async function packCompletedChanges(paths: BuddyDataPaths, set: ChangeSetRecord, captures: FileChangeCaptureRecord[], store: ChangeSnapshotRepository): Promise<ChangeSnapshotPackOutcome> {
  const directory = paths.conversationChangesDirectory(set.conversationId, set.runId)
  const sources = new Map<string, Array<{ id: string, side: 'before' | 'after' }>>()
  const backed = new Map<string, { key: string, packPath: string }>()
  const verified = new Set<string>()
  let deferredFiles = 0
  for (const capture of captures) {
    for (const side of ['before', 'after'] as const) {
      const state = capture[side]
      if (state?.kind !== 'text' || !state.snapshotPath)
        continue
      const path = state.snapshotPath
      const packed = parsePackedSnapshotPointer(path)
      if (packed) {
        const name = basename(packed.packPath)
        if (dirname(packed.packPath) === dirname(directory) && (name === `${set.runId}.pack` || (name.startsWith(`${set.runId}.`) && /^[a-f0-9]{64}\.pack$/.test(name.slice(set.runId.length + 1))))) {
          backed.set(`${capture.id}-${side}.txt`, packed)
          backed.set(`${packed.key}.txt`, packed)
        }
        continue
      }
      const name = basename(path)
      if (path !== join(directory, name) || (name !== `${capture.id}-${side}.txt` && !/^[a-f0-9]{64}\.txt$/.test(name))) {
        deferredFiles++
        continue
      }
      const refs = sources.get(path) ?? []
      refs.push({ id: capture.id, side })
      sources.set(path, refs)
    }
  }

  const entries = new Map<string, string>()
  const batch: Omit<SnapshotRewrite, 'pointer'>[] = []
  let size = 0
  let packed = false
  async function flush() {
    if (!batch.length)
      return
    const shard = hashSnapshotText([...entries.keys()].sort().join(''))
    const packPath = paths.changeSnapshotPack(set.conversationId, set.runId, shard)
    await writeVerifiedChangeSnapshotPack(packPath, entries)
    const rewrites = batch.map(item => ({ ...item, pointer: formatPackedSnapshotPointer(packPath, item.hash) }))
    if (store.commit(set.id, rewrites)) {
      for (const item of batch)
        backed.set(basename(item.original), { key: item.hash, packPath })
      verified.add(packPath)
      packed = true
    }
    entries.clear()
    batch.length = 0
    size = 0
  }
  for (const [path, refs] of sources) {
    const text = await readOwnedLooseSnapshot(directory, path)
    if (text === null) {
      deferredFiles++
      continue
    }
    const hash = hashSnapshotText(text)
    if (!entries.has(hash)) {
      const bytes = Buffer.byteLength(JSON.stringify(text)) + hash.length + 4
      if (size && size + bytes > CHANGE_PACK_TARGET_BYTES)
        await flush()
      entries.set(hash, text)
      size += bytes
    }
    for (const ref of refs)
      batch.push({ ...ref, original: path, hash })
  }
  await flush()

  let removedFiles = 0
  const completed: string[] = []
  const cleanup = store.cleanup(set.id).sort((a, b) => (backed.get(a.name)?.packPath ?? '').localeCompare(backed.get(b.name)?.packPath ?? ''))
  const protectedNames = cleanup.length ? store.protectedNames(directory) : new Set<string>()
  let lastPack: { path: string, keys: Map<string, string> | null } | undefined
  for (const { name, hash } of cleanup) {
    const replacement = backed.get(name)
    if (!protectedNames || protectedNames.has(name.toLowerCase()) || !isOwnedLooseName(name) || replacement?.key !== hash)
      continue
    if (!verified.has(replacement.packPath)) {
      if (lastPack?.path !== replacement.packPath)
        lastPack = { path: replacement.packPath, keys: await readChangeSnapshotPack(replacement.packPath) }
      if (!lastPack.keys?.has(hash))
        continue
    }
    const path = join(directory, name)
    if (store.referenced(path))
      continue
    const text = await readOwnedLooseSnapshot(directory, path)
    if (text === null) {
      if (await lstat(path).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? null : Promise.reject(error)))
        continue
    }
    else {
      if (hashSnapshotText(text) !== hash || store.referenced(path))
        continue
      await unlink(path)
      removedFiles++
    }
    completed.push(name)
  }
  if (completed.length) {
    await syncStorageDirectory(directory).catch(ignoreMissing)
    store.complete(set.id, completed)
    await rmdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST')
        throw error
    })
  }
  return { packed, removedFiles, deferredFiles }
}

function ignoreMissing(error: NodeJS.ErrnoException): void {
  if (error.code !== 'ENOENT')
    throw error
}
