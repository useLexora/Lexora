import type { ProductIdentity } from '../../../../shared/productProtocol/identity'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { createBuddyUserContent } from '../../../../shared/conversation/buddyUserContent'
import { ProductOutboxStore } from '../ProductOutboxStore'
import { reviewProductRecoveries } from '../ProductRecoveryReview'

const identity: ProductIdentity = { serviceId: 'service', profileId: 'profile', dataGeneration: 'data', serviceInstanceId: 'instance', connectionId: 'connection', clientSessionId: 'session', deviceId: 'owner' }
const scope = { kind: 'conversation_branch' as const, conversationId: 'source', branchId: 'parent' }
const acceptedTarget = { conversationId: 'destination', branchId: 'child' }

it.each([acceptedTarget, { conversationId: 'destination' }])('keeps the submission source separate from its accepted receipt target: %o', async (target) => {
  const directory = await mkdtemp(join(tmpdir(), 'lexora-submission-review-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const outbox = new ProductOutboxStore(directory)
  const method = 'chat.startTurn'
  const envelope = { commandId: 'start', dataGeneration: 'data', expectedServiceInstanceId: 'instance', intent: { draftId: 'draft', expectedRevision: '2' } }
  const { record } = await outbox.create({ identity, method, envelope, recovery: { draftId: 'draft', editSequence: '2', scope, content: createBuddyUserContent('original input') } })
  const decided = await outbox.decide(record, { method, commandId: envelope.commandId, dataGeneration: 'data', decision: 'accepted', decidedAt: record.createdAt, target, result: {} })
  const [review] = await reviewProductRecoveries({
    outcomes: [{ state: 'decided', record: decided }],
    connection: { identity, request: async () => ({ id: 'source', title: 'Source task' }) },
    outbox,
    readLocalDraft: async () => null,
    assertCurrent() {},
  })
  expect(review?.item).toMatchObject({ state: 'accepted', conversationId: 'source', branchId: 'parent', sourceTitle: 'Source task', canRestore: false })
  expect(review?.item.acceptedTarget).toEqual('branchId' in target ? acceptedTarget : undefined)
})
