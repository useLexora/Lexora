import type { LocalComposerDraft } from '@buddy-shared/conversation/composerApi'
import type { DraftRecoveryApi, DraftRecoveryOwner } from '@buddy-shared/conversation/draftRecovery'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RendererDraftStore } from '@buddy-electron/main/productProtocol/RendererDraftStore'
import { createBuddyUserContent } from '@buddy-shared/conversation/buddyUserContent'
import { afterEach, describe, expect, it } from 'vitest'
import { computed, shallowRef } from 'vue'
import { createDraftRecovery } from '../createDraftRecovery'
import { acceptedDraftSubmission, settleStoredSubmission } from '../submissionRecovery'
import { useChatDrafts } from '../useChatDrafts'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})
const owner: DraftRecoveryOwner = { serviceId: 'service', profileId: 'profile', dataGeneration: 'generation', deviceId: 'desktop' }
async function storage() {
  const root = await mkdtemp(join(tmpdir(), 'draft-recovery-'))
  roots.push(root)
  const store = new RendererDraftStore(root)
  const api = (identity = owner): DraftRecoveryApi => ({
    load: async key => ({ owner: identity, records: await store.load(key) }),
    write: record => store.write(record),
    remove: input => store.remove(input.owner, input.editorSessionId, input.sequence),
  })
  return { store, api }
}
function editor(api: DraftRecoveryApi) {
  const target = shallowRef('global')
  const drafts = useChatDrafts({ targetKey: computed(() => target.value), onChange: () => {} })
  const errors: unknown[] = []
  const journal = createDraftRecovery({ api, drafts, onError: error => errors.push(error) })
  return { drafts, journal, target, errors }
}
function remote(draftId: string, text: string, revision: number): LocalComposerDraft {
  return { draftId, content: createBuddyUserContent(text), executionConfig: { approvalPolicy: 'policy', executionProfile: 'workspace_write' }, modelSelection: null, revision, scope: { kind: 'global' }, updatedAt: '2026-11-06T00:00:00.000Z' }
}

describe('local draft recovery', () => {
  it('recovers local edits without an exit callback, lazily preserves other scopes, and retains the edit sequence', async () => {
    const { store, api } = await storage()
    const first = editor(api())
    await first.journal.initialize()
    first.drafts.setUserContent(createBuddyUserContent('local input before server save'))
    const original = first.drafts.snapshot('global')
    first.target.value = 'space:space-1'
    first.drafts.setUserContent({ ...createBuddyUserContent('another scope'), panelResourceIds: ['resource-1'] })
    await first.journal.flush()
    expect(await store.load()).toHaveLength(2)
    const reopened = editor(api())
    await reopened.journal.initialize()
    expect(reopened.drafts.snapshot('global')).toEqual(original)
    expect(reopened.journal.copies.value).toHaveLength(0)
    reopened.target.value = 'space:space-1'
    await reopened.journal.initialize()
    expect(reopened.drafts.draft.value).toBe('another scope')
    expect(reopened.drafts.resourceIdsForDraft(reopened.drafts.draftId.value)).toEqual(['resource-1'])
    expect(reopened.journal.copies.value).toEqual([])
  })

  it('retains newer local edits after a late save acknowledgement and a reload', async () => {
    const { api } = await storage()
    const first = editor(api())
    await first.journal.initialize()
    const initial = first.drafts.snapshot('global')
    first.drafts.confirmOpen(initial, remote(initial.draftId, '', 0))
    first.drafts.setUserContent(createBuddyUserContent('submitted'))
    const submitted = first.drafts.snapshot('global')
    await first.journal.flush()
    first.drafts.setUserContent(createBuddyUserContent('typed while saving'))
    first.drafts.confirmSave(submitted, remote(submitted.draftId, 'submitted', 1))
    await first.journal.flush()
    const reopened = editor(api())
    await reopened.journal.initialize()
    expect(reopened.drafts.draft.value).toBe('typed while saving')
    expect(reopened.drafts.snapshot('global')).toMatchObject({ revision: 1, editVersion: submitted.editVersion + 1 })
    expect(reopened.drafts.isPersisted(reopened.drafts.snapshot('global'))).toBe(false)
  })

  it.each([false, true])('durably applies a send acknowledgement without erasing edits made during send (edited=%s)', async (edited) => {
    const { store, api } = await storage()
    const first = editor(api())
    await first.journal.initialize()
    first.drafts.setUserContent(createBuddyUserContent('submitted'))
    const submitted = first.drafts.snapshot('global')
    first.drafts.confirmSave(submitted, remote(submitted.draftId, 'submitted', 1))
    await first.journal.flush()
    if (edited)
      first.drafts.setUserContent(createBuddyUserContent('next input'))
    first.drafts.acknowledgeSend({ draftId: submitted.draftId, sourceRevision: 1, committedRevision: 2 }, 'global')
    await first.journal.flush()
    const records = await store.load()
    expect(records).toHaveLength(1)
    expect(records[0]!.snapshot.editorSessionId).not.toBe(submitted.editorSessionId)
    const reopened = editor(api())
    await reopened.journal.initialize()
    expect(reopened.drafts.draft.value).toBe(edited ? 'next input' : '')
    expect(reopened.drafts.snapshot('global').revision).toBe(2)
  })

  it.each(['global', 'space:work', 'message-edit:task:parent:question'])('moves only a proven later edit to its committed revision and leaves other owners untouched: %s', async (key) => {
    const { store, api } = await storage()
    const first = editor(api())
    first.target.value = key
    await first.journal.initialize()
    first.drafts.setUserContent(createBuddyUserContent('submitted'))
    const original = first.drafts.snapshot(key)
    const edit = key.startsWith('message-edit:')
    const saved: LocalComposerDraft = {
      ...remote(original.draftId, 'submitted', 1),
      scope: edit
        ? { kind: 'message_edit', conversationId: 'task', branchId: 'parent', userMessageId: 'question' }
        : key === 'global' ? { kind: 'global' } : { kind: 'space', spaceId: 'work' },
    }
    first.drafts.confirmOpen(original, saved)
    await first.journal.flush()
    const initial = (await store.load(key))[0]!
    const other = { ...owner, dataGeneration: 'other-generation' }
    await store.write({ ...initial, owner: other })
    await store.write({ ...initial, snapshot: { ...initial.snapshot, editorSessionId: crypto.randomUUID() } })
    first.drafts.setUserContent(createBuddyUserContent('later edit'))
    await first.journal.flush()
    const submission = acceptedDraftSubmission({
      id: 'a'.repeat(64),
      commandId: 'submit',
      createdAt: saved.updatedAt,
      state: 'accepted',
      method: edit ? 'chat.editUserMessage' : 'chat.startTurn',
      canRestore: false,
      draftId: saved.draftId,
      draftOwner: owner,
      content: saved.content,
      sourceKind: edit ? 'conversation' : 'draft',
      conversationId: edit ? 'task' : null,
      branchId: edit ? 'parent' : null,
      draftInput: { scope: saved.scope, expectedRevision: '1', modelSelection: null, executionConfig: saved.executionConfig },
      draftReceipt: { draftId: saved.draftId, sourceRevision: 1, committedRevision: 2 },
      acceptedTarget: { conversationId: 'task', branchId: 'child' },
    })!
    const openTarget = async () => {
      const destination = editor(api())
      destination.target.value = submission.destinationKey
      await destination.journal.initialize()
      destination.drafts.confirmOpen(destination.drafts.snapshot(submission.destinationKey), {
        ...remote(saved.draftId, '', 2),
        scope: { kind: 'conversation_branch', ...submission.target },
      })
      return destination
    }
    const opened = await openTarget()
    const typed = await openTarget()
    typed.drafts.setUserContent(createBuddyUserContent('another new input'))
    const before = await store.load()
    expect(before).toHaveLength(3)
    expect(await settleStoredSubmission(api(other), submission, () => true)).toBe(false)
    expect(await settleStoredSubmission(api(), submission, () => false)).toBe(false)
    expect(await settleStoredSubmission(api(), { ...submission, submitted: 'unrelated' }, () => true)).toBe(false)
    expect(await store.load()).toEqual(before)
    const stored = await settleStoredSubmission(api(), submission, () => true)
    expect(stored && stored.transferred).toHaveLength(1)
    expect(stored && opened.journal.finishStored(stored)).toBe(true)
    expect(opened.drafts.draft.value).toBe('later edit')
    expect(stored && typed.journal.finishStored(stored)).toBe(false)
    expect(typed.drafts.draft.value).toBe('another new input')
    expect(await settleStoredSubmission(api(), submission, () => true)).toEqual({ submission, transferred: [] })
    expect(await store.load(key)).toEqual([{ ...initial, owner: other }])
    const [continued] = await store.load('conversation:task:child')
    expect(continued).toMatchObject({ owner, sequence: 3, snapshot: {
      draftId: saved.draftId,
      editorSessionId: original.editorSessionId,
      confirmedSnapshot: submission.empty,
      content: createBuddyUserContent('later edit'),
      targetKey: 'conversation:task:child',
      revision: 2,
    } })
    const next = editor(api())
    next.target.value = 'conversation:task:child'
    await next.journal.initialize()
    expect(next.drafts.draft.value).toBe('later edit')
    expect(next.drafts.isPersisted(next.drafts.snapshot(next.target.value))).toBe(false)
  })

  it('skips a pure read but journals undo back to the saved value while a different save is unconfirmed', async () => {
    const { store, api } = await storage()
    const first = editor(api())
    await first.journal.initialize()
    const initial = first.drafts.snapshot('global')
    first.drafts.confirmOpen(initial, remote(initial.draftId, 'already saved', 2))
    await first.journal.flush()
    expect(await store.load()).toEqual([])
    first.drafts.setUserContent(createBuddyUserContent('first edit'))
    await first.journal.flush()
    const submitted = first.drafts.snapshot('global')
    expect(await store.load()).toMatchObject([{ sequence: 1, snapshot: { content: submitted.content, revision: 2, editorSessionId: submitted.editorSessionId } }])
    first.drafts.setUserContent(createBuddyUserContent('already saved'))
    await first.journal.flush()
    const reopened = editor(api())
    await reopened.journal.initialize()
    expect(reopened.drafts.draft.value).toBe('already saved')
    expect(reopened.drafts.snapshot('global')).toMatchObject({ editVersion: 2, revision: 2, editorSessionId: submitted.editorSessionId })
  })

  it('preserves independent copies for the same target instead of choosing one by file order', async () => {
    const { store, api } = await storage()
    const left = editor(api())
    const right = editor(api())
    await Promise.all([left.journal.initialize(), right.journal.initialize()])
    left.drafts.setUserContent(createBuddyUserContent('left'))
    right.drafts.setUserContent(createBuddyUserContent('right'))
    await Promise.all([left.journal.flush(), right.journal.flush()])
    const reopened = editor(api())
    await reopened.journal.initialize()
    expect(reopened.journal.copies.value).toHaveLength(2)
    expect(reopened.drafts.draft.value).toBe('')
    await reopened.journal.flush()
    expect(await store.load()).toHaveLength(2)
  })

  it('never restores inputs from another generation into the current editor', async () => {
    const { store, api } = await storage()
    const previous = editor(api())
    await previous.journal.initialize()
    previous.drafts.setUserContent(createBuddyUserContent('previous generation input'))
    await previous.journal.flush()
    const current = editor(api({ ...owner, dataGeneration: 'new-generation' }))
    await current.journal.initialize()
    expect(current.drafts.draft.value).toBe('')
    expect(current.journal.recoveredTargets.size).toBe(0)
    expect(current.journal.copies.value).toHaveLength(1)
    current.drafts.setUserContent(createBuddyUserContent('new generation input'))
    await current.journal.flush()
    expect(await store.load()).toHaveLength(2)
  })
})
