import type { DatabaseSync } from 'node:sqlite'
import type { BuddyInputDelivery } from '../../../shared/conversation/chatApi'
import type { BuddyServiceTier, BuddyThinkingLevel } from '../../../shared/conversation/modelSelection'
import type { SpaceExecutionContext } from '../../../shared/conversation/space'
import type { BuddyApprovalPolicy } from '../../../shared/permissions/approvalPolicy'
import type { BuddyExecutionProfile } from '../../../shared/permissions/executionProfile'
import type { BuddyExecutionDefinition } from '../buddies/BuddyExecutionDefinition'
import type { ComposerDraftCommitReceipt } from './commitComposerDraft'
import type { ConversationModelSelection } from './conversationRecord'
import type { RunInputContextItem } from './runInputRepository'
import { isDeepStrictEqual } from 'node:util'
import { buddyDraftParticipantsSchema } from '../../../shared/conversation/composerDraft'
import { isExecutionProfileWithin } from '../../../shared/permissions/executionProfile'
import { BuddyServiceError } from '../rpc/runtimeRequest'
import { createComposerDraftCommitter } from './commitComposerDraft'
import { createConversationHistoryStore } from './conversationHistoryRepository'
import { freezeConversationMemberModel } from './conversationMemberRepository'
import { CONVERSATION_CURRENT_MODEL_SELECTION_SQL } from './conversationRecord'
import { buddyExecutionColumn, withTransaction } from './database'
import { createExecutionRepository, ExecutionAdmissionError, executionFence } from './executionRepository'
import { createMailboxRepository } from './mailboxRepository'
import { resolveTurnExecutionContext } from './runExecutionContext'
import { readRunExecutionContext } from './runRecord'
import { actorThreadId, createThreadBindingRepository } from './threadBindingRepository'

export function findTurnInputDeliveryTarget(database: DatabaseSync, input: PrepareTurnRequestInput | PrepareQuestionReplyInput) {
  const delivery = input.delivery
  if (!delivery)
    return null
  if (input.followup || (input.buddyId && input.buddyId !== delivery.actorId))
    throw new BuddyServiceError('INPUT_DELIVERY_INCOMPATIBLE')
  if (!delivery.target)
    return null
  const executions = createExecutionRepository(database)
  const target = executions.find(delivery.target.runId)
  const root = executions.find(delivery.target.rootRunId)
  if (!target || !root || target.run.rootRunId !== root.run.id || root.run.executionKind !== 'root'
    || target.run.conversationId !== input.conversationId || root.run.conversationId !== input.conversationId
    || target.run.branchId !== input.branchId || root.run.branchId !== input.branchId
    || target.run.buddyId !== delivery.actorId || target.run.purpose !== 'chat'
    || (input.executionContext !== undefined && !isDeepStrictEqual(input.executionContext, target.run.executionContext))
    || !['root', 'actor_child'].includes(target.run.executionKind)) {
    throw new BuddyServiceError('INPUT_DELIVERY_TARGET_UNAVAILABLE')
  }
  return target
}

export function assertTurnInputDelivery(database: DatabaseSync, input: PrepareTurnRequestInput | PrepareQuestionReplyInput, boundary: 'enqueue' | 'dispatch' | 'in_run', runId?: string): void {
  const delivery = input.delivery
  if (!delivery)
    return
  const target = findTurnInputDeliveryTarget(database, input)
  if (boundary === 'in_run' && (delivery.mode !== 'current' || !target || target.run.id !== runId))
    throw new BuddyServiceError('INPUT_DELIVERY_INCOMPATIBLE')
  if (boundary === 'dispatch' && delivery.mode === 'current' && target)
    throw new BuddyServiceError('INPUT_DELIVERY_TARGET_UNAVAILABLE')
  if (boundary === 'dispatch' && target && (target.phase !== 'closed' || target.cleanupState !== 'clean'))
    throw new BuddyServiceError('INPUT_DELIVERY_TARGET_UNAVAILABLE')
  if (!target && database.prepare(`SELECT 1 FROM runs r JOIN execution_state e ON e.run_id = r.id
    WHERE r.conversation_id = ? AND r.branch_id = ? AND r.buddy_id = ? AND (r.status IN ('queued', 'running') OR e.phase <> 'closed' OR e.cleanup_state = 'pending') LIMIT 1`).get(input.conversationId, input.branchId, delivery.actorId)) {
    throw new BuddyServiceError('INPUT_DELIVERY_TARGET_UNAVAILABLE')
  }
  if (target && delivery.mode === 'current') {
    const executions = createExecutionRepository(database)
    const root = executions.find(target.run.rootRunId)!
    try {
      executions.assertCurrent(executionFence(target, root))
    }
    catch (error) {
      if (error instanceof ExecutionAdmissionError)
        throw new BuddyServiceError('INPUT_DELIVERY_TARGET_UNAVAILABLE')
      throw error
    }
    const mailbox = createMailboxRepository(database)
    if (mailbox.listQuestions(target.run.id).some(question => question.kind === 'question' && question.audience === 'user' && mailbox.findQuestion(question.questionId)?.open))
      throw new BuddyServiceError('INPUT_DELIVERY_INCOMPATIBLE')
  }
}

export function resolveTurnExecutionProfile(input: { executionProfile: BuddyExecutionProfile, runExecutionProfile?: BuddyExecutionProfile }): BuddyExecutionProfile {
  const profile = input.runExecutionProfile ?? input.executionProfile
  if (!isExecutionProfileWithin(profile, input.executionProfile))
    throw new TurnRequestConflictError()
  return profile
}

export interface PrepareTurnRequestInput {
  executionContext?: SpaceExecutionContext | null
  participants?: { leaderId: string, actorIds: readonly string[] } | null
  delivery?: BuddyInputDelivery
  leaderId?: string
  expectedActorModelSelection?: ConversationModelSelection | null
  actorIds?: readonly string[]
  actorSnapshot?: BuddyExecutionDefinition
  modelOverride?: ConversationModelSelection | null
  buddyId?: string
  queuedMessageId?: string
  followup?: { parentBranchId: string, sourceMessageId: string, sourceRunId: string }
  approvalPolicy: BuddyApprovalPolicy
  attachmentBindings: readonly TurnAttachmentBinding[]
  branchId: string
  conversationId: string
  createdAt: string
  draft: {
    draftId: string
    expectedRevision: number
  } | null
  executionProfile: BuddyExecutionProfile
  runExecutionProfile?: BuddyExecutionProfile
  model: string
  modelParameters?: { contextWindow: number, maxTokens: number }
  spaceId: string | null
  provider: string
  requestFingerprint: string
  requestId: string
  runInput: {
    attachmentIds: readonly string[]
    contextItems: readonly RunInputContextItem[]
    prompt: string
    reasoning: BuddyThinkingLevel | null
    serviceTier: BuddyServiceTier | null
  }
  runId: string
  title: string | null
  userMessageContent: unknown
  userMessageId: string
}

export type PrepareQuestionReplyInput = Omit<PrepareTurnRequestInput, 'draft'> & {
  draft: null
  questionReply: { requestId: string, sourceRunId: string }
}

export interface TurnAttachmentBinding {
  nameSource?: 'file' | 'clipboard'
  mimeType?: string
  createdAt: string
  id: string
  messageId: string
  sourceAttachmentId: string
  sourceDraftId: string | null
  storedPath: string
}

export interface TurnRequestRecord {
  branchId: string
  conversationId: string
  created: boolean
  draftReceipt: {
    committedRevision: number
    draftId: string
    sourceRevision: number
  } | null
  requestFingerprint: string
  requestId: string
  runId: string
  committedFacts?: readonly TurnCommitFact[]
}

export type TurnCommitFact
  = { kind: 'task.created' }
    | { kind: 'branch.created', parentBranchId: string | null }
    | { kind: 'task.branch_activated' }
    | { kind: 'task.model_changed' }
    | { kind: 'message.created', messageId: string }
    | { kind: 'attachments.bound', messageId: string, attachmentIds: readonly string[] }
    | { kind: 'run.queued' }
    | { kind: 'request.retried', previousRunId: string }
    | { kind: 'draft.consumed', receipt: ComposerDraftCommitReceipt }
    | { kind: 'queue.dispatched', queueId: string }

export interface RetryInterruptedTurnRequestInput {
  createdAt: string
  requestId: string
  runId: string
}

export interface RegenerateTurnRequestInput {
  executionContext?: SpaceExecutionContext | null
  actorIds?: readonly string[]
  expectedActorModelSelection?: ConversationModelSelection | null
  actorSnapshot?: BuddyExecutionDefinition
  buddyId?: string
  approvalPolicy: BuddyApprovalPolicy
  branchId: string
  conversationId: string
  createdAt: string
  executionProfile: BuddyExecutionProfile
  model: string
  provider: string
  modelParameters?: { contextWindow: number, maxTokens: number }
  reasoning: BuddyThinkingLevel | null
  serviceTier: BuddyServiceTier | null
  expectedModelSelection: ConversationModelSelection | null
  runExecutionProfile?: BuddyExecutionProfile
  forkedFromMessageId: string
  parentBranchId: string
  requestFingerprint: string
  requestId: string
  runId: string
  sourceRunId: string
}

export interface EditTurnRequestInput extends PrepareTurnRequestInput {
  forkedFromMessageId: string | null
  parentBranchId: string
  sourceUserMessageId: string
}

interface TurnRequestRow {
  branch_id: string
  conversation_id: string
  created_at: string
  committed_draft_revision: number | null
  draft_id: string | null
  draft_revision: number | null
  request_fingerprint: string
  request_id: string
  run_id: string
}

interface ConversationBindingRow {
  buddy_id: string
  approval_policy: BuddyApprovalPolicy
  active_branch_id: string | null
  deleted_at: string | null
  execution_profile: BuddyExecutionProfile
  space_id: string | null
  origin: 'automation' | 'interactive'
  model_selection_json: string | null
}

interface RetryRunRow {
  execution_context_json: string | null
  model_override_json: string | null
  actor_snapshot_json: string | null
  buddy_id: string
  pi_session_file: string | null
  approval_policy: BuddyApprovalPolicy
  branch_id: string
  conversation_id: string
  error_code: string | null
  execution_profile: BuddyExecutionProfile
  model: string
  context_window: number | null
  max_tokens: number | null
  provider: string
  purpose: string
  status: string
  triggering_message_id: string
}

interface MessageBindingRow {
  conversation_id: string
  role: string
}

interface RunModelSelectionRow {
  model_selection_json: string
}

export interface TurnRequestRepository {
  edit: (input: EditTurnRequestInput) => TurnRequestRecord
  findByRequestId: (requestId: string) => TurnRequestRecord | null
  prepare: (input: PrepareTurnRequestInput | PrepareQuestionReplyInput) => TurnRequestRecord
  regenerate: (input: RegenerateTurnRequestInput) => TurnRequestRecord
  retryInterrupted: (input: RetryInterruptedTurnRequestInput) => TurnRequestRecord
}

export function createTurnRequestRepository(database: DatabaseSync): TurnRequestRepository {
  const executionColumn = buddyExecutionColumn(database)
  const executions = createExecutionRepository(database)
  const threads = createThreadBindingRepository(database)
  const history = createConversationHistoryStore(database).repository
  const hasMaintenance = (conversationId: string) => !!database.prepare('SELECT 1 FROM runs WHERE conversation_id = ? AND execution_kind = \'maintenance\' AND status IN (\'queued\', \'running\') LIMIT 1').get(conversationId)
  const hasBranch = (conversationId: string, branchId: string) => !!database.prepare('SELECT 1 FROM conversation_branches WHERE conversation_id = ? AND id = ?').get(conversationId, branchId)
  const bindBranchThread = (runId: string, conversationId: string, branchId: string, actorId: string, createdAt: string) => {
    const thread = threads.ensureActor(conversationId, actorId, createdAt, branchId)
    database.prepare('UPDATE runs SET thread_id = ? WHERE id = ?').run(thread.id, runId)
    return thread.id
  }
  const insertTreeSource = database.prepare('INSERT INTO run_tree_sources (run_id, source_run_id, position) VALUES (?, ?, ?)')
  const findFollowupSource = database.prepare(`
    SELECT messages.id FROM messages INNER JOIN runs ON runs.id = messages.run_id
    WHERE messages.id = ? AND messages.conversation_id = ? AND messages.branch_id = ?
      AND messages.role = 'assistant' AND runs.id = ? AND runs.status = 'completed'
      AND NOT EXISTS (SELECT 1 FROM messages later WHERE later.run_id = runs.id
        AND later.role = 'assistant' AND (later.created_at > messages.created_at
          OR (later.created_at = messages.created_at AND later.id > messages.id)))
  `)
  const findRequest = database.prepare('SELECT * FROM turn_requests WHERE request_id = ?')
  const findConversation = database.prepare(`
    SELECT buddy_id, space_id, active_branch_id, approval_policy, execution_profile, origin, deleted_at, ${CONVERSATION_CURRENT_MODEL_SELECTION_SQL} AS model_selection_json
    FROM conversations WHERE id = ?
  `)
  const insertConversation = database.prepare(`
    INSERT INTO conversations (
      id, space_id, title, active_branch_id, created_at, updated_at,
      approval_policy, execution_profile, model_selection_json, title_source, buddy_id
    ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, NULL, 'fallback', ?)
  `)
  const insertBranch = database.prepare(`
    INSERT INTO conversation_branches (
      id, conversation_id, parent_branch_id, forked_from_message_id, created_at
    ) VALUES (?, ?, NULL, NULL, ?)
  `)
  const insertForkBranch = database.prepare(`
    INSERT INTO conversation_branches (
      id, conversation_id, parent_branch_id, forked_from_message_id, created_at
    ) VALUES (?, ?, ?, ?, ?)
  `)
  const activateBranch = database.prepare(`
    UPDATE conversations SET active_branch_id = ?, updated_at = ? WHERE id = ?
  `)
  const persistActor = (input: { delivery?: BuddyInputDelivery, branchId: string, queuedMessageId?: string, expectedActorModelSelection?: ConversationModelSelection | null, conversationId: string, createdAt: string, buddyId?: string, actorSnapshot?: BuddyExecutionDefinition, modelOverride?: ConversationModelSelection | null, actorIds?: readonly string[] }, selection: ConversationModelSelection) => {
    const current = findConversation.get(input.conversationId) as unknown as ConversationBindingRow
    const actorId = input.buddyId ?? current.buddy_id
    const buddy = database.prepare(`SELECT kind, enabled, deleted_at, ${executionColumn} AS revision FROM buddies WHERE id = ?`).get(actorId)
    if (!buddy)
      throw new BuddyServiceError('BUDDY_NOT_FOUND')
    if (buddy.deleted_at)
      throw new BuddyServiceError('BUDDY_DELETED')
    if (!buddy.enabled)
      throw new BuddyServiceError('BUDDY_DISABLED')
    if (buddy.kind !== 'actor')
      throw new BuddyServiceError('BUDDY_NOT_ACTOR')
    const mentioned = [...new Set(input.actorIds ?? [])]
    const queued = input.queuedMessageId
      ? database.prepare('SELECT prepared_json FROM chat_queue WHERE id = ? AND conversation_id = ? AND branch_id = ? AND state IN (\'waiting\', \'paused\')').get(input.queuedMessageId, input.conversationId, input.branchId)
      : undefined
    const queuedRouting = queued ? (JSON.parse(String(queued.prepared_json)) as { queueRouting?: { mode: string, actorId?: string } }).queueRouting : undefined
    const fixedQueuedActor = queuedRouting?.mode === 'actor' ? queuedRouting.actorId : undefined
    const expectedActor = mentioned.length === 1 ? mentioned[0] : input.delivery?.actorId ?? fixedQueuedActor ?? current.buddy_id
    if (actorId !== expectedActor || (input.actorSnapshot && (input.actorSnapshot.id !== actorId || input.actorSnapshot.revision !== buddy.revision)))
      throw new BuddyServiceError('BUDDY_CONFLICT')
    for (const id of input.actorSnapshot?.settings.npcTeamEnabled ? input.actorSnapshot.settings.npcIds : []) {
      const npc = database.prepare('SELECT kind, enabled, deleted_at FROM buddies WHERE id = ?').get(id)
      if (!npc || npc.kind !== 'npc' || !npc.enabled || npc.deleted_at)
        throw new BuddyServiceError('BUDDY_INVALID_NPC_BINDING')
    }
    if (input.expectedActorModelSelection !== undefined) {
      const member = database.prepare('SELECT model_selection_json FROM conversation_members WHERE conversation_id = ? AND actor_id = ?').get(input.conversationId, actorId) as { model_selection_json: string | null } | undefined
      if (!sameModelSelection(member?.model_selection_json ?? null, input.expectedActorModelSelection ? JSON.stringify(input.expectedActorModelSelection) : null)
        && !sameModelSelection(member?.model_selection_json ?? null, JSON.stringify(input.modelOverride ?? selection))) {
        throw new BuddyServiceError('BUDDY_CONFLICT')
      }
    }
    const member = database.prepare('SELECT model_selection_json FROM conversation_members WHERE conversation_id = ? AND actor_id = ? AND removed_at IS NULL').get(input.conversationId, actorId) as { model_selection_json: string | null } | undefined
    if (!member)
      throw new BuddyServiceError('BUDDY_NOT_MEMBER')
    let modelChanged: boolean
    if (input.modelOverride !== undefined) {
      modelChanged = !sameModelSelection(member.model_selection_json, input.modelOverride ? JSON.stringify(input.modelOverride) : null)
      database.prepare('UPDATE conversation_members SET model_selection_json = ?, model_selection_source = ? WHERE conversation_id = ? AND actor_id = ?').run(
        input.modelOverride ? JSON.stringify(input.modelOverride) : null,
        input.modelOverride ? 'explicit' : null,
        input.conversationId,
        actorId,
      )
    }
    else {
      modelChanged = freezeConversationMemberModel(database, input.conversationId, actorId, selection)
    }
    for (const id of input.actorIds ?? []) {
      const actor = database.prepare('SELECT kind, enabled, deleted_at FROM buddies WHERE id = ?').get(id)
      if (!actor || actor.kind !== 'actor' || !actor.enabled || actor.deleted_at)
        throw new BuddyServiceError('BUDDY_NOT_ACTOR')
      if (!database.prepare('SELECT 1 FROM conversation_members WHERE conversation_id = ? AND actor_id = ? AND removed_at IS NULL').get(input.conversationId, id))
        throw new BuddyServiceError('BUDDY_NOT_MEMBER')
    }
    database.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(input.createdAt, input.conversationId)
    return modelChanged
  }
  const bindDraftAttachment = database.prepare(`
    UPDATE attachments
    SET draft_id = NULL, message_id = ?, stored_path = ?
    WHERE id = ? AND draft_id = ? AND message_id IS NULL
  `)
  const cloneMessageAttachment = database.prepare(`
    INSERT INTO attachments (
      id, draft_id, message_id, stored_path, name, mime_type, size_bytes, created_at, name_source, source_path
    )
    SELECT ?, NULL, ?, ?, attachments.name, attachments.mime_type,
      attachments.size_bytes, ?, attachments.name_source, attachments.source_path
    FROM attachments
    LEFT JOIN messages ON messages.id = attachments.message_id
    WHERE attachments.id = ? AND (messages.conversation_id = ? OR (attachments.draft_id = ? AND attachments.message_id IS NULL))
  `)
  const insertMessage = database.prepare(`
    INSERT INTO messages (
      id, conversation_id, branch_id, run_id, role, content_json, created_at
    ) VALUES (?, ?, ?, NULL, 'user', ?, ?)
  `)
  const insertRun = database.prepare(`
    INSERT INTO runs (
      id, conversation_id, branch_id, triggering_message_id, provider, model,
      context_window, max_tokens, purpose, status, pi_session_file, error_code,
      started_at, completed_at, approval_policy, execution_profile, execution_context_json, buddy_id, actor_snapshot_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'chat', 'queued', ?, NULL, ?, NULL, ?, ?, ?, ?, ?)
  `)
  const insertRunInput = database.prepare(`
    INSERT INTO run_inputs (
      run_id, prompt, attachment_ids_json, context_items_json,
      reasoning, service_tier, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `)
  const insertRequest = database.prepare(`
    INSERT INTO turn_requests (
      request_id, request_fingerprint, conversation_id, branch_id, run_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?)
  `)
  const insertDraftRequest = database.prepare(`
    INSERT INTO turn_requests (
      request_id, request_fingerprint, conversation_id, branch_id, run_id, created_at,
      draft_id, draft_revision, committed_draft_revision
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const commitDraft = createComposerDraftCommitter(database)
  const findRun = database.prepare('SELECT * FROM runs WHERE id = ?')
  const findMessage = database.prepare(`
    SELECT conversation_id, role FROM messages WHERE id = ?
  `)
  const findPreviousCompletedSession = database.prepare(`
    SELECT pi_session_file FROM runs
    WHERE thread_id = ? AND branch_id = ?
      AND status = 'completed' AND pi_session_file IS NOT NULL
    ORDER BY started_at DESC, id DESC
    LIMIT 1
  `)
  const updateRequestRun = database.prepare(`
    UPDATE turn_requests SET run_id = ? WHERE request_id = ? AND run_id = ?
  `)
  const cloneRunInput = database.prepare(`
    INSERT INTO run_inputs (
      run_id, prompt, attachment_ids_json, context_items_json,
      reasoning, service_tier, created_at
    )
    SELECT ?, prompt, attachment_ids_json, context_items_json,
      reasoning, service_tier, ?
    FROM run_inputs WHERE run_id = ?
  `)
  const updateRunSelection = database.prepare('UPDATE run_inputs SET reasoning = ?, service_tier = ? WHERE run_id = ?')
  const findRunModelSelection = database.prepare(`
    SELECT json_object(
      'providerId', runs.provider,
      'modelId', runs.model,
      'reasoning', run_inputs.reasoning,
      'serviceTier', run_inputs.service_tier
    ) AS model_selection_json
    FROM runs
    INNER JOIN run_inputs ON run_inputs.run_id = runs.id
    WHERE runs.id = ?
  `)

  const findByRequestId = (requestId: string): TurnRequestRecord | null => {
    const row = findRequest.get(requestId) as TurnRequestRow | undefined
    return row ? toRecord(row, false) : null
  }

  return {
    edit(input) {
      return withTransaction(database, () => {
        const existing = findRequest.get(input.requestId) as TurnRequestRow | undefined
        if (existing) {
          if (existing.request_fingerprint !== input.requestFingerprint)
            throw new TurnRequestConflictError()
          return toRecord(existing, false)
        }
        const conversation = findConversation.get(input.conversationId) as ConversationBindingRow | undefined
        const sourceMessage = findMessage.get(input.sourceUserMessageId) as MessageBindingRow | undefined
        const forkMessage = input.forkedFromMessageId
          ? findMessage.get(input.forkedFromMessageId) as MessageBindingRow | undefined
          : null
        if (
          !conversation
          || conversation.space_id !== input.spaceId
          || !hasBranch(input.conversationId, input.parentBranchId)
          || hasMaintenance(input.conversationId)
          || conversation.approval_policy !== input.approvalPolicy
          || conversation.execution_profile !== input.executionProfile
          || conversation.deleted_at !== null
          || !history.listBranchMessages(input.conversationId, input.parentBranchId).some(message => message.id === input.sourceUserMessageId)
          || !sourceMessage
          || sourceMessage.conversation_id !== input.conversationId
          || sourceMessage.role !== 'user'
          || (input.forkedFromMessageId && (forkMessage?.conversation_id !== input.conversationId
            || !history.listBranchMessages(input.conversationId, input.parentBranchId).some(message => message.id === input.forkedFromMessageId)))
        ) {
          throw new TurnRequestConflictError()
        }
        const executionContext = resolveTurnExecutionContext(database, input)
        insertForkBranch.run(
          input.branchId,
          input.conversationId,
          input.forkedFromMessageId ? input.parentBranchId : null,
          input.forkedFromMessageId,
          input.createdAt,
        )
        insertMessage.run(
          input.userMessageId,
          input.conversationId,
          input.branchId,
          JSON.stringify(input.userMessageContent),
          input.createdAt,
        )
        bindAttachments(
          input,
          bindDraftAttachment,
          cloneMessageAttachment,
        )
        insertRun.run(
          input.runId,
          input.conversationId,
          input.branchId,
          input.userMessageId,
          input.provider,
          input.model,
          input.modelParameters?.contextWindow ?? null,
          input.modelParameters?.maxTokens ?? null,
          null,
          input.createdAt,
          input.approvalPolicy,
          resolveTurnExecutionProfile(input),
          executionContext ? JSON.stringify(executionContext) : null,
          input.buddyId ?? conversation!.buddy_id,
          input.actorSnapshot ? JSON.stringify(input.actorSnapshot) : null,
        )
        bindBranchThread(input.runId, input.conversationId, input.branchId, input.buddyId ?? conversation!.buddy_id, input.createdAt)
        insertRunInput.run(
          input.runId,
          input.runInput.prompt,
          JSON.stringify(input.runInput.attachmentIds),
          JSON.stringify(input.runInput.contextItems),
          input.runInput.reasoning,
          input.runInput.serviceTier,
          input.createdAt,
        )
        const modelChanged = persistActor(input, { providerId: input.provider, modelId: input.model, reasoning: input.runInput.reasoning, serviceTier: input.runInput.serviceTier })
        const draftReceipt = input.draft
          ? commitDraft({
              approvalPolicy: input.approvalPolicy,
              branchId: input.branchId,
              conversationId: input.conversationId,
              draftId: input.draft.draftId,
              executionProfile: input.executionProfile,
              expectedBranchId: input.parentBranchId,
              expectedRevision: input.draft.expectedRevision,
              expectedSourceMessageId: input.sourceUserMessageId,
              spaceId: input.spaceId,
              updatedAt: input.createdAt,
            })
          : null
        insertDraftRequest.run(
          input.requestId,
          input.requestFingerprint,
          input.conversationId,
          input.branchId,
          input.runId,
          input.createdAt,
          input.draft?.draftId ?? null,
          input.draft?.expectedRevision ?? null,
          draftReceipt?.committedRevision ?? null,
        )
        return {
          branchId: input.branchId,
          conversationId: input.conversationId,
          created: true,
          draftReceipt,
          requestFingerprint: input.requestFingerprint,
          requestId: input.requestId,
          runId: input.runId,
          committedFacts: createTurnFacts({ branchCreated: true, parentBranchId: input.forkedFromMessageId ? input.parentBranchId : null, messageId: input.userMessageId, attachmentIds: input.attachmentBindings.map(binding => binding.id), draftReceipt, modelChanged }),
        }
      })
    },
    findByRequestId,
    prepare(input) {
      return withTransaction(database, () => {
        const existing = findRequest.get(input.requestId) as TurnRequestRow | undefined
        if (existing) {
          if (existing.request_fingerprint !== input.requestFingerprint)
            throw new TurnRequestConflictError()
          return toRecord(existing, false)
        }
        let inheritedContext: SpaceExecutionContext | null | undefined
        if (input.queuedMessageId) {
          const queued = database.prepare('SELECT prepared_json FROM chat_queue WHERE id = ? AND state IN (\'waiting\', \'paused\') AND conversation_id = ? AND branch_id = ?').get(input.queuedMessageId, input.conversationId, input.branchId)
          const prepared = queued && JSON.parse(String(queued.prepared_json)) as PrepareTurnRequestInput
          if (!prepared || prepared.spaceId !== input.spaceId || !isDeepStrictEqual(prepared.delivery, input.delivery))
            throw new TurnRequestConflictError()
          inheritedContext = prepared.executionContext ?? null
        }
        let questionOwner: ReturnType<typeof executions.find> = null
        let questionFileAccessCeiling = false
        if ('questionReply' in input) {
          const question = database.prepare('SELECT request_json FROM user_questions WHERE id = ? AND run_id = ?').get(input.questionReply.requestId, input.questionReply.sourceRunId)
          const request = question && JSON.parse(String(question.request_json))
          if (!request || request.status !== 'answered' || request.conversationId !== input.conversationId || request.branchId !== input.branchId
            || input.requestId !== `question-reply:${request.id}` || input.attachmentBindings.length || input.followup || input.queuedMessageId) {
            throw new TurnRequestConflictError()
          }
          questionOwner = executions.find(input.questionReply.sourceRunId)
          if (!questionOwner || questionOwner.phase !== 'closed' || questionOwner.run.status !== 'completed' || questionOwner.cleanupState !== 'clean' || questionOwner.cancelRequestedAt)
            throw new TurnRequestConflictError()
          if (!isExecutionProfileWithin(resolveTurnExecutionProfile(input), questionOwner.run.executionProfile))
            throw new TurnRequestConflictError()
          inheritedContext = questionOwner.run.executionContext
          questionFileAccessCeiling = questionOwner.fileAccessCeiling === 'read_only'
            || questionOwner.run.actorSnapshot?.settings.limits.fileAccess === 'read_only'
            || questionOwner.run.executionProfile === 'read_only'
          while (questionOwner?.run.executionKind === 'npc_child' && questionOwner.run.parentRunId)
            questionOwner = executions.find(questionOwner.run.parentRunId)
          if (!questionOwner || questionOwner.phase !== 'closed' || questionOwner.run.status !== 'completed' || questionOwner.cleanupState !== 'clean' || questionOwner.cancelRequestedAt
            || !isDeepStrictEqual(inheritedContext, questionOwner.run.executionContext)
            || questionOwner.run.conversationId !== input.conversationId || questionOwner.run.branchId !== input.branchId) {
            throw new TurnRequestConflictError()
          }
        }
        assertTurnInputDelivery(database, input, 'dispatch')
        const executionContext = resolveTurnExecutionContext(database, input, inheritedContext)
        const actorLane = (input.delivery !== undefined || input.actorIds?.length === 1) && !input.followup
        const conversation = findConversation.get(input.conversationId) as ConversationBindingRow | undefined
        const buddyId = input.buddyId ?? conversation?.buddy_id ?? (database.prepare('SELECT default_buddy_id FROM buddy_catalog WHERE id = 1').get() as { default_buddy_id: string }).default_buddy_id
        if (questionOwner && questionOwner.run.buddyId !== buddyId)
          throw new TurnRequestConflictError()
        if (!input.queuedMessageId && !input.followup && database.prepare(`SELECT id FROM chat_queue WHERE conversation_id = ? AND branch_id = ? AND state IN ('waiting', 'paused') AND (? = 0 OR CASE WHEN json_extract(prepared_json, '$.queueRouting.mode') = 'actor' THEN json_extract(prepared_json, '$.queueRouting.actorId') ELSE ? END = ?) LIMIT 1`).get(input.conversationId, input.branchId, actorLane ? 1 : 0, conversation?.buddy_id ?? buddyId, buddyId))
          throw new TurnRequestConflictError()
        const buddy = database.prepare('SELECT deleted_at FROM buddies WHERE id = ?').get(buddyId)
        if (!buddy)
          throw new BuddyServiceError('BUDDY_NOT_FOUND')
        if (!conversation && buddy.deleted_at)
          throw new BuddyServiceError('BUDDY_DELETED')
        if (conversation) {
          if (
            conversation.space_id !== input.spaceId
            || !hasBranch(input.conversationId, input.followup?.parentBranchId ?? input.branchId)
            || hasMaintenance(input.conversationId)
            || conversation.approval_policy !== input.approvalPolicy
            || conversation.execution_profile !== input.executionProfile
            || conversation.deleted_at !== null
            || (!input.followup && database.prepare(`SELECT 1 FROM runs
              WHERE conversation_id = ? AND status IN ('queued', 'running')
                AND (execution_kind = 'maintenance' OR (branch_id = ? AND (buddy_id = ? OR (? = 0 AND execution_kind = 'root' AND scheduling_lane = 'conversation')))) LIMIT 1`)
              .get(input.conversationId, input.branchId, buddyId, actorLane ? 1 : 0))
          ) {
            throw new TurnRequestConflictError()
          }
        }
        else {
          if ('questionReply' in input)
            throw new TurnRequestConflictError()
          insertConversation.run(
            input.conversationId,
            input.spaceId,
            input.title,
            input.createdAt,
            input.createdAt,
            input.approvalPolicy,
            input.executionProfile,
            input.leaderId ?? buddyId,
          )
          const draft = input.draft ? database.prepare('SELECT participants_json FROM composer_drafts WHERE id = ? AND revision = ?').get(input.draft.draftId, input.draft.expectedRevision) : null
          const participants = draft?.participants_json ? buddyDraftParticipantsSchema.parse(JSON.parse(String(draft.participants_json))) : input.participants ?? null
          if (participants && participants.leaderId !== (input.leaderId ?? buddyId))
            throw new BuddyServiceError('DRAFT_CONFLICT')
          for (const id of participants?.actorIds ?? [input.leaderId ?? buddyId]) {
            const actor = database.prepare('SELECT kind, enabled, deleted_at FROM buddies WHERE id = ?').get(id)
            if (!actor || actor.kind !== 'actor' || !actor.enabled || actor.deleted_at)
              throw new BuddyServiceError('BUDDY_NOT_ACTOR')
            database.prepare('INSERT INTO conversation_members (conversation_id, actor_id, joined_at) VALUES (?, ?, ?)').run(input.conversationId, id, input.createdAt)
          }
          insertBranch.run(input.branchId, input.conversationId, input.createdAt)
          activateBranch.run(input.branchId, input.createdAt, input.conversationId)
        }

        if (input.followup) {
          if (!conversation || !findFollowupSource.get(input.followup.sourceMessageId, input.conversationId, input.followup.parentBranchId, input.followup.sourceRunId)) {
            throw new TurnRequestConflictError()
          }
          insertForkBranch.run(input.branchId, input.conversationId, input.followup.parentBranchId, input.followup.sourceMessageId, input.createdAt)
        }
        const previousActorThread = (input.actorIds?.length === 1 || input.delivery?.mode === 'next') && !input.followup
          ? database.prepare(`SELECT thread_id FROM runs WHERE conversation_id = ? AND branch_id = ? AND buddy_id = ?
          AND status IN ('completed', 'failed', 'cancelled') AND pi_session_file IS NOT NULL ORDER BY rowid DESC LIMIT 1`).get(input.conversationId, input.branchId, buddyId)?.thread_id as string | undefined
          : undefined
        const preferredThread = questionOwner?.run.threadId ?? previousActorThread
        const reusableThread = preferredThread && preferredThread !== actorThreadId(input.conversationId, buddyId)
          && !database.prepare('SELECT 1 FROM runs WHERE thread_id = ? AND branch_id <> ? LIMIT 1').get(preferredThread, input.branchId)
        const threadId = reusableThread ? preferredThread : threads.ensureActor(input.conversationId, buddyId, input.createdAt, input.branchId).id
        const previous = threads.findPreviousSession(threadId, input.branchId)
        insertMessage.run(
          input.userMessageId,
          input.conversationId,
          input.branchId,
          JSON.stringify(input.userMessageContent),
          input.createdAt,
        )
        bindAttachments(
          input,
          bindDraftAttachment,
          cloneMessageAttachment,
        )
        insertRun.run(
          input.runId,
          input.conversationId,
          input.branchId,
          input.userMessageId,
          input.provider,
          input.model,
          input.modelParameters?.contextWindow ?? null,
          input.modelParameters?.maxTokens ?? null,
          previous,
          input.createdAt,
          input.approvalPolicy,
          resolveTurnExecutionProfile(input),
          executionContext ? JSON.stringify(executionContext) : null,
          buddyId,
          input.actorSnapshot ? JSON.stringify(input.actorSnapshot) : null,
        )
        database.prepare('UPDATE runs SET scheduling_lane = ?, thread_id = ? WHERE id = ?').run(actorLane ? 'actor' : 'conversation', threadId, input.runId)
        if (questionFileAccessCeiling)
          executions.setFileAccessCeiling(input.runId)
        insertRunInput.run(
          input.runId,
          input.runInput.prompt,
          JSON.stringify(input.runInput.attachmentIds),
          JSON.stringify(input.runInput.contextItems),
          input.runInput.reasoning,
          input.runInput.serviceTier,
          input.createdAt,
        )
        if (input.followup)
          insertTreeSource.run(input.runId, input.followup.sourceRunId, 'after')
        const modelChanged = persistActor(input, { providerId: input.provider, modelId: input.model, reasoning: input.runInput.reasoning, serviceTier: input.runInput.serviceTier })
        let draftReceipt: ComposerDraftCommitReceipt | null = null
        if (input.draft) {
          const committedDraftRevision = input.draft.expectedRevision + 1
          insertDraftRequest.run(
            input.requestId,
            input.requestFingerprint,
            input.conversationId,
            input.branchId,
            input.runId,
            input.createdAt,
            input.draft.draftId,
            input.draft.expectedRevision,
            committedDraftRevision,
          )
          draftReceipt = input.queuedMessageId
            ? {
                draftId: input.draft.draftId,
                sourceRevision: input.draft.expectedRevision,
                committedRevision: input.draft.expectedRevision + 1,
              }
            : commitDraft({
                approvalPolicy: input.approvalPolicy,
                branchId: input.branchId,
                conversationId: input.conversationId,
                draftId: input.draft.draftId,
                executionProfile: input.executionProfile,
                expectedRevision: input.draft.expectedRevision,
                expectedBranchId: input.followup?.parentBranchId,
                expectedSourceMessageId: input.followup?.sourceMessageId,
                spaceId: input.spaceId,
                updatedAt: input.createdAt,
              })
        }
        else {
          insertRequest.run(input.requestId, input.requestFingerprint, input.conversationId, input.branchId, input.runId, input.createdAt)
        }
        if (input.queuedMessageId)
          database.prepare('UPDATE chat_queue SET state = \'sent\', run_id = ? WHERE id = ?').run(input.runId, input.queuedMessageId)
        return {
          branchId: input.branchId,
          conversationId: input.conversationId,
          created: true,
          draftReceipt,
          requestFingerprint: input.requestFingerprint,
          requestId: input.requestId,
          runId: input.runId,
          committedFacts: createTurnFacts({ taskCreated: !conversation, branchCreated: !conversation || !!input.followup, parentBranchId: input.followup?.parentBranchId ?? null, messageId: input.userMessageId, attachmentIds: input.attachmentBindings.map(binding => binding.id), draftReceipt: input.queuedMessageId ? null : draftReceipt, queueId: input.queuedMessageId, modelChanged }),
        }
      })
    },
    regenerate(input) {
      return withTransaction(database, () => {
        const existing = findRequest.get(input.requestId) as TurnRequestRow | undefined
        if (existing) {
          if (existing.request_fingerprint !== input.requestFingerprint)
            throw new TurnRequestConflictError()
          return toRecord(existing, false)
        }
        const conversation = findConversation.get(input.conversationId) as ConversationBindingRow | undefined
        const sourceRun = findRun.get(input.sourceRunId) as RetryRunRow | undefined
        if (
          !conversation
          || sourceRun?.branch_id !== input.parentBranchId
          || !sameModelSelection(conversation.model_selection_json, input.expectedModelSelection ? JSON.stringify(input.expectedModelSelection) : null)
          || conversation.approval_policy !== input.approvalPolicy
          || conversation.execution_profile !== input.executionProfile
          || conversation.deleted_at !== null
          || !hasBranch(input.conversationId, input.parentBranchId)
          || hasMaintenance(input.conversationId)
          || !sourceRun
          || sourceRun.conversation_id !== input.conversationId
          || sourceRun.triggering_message_id !== input.forkedFromMessageId
          || !new Set(['completed', 'failed', 'cancelled']).has(sourceRun.status)
        ) {
          throw new TurnRequestConflictError()
        }

        const executionContext = resolveTurnExecutionContext(database, { spaceId: conversation.space_id, executionContext: input.executionContext })
        insertForkBranch.run(
          input.branchId,
          input.conversationId,
          input.parentBranchId,
          input.forkedFromMessageId,
          input.createdAt,
        )
        insertRun.run(
          input.runId,
          input.conversationId,
          input.branchId,
          input.forkedFromMessageId,
          input.provider,
          input.model,
          input.modelParameters?.contextWindow ?? null,
          input.modelParameters?.maxTokens ?? null,
          null,
          input.createdAt,
          input.approvalPolicy,
          resolveTurnExecutionProfile(input),
          executionContext ? JSON.stringify(executionContext) : null,
          input.buddyId ?? conversation!.buddy_id,
          input.actorSnapshot ? JSON.stringify(input.actorSnapshot) : null,
        )
        bindBranchThread(input.runId, input.conversationId, input.branchId, input.buddyId ?? conversation!.buddy_id, input.createdAt)
        if (Number(cloneRunInput.run(input.runId, input.createdAt, input.sourceRunId).changes) !== 1)
          throw new TurnRequestConflictError()
        updateRunSelection.run(input.reasoning, input.serviceTier, input.runId)
        insertTreeSource.run(input.runId, input.sourceRunId, 'before')
        const modelSelection = findRunModelSelection.get(input.runId) as
          | RunModelSelectionRow
          | undefined
        if (!modelSelection)
          throw new TurnRequestConflictError()
        const modelChanged = persistActor(input, { providerId: input.provider, modelId: input.model, reasoning: input.reasoning, serviceTier: input.serviceTier })
        insertRequest.run(
          input.requestId,
          input.requestFingerprint,
          input.conversationId,
          input.branchId,
          input.runId,
          input.createdAt,
        )
        return {
          branchId: input.branchId,
          conversationId: input.conversationId,
          created: true,
          draftReceipt: null,
          requestFingerprint: input.requestFingerprint,
          requestId: input.requestId,
          runId: input.runId,
          committedFacts: createTurnFacts({ branchCreated: true, parentBranchId: input.parentBranchId, modelChanged }),
        }
      })
    },
    retryInterrupted(input) {
      return withTransaction(database, () => {
        const request = findRequest.get(input.requestId) as TurnRequestRow | undefined
        if (!request)
          throw new TurnRequestConflictError()
        const run = findRun.get(request.run_id) as RetryRunRow | undefined
        if (!run)
          throw new TurnRequestConflictError()
        const conversation = findConversation.get(run.conversation_id) as ConversationBindingRow | undefined
        if (!conversation || conversation.deleted_at !== null)
          throw new TurnRequestConflictError()
        if (run.status !== 'failed' || run.error_code !== 'RUNTIME_RESTARTED')
          return toRecord(request, false)
        if (database.prepare('SELECT 1 FROM runs WHERE conversation_id = ? AND branch_id = ? AND status IN (\'queued\', \'running\') LIMIT 1').get(run.conversation_id, run.branch_id))
          throw new TurnRequestConflictError()

        const executionContext = resolveTurnExecutionContext(database, { spaceId: conversation.space_id }, readRunExecutionContext(run.execution_context_json))
        const previous = findPreviousCompletedSession.get(
          actorThreadId(run.conversation_id, run.buddy_id, run.branch_id),
          run.branch_id,
        ) as { pi_session_file: string } | undefined
        insertRun.run(
          input.runId,
          run.conversation_id,
          run.branch_id,
          run.triggering_message_id,
          run.provider,
          run.model,
          run.context_window,
          run.max_tokens,
          previous?.pi_session_file ?? null,
          input.createdAt,
          run.approval_policy,
          run.execution_profile,
          executionContext ? JSON.stringify(executionContext) : null,
          run.buddy_id,
          run.actor_snapshot_json ?? null,
        )
        bindBranchThread(input.runId, run.conversation_id, run.branch_id, run.buddy_id, input.createdAt)
        database.prepare('UPDATE runs SET model_override_json = ? WHERE id = ?').run(run.model_override_json ?? null, input.runId)
        if (Number(cloneRunInput.run(input.runId, input.createdAt, request.run_id).changes) !== 1)
          throw new TurnRequestConflictError()
        insertTreeSource.run(input.runId, request.run_id, 'before')
        if (Number(updateRequestRun.run(input.runId, input.requestId, request.run_id).changes) !== 1)
          throw new TurnRequestConflictError()
        return {
          ...toRecord(request, true),
          runId: input.runId,
          committedFacts: [{ kind: 'request.retried', previousRunId: request.run_id }, { kind: 'run.queued' }],
        }
      })
    },
  }
}

export class TurnRequestConflictError extends Error {
  readonly code = 'VALIDATION_FAILED'

  constructor() {
    super('Lexora Buddy turn request conflicts with an existing request')
    this.name = 'TurnRequestConflictError'
  }
}

export class TurnRequestAttachmentError extends Error {
  readonly code = 'ATTACHMENT_NOT_FOUND'

  constructor() {
    super('Lexora Buddy turn request attachment is unavailable')
    this.name = 'TurnRequestAttachmentError'
  }
}

function toRecord(row: TurnRequestRow, created: boolean): TurnRequestRecord {
  return {
    branchId: row.branch_id,
    conversationId: row.conversation_id,
    created,
    draftReceipt: row.draft_id !== null
      && row.draft_revision !== null
      && row.committed_draft_revision !== null
      ? {
          committedRevision: row.committed_draft_revision,
          draftId: row.draft_id,
          sourceRevision: row.draft_revision,
        }
      : null,
    requestFingerprint: row.request_fingerprint,
    requestId: row.request_id,
    runId: row.run_id,
  }
}

function sameModelSelection(left: string | null, right: string | null): boolean {
  if (!left || !right)
    return left === right
  const previous = JSON.parse(left)
  const next = JSON.parse(right)
  return ['providerId', 'modelId', 'reasoning', 'serviceTier'].every(key => previous[key] === next[key])
}

function createTurnFacts(input: { taskCreated?: boolean, branchCreated?: boolean, parentBranchId?: string | null, messageId?: string, attachmentIds?: readonly string[], draftReceipt?: ComposerDraftCommitReceipt | null, queueId?: string, modelChanged?: boolean }): TurnCommitFact[] {
  return [
    ...(input.taskCreated ? [{ kind: 'task.created' as const }] : []),
    ...(input.branchCreated ? [{ kind: 'branch.created' as const, parentBranchId: input.parentBranchId ?? null }] : []),
    ...(input.taskCreated ? [{ kind: 'task.branch_activated' as const }] : []),
    ...(input.modelChanged ? [{ kind: 'task.model_changed' as const }] : []),
    ...(input.messageId ? [{ kind: 'message.created' as const, messageId: input.messageId }] : []),
    ...(input.messageId && input.attachmentIds?.length ? [{ kind: 'attachments.bound' as const, messageId: input.messageId, attachmentIds: input.attachmentIds }] : []),
    { kind: 'run.queued' },
    ...(input.draftReceipt ? [{ kind: 'draft.consumed' as const, receipt: input.draftReceipt }] : []),
    ...(input.queueId ? [{ kind: 'queue.dispatched' as const, queueId: input.queueId }] : []),
  ]
}

function bindAttachments(
  input: Omit<PrepareTurnRequestInput, 'draft'>,
  bindDraftAttachment: ReturnType<DatabaseSync['prepare']>,
  cloneMessageAttachment: ReturnType<DatabaseSync['prepare']>,
): void {
  assertTurnAttachmentBindings(input)
  for (const binding of input.attachmentBindings) {
    const changes = binding.sourceDraftId !== null && binding.id === binding.sourceAttachmentId
      ? Number(bindDraftAttachment.run(
          binding.messageId,
          binding.storedPath,
          binding.sourceAttachmentId,
          binding.sourceDraftId,
        ).changes)
      : Number(cloneMessageAttachment.run(
          binding.id,
          binding.messageId,
          binding.storedPath,
          binding.createdAt,
          binding.sourceAttachmentId,
          input.conversationId,
          binding.sourceDraftId,
        ).changes)
    if (changes !== 1)
      throw new TurnRequestAttachmentError()
  }
}

export function assertTurnAttachmentBindings(input: Omit<PrepareTurnRequestInput, 'draft'>): void {
  if (
    input.attachmentBindings.length !== input.runInput.attachmentIds.length
    || input.attachmentBindings.some((binding, index) => (
      binding.id !== input.runInput.attachmentIds[index]
      || binding.messageId !== input.userMessageId
    ))
  ) {
    throw new TurnRequestAttachmentError()
  }
}
