import type { DraftRecoveryApi, DraftRecoveryOwner, DraftRecoveryRecord } from '@buddy-shared/conversation/draftRecovery'
import type { AcceptedDraftSubmission, StoredDraftSubmission } from './submissionRecovery'
import type { ChatDrafts } from './typing'
import { draftRecoveryWorkspaceKey, sameDraftRecoveryOwner } from '@buddy-shared/conversation/draftRecovery'
import { computed, shallowReactive, shallowRef } from 'vue'
import { matchesSubmittedDraft } from './submissionRecovery'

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
    trackRecovered(record)
  }

  function trackRecovered(record: DraftRecoveryRecord) {
    owned.set(record.snapshot.editorSessionId, { sequence: record.sequence, fingerprint: JSON.stringify(record.snapshot) })
    recoveredTargets.add(record.snapshot.targetKey)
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

  function deliveryFlushed(previousSession: string, nextSession: string) {
    // A new journal must have replaced the submitted session on this device.
    return !!owner && !owned.has(previousSession) && owned.has(nextSession)
  }

  function owns(submission: Pick<AcceptedDraftSubmission, 'owner'>) {
    return !options.api || (!!owner && sameDraftRecoveryOwner(owner, submission.owner))
  }

  function finishStored({ submission, transferred }: StoredDraftSubmission) {
    if (!owns(submission))
      return false
    const { sourceKey, destinationKey, receipt } = submission
    const keep = (record: DraftRecoveryRecord) => !sameDraftRecoveryOwner(record.owner, submission.owner) || !matchesSubmittedDraft(submission, record.snapshot)
    const remaining = available.get(sourceKey)?.filter(keep)
    if (remaining?.length)
      available.set(sourceKey, remaining)
    else
      available.delete(sourceKey)
    if (copies.value.some(record => !keep(record)))
      copies.value = copies.value.filter(keep)

    // Startup can restore the committed branch before the closed source's
    // journal has moved. Adopt a sole continuation only into its untouched base.
    const [record] = transferred
    if (transferred.length !== 1 || !record || options.drafts.targetKey.value !== destinationKey)
      return false
    const draft = options.drafts.findSnapshot(destinationKey)
    if (draft?.draftId !== receipt.draftId || draft.revision !== receipt.committedRevision
      || draft.confirmedSnapshot !== submission.empty || !options.drafts.isPersisted(draft)
      || !options.drafts.restoreSnapshot(record.snapshot)) {
      return false
    }
    trackRecovered(record)
    return true
  }

  return { initialize, flush, schedule, restoreScope, recoveredTargets, owns, deliveryFlushed, finishStored, copies: computed(() => [...copies.value, ...[...available.values()].flat()]) }
}
