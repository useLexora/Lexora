import type { DraftRecoveryApi, DraftRecoveryOwner, DraftRecoveryRecord } from '@buddy-shared/conversation/draftRecovery'
import type { ChatDrafts } from './typing'
import { draftRecoveryWorkspaceKey, sameDraftRecoveryOwner } from '@buddy-shared/conversation/draftRecovery'
import { computed, shallowReactive, shallowRef } from 'vue'

export function createDraftRecovery(options: { api?: DraftRecoveryApi, drafts: ChatDrafts, onError: (error: unknown) => void }) {
  const copies = shallowRef<readonly DraftRecoveryRecord[]>([])
  const recoveredTargets = new Set<string>()
  const available = shallowReactive(new Map<string, DraftRecoveryRecord[]>())
  const owned = new Map<string, { sequence: number, fingerprint: string }>()
  const workspaces = new Map<string, Promise<void>>()
  let owner: DraftRecoveryOwner | null | undefined
  let initialized = false
  let pending: Promise<void> | null = null
  let requested = false
  let scheduled = false

  function applyScope(targetKey: string) {
    const records = available.get(targetKey)
    if (!records)
      return
    available.delete(targetKey)
    const [record] = records
    if (records.length !== 1 || !record || !options.drafts.restoreSnapshot(record.snapshot)) {
      copies.value = [...copies.value, ...records]
      return
    }
    owned.set(record.snapshot.editorSessionId, { sequence: record.sequence, fingerprint: JSON.stringify(record.snapshot) })
    recoveredTargets.add(targetKey)
  }

  function loadWorkspace(key: string): Promise<void> {
    const existing = workspaces.get(key)
    if (existing)
      return existing
    const request = (async () => {
      const loaded = await options.api?.load(key)
      const identity = loaded?.owner ?? null
      if (owner !== undefined && (owner === null || identity === null ? owner !== identity : !sameDraftRecoveryOwner(owner, identity)))
        throw new Error('DRAFT_RECOVERY_IDENTITY_CHANGED')
      owner = identity
      if (!loaded || !identity)
        return
      for (const record of loaded.records) {
        const target = record.snapshot.targetKey
        if (draftRecoveryWorkspaceKey(target) !== key)
          continue
        if (!sameDraftRecoveryOwner(identity, record.owner)) {
          copies.value = [...copies.value, record]
          continue
        }
        const records = available.get(target) ?? []
        available.set(target, [...records, record])
      }
      if (available.size) {
        for (const { targetKey } of options.drafts.listVersions()) {
          if (draftRecoveryWorkspaceKey(targetKey) === key)
            applyScope(targetKey)
        }
      }
    })().catch((error) => {
      workspaces.delete(key)
      throw error
    })
    workspaces.set(key, request)
    return request
  }

  async function initialize() {
    const keys = new Set(options.drafts.listVersions().map(({ targetKey }) => draftRecoveryWorkspaceKey(targetKey)))
    await Promise.all([...keys].map(loadWorkspace))
    initialized = true
  }

  function restoreScope(targetKey: string) {
    applyScope(targetKey)
    if (initialized)
      void loadWorkspace(draftRecoveryWorkspaceKey(targetKey)).catch(options.onError)
  }

  async function drain() {
    while (requested) {
      requested = false
      await initialize()
      const identity = owner
      if (!identity || !options.api)
        return
      const current = new Set<string>()
      for (const snapshot of options.drafts.listSnapshots()) {
        const id = snapshot.editorSessionId
        current.add(id)
        const previous = owned.get(id)
        if (snapshot.editVersion === 0 && !recoveredTargets.has(snapshot.targetKey)
          && (snapshot.revision === null ? !previous : options.drafts.isPersisted(snapshot))) {
          continue
        }
        const fingerprint = JSON.stringify(snapshot)
        if (previous?.fingerprint === fingerprint)
          continue
        const sequence = (previous?.sequence ?? 0) + 1
        await options.api.write({ owner: identity, sequence, snapshot })
        owned.set(id, { sequence, fingerprint })
      }
      for (const [editorSessionId, record] of owned) {
        if (current.has(editorSessionId))
          continue
        await options.api.remove({ owner: identity, editorSessionId, sequence: record.sequence + 1 })
        owned.delete(editorSessionId)
      }
    }
  }

  function flush(): Promise<void> {
    requested = true
    pending ??= drain().then(() => {
      pending = null
      return requested ? flush() : undefined
    }, (error) => {
      pending = null
      throw error
    })
    return pending
  }

  function schedule() {
    requested = true
    if (!initialized || scheduled)
      return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      void flush().catch(options.onError)
    })
  }

  return { initialize, flush, schedule, restoreScope, recoveredTargets, copies: computed(() => [...copies.value, ...[...available.values()].flat()]) }
}
