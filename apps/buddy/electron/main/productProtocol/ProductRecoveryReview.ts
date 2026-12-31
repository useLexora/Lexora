import type { z } from 'zod'
import type { BuddyUserContentV1 } from '../../../shared/conversation/buddyUserContent'
import type { ProductEditableContent } from '../../../shared/productProtocol/content'
import type { productCommandReceiptSchema } from '../../../shared/productProtocol/receipts'
import type { ProductRecoveryItem } from '../../../shared/runtime/productRecovery'
import type { DesktopProductConnection, DesktopReconciliationOutcome } from './DesktopProductCommands'
import type { ProductOutboxRecord, ProductOutboxStore } from './ProductOutboxStore'
import { isDeepStrictEqual } from 'node:util'
import { createBuddyUserContent } from '../../../shared/conversation/buddyUserContent'
import { buddyComposerDraftSchema } from '../../../shared/conversation/composerDraft'
import { productCommandIntents } from '../../../shared/productProtocol/methods'
import { productDraftSchema } from '../../../shared/productProtocol/queries'
import { isDraftSubmissionMethod } from '../../../shared/runtime/productRecovery'
import { isBusinessFailure } from './DesktopProductCommands'
import { isProductOutboxOwner, productOutboxRecordId, productRecoveryDigest } from './ProductOutboxStore'

type CurrentDraft = z.infer<typeof productDraftSchema>
type DraftInput = NonNullable<ProductRecoveryItem['draftInput']>
type Receipt = z.infer<typeof productCommandReceiptSchema>
export interface ProductRecoveryReview {
  record: ProductOutboxRecord
  item: ProductRecoveryItem
  retry?: boolean
}

export function recoveryRecordIds(record: ProductOutboxRecord) {
  return [record.commandId, ...record.mergedCommandIds ?? []].map(commandId => productOutboxRecordId({ owner: record.owner, commandId }))
}

export function findRecoveryReview(reviews: ProductRecoveryReview[], id: string) {
  return reviews.find(review => review.item.id === id) ?? reviews.find(review => recoveryRecordIds(review.record).includes(id))
}

export function committedDraftReceipt(receipt: Receipt, draftId: unknown, sourceRevision: unknown) {
  const committed = receipt.result.draftReceipt
  if (!committed || receipt.decision !== 'accepted' || committed.draftId !== draftId || (receipt.target.draftId && receipt.target.draftId !== draftId)
    || (receipt.result.draftId && receipt.result.draftId !== draftId)
    || typeof sourceRevision !== 'number' || !Number.isSafeInteger(sourceRevision) || sourceRevision < 0 || !Number.isSafeInteger(sourceRevision + 1)
    || String(sourceRevision + 1) !== committed.committedRevision || (receipt.result.sourceRevision && receipt.result.sourceRevision !== String(sourceRevision))) {
    return undefined
  }
  return { draftId: committed.draftId, sourceRevision, committedRevision: sourceRevision + 1 }
}

// Resource IDs and titles are portable projections, not the original locator.
// Also require the exact local snapshot below before retiring the only copy.
function matchesProjection(content: BuddyUserContentV1, projected: ProductEditableContent) {
  const { resourceQuotes: local = [], ...source } = content
  const { resourceQuotes: wire = [], ...portable } = projected
  return isDeepStrictEqual(source, portable) && local.length === wire.length && local.every((quote, index) => {
    const remote = wire[index]!
    return quote.id === remote.id && quote.text === remote.text && ('textOffset' in quote ? quote.textOffset : undefined) === remote.textOffset
  })
}

function savedIntent(record: ProductOutboxRecord) {
  const source = record.recovery
  const { data } = productCommandIntents['composerDrafts.save'].safeParse(record.envelope?.intent)
  if (source && data && data.draftId === source.draftId && data.expectedRevision === source.editSequence
    && isDeepStrictEqual(data.executionConfig, source.executionConfig) && isDeepStrictEqual(data.modelSelection, source.modelSelection)
    && isDeepStrictEqual(data.participants ?? null, source.participants ?? null) && matchesProjection(source.content, data.content)) {
    return data
  }
}

function sourceInput(record: ProductOutboxRecord): DraftInput | undefined {
  const { method, recovery: source } = record
  if (!source?.scope || !source.executionConfig || source.modelSelection === undefined || (source.scope.kind === 'task' && source.scope.draftId !== source.draftId))
    return
  const { scope, executionConfig, modelSelection, participants, editSequence: expectedRevision } = source
  const input = { scope, executionConfig, modelSelection, participants, expectedRevision }
  const intent = record.envelope?.intent
  if (method === 'composerDrafts.save') {
    const data = savedIntent(record)
    if (data)
      return { ...input, spaceId: data.spaceId }
  }
  else if (method === 'composerDrafts.open') {
    const { data } = productCommandIntents[method].safeParse(intent)
    if (data && data.draftId === source.draftId && expectedRevision === '0' && isDeepStrictEqual(data.scope, scope) && isDeepStrictEqual(data.initialExecutionConfig, executionConfig)
      && isDeepStrictEqual(data.initialModelSelection, modelSelection) && isDeepStrictEqual(data.initialParticipants ?? null, participants ?? null) && matchesProjection(source.content, data.initialContent)) {
      return input
    }
  }
  else if (method === 'chat.startTurn' || method === 'chat.executeCommand' || method === 'chat.queue.enqueue' || method === 'chat.editUserMessage') {
    const { data } = productCommandIntents[method].safeParse(intent)
    if (!data || data.draftId !== source.draftId || data.expectedRevision !== expectedRevision)
      return
    if ('userMessageId' in data) {
      if (scope.kind !== 'message_edit' || !('conversationId' in data) || data.conversationId !== scope.conversationId || data.userMessageId !== scope.userMessageId)
        return
    }
    else if (scope.kind === 'message_edit' || (method !== 'chat.startTurn' && scope.kind !== 'conversation_branch')) {
      return
    }
    return input
  }
}

export function acceptedSubmission(record: ProductOutboxRecord, input = sourceInput(record)): Pick<ProductRecoveryItem, 'draftInput' | 'draftOwner' | 'acceptedTarget' | 'draftReceipt'> | undefined {
  const { receipt, recovery: source } = record
  if (!isDraftSubmissionMethod(record.method) || receipt?.decision !== 'accepted' || !source || !input)
    return
  const { conversationId, branchId, runId, queueId, draftId } = receipt.target
  const { scope } = input
  const draftReceipt = committedDraftReceipt(receipt, source.draftId, Number(source.editSequence))
  const origin = { draftInput: input, draftOwner: record.owner }
  if (!conversationId || !branchId || (draftId && draftId !== source.draftId) || (receipt.result.draftReceipt && !draftReceipt)
    || (receipt.result.draftId && receipt.result.draftId !== source.draftId) || (receipt.result.sourceRevision && receipt.result.sourceRevision !== source.editSequence)
    || ('conversationId' in scope && scope.conversationId !== conversationId) || (scope.kind === 'conversation_branch' && scope.branchId !== branchId)) {
    return origin
  }
  // Older receipts may identify the task but not prove draft consumption.
  const acceptedTarget = { conversationId, branchId }
  return { ...origin, acceptedTarget, draftReceipt: (record.method === 'chat.queue.enqueue' ? queueId : runId) ? draftReceipt : undefined }
}

function failed(outcome: DesktopReconciliationOutcome) {
  return outcome.state === 'not_accepted' || (outcome.state === 'decided' && outcome.record.receipt?.decision === 'rejected')
}

function matchesDraft(record: ProductOutboxRecord, input: DraftInput, draft: CurrentDraft) {
  const { method, envelope } = record
  const save = method === 'composerDrafts.save' || method === 'composerDrafts.open'
  if (!isDeepStrictEqual(input.scope, draft.scope) || draft.content.kind !== 'editable'
    || !isDeepStrictEqual(draft.executionConfig, input.executionConfig) || !isDeepStrictEqual(draft.modelSelection, input.modelSelection)
    || !isDeepStrictEqual(draft.participants ?? null, input.participants ?? null)
    || (input.spaceId !== undefined && (draft.scope.kind !== 'task' || draft.scope.spaceId !== input.spaceId))
    || (save ? BigInt(draft.revision) < BigInt(input.expectedRevision) : draft.revision !== input.expectedRevision)) {
    return false
  }
  if (!save)
    return matchesProjection(record.recovery!.content, draft.content.content)
  const wire = envelope!.intent as { content?: unknown, initialContent?: unknown }
  return isDeepStrictEqual(draft.content.content, wire.content ?? wire.initialContent)
}

export async function reviewProductRecoveries(options: {
  outcomes: DesktopReconciliationOutcome[]
  connection: DesktopProductConnection | null
  assertCurrent: () => void
  readLocalDraft: (draftId: string) => Promise<unknown>
  outbox: ProductOutboxStore
}): Promise<ProductRecoveryReview[]> {
  const { connection, assertCurrent, outbox } = options
  const drafts = new Map<string, CurrentDraft | null | undefined>()
  const titles = new Map<string, string | undefined>()
  const groups = new Map<string, DesktopReconciliationOutcome[]>()
  for (const outcome of options.outcomes) {
    const { record } = outcome
    const merge = connection && isProductOutboxOwner(record.owner, connection.identity) && record.method === 'composerDrafts.save' && failed(outcome) && sourceInput(record)
    const key = merge ? productRecoveryDigest({ owner: record.owner, input: record.envelope?.intent, recovery: record.recovery, state: outcome.state, errorCode: record.receipt?.errorCode }) : productOutboxRecordId(record)
    const group = groups.get(key)
    if (group)
      group.push(outcome)
    else
      groups.set(key, [outcome])
  }
  const reviews: ProductRecoveryReview[] = []
  for (const group of groups.values()) {
    assertCurrent()
    group.sort((a, b) => a.record.createdAt.localeCompare(b.record.createdAt) || a.record.commandId.localeCompare(b.record.commandId))
    const first = group[0]!
    let record = first.record
    const id = productOutboxRecordId(record)
    const state = first.state === 'decided' ? record.receipt!.decision : first.state === 'connection_replaced' ? 'unknown' : first.state
    const item: ProductRecoveryItem = { id, state, method: record.method, commandId: record.commandId, createdAt: record.createdAt, conversationId: null, content: null, canRestore: false }
    const untrusted = first.state === 'trust_changed' || (connection && !isProductOutboxOwner(record.owner, connection.identity))
    if (!connection || untrusted || first.state === 'connection_replaced') {
      reviews.push({ record, item: { ...item, state: untrusted ? 'trust_changed' : 'unknown', method: '', commandId: '' } })
      continue
    }
    if (group.length > 1) {
      record = await outbox.mergeRecovery(record, group.slice(1).map(member => member.record))
      assertCurrent()
    }
    const source = record.recovery
    const scope = source?.scope
    const draftId = source?.draftId ?? record.receipt?.target.draftId ?? null
    const input = sourceInput(record)
    const submission = isDraftSubmissionMethod(record.method)
    const save = record.method === 'composerDrafts.save' || record.method === 'composerDrafts.open'
    // A committed save is a historical fact. A later edit (or consumption of
    // the saved draft) must not turn that fact into a permanently active item.
    const acceptedSave = save && state === 'accepted' && source && record.receipt?.target.draftId === source.draftId
      && (input || (record.method === 'composerDrafts.save' && !scope && savedIntent(record)))
      && (!record.receipt.result.draftId || record.receipt.result.draftId === source.draftId)
      && (!record.receipt.result.sourceRevision || record.receipt.result.sourceRevision === source.editSequence)
      && record.receipt.result.revision === (record.method === 'composerDrafts.open' ? '0' : String(BigInt(source.editSequence) + 1n))
    if (acceptedSave || isBusinessFailure(first) || (state === 'accepted' && !submission && !save && !source)
      || (failed(first) && record.method === 'composerDrafts.open' && input && !input.participants && !input.modelSelection && isDeepStrictEqual(source?.content, createBuddyUserContent()))) {
      await outbox.archive(record)
      continue
    }
    let retry = false
    const verifyDraft = input && failed(first)
    if (verifyDraft && draftId && !drafts.has(draftId)) {
      const current = await connection.request('composerDrafts.get', { draftId }).then(value => productDraftSchema.nullable().parse(value)).catch(() => undefined)
      assertCurrent()
      drafts.set(draftId, current && (current.draftId !== draftId || current.ownerDeviceId !== record.owner.deviceId || !current.writable) ? null : current)
    }
    const draft = draftId ? drafts.get(draftId) : null
    if (verifyDraft && draft === undefined)
      retry = true
    if (verifyDraft && input && draft && matchesDraft(record, input, draft)) {
      const saved = await options.readLocalDraft(draft.draftId).then(value => buddyComposerDraftSchema.parse(value)).catch(() => undefined)
      assertCurrent()
      if (saved?.draftId === draft.draftId && String(saved.revision) === draft.revision && isDeepStrictEqual(saved.scope, draft.scope)
        && isDeepStrictEqual(saved.content, source!.content) && isDeepStrictEqual(saved.executionConfig, input.executionConfig)
        && isDeepStrictEqual(saved.modelSelection, input.modelSelection) && isDeepStrictEqual(saved.participants ?? null, input.participants ?? null)) {
        await outbox.archive(record)
        continue
      }
      retry = !saved
    }
    if (state === 'accepted' && submission)
      Object.assign(item, acceptedSubmission(record, input))
    const sourceTarget = !submission && !save ? record.receipt?.target : null
    const conversationId = scope && 'conversationId' in scope ? scope.conversationId : sourceTarget?.conversationId ?? null
    const branchId = scope && 'branchId' in scope ? scope.branchId : sourceTarget?.branchId ?? null
    if (conversationId && failed(first) && !titles.has(conversationId)) {
      const task = await connection.request('conversations.get', { conversationId }).catch(() => null)
      assertCurrent()
      titles.set(conversationId, task && typeof task === 'object' && 'id' in task && task.id === conversationId && 'title' in task && typeof task.title === 'string' ? task.title : undefined)
    }
    item.content = source?.content ?? null
    item.canRestore = failed(first) && Boolean(source?.executionConfig)
    item.conversationId = conversationId
    item.branchId = branchId
    item.draftId = draftId
    item.sourceKind = conversationId ? 'conversation' : scope ? 'draft' : undefined
    item.sourceTitle = conversationId ? titles.get(conversationId) : undefined
    if (input && (failed(first) || state === 'unknown'))
      item.draftInput = input
    reviews.push({ record, item, retry })
  }
  assertCurrent()
  return reviews
}
