import type { DraftRecoveryRecord } from '@buddy-shared/conversation/draftRecovery'
import type { ProductRecoveryItem } from '@buddy-shared/runtime/productRecovery'
import type { TaskCapability } from '@/modules/tasks'
import { createBuddyUserContent } from '@buddy-shared/conversation/buddyUserContent'
import { deferred } from '@buddy-tests/deferred'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { effectScope, shallowRef } from 'vue'
import { acceptedDraftSubmission } from '@/modules/tasks'
import { ContributionRegistry } from '@/workbench/services/ContributionRegistry'
import { WorkbenchController } from '@/workbench/services/WorkbenchController'
import { draftResource, taskResource } from '../../workbench/taskResource'
import { useDesktopSubmissionRecovery } from '../useDesktopSubmissionRecovery'

const draftId = 'my-draft'
const target = { conversationId: 'task', branchId: 'branch' }
const owner = { serviceId: 'service', profileId: 'profile', deviceId: 'desktop', dataGeneration: 'generation' }
const id = 'a'.repeat(64)
function receipt(overrides: Partial<ProductRecoveryItem> = {}): ProductRecoveryItem {
  return {
    id,
    method: 'chat.startTurn',
    commandId: 'turn',
    createdAt: '2026-11-10T00:00:00Z',
    state: 'accepted',
    draftId,
    acceptedTarget: target,
    draftOwner: owner,
    sourceKind: 'draft',
    conversationId: null,
    draftReceipt: { draftId, sourceRevision: 1, committedRevision: 2 },
    content: createBuddyUserContent('sent'),
    canRestore: false,
    draftInput: { expectedRevision: '1', scope: { kind: 'task', draftId, spaceId: null }, executionConfig: { approvalPolicy: 'policy', executionProfile: 'workspace_write' }, modelSelection: null },
    ...overrides,
  }
}

type Options = Parameters<typeof useDesktopSubmissionRecovery>[0]
async function fixture() {
  const scope = effectScope()
  const controller = new WorkbenchController(new ContributionRegistry())
  onTestFinished(() => {
    scope.stop()
    controller.dispose()
  })
  controller.registry.register('tasks', scope => scope.view({ id: 'task', renderer: 'task', label: 'Task', locations: ['main'], supports: () => true, multiple: true }))
  const ready = shallowRef(false)
  const pendingId = shallowRef<string | null>(null)
  const current = new Map<string, ProductRecoveryItem>()
  const records: DraftRecoveryRecord[] = []
  const apply = vi.fn<TaskCapability['submissionRecovery']['apply']>(async () => true)
  const setLegacy = vi.fn<TaskCapability['submissionRecovery']['setLegacy']>()
  const openTask = vi.fn<Options['openTask']>(async () => true)
  const task = { submissionRecovery: { pendingId, apply, setLegacy, finishStored: () => {}, settle: (value: string) => {
    if (value === pendingId.value)
      pendingId.value = null
  } } } as unknown as TaskCapability
  const focusedTask = shallowRef<TaskCapability | null>(null)
  let changed: ((event: { revision: number, recoveryChanged?: true }) => void) | undefined
  const listRecovery = vi.fn(async () => [...current.values()])
  const acknowledgeRecovery = vi.fn(async (value: string) => {
    current.delete(value)
  })
  const load = vi.fn(async () => ({ owner, records }))
  const flush = vi.fn(async () => {})
  const adoptDraft = vi.fn()
  const refreshIndex = vi.fn(async () => {})
  scope.run(() => useDesktopSubmissionRecovery({
    api: {
      runtime: { listRecovery, acknowledgeRecovery },
      draftRecovery: {
        load,
        write: async () => { throw new Error('Unexpected rewrite') },
        remove: async () => { records.splice(0) },
      },
      notifications: {
        onChanged: (listener) => {
          changed = listener
          return () => {
            changed = undefined
          }
        },
      },
    },
    ready,
    refreshIndex,
    adoptDraft,
    openTask,
    workbench: {
      controller,
      focusedTask,
      persistence: { flush },
      pool: { peek: (resource: { id: string }) => resource.id === draftId ? task : undefined, onDidChange: () => ({ dispose: () => {} }) },
    } as unknown as Options['workbench'],
  }))
  return {
    scope,
    controller,
    ready,
    setLegacy,
    openTask,
    current,
    pendingId,
    task,
    focusedTask,
    load,
    records,
    flush,
    listRecovery,
    acknowledgeRecovery,
    apply,
    adoptDraft,
    refreshIndex,
    notify: (handoff = true) => changed?.({ revision: 1, ...(handoff ? { recoveryChanged: true } : {}) }),
  }
}

describe('desktop submission handoff', () => {
  it('uses only complete receipts and does not move queued input or commands across branches', () => {
    const submitted = receipt()
    expect(acceptedDraftSubmission(submitted)?.sourceKey).toBe('draft:my-draft')
    for (const invalid of [
      receipt({ draftReceipt: undefined }),
      receipt({ draftOwner: undefined }),
      receipt({ draftId: 'other' }),
      receipt({ draftReceipt: { draftId, sourceRevision: 1, committedRevision: 3 } }),
      receipt({ state: 'unknown' }),
      receipt({ state: 'trust_changed' }),
      receipt({ method: 'composerDrafts.open' }),
    ]) {
      expect(acceptedDraftSubmission(invalid)).toBeUndefined()
    }
    for (const method of ['chat.executeCommand', 'chat.queue.enqueue']) {
      const branch = receipt({
        method,
        sourceKind: 'conversation',
        ...target,
        draftInput: { ...submitted.draftInput!, scope: { kind: 'conversation_branch', ...target } },
      })
      expect(acceptedDraftSubmission(branch)?.sourceKey).toBe('conversation:task:branch')
      expect(acceptedDraftSubmission({ ...branch, acceptedTarget: { ...target, branchId: 'other' } })).toBeUndefined()
    }
  })

  it('keeps the destination pane and focus while adopting a source view on startup, and retries only the archive', async () => {
    const f = await fixture()
    const source = (await f.controller.open(draftResource(draftId), 'Draft'))!
    const destination = (await f.controller.open(taskResource(target.conversationId, target.branchId), 'Existing', { direction: 'right' }))!
    f.current.set(id, receipt())
    f.acknowledgeRecovery.mockRejectedValueOnce(new Error('archive unavailable'))
    f.ready.value = true
    await vi.waitFor(() => expect(f.acknowledgeRecovery).toHaveBeenCalledTimes(1))
    expect(f.controller.context.view?.id).toBe(destination)
    expect(f.controller.layout.views[destination]?.title).toBe('Existing')
    expect(f.controller.layout.views[source]?.resource).toEqual(taskResource('task', 'branch'))
    expect(f.apply.mock.calls[0]![1]()).toBe(false)
    expect(f.current.has(id)).toBe(true)
    f.notify(false)
    expect(f.listRecovery).toHaveBeenCalledTimes(1)
    f.notify()
    await vi.waitFor(() => expect(f.current.size).toBe(0))
    expect(f.adoptDraft).toHaveBeenCalledExactlyOnceWith(draftId, target.conversationId)
    expect(f.controller.context.view?.id).toBe(destination)
    expect(f.apply).toHaveBeenCalledTimes(1)
    expect(f.flush).toHaveBeenCalledTimes(2)
    f.scope.stop()
    f.notify()
    expect(f.listRecovery).toHaveBeenCalledTimes(2)
  })

  it('ignores a stale read on reconnect, never reopens a closed source, and consumes only its journal', async () => {
    const f = await fixture()
    f.current.set(id, receipt())
    const stale = deferred<{ owner: typeof owner, records: DraftRecoveryRecord[] }>()
    f.load.mockReturnValueOnce(stale.promise)
    f.records.push({
      owner,
      sequence: 1,
      snapshot: {
        targetKey: 'draft:my-draft',
        draftId,
        editorSessionId: crypto.randomUUID(),
        editVersion: 1,
        revision: 1,
        confirmedSnapshot: acceptedDraftSubmission(receipt())!.submitted,
        content: createBuddyUserContent('sent'),
        approvalPolicy: 'policy',
        executionProfile: 'workspace_write',
        modelSelection: null,
      },
    })
    f.ready.value = true
    await vi.waitFor(() => expect(f.load).toHaveBeenCalledTimes(1))
    f.ready.value = false
    stale.resolve({ owner, records: f.records })
    await stale.promise
    expect(f.current.size).toBe(1)
    expect(f.records).toHaveLength(1)
    f.ready.value = true
    await vi.waitFor(() => expect(f.current.size).toBe(0))
    expect(f.records).toEqual([])
    expect(f.acknowledgeRecovery).toHaveBeenCalledExactlyOnceWith(id)
    expect(f.adoptDraft).not.toHaveBeenCalled()
    expect(Object.keys(f.controller.layout.views)).toEqual([])
  })

  it('leaves a draft moved to another space alone without blocking the consumed submission', async () => {
    const f = await fixture()
    const source = (await f.controller.open(draftResource(draftId, 'other-space'), 'Moved'))!
    f.current.set(id, receipt())
    f.ready.value = true
    await vi.waitFor(() => expect(f.current.size).toBe(0))
    expect(f.controller.layout.views[source]?.resource).toEqual(draftResource(draftId, 'other-space'))
    expect(f.apply).not.toHaveBeenCalled()
    expect(f.adoptDraft).not.toHaveBeenCalled()
  })

  it('retires a saved rejection but keeps an old acceptance local with an explicit validated target', async () => {
    const f = await fixture()
    await f.controller.open(draftResource(draftId), 'Draft')
    f.ready.value = true
    await vi.waitFor(() => expect(f.listRecovery).toHaveBeenCalledOnce())
    f.current.set(id, receipt({ state: 'unknown', draftReceipt: undefined }))
    f.pendingId.value = id
    await vi.waitFor(() => expect(f.listRecovery).toHaveBeenCalledTimes(2))
    expect(f.pendingId.value).toBe(id)
    f.current.clear()
    f.notify()
    await vi.waitFor(() => expect(f.pendingId.value).toBeNull())
    f.current.set(id, receipt({ draftReceipt: undefined }))
    f.pendingId.value = id
    await vi.waitFor(() => expect(f.setLegacy.mock.lastCall?.[0]).toHaveLength(1))
    expect(f.pendingId.value).toBe(id)
    expect(f.openTask).not.toHaveBeenCalled()
    const signal = new AbortController().signal
    expect(await f.setLegacy.mock.lastCall![0][0]!.openTask!(signal)).toBe(true)
    expect(f.openTask).toHaveBeenCalledExactlyOnceWith('task', 'branch', signal)
    expect(f.current.has(id)).toBe(true)
    expect(f.apply).not.toHaveBeenCalled()
    expect(f.acknowledgeRecovery).not.toHaveBeenCalled()
  })
})
