import type { DraftRecoveryOwner, DraftRecoveryRecord } from '../../../shared/conversation/draftRecovery'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { isMissing, readStorageJson, writeStorageJson } from '../../../platform/storage/storageFiles'
import { draftRecoveryOwnerSchema, draftRecoveryRecordSchema, draftRecoveryWorkspaceKey } from '../../../shared/conversation/draftRecovery'

const entrySchema = z.object({ owner: draftRecoveryOwnerSchema, sequence: z.number().int().nonnegative(), editorSessionId: z.uuid(), record: draftRecoveryRecordSchema.nullable() }).strict()
const maxBytes = 8 * 1024 * 1024
const maxRecords = 1000
const readBatchSize = 4

type WorkspaceFiles = Map<string, Set<string>>

function addFile(index: WorkspaceFiles, workspace: string, name: string): void {
  const names = index.get(workspace)
  if (names)
    names.add(name)
  else
    index.set(workspace, new Set([name]))
}
function entryName(owner: DraftRecoveryOwner, editorSessionId: string): string {
  return `${createHash('sha256').update(JSON.stringify([owner.serviceId, owner.profileId, owner.dataGeneration, owner.deviceId, editorSessionId])).digest('hex')}.json`
}
function parseEntry(name: string, raw: unknown): z.infer<typeof entrySchema> {
  const entry = entrySchema.parse(raw)
  const { record } = entry
  if (name !== entryName(entry.owner, entry.editorSessionId))
    throw new Error('DRAFT_RECOVERY_CORRUPTED')
  if (record && (!isDeepStrictEqual(record.owner, entry.owner) || record.sequence !== entry.sequence || record.snapshot.editorSessionId !== entry.editorSessionId))
    throw new Error('DRAFT_RECOVERY_CORRUPTED')
  return entry
}
async function listEntryNames(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).filter(name => /^[a-f0-9]{64}\.json$/.test(name))
  }
  catch (error) {
    if (isMissing(error))
      return []
    throw error
  }
}

async function* readEntries(directory: string, names: string[]) {
  for (let i = 0; i < names.length; i += readBatchSize) {
    const results = await Promise.allSettled(names.slice(i, i + readBatchSize).map(async (name) => {
      const raw = await readStorageJson(join(directory, name), maxBytes)
      return { name, record: parseEntry(name, raw).record }
    }))
    for (const result of results) {
      if (result.status === 'rejected')
        throw result.reason
      yield result.value
    }
  }
}

export class RendererDraftStore {
  readonly #directory: string
  #index: WorkspaceFiles | null = null
  #tail: Promise<void> = Promise.resolve()

  constructor(directory: string) {
    this.#directory = directory
  }

  load(targetKey?: string): Promise<DraftRecoveryRecord[]> {
    return this.#serial(async () => {
      const workspace = targetKey === undefined ? undefined : draftRecoveryWorkspaceKey(targetKey)
      const indexedNames = workspace !== undefined && this.#index ? this.#index.get(workspace) ?? [] : undefined
      const rebuilt: WorkspaceFiles | null = indexedNames === undefined ? new Map() : null
      const names = indexedNames === undefined ? await listEntryNames(this.#directory) : [...indexedNames]
      const records: DraftRecoveryRecord[] = []
      for await (const { name, record } of readEntries(this.#directory, names)) {
        if (!record)
          continue
        const key = draftRecoveryWorkspaceKey(record.snapshot.targetKey)
        if (rebuilt)
          addFile(rebuilt, key, name)
        if ((workspace === undefined || key === workspace) && records.length <= maxRecords)
          records.push(record)
      }
      if (rebuilt)
        this.#index = rebuilt
      if (records.length > maxRecords)
        throw new Error('DRAFT_RECOVERY_LIMIT')
      return records
    })
  }

  write(raw: DraftRecoveryRecord): Promise<void> {
    if (Buffer.byteLength(JSON.stringify(raw)) > maxBytes)
      return Promise.reject(new Error('DRAFT_RECOVERY_LIMIT'))
    const record = draftRecoveryRecordSchema.parse(raw)
    return this.#write({ owner: record.owner, sequence: record.sequence, editorSessionId: record.snapshot.editorSessionId, record })
  }

  remove(owner: DraftRecoveryOwner, editorSessionId: string, sequence: number): Promise<void> {
    return this.#write({ owner, editorSessionId, sequence, record: null })
  }

  #write(value: z.infer<typeof entrySchema>): Promise<void> {
    const entry = entrySchema.parse(value)
    return this.#serial(async () => {
      const name = entryName(entry.owner, entry.editorSessionId)
      const path = join(this.#directory, name)
      const raw = await readStorageJson(path, maxBytes)
      const previous = raw === null ? null : parseEntry(name, raw)
      if (previous && (previous.sequence > entry.sequence || (previous.sequence === entry.sequence && !isDeepStrictEqual(previous, entry))))
        throw new Error('DRAFT_RECOVERY_STALE_WRITE')
      if (previous?.sequence === entry.sequence)
        return
      try {
        await writeStorageJson(path, entry)
      }
      catch (error) {
        this.#index = null
        throw error
      }
      const index = this.#index
      if (!index)
        return
      const oldKey = previous?.record && draftRecoveryWorkspaceKey(previous.record.snapshot.targetKey)
      const newKey = entry.record && draftRecoveryWorkspaceKey(entry.record.snapshot.targetKey)
      if (oldKey === newKey)
        return
      if (oldKey) {
        const names = index.get(oldKey)
        names?.delete(name)
        if (!names?.size)
          index.delete(oldKey)
      }
      if (newKey)
        addFile(index, newKey, name)
    })
  }

  #serial<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.#tail.then(operation)
    this.#tail = pending.then(() => {}, () => {})
    return pending
  }
}
