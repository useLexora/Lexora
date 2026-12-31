import type { DatabaseSync } from 'node:sqlite'
import type { BuddyUserMessageContentV1 } from '../../../shared/conversation/buddyUserContent'
import type { LocalChatQueueItem, LocalChatQueueReceipt, LocalChatQueueScope, LocalChatQueueTarget } from '../../../shared/conversation/chatQueueApi'
import type { BuddyExecutionProfile } from '../../../shared/permissions/executionProfile'
import type { BuddyPermissionSettings } from '../../../shared/permissions/permissionMode'
import type { PrepareTurnRequestInput } from './turnRequestRepository'
import { isDeepStrictEqual } from 'node:util'
import { buddyUserContentV1Schema, buddyUserMessageContentV1Schema, getBuddyUserContentActorReferences } from '../../../shared/conversation/buddyUserContent'
import { isExecutionTextInput } from '../../../shared/executions/executionComposerInput'
import { buddyExecutionDefinitionSchema, buddyExecutionFingerprint } from '../buddies/BuddyExecutionDefinition'
import { BuddyServiceError } from '../rpc/runtimeRequest'
import { createAttachmentRepository } from './attachmentRepository'
import { createComposerDraftCommitter } from './commitComposerDraft'
import { buddyExecutionColumn, withTransaction } from './database'
import { resolveTurnExecutionContext } from './runExecutionContext'
import { readRunExecutionContext } from './runRecord'
import { assertTurnAttachmentBindings, assertTurnInputDelivery, findTurnInputDeliveryTarget, TurnRequestAttachmentError } from './turnRequestRepository'

interface QueueRow {
  id: string
  conversation_id: string
  branch_id: string
  prepared_json: string
  state: 'waiting' | 'paused' | 'sent' | 'cancelled'
  request_fingerprint: string
  created_at: string
}

type QueueHead = Pick<LocalChatQueueItem, 'id' | 'conversationId' | 'branchId' | 'buddyId' | 'state' | 'delivery'>

interface SchedulingRow extends Pick<QueueRow, 'id' | 'prepared_json'> {
  state: QueueHead['state']
  currentBuddyId: string
  missingAttachment: number
}

export type ChatQueueRepository = ReturnType<typeof createChatQueueRepository>

export interface QueuedTurnRequestInput extends PrepareTurnRequestInput {
  verifiedTextAfterRunId?: string
  queueRouting?: { mode: 'current_actor' } | { mode: 'actor', actorId: string }
  queueActorBinding?: { currentBuddyId?: string, modelSelectionJson: string | null, updatedAt?: string }
}

export function createChatQueueRepository(database: DatabaseSync) {
  const executionColumn = buddyExecutionColumn(database)
  const attachments = createAttachmentRepository(database)
  const commitDraft = createComposerDraftCommitter(database)
  const find = (id: string) => database.prepare('SELECT * FROM chat_queue WHERE id = ?').get(id) as QueueRow | undefined
  const decode = (row: Pick<QueueRow, 'prepared_json'>) => JSON.parse(row.prepared_json) as QueuedTurnRequestInput
  const routing = (input: QueuedTurnRequestInput, content?: BuddyUserMessageContentV1): NonNullable<QueuedTurnRequestInput['queueRouting']> => {
    if (input.delivery)
      return { mode: 'actor', actorId: input.delivery.actorId }
    if (input.queueRouting)
      return input.queueRouting
    const { userContent } = content ?? buddyUserMessageContentV1Schema.parse(input.userMessageContent)
    const ids = [...new Set(getBuddyUserContentActorReferences(userContent).map(reference => reference.actorId))]
    return ids.length === 1 ? { mode: 'actor', actorId: ids[0]! } : { mode: 'current_actor' }
  }
  const routedBuddyId = (route: NonNullable<QueuedTurnRequestInput['queueRouting']>, currentBuddyId: string) => route.mode === 'actor' ? route.actorId : currentBuddyId
  const currentConversation = (conversationId: string) => {
    const current = database.prepare('SELECT buddy_id, updated_at, approval_policy AS approvalPolicy, execution_profile AS executionProfile FROM conversations WHERE id = ? AND deleted_at IS NULL').get(conversationId) as { buddy_id: string, updated_at: string } & BuddyPermissionSettings | undefined
    if (!current)
      throw new BuddyServiceError('VALIDATION_FAILED')
    return current
  }
  const schedulingRows = database.prepare(`
    SELECT q.id, q.state, q.prepared_json, c.buddy_id AS currentBuddyId,
      EXISTS (SELECT 1 FROM json_each(q.prepared_json, '$.runInput.attachmentIds') requested
        WHERE NOT EXISTS (SELECT 1 FROM attachments a WHERE a.id = requested.value)) AS missingAttachment
    FROM chat_queue q JOIN conversations c ON c.id = q.conversation_id
    WHERE q.conversation_id = ? AND q.branch_id = ? AND c.deleted_at IS NULL AND q.state IN ('waiting', 'paused')
    ORDER BY q.rowid`)
  const readHeads = (scope: LocalChatQueueScope, actorId?: string) => {
    const heads = new Map<string, QueueHead>()
    for (const row of schedulingRows.iterate(scope.conversationId, scope.branchId) as unknown as Iterable<SchedulingRow>) {
      const input = decode(row)
      const currentBuddyId = input.conversationId === scope.conversationId ? row.currentBuddyId : currentConversation(input.conversationId).buddy_id
      const content = buddyUserMessageContentV1Schema.parse(input.userMessageContent)
      if (!Array.isArray(input.runInput.attachmentIds))
        throw new TypeError('Invalid queued attachment IDs')
      if (row.missingAttachment)
        throw new TurnRequestAttachmentError()
      const buddyId = routedBuddyId(routing(input, content), currentBuddyId)
      if (typeof buddyId !== 'string')
        throw new BuddyServiceError('VALIDATION_FAILED')
      if ((actorId !== undefined && buddyId !== actorId) || heads.has(buddyId))
        continue
      heads.set(buddyId, { id: row.id, conversationId: scope.conversationId, branchId: scope.branchId, buddyId, state: row.state, ...(input.delivery ? { delivery: input.delivery } : {}) })
    }
    return heads
  }
  const bindActor = (input: QueuedTurnRequestInput): QueuedTurnRequestInput => {
    const current = currentConversation(input.conversationId)
    const queueRouting = routing(input)
    const buddyId = routedBuddyId(queueRouting, current.buddy_id)
    const member = database.prepare('SELECT model_selection_json FROM conversation_members WHERE conversation_id = ? AND actor_id = ?').get(input.conversationId, buddyId) as { model_selection_json: string | null } | undefined
    return { ...input, approvalPolicy: current.approvalPolicy, executionProfile: current.executionProfile, ...(buddyId !== input.buddyId && queueRouting.mode === 'current_actor' ? { modelOverride: undefined } : {}), actorSnapshot: undefined, buddyId, queueRouting, queueActorBinding: { ...(!input.delivery ? { currentBuddyId: current.buddy_id, updatedAt: current.updated_at } : {}), modelSelectionJson: member?.model_selection_json ?? null } }
  }
  const isCurrentInput = (input: QueuedTurnRequestInput) => {
    const current = bindActor(input)
    if (current.buddyId !== input.buddyId || current.approvalPolicy !== input.approvalPolicy || current.executionProfile !== input.executionProfile || JSON.stringify(current.queueActorBinding) !== JSON.stringify(input.queueActorBinding))
      return false
    if (input.actorSnapshot) {
      const buddy = database.prepare(`SELECT ${executionColumn} AS revision, enabled, deleted_at FROM buddies WHERE id = ?`).get(input.buddyId!)
      if (!buddy || !buddy.enabled || buddy.deleted_at || buddy.revision !== input.actorSnapshot.revision)
        return false
    }
    return true
  }
  const receipt = (row: QueueRow): LocalChatQueueReceipt => {
    const input = decode(row)
    return { id: row.id, conversationId: row.conversation_id, branchId: row.branch_id, draftReceipt: input.draft ? { draftId: input.draft.draftId, sourceRevision: input.draft.expectedRevision, committedRevision: input.draft.expectedRevision + 1 } : null }
  }
  const latestRun = (scope: LocalChatQueueScope, actorId?: string) => database.prepare(`SELECT r.id, r.status, r.completed_at AS completedAt, e.cleanup_state AS cleanupState FROM runs r
    LEFT JOIN execution_state e ON e.run_id = r.id WHERE r.conversation_id = ? AND r.branch_id = ?
    AND ((? IS NOT NULL AND r.buddy_id = ?) OR (? IS NULL AND r.scheduling_lane = 'conversation' AND r.execution_kind IN ('root', 'maintenance')))
    ORDER BY r.rowid DESC LIMIT 1`).get(scope.conversationId, scope.branchId, actorId ?? null, actorId ?? null, actorId ?? null) as { id: string, status: string, completedAt: string | null, cleanupState: string | null } | undefined
  const verifiedTextAfterRunId = (input: PrepareTurnRequestInput) => {
    if (!input.draft || input.delivery?.mode !== 'current' || input.delivery.target !== null || input.delivery.actorId !== input.buddyId)
      return undefined
    const previous = latestRun(input, input.buddyId)
    if (previous?.status !== 'failed' || !previous.completedAt)
      return undefined
    // History may already contain a text placeholder for a missing directory. Check the source before commitDraft clears it.
    const draft = database.prepare(`SELECT content_json, updated_at FROM composer_drafts WHERE id = ? AND revision = ?
      AND scope_kind = 'conversation_branch' AND conversation_id = ? AND branch_id = ?`)
      .get(input.draft.draftId, input.draft.expectedRevision, input.conversationId, input.branchId) as { content_json: string, updated_at: string } | undefined
    if (!draft || !(Date.parse(draft.updated_at) > Date.parse(previous.completedAt)))
      return undefined
    const original = buddyUserContentV1Schema.parse(JSON.parse(draft.content_json))
    return isExecutionTextInput(original) && isDeepStrictEqual(original.body, buddyUserMessageContentV1Schema.parse(input.userMessageContent).userContent.body)
      ? previous.id
      : undefined
  }
  const assertScope = (scope: LocalChatQueueScope) => {
    if (!database.prepare('SELECT c.id FROM conversations c JOIN conversation_branches b ON b.conversation_id = c.id WHERE c.id = ? AND b.id = ? AND c.deleted_at IS NULL').get(scope.conversationId, scope.branchId))
      throw new BuddyServiceError('VALIDATION_FAILED')
  }
  return {
    replay(requestId: string, fingerprint: string) {
      const row = database.prepare('SELECT * FROM chat_queue WHERE request_id = ?').get(requestId) as QueueRow | undefined
      if (!row)
        return null
      if (row.request_fingerprint !== fingerprint)
        throw new BuddyServiceError('VALIDATION_FAILED')
      return receipt(row)
    },
    enqueue(input: PrepareTurnRequestInput) {
      return withTransaction(database, () => {
        assertScope(input)
        assertTurnInputDelivery(database, input, 'enqueue')
        const conversation = database.prepare('SELECT space_id FROM conversations WHERE id = ?').get(input.conversationId)
        if (conversation?.space_id !== input.spaceId)
          throw new BuddyServiceError('CONVERSATION_SPACE_CONFLICT')
        const executionContext = resolveTurnExecutionContext(database, input)
        assertTurnAttachmentBindings(input)
        const id = input.userMessageId
        if (input.followup)
          throw new BuddyServiceError('VALIDATION_FAILED')
        for (const binding of input.attachmentBindings) {
          const source = attachments.findById(binding.sourceAttachmentId)
          if (!source || (binding.sourceDraftId ? source.draftId !== binding.sourceDraftId : source.conversationId !== input.conversationId))
            throw new TurnRequestAttachmentError()
          if (binding.sourceDraftId && binding.id === source.id) {
            database.prepare('UPDATE attachments SET draft_id = ?, stored_path = ? WHERE id = ?').run(id, binding.storedPath, source.id)
          }
          else {
            attachments.create({ ...source, id: binding.id, draftId: id, messageId: null, conversationId: null, storedPath: binding.storedPath })
          }
        }
        const prepared: QueuedTurnRequestInput = {
          ...input,
          executionContext,
          actorSnapshot: undefined,
          queueRouting: routing(input),
          verifiedTextAfterRunId: verifiedTextAfterRunId(input),
          buddyId: input.buddyId ?? (database.prepare('SELECT buddy_id FROM conversations WHERE id = ?').get(input.conversationId) as { buddy_id: string }).buddy_id,
          queuedMessageId: id,
          attachmentBindings: input.attachmentBindings.map(binding => ({ ...binding, sourceDraftId: id, sourceAttachmentId: binding.id })),
        }
        if (input.draft)
          commitDraft({ ...input, draftId: input.draft.draftId, expectedRevision: input.draft.expectedRevision, updatedAt: input.createdAt })
        database.prepare(`INSERT INTO chat_queue (id, conversation_id, branch_id, request_id, request_fingerprint, prepared_json, state, created_at)
          VALUES (?, ?, ?, ?, ?, ?, 'waiting', ?)`).run(id, input.conversationId, input.branchId, input.requestId, input.requestFingerprint, JSON.stringify(prepared), input.createdAt)
        return receipt(find(id)!)
      })
    },
    list(scope: LocalChatQueueScope): LocalChatQueueItem[] {
      if (!database.prepare('SELECT id FROM conversations WHERE id = ? AND deleted_at IS NULL').get(scope.conversationId))
        return []
      return (database.prepare('SELECT * FROM chat_queue WHERE conversation_id = ? AND branch_id = ? AND state IN (\'waiting\', \'paused\') ORDER BY rowid').all(scope.conversationId, scope.branchId) as unknown as QueueRow[]).map((row) => {
        const input = bindActor(decode(row))
        return { buddyId: input.buddyId!, ...(input.delivery ? { delivery: input.delivery } : {}), id: row.id, conversationId: row.conversation_id, branchId: row.branch_id, state: row.state as 'waiting' | 'paused', content: buddyUserMessageContentV1Schema.parse(input.userMessageContent), createdAt: row.created_at, attachments: input.runInput.attachmentIds.map((id) => {
          const attachment = attachments.findById(id)
          if (!attachment)
            throw new TurnRequestAttachmentError()
          return { id, name: attachment.name, mimeType: attachment.mimeType, sizeBytes: attachment.sizeBytes }
        }) }
      })
    },
    headForActor(scope: LocalChatQueueScope, actorId: string | undefined): QueueHead | undefined {
      const heads = readHeads(scope, actorId)
      return actorId === undefined ? undefined : heads.get(actorId)
    },
    headsByActor(scope: LocalChatQueueScope): QueueHead[] {
      return [...readHeads(scope).values()]
    },
    hasPending(conversationId: string): boolean {
      return Boolean(database.prepare('SELECT 1 FROM chat_queue WHERE conversation_id = ? AND state IN (\'waiting\', \'paused\') LIMIT 1').get(conversationId))
    },
    hasWaiting(): boolean {
      return Boolean(database.prepare(`SELECT 1 FROM chat_queue q JOIN conversations c ON c.id = q.conversation_id
        WHERE q.state = 'waiting' AND c.deleted_at IS NULL LIMIT 1`).get())
    },
    continuationScopes(): LocalChatQueueScope[] {
      return database.prepare(`SELECT DISTINCT q.conversation_id AS conversationId, q.branch_id AS branchId
        FROM chat_queue q JOIN conversations c ON c.id = q.conversation_id
        WHERE q.state IN ('waiting', 'paused') AND c.deleted_at IS NULL`).all() as unknown as LocalChatQueueScope[]
    },
    continuationScope(scope: LocalChatQueueScope): LocalChatQueueScope | null {
      return database.prepare(`SELECT q.conversation_id AS conversationId, q.branch_id AS branchId FROM chat_queue q JOIN conversations c ON c.id = q.conversation_id
        WHERE q.conversation_id = ? AND q.branch_id = ? AND c.deleted_at IS NULL AND q.state IN ('waiting', 'paused') LIMIT 1`).get(scope.conversationId, scope.branchId) as LocalChatQueueScope | undefined ?? null
    },
    latestRun,
    rejectedInput(runId: string) {
      // SQLite records admission first; legacy logs can begin directly with the planning failure.
      return database.prepare(`SELECT r.error_code AS errorCode, r.completed_at AS completedAt
        FROM runs r JOIN execution_state e ON e.run_id = r.id JOIN run_events f ON f.run_id = r.id AND f.sequence IN (1, 2)
        WHERE r.id = ? AND r.purpose = 'chat' AND r.execution_kind = 'root' AND r.status = 'failed'
          AND e.phase = 'closed' AND e.cleanup_state = 'clean' AND e.cancel_requested_at IS NULL
          AND f.event_type = 'run.failed' AND f.created_at = r.completed_at
          AND CASE WHEN json_valid(f.payload_json) THEN json_extract(f.payload_json, '$.failureStage') = 'input_validation'
            AND json_extract(f.payload_json, '$.errorCode') = r.error_code END
          AND (f.sequence = 1 OR EXISTS (SELECT 1 FROM run_events WHERE run_id = r.id AND sequence = 1 AND event_type = 'run.queued'))
          AND NOT EXISTS (SELECT 1 FROM run_events WHERE run_id = r.id AND sequence > f.sequence)
          AND NOT EXISTS (SELECT 1 FROM approvals WHERE run_id = r.id)`)
        .get(runId) as { errorCode: string, completedAt: string } | undefined
    },
    pending(target: LocalChatQueueTarget) {
      assertScope(target)
      const row = find(target.id)
      return row && row.conversation_id === target.conversationId && row.branch_id === target.branchId && ['waiting', 'paused'].includes(row.state) ? bindActor(decode(row)) : null
    },
    isCurrentInput,
    validateDelivery(input: PrepareTurnRequestInput) {
      assertTurnInputDelivery(database, input, 'enqueue')
      return findTurnInputDeliveryTarget(database, input)
    },
    canDispatchDelivery(input: PrepareTurnRequestInput): boolean {
      const target = findTurnInputDeliveryTarget(database, input)
      return !target || (input.delivery?.mode === 'next' && target.phase === 'closed' && target.cleanupState === 'clean')
    },
    pauseItem(target: LocalChatQueueTarget) {
      return Number(database.prepare('UPDATE chat_queue SET state = \'paused\' WHERE id = ? AND conversation_id = ? AND branch_id = ? AND state = \'waiting\'').run(target.id, target.conversationId, target.branchId).changes)
    },
    cancel(target: LocalChatQueueTarget) {
      const row = find(target.id)
      if (!row || row.conversation_id !== target.conversationId || row.branch_id !== target.branchId)
        return false
      return Number(database.prepare('UPDATE chat_queue SET state = \'cancelled\' WHERE id = ? AND state IN (\'waiting\', \'paused\')').run(target.id).changes) === 1
    },
    activeRun(scope: LocalChatQueueScope, actorId?: string) {
      return database.prepare(`SELECT id, purpose, model, provider FROM runs WHERE conversation_id = ? AND branch_id = ?
        AND ((? IS NOT NULL AND buddy_id = ?) OR (? IS NULL AND scheduling_lane = 'conversation' AND execution_kind IN ('root', 'maintenance')))
        AND status IN ('queued', 'running') ORDER BY started_at DESC LIMIT 1`).get(scope.conversationId, scope.branchId, actorId ?? null, actorId ?? null, actorId ?? null) as { id: string, purpose: string, model: string, provider: string } | undefined
    },
    pauseActor(scope: LocalChatQueueScope, actorId: string) {
      return withTransaction(database, () => {
        let changed = 0
        for (const row of database.prepare('SELECT * FROM chat_queue WHERE conversation_id = ? AND branch_id = ? AND state = \'waiting\'').all(scope.conversationId, scope.branchId) as unknown as QueueRow[]) {
          if (bindActor(decode(row)).buddyId === actorId)
            changed += Number(database.prepare('UPDATE chat_queue SET state = \'paused\' WHERE id = ?').run(row.id).changes)
        }
        return changed
      })
    },
    pause(conversationId?: string, branchId?: string) {
      if (conversationId && branchId)
        return Number(database.prepare('UPDATE chat_queue SET state = \'paused\' WHERE conversation_id = ? AND branch_id = ? AND state = \'waiting\'').run(conversationId, branchId).changes)
      if (conversationId)
        return Number(database.prepare('UPDATE chat_queue SET state = \'paused\' WHERE conversation_id = ? AND state = \'waiting\'').run(conversationId).changes)
      return Number(database.prepare('UPDATE chat_queue SET state = \'paused\' WHERE state = \'waiting\'').run().changes)
    },
    commitInRun(input: QueuedTurnRequestInput, runId: string, runPermissionCeiling: BuddyExecutionProfile | undefined, promoteNext = false) {
      return withTransaction(database, () => {
        assertScope(input)
        if (!isCurrentInput(input))
          throw new BuddyServiceError('BUDDY_CONFLICT')
        const queued = find(input.queuedMessageId!)
        const originalDelivery = promoteNext && input.delivery?.mode === 'current' ? { ...input.delivery, mode: 'next' } : input.delivery
        if (!queued || queued.conversation_id !== input.conversationId || queued.branch_id !== input.branchId || !['waiting', 'paused'].includes(queued.state))
          throw new BuddyServiceError('VALIDATION_FAILED')
        const prepared = decode(queued)
        if (prepared.spaceId !== input.spaceId || !isDeepStrictEqual(prepared.delivery, originalDelivery))
          throw new BuddyServiceError('VALIDATION_FAILED')
        assertTurnInputDelivery(database, input, 'in_run', runId)
        const executionContext = resolveTurnExecutionContext(database, input, prepared.executionContext ?? null)
        const run = database.prepare(`SELECT r.id, r.actor_snapshot_json, r.execution_context_json, c.space_id FROM runs r JOIN conversations c ON c.id = r.conversation_id
          WHERE r.id = ? AND r.conversation_id = ? AND r.branch_id = ? AND r.status = 'running' AND r.purpose = 'chat' AND r.execution_kind IN ('root', 'actor_child')
          AND c.approval_policy = ? AND c.execution_profile = ? AND r.buddy_id = ?`).get(runId, input.conversationId, input.branchId, input.approvalPolicy, input.executionProfile, input.buddyId!)
        if (!run || runPermissionCeiling !== input.runExecutionProfile)
          throw new BuddyServiceError('VALIDATION_FAILED')
        if (run.space_id !== input.spaceId || !isDeepStrictEqual(readRunExecutionContext(run.execution_context_json as string | null), executionContext))
          throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
        const snapshot = run.actor_snapshot_json ? buddyExecutionDefinitionSchema.parse(JSON.parse(String(run.actor_snapshot_json))) : null
        if (snapshot && input.actorSnapshot ? buddyExecutionFingerprint(snapshot) !== buddyExecutionFingerprint(input.actorSnapshot) : !!snapshot !== !!input.actorSnapshot)
          throw new BuddyServiceError('BUDDY_CONFLICT')
        if (input.modelOverride !== undefined) {
          if (Number(database.prepare('UPDATE conversation_members SET model_selection_json = ?, model_selection_source = ? WHERE conversation_id = ? AND actor_id = ?').run(input.modelOverride ? JSON.stringify(input.modelOverride) : null, input.modelOverride ? 'explicit' : null, input.conversationId, input.buddyId!).changes) !== 1)
            throw new BuddyServiceError('BUDDY_CONFLICT')
        }
        const now = new Date().toISOString()
        database.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, input.conversationId)
        database.prepare('INSERT INTO messages (id, conversation_id, branch_id, run_id, role, content_json, created_at) VALUES (?, ?, ?, NULL, \'user\', ?, ?)').run(input.userMessageId, input.conversationId, input.branchId, JSON.stringify(input.userMessageContent), now)
        for (const binding of input.attachmentBindings) {
          if (Number(database.prepare('UPDATE attachments SET draft_id = NULL, message_id = ? WHERE id = ? AND draft_id = ?').run(input.userMessageId, binding.id, input.queuedMessageId!).changes) !== 1)
            throw new TurnRequestAttachmentError()
        }
        database.prepare('UPDATE chat_queue SET state = \'sent\', run_id = ?, prepared_json = ? WHERE id = ?').run(runId, JSON.stringify({ ...prepared, delivery: input.delivery }), input.queuedMessageId!)
      })
    },
  }
}
