import type { ProductIdentity } from '../../../../shared/productProtocol/identity'
import type { ProductOutboxRecord } from '../ProductOutboxStore'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createBuddyUserContent } from '../../../../shared/conversation/buddyUserContent'
import { ProductOutboxStore } from '../ProductOutboxStore'
import { reviewProductRecoveries } from '../ProductRecoveryReview'

const identity: ProductIdentity = { serviceId: 'service', profileId: 'profile', dataGeneration: 'data', serviceInstanceId: 'instance', connectionId: 'connection', clientSessionId: 'session', deviceId: 'owner' }
const scope = { kind: 'conversation_branch' as const, conversationId: 'source', branchId: 'parent' }
const config = { executionConfig: { approvalPolicy: 'policy' as const, executionProfile: 'workspace_write' as const }, modelSelection: null }
const content = createBuddyUserContent('original input')
const snapshot = { ...config, draftId: 'draft', editSequence: '2', scope, content }
const fixed = { dataGeneration: identity.dataGeneration, expectedServiceInstanceId: identity.serviceInstanceId, commandId: 'start' }
const target = { conversationId: 'source', branchId: 'parent', runId: 'run' }
const result = { draftReceipt: { draftId: 'draft', committedRevision: '3' } }
const updatedAt = '2026-11-07T00:00:00.000Z'
const local = { ...config, draftId: 'draft', revision: 2, scope, content, updatedAt }
const current = { ...local, revision: '2', ownerDeviceId: identity.deviceId, writable: true, content: { kind: 'editable', content }, resources: [] }

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'lexora-submission-review-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const outbox = new ProductOutboxStore(directory)
  const readLocalDraft = vi.fn<() => Promise<unknown>>().mockResolvedValue(local)
  const readCurrent = vi.fn<() => Promise<unknown>>().mockResolvedValue(current)
  const review = async (...records: ProductOutboxRecord[]) => reviewProductRecoveries({
    outcomes: records.map(record => ({ state: record.state === 'not_accepted' ? 'not_accepted' : 'decided', record })),
    connection: { identity, request: async method => method === 'composerDrafts.get' ? readCurrent() : { id: 'source', title: 'Source task' } },
    outbox,
    readLocalDraft,
    assertCurrent() {},
  })
  const create = async (method: 'chat.startTurn' | 'composerDrafts.save' | 'chat.executeCommand' | 'chat.queue.enqueue' = 'chat.startTurn', commandId = 'start', recovery: ProductOutboxRecord['recovery'] = snapshot) => {
    const intent = { draftId: 'draft', expectedRevision: '2', ...(method === 'composerDrafts.save' ? { ...config, content } : {}) }
    return (await outbox.create({ identity, method, envelope: { ...fixed, commandId, intent }, recovery: recovery ?? undefined })).record
  }
  return { outbox, readLocalDraft, readCurrent, create, review }
}

it.each([
  { name: 'missing target', target: { conversationId: 'source' }, result },
  { name: 'different branch', target: { ...target, branchId: 'destination' }, result },
  { name: 'different task', target: { ...target, conversationId: 'destination' }, result },
  { name: 'missing draft receipt', target, result: {} },
  { name: 'different draft', target, result: { draftReceipt: { draftId: 'other', committedRevision: '3' } } },
  { name: 'conflicting result draft', target, result: { ...result, draftId: 'other' } },
  { name: 'conflicting source revision', target, result: { ...result, sourceRevision: '1' } },
  { name: 'different revision', target, result: { draftReceipt: { draftId: 'draft', committedRevision: '4' } } },
])('preserves the source but withholds automatic consumption on an accepted submission: $name', async ({ target, result }) => {
  const { outbox, review, create } = await fixture()
  const record = await create()
  const decided = await outbox.decide(record, { method: record.method, commandId: record.commandId, dataGeneration: 'data', decision: 'accepted', decidedAt: updatedAt, target, result })
  const [entry] = await review(decided)
  expect(entry?.item).toMatchObject({ state: 'accepted', conversationId: 'source', branchId: 'parent', canRestore: false, content })
  expect(entry?.item.acceptedTarget).toEqual('draftReceipt' in result ? undefined : { conversationId: 'source', branchId: 'parent' })
  expect(entry?.item.draftReceipt).toBeUndefined()
  expect(await outbox.list()).toEqual([decided])
})

it.each(['chat.startTurn', 'chat.executeCommand', 'chat.queue.enqueue'] as const)('verifies a matching %s receipt against the full source and original revision', async (method) => {
  const { outbox, review, create } = await fixture()
  const record = await create(method)
  const decided = await outbox.decide(record, { method, commandId: record.commandId, dataGeneration: 'data', decision: 'accepted', decidedAt: updatedAt, target: method === 'chat.queue.enqueue' ? { conversationId: 'source', branchId: 'parent', queueId: 'queue' } : target, result })
  expect((await review(decided))[0]?.item).toMatchObject({
    state: 'accepted',
    content,
    draftOwner: record.owner,
    draftInput: { ...config, scope, expectedRevision: '2' },
    acceptedTarget: { conversationId: 'source', branchId: 'parent' },
    draftReceipt: { draftId: 'draft', sourceRevision: 2, committedRevision: 3 },
  })
  expect(await outbox.list()).toEqual([decided])
})

it.each(['rejected', 'not_accepted'] as const)('archives a %s submission only after checking the local and product versions of the exact original input', async (decision) => {
  const { outbox, review, create, readLocalDraft, readCurrent } = await fixture()
  const record = await create()
  const decided = decision === 'not_accepted' ? await outbox.confirmAbsent(record) : await outbox.decide(record, { method: record.method, commandId: record.commandId, dataGeneration: 'data', decision: 'rejected', errorCode: 'SOURCE_CHANGED', decidedAt: updatedAt, target: {}, result: {} })
  for (const change of [
    { revision: '3' },
    { ownerDeviceId: 'another' },
    { writable: false },
    { scope: { ...scope, branchId: 'other' } },
    { content: { kind: 'editable', content: createBuddyUserContent('changed') } },
    { participants: { leaderId: 'me', actorIds: ['me'] } },
  ]) {
    readCurrent.mockResolvedValueOnce({ ...current, ...change })
    expect((await review(decided))[0]?.item).toMatchObject({ state: decision, canRestore: true, content })
  }
  expect(readLocalDraft).not.toHaveBeenCalled()
  readCurrent.mockRejectedValueOnce(new Error('temporarily offline'))
  expect((await review(decided))[0]).toMatchObject({ retry: true, item: { content } })
  readLocalDraft.mockResolvedValueOnce({ ...local, content: createBuddyUserContent('newer local input') })
  expect((await review(decided))[0]?.item).toMatchObject({ state: decision, content, sourceTitle: 'Source task' })
  expect(await outbox.list()).toEqual([decided])
  expect(await review(decided)).toEqual([])
  expect(await outbox.list()).toEqual([])
  expect(await outbox.read(record.owner, record.commandId)).toMatchObject({ envelope: null, recovery: null, fingerprint: decided.fingerprint, receipt: decided.receipt, state: decided.state })
})

it('does not retire an opaque resource quote when the saved local locator differs from the rejected input', async () => {
  const { outbox, review, create, readCurrent, readLocalDraft } = await fixture()
  const source = { kind: 'artifact' as const, artifactId: 'artifact', conversationId: 'source', runId: 'run', format: 'source' as const, title: 'example', path: 'first.txt', updatedAt }
  const quote = { id: 'quote', text: 'quoted content' }
  const original = { ...content, resourceQuotes: [{ ...quote, source }] }
  const record = await outbox.confirmAbsent(await create('chat.startTurn', 'quoted', { ...snapshot, content: original }))
  readCurrent.mockResolvedValue({ ...current, content: { kind: 'editable', content: { ...content, resourceQuotes: [{ ...quote, title: source.title, resourceId: 'opaque' }] } } })
  readLocalDraft.mockResolvedValueOnce({ ...local, content: { ...content, resourceQuotes: [{ ...quote, source: { ...source, path: 'another.txt' } }] } })
  expect((await review(record))[0]?.item).toMatchObject({ content: original, canRestore: true })
  expect(await outbox.list()).toEqual([record])
  readLocalDraft.mockResolvedValueOnce({ ...local, content: original })
  expect(await review(record)).toEqual([])
  expect(await outbox.list()).toEqual([])
})

it('retires an exact accepted save even after a newer revision replaced the content, without retiring a contradictory receipt', async () => {
  const { outbox, review, create, readCurrent, readLocalDraft } = await fixture()
  readCurrent.mockResolvedValue({ ...current, revision: '4', content: { kind: 'editable', content: createBuddyUserContent('later') } })
  readLocalDraft.mockResolvedValue({ ...local, revision: 4, content: createBuddyUserContent('later') })
  const method = 'composerDrafts.save'
  const decide = async (commandId: string, revision: string) => outbox.decide(await create(method, commandId), {
    method,
    commandId,
    dataGeneration: 'data',
    decision: 'accepted',
    decidedAt: updatedAt,
    target: { draftId: 'draft' },
    result: { draftId: 'draft', revision },
  })
  const accepted = await decide('accepted', '3')
  const wrongRevision = await decide('wrong', '5')
  expect((await review(accepted, wrongRevision)).map(entry => entry.record.commandId)).toEqual(['wrong'])
  expect(await outbox.list()).toEqual([wrongRevision])
  expect(await outbox.read(accepted.owner, accepted.commandId)).toMatchObject({ receipt: accepted.receipt, recovery: null, envelope: null, fingerprint: accepted.fingerprint })
  expect(readCurrent).not.toHaveBeenCalled()
})

it('merges identical unsaved drafts without collapsing a different source or losing the original receipt evidence', async () => {
  const { outbox, review, create, readCurrent, readLocalDraft } = await fixture()
  const first = await outbox.confirmAbsent(await create('composerDrafts.save', 'first'))
  const duplicate = await outbox.confirmAbsent(await create('composerDrafts.save', 'retry'))
  const moved = await outbox.confirmAbsent(await create('composerDrafts.save', 'moved', { ...snapshot, scope: { ...scope, branchId: 'other' } }))
  readLocalDraft.mockResolvedValueOnce({ ...local, revision: 3 })
  const unresolved = await review(first, duplicate, moved)
  expect(unresolved).toHaveLength(2)
  expect(unresolved[0]?.record.mergedCommandIds).toEqual(['retry'])
  expect(await outbox.read(duplicate.owner, duplicate.commandId)).toMatchObject({ envelope: null, recovery: null, fingerprint: duplicate.fingerprint, absenceCheckSafe: true })
  readCurrent.mockResolvedValueOnce({ ...current, revision: '3' })
  readLocalDraft.mockResolvedValueOnce({ ...local, revision: 3 })
  const remaining = await review(...await outbox.list())
  expect(remaining.map(entry => entry.record.commandId)).toEqual(['moved'])
  expect(remaining[0]?.item.draftInput?.scope).toEqual(moved.recovery?.scope)
  expect(await outbox.list()).toEqual([moved])
})
