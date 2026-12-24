import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { BuddyRunEvent } from './BuddyRunEvent'
import type { RunEventCheckpoint, RunEventRecoveryRun } from './RunEventRecovery'
import { z } from 'zod'
import { BUDDY_ATTACHMENT_COUNT_LIMIT } from '../../../shared/conversation/attachmentPolicy'
import { MAX_BUDDY_MESSAGE_TEXT_LENGTH } from '../../../shared/conversation/buddyMessageContent'
import {
  APPROVAL_REVIEW_KINDS,
  approvalReviewPayloadMatchesKind,
  approvalReviewPayloadSchema,
} from '../../../shared/permissions/approvalReviewPayload'
import { buddyAssistantTextPhaseSchema } from '../../../shared/runs/assistantTextPhase'
import { approvalReviewSchema } from '../approvals/approvalReview'
import { projectConversationPublication } from '../storage/conversationPublicationRepository'
import { withTransaction } from '../storage/database'
import { createMailboxRepository } from '../storage/mailboxRepository'
import { buddyRunIdSchema, terminalRunStatus } from './BuddyRunEvent'
import { RunEventQueries } from './RunEventQueries'
import { canCertifyBootstrapCheckpoint, RUN_EVENT_COMPACTION_VERSION, RUN_EVENT_PROJECTION_VERSION } from './RunEventRecovery'

const messageIdSchema = z.string().min(1).max(256)
const approvalRequestPayloadSchema = z.object({
  review: approvalReviewSchema.optional(),
  createdAt: z.iso.datetime(),
  id: z.string().min(1),
  kind: z.enum(APPROVAL_REVIEW_KINDS),
  payload: approvalReviewPayloadSchema,
  resolvedAt: z.null(),
  runId: buddyRunIdSchema,
  status: z.literal('pending'),
  summary: z.string(),
  toolCallId: z.string().min(1),
}).strict().refine(
  approval => approvalReviewPayloadMatchesKind(approval.payload, approval.kind),
  { path: ['payload'] },
)
const approvalResolutionPayloadSchema = z.object({
  actorId: z.string().min(1).optional(),
  cancellationReason: z.enum(['cancelled', 'expired', 'recovery', 'shutdown']).optional(),
  id: z.string().min(1),
  resolution: z.enum(['approved', 'approved_persistently', 'approved_for_operation', 'approved_for_source', 'approved_for_turn', 'cancelled', 'denied']).optional(),
  resolvedAt: z.iso.datetime(),
  status: z.enum(['approved', 'denied', 'cancelled']),
}).strict()
const usageEventPayloadSchema = z.object({
  cacheReadCost: z.number().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteCost: z.number().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  inputCost: z.number().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  model: z.string().min(1),
  outputCost: z.number().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  provider: z.string().min(1),
  purpose: z.enum(['cache_warm', 'compaction', 'tool', 'turn']),
  reasoningTokens: z.number().int().nonnegative().nullable(),
  sourceEntryId: z.string().min(1),
  totalCost: z.number().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  usageRecordId: z.string().min(1),
}).strict()
const completedMessagePayloadSchema = z.object({
  content: z.object({
    attachmentIds: z.array(messageIdSchema).max(BUDDY_ATTACHMENT_COUNT_LIMIT).optional(),
    modelId: z.string().min(1).optional(),
    providerId: z.string().min(1).optional(),
    text: z.string().max(MAX_BUDDY_MESSAGE_TEXT_LENGTH),
    truncated: z.literal(true).optional(),
  }).strict(),
  messageId: messageIdSchema,
  phase: buddyAssistantTextPhaseSchema.optional(),
  role: z.literal('assistant'),
  stopReason: z.enum(['completed', 'deferred', 'failed', 'length', 'tool_use']),
}).strict()
const toolResultMessagePayloadSchema = z.object({
  content: z.object({
    isError: z.boolean(),
    toolCallId: z.string().min(1).max(256),
    toolName: z.string().min(1).max(256),
  }).strict(),
  messageId: messageIdSchema,
  role: z.literal('tool'),
}).strict()
const interruptedMessagePayloadSchema = z.object({
  content: z.object({
    state: z.literal('interrupted'),
    text: z.string().max(MAX_BUDDY_MESSAGE_TEXT_LENGTH),
    truncated: z.boolean(),
  }).strict(),
  messageId: messageIdSchema,
  reason: z.literal('runtime_restarted'),
  role: z.literal('assistant'),
}).strict()

interface ApprovalFactState {
  runId: string
  status: 'approved' | 'cancelled' | 'denied' | 'pending'
}

interface ProductMessageProjection {
  conflictKind: 'completed' | 'interrupted' | 'tool result'
  content: Record<string, unknown>
  messageId: string
  role: 'assistant' | 'tool'
}

type ApprovalRequestProjection = z.infer<typeof approvalRequestPayloadSchema>
type ApprovalResolutionProjection = z.infer<typeof approvalResolutionPayloadSchema>
type UsageProjection = z.infer<typeof usageEventPayloadSchema>

const insertRunEvent = `
  INSERT INTO run_events (run_id, sequence, event_type, payload_json, created_at)
  VALUES (?, ?, ?, ?, ?)
`

function prepareFactChecks(database: DatabaseSync) {
  return {
    findRun: database.prepare('SELECT execution_kind AS kind FROM runs WHERE id = ?'),
    findMessage: database.prepare('SELECT 1 FROM messages WHERE id = ?'),
    findApproval: database.prepare('SELECT run_id AS runId, status FROM approvals WHERE id = ?'),
    findUsageById: database.prepare('SELECT 1 FROM usage_records WHERE id = ?'),
    findUsageBySource: database.prepare('SELECT 1 FROM usage_records WHERE run_id = ? AND source_entry_id = ? AND purpose = ?'),
  }
}

export class RunEventProjector {
  readonly #database: DatabaseSync
  readonly #mailbox: ReturnType<typeof createMailboxRepository>
  #factChecks?: ReturnType<typeof prepareFactChecks>
  #insertEvent?: StatementSync
  #replayEvent?: StatementSync

  constructor(database: DatabaseSync) {
    this.#database = database
    this.#mailbox = createMailboxRepository(database)
  }

  append(events: readonly BuddyRunEvent[]): number {
    return withTransaction(this.#database, () => {
      if (events.length === 0)
        return 0
      if (events.some(event => event.runId !== events[0]!.runId))
        throw new Error('A run event batch must belong to one run')
      this.validateNewFacts(events)
      return events.reduce((count, event) => count + this.#project(event, 'new'), 0)
    })
  }

  project(events: readonly BuddyRunEvent[], checkpoint?: RunEventCheckpoint): number {
    return withTransaction(this.#database, () => {
      const count = events.reduce((count, event) => count + this.#project(event), 0)
      if (checkpoint)
        this.#publishCheckpoint(events[0]!.runId, checkpoint)
      return count
    })
  }

  certifyBootstrapCheckpoint(run: RunEventRecoveryRun & { checkpoint: RunEventCheckpoint }): boolean {
    return withTransaction(this.#database, () => {
      const current = new RunEventQueries(this.#database).findRecoveryRun(run.runId)
      if (!current
        || !canCertifyBootstrapCheckpoint(current, run.checkpoint.fileFingerprint)
        || current.checkpoint.lastSequence !== run.checkpoint.lastSequence
        || current.conversationId !== run.conversationId
        || current.status !== run.status) {
        return false
      }
      this.#completeRecovery(run.runId)
      return true
    })
  }

  invalidateCheckpoint(runId: string): void {
    withTransaction(this.#database, () => this.#invalidateCheckpointRows(runId))
  }

  #invalidateCheckpointRows(runId: string): void {
    this.#database.prepare('DELETE FROM run_event_checkpoints WHERE run_id = ?').run(runId)
    this.#database.prepare('UPDATE run_event_maintenance SET recovery_pending = 1, compaction_pending = 1, revision = revision + 1 WHERE run_id = ?').run(runId)
  }

  rebuild(runId: string, events: readonly BuddyRunEvent[], checkpoint?: RunEventCheckpoint | null): number {
    return withTransaction(this.#database, () => {
      this.#invalidateCheckpointRows(runId)
      this.#mailbox.resetOwnedFacts(runId)
      const executionKind = readExecutionKind(this.#database, runId)
      const messageIds = new Set<string>()
      for (const event of events) {
        if (event.runId !== runId)
          throw new Error('Replayed events must belong to one run')
        const message = parseProductMessage(event)
        if (!message || !isPublicMessage(executionKind, message))
          continue
        if (messageIds.has(message.messageId))
          throw new Error(`Duplicate replayed message: ${message.messageId}`)
        messageIds.add(message.messageId)
      }
      this.#database.prepare('DELETE FROM run_events WHERE run_id = ?').run(runId)
      this.#database.prepare('DELETE FROM approvals WHERE run_id = ?').run(runId)
      this.#database.prepare('DELETE FROM usage_records WHERE run_id = ?').run(runId)
      const count = events.reduce(
        (count, event) => count + this.#project(event, 'rebuild'),
        0,
      )
      const projected = this.#database.prepare(`
        SELECT id FROM messages WHERE run_id = ? AND role IN ('assistant', 'tool')
      `).all(runId) as Array<{ id: string }>
      const remove = this.#database.prepare('DELETE FROM messages WHERE id = ? AND run_id = ?')
      for (const message of projected) {
        if (!messageIds.has(message.id))
          remove.run(message.id, runId)
      }
      if (checkpoint)
        this.#publishCheckpoint(runId, checkpoint)
      else if (checkpoint === null && events.length === 0)
        this.#completeRecovery(runId)
      return count
    })
  }

  removeEventRows(runId: string, sequences: readonly number[], checkpoint?: RunEventCheckpoint | null): void {
    withTransaction(this.#database, () => {
      const remove = this.#database.prepare(`
        DELETE FROM run_events WHERE run_id = ? AND sequence = ?
      `)
      for (const sequence of sequences)
        remove.run(runId, sequence)
      if (checkpoint !== undefined) {
        if (checkpoint)
          this.#publishCheckpoint(runId, checkpoint)
        else
          this.#completeRecovery(runId)
        this.#database.prepare('UPDATE run_event_maintenance SET compaction_pending = 0, compaction_version = ? WHERE run_id = ?')
          .run(RUN_EVENT_COMPACTION_VERSION, runId)
      }
    })
  }

  #publishCheckpoint(runId: string, checkpoint: RunEventCheckpoint): void {
    this.#database.prepare(`
      INSERT INTO run_event_checkpoints (run_id, last_sequence, projection_version, file_fingerprint)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (run_id) DO UPDATE SET last_sequence = excluded.last_sequence,
        projection_version = excluded.projection_version, file_fingerprint = excluded.file_fingerprint
    `).run(runId, checkpoint.lastSequence, checkpoint.projectionVersion, checkpoint.fileFingerprint)
    this.#completeRecovery(runId)
  }

  #completeRecovery(runId: string): void {
    this.#database.prepare('UPDATE run_event_maintenance SET recovery_pending = 0, projection_version = ? WHERE run_id = ?')
      .run(RUN_EVENT_PROJECTION_VERSION, runId)
  }

  validateNewFacts(events: readonly BuddyRunEvent[]): void {
    const runId = events[0]!.runId
    this.#factChecks ??= prepareFactChecks(this.#database)
    const { findRun, findMessage, findApproval, findUsageById, findUsageBySource } = this.#factChecks
    const run = findRun.get(runId) as { kind: string } | undefined
    if (!run)
      throw new Error(`Lexora Buddy run event conflicts with storage: ${runId}`)

    const messageIds = new Set<string>()
    const approvalStates = new Map<string, ApprovalFactState>()
    const usageRecordIds = new Set<string>()
    const usageSourceKeys = new Set<string>()
    this.#mailbox.validateNewFacts(events)
    for (const event of events) {
      const parsed = parseProductMessage(event)
      const message = parsed && isPublicMessage(run.kind, parsed) ? parsed : null
      if (message && (messageIds.has(message.messageId) || findMessage.get(message.messageId))) {
        throw new Error(
          `Lexora Buddy ${message.conflictKind} message conflicts with storage: ${message.messageId}`,
        )
      }
      if (message)
        messageIds.add(message.messageId)

      const approval = parseApprovalRequest(event)
      if (approval) {
        if (approvalStates.has(approval.id) || findApproval.get(approval.id))
          throw approvalConflict(approval.id)
        approvalStates.set(approval.id, { runId, status: 'pending' })
      }

      const resolution = parseApprovalResolution(event)
      if (resolution) {
        const approvalState = approvalStates.get(resolution.id)
          ?? findApproval.get(resolution.id) as ApprovalFactState | undefined
        if (
          !approvalState
          || approvalState.runId !== runId
          || approvalState.status !== 'pending'
        ) {
          throw approvalConflict(resolution.id)
        }
        approvalStates.set(resolution.id, { runId, status: resolution.status })
      }

      const usage = parseUsage(event)
      if (usage) {
        const sourceKey = JSON.stringify([runId, usage.sourceEntryId, usage.purpose])
        if (
          usageRecordIds.has(usage.usageRecordId)
          || usageSourceKeys.has(sourceKey)
          || findUsageById.get(usage.usageRecordId)
          || findUsageBySource.get(runId, usage.sourceEntryId, usage.purpose)
        ) {
          throw usageConflict(usage.usageRecordId)
        }
        usageRecordIds.add(usage.usageRecordId)
        usageSourceKeys.add(sourceKey)
      }
    }
  }

  #project(event: BuddyRunEvent, mode: 'append' | 'rebuild' | 'new' = 'append'): number {
    const insert = mode === 'new'
      ? this.#insertEvent ??= this.#database.prepare(insertRunEvent)
      : this.#replayEvent ??= this.#database.prepare(`${insertRunEvent} ON CONFLICT (run_id, sequence) DO NOTHING`)
    const result = insert.run(
      event.runId,
      event.sequence,
      event.type,
      JSON.stringify(event.payload),
      event.createdAt,
    )
    this.#mailbox.project(event)
    projectRunStatus(this.#database, event, mode === 'rebuild' ? 'rebuild' : 'append')
    projectProductMessage(this.#database, event, mode === 'rebuild' ? 'rebuild' : 'append')
    projectConversationPublication(this.#database, event)
    projectApprovalRequest(this.#database, event)
    projectApprovalResolution(this.#database, event)
    projectUsage(this.#database, event)
    return Number(result.changes)
  }
}

function projectRunStatus(database: DatabaseSync, event: BuddyRunEvent, mode: 'append' | 'rebuild'): void {
  const status = terminalRunStatus(event.type)
  if (status) {
    database.prepare(`
      UPDATE runs SET status = ?, completed_at = ?, error_code = ? WHERE id = ?
    `).run(status, event.createdAt, readTerminalErrorCode(event.payload), event.runId)
    return
  }

  if (event.type === 'run.started') {
    database.prepare(`
      UPDATE runs
      SET status = 'running', started_at = ?, completed_at = NULL, error_code = NULL
      WHERE id = ? AND (status = 'queued' OR ?)
    `).run(event.createdAt, event.runId, Number(mode === 'rebuild'))
  }
}

function readExecutionKind(database: DatabaseSync, runId: string): string | undefined {
  return (database.prepare('SELECT execution_kind AS kind FROM runs WHERE id = ?').get(runId) as { kind: string } | undefined)?.kind
}

function isPublicMessage(kind: string | undefined, message: ProductMessageProjection): boolean {
  return kind === 'root' || (kind === 'actor_child' && message.role === 'assistant')
}

function projectProductMessage(database: DatabaseSync, event: BuddyRunEvent, mode: 'append' | 'rebuild'): void {
  const message = parseProductMessage(event)
  if (!message || !isPublicMessage(readExecutionKind(database, event.runId), message))
    return
  const contentJson = JSON.stringify(message.content)
  const result = database.prepare(`
    INSERT INTO messages (
      id, conversation_id, branch_id, run_id, role, content_json, created_at
    )
    SELECT ?, runs.conversation_id, runs.branch_id, runs.id, ?, ?, ?
    FROM runs
    WHERE runs.id = ?
    ON CONFLICT (id) DO UPDATE SET
      content_json = excluded.content_json, created_at = excluded.created_at
    WHERE ? AND messages.run_id = excluded.run_id
      AND messages.conversation_id = excluded.conversation_id
      AND messages.branch_id = excluded.branch_id AND messages.role = excluded.role
  `).run(message.messageId, message.role, contentJson, event.createdAt, event.runId, Number(mode === 'rebuild'))
  if (Number(result.changes) === 1)
    return
  throw new Error(
    `Lexora Buddy ${message.conflictKind} message conflicts with storage: ${message.messageId}`,
  )
}

function parseProductMessage(event: BuddyRunEvent): ProductMessageProjection | null {
  if (event.type === 'message.completed') {
    const message = completedMessagePayloadSchema.parse(event.payload)
    return { ...message, conflictKind: 'completed' }
  }
  if (event.type === 'message.tool_result') {
    const message = toolResultMessagePayloadSchema.parse(event.payload)
    return { ...message, conflictKind: 'tool result' }
  }
  if (event.type === 'message.interrupted') {
    const message = interruptedMessagePayloadSchema.parse(event.payload)
    return { ...message, conflictKind: 'interrupted' }
  }
  return null
}

function parseApprovalRequest(event: BuddyRunEvent): ApprovalRequestProjection | null {
  if (event.type !== 'approval.requested')
    return null
  const approval = approvalRequestPayloadSchema.parse(event.payload)
  if (approval.runId !== event.runId)
    throw new Error(`Lexora Buddy approval event is invalid: ${event.runId}`)
  return approval
}

function parseApprovalResolution(event: BuddyRunEvent): ApprovalResolutionProjection | null {
  return event.type === 'approval.resolved'
    ? approvalResolutionPayloadSchema.parse(event.payload)
    : null
}

function parseUsage(event: BuddyRunEvent): UsageProjection | null {
  return event.type === 'usage.recorded'
    ? usageEventPayloadSchema.parse(event.payload)
    : null
}

function approvalConflict(id: string): Error {
  return new Error(`Lexora Buddy approval event conflicts with storage: ${id}`)
}

function usageConflict(id: string): Error {
  return new Error(`Lexora Buddy usage event conflicts with storage: ${id}`)
}

function projectApprovalResolution(database: DatabaseSync, event: BuddyRunEvent): void {
  const resolution = parseApprovalResolution(event)
  if (!resolution)
    return
  const result = database.prepare(`
    UPDATE approvals SET status = ?, resolved_at = ?
    WHERE id = ? AND run_id = ? AND status = 'pending'
  `).run(resolution.status, resolution.resolvedAt, resolution.id, event.runId)
  if (Number(result.changes) === 1) {
    if (database.prepare('SELECT 1 FROM sqlite_master WHERE type = \'table\' AND name = \'approval_decisions\'').get()) {
      database.prepare('INSERT INTO approval_decisions (approval_id, resolution, actor_id, cancellation_reason, decided_at) VALUES (?, ?, ?, ?, ?)')
        .run(resolution.id, resolution.resolution ?? null, resolution.actorId ?? null, resolution.cancellationReason ?? null, resolution.resolvedAt)
    }
    return
  }
  throw approvalConflict(resolution.id)
}

function projectApprovalRequest(database: DatabaseSync, event: BuddyRunEvent): void {
  const approval = parseApprovalRequest(event)
  if (!approval)
    return
  const payloadJson = JSON.stringify(approval.payload)
  if (payloadJson === undefined)
    throw new Error(`Lexora Buddy approval event is invalid: ${event.runId}`)
  const result = database.prepare(`
    INSERT INTO approvals (
      id, run_id, tool_call_id, kind, status, summary, payload_json, created_at, resolved_at
    ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, NULL)
    ON CONFLICT (id) DO NOTHING
  `).run(
    approval.id,
    approval.runId,
    approval.toolCallId,
    approval.kind,
    approval.summary,
    payloadJson,
    approval.createdAt,
  )
  if (Number(result.changes) === 1) {
    if (approval.review)
      database.prepare('INSERT INTO approval_reviews (approval_id, review_json) VALUES (?, ?)').run(approval.id, JSON.stringify(approval.review))
    return
  }
  throw approvalConflict(approval.id)
}

function projectUsage(database: DatabaseSync, event: BuddyRunEvent): void {
  const usage = parseUsage(event)
  if (!usage)
    return
  const result = database.prepare(`
    INSERT INTO usage_records (
      id, run_id, source_entry_id, provider, model, purpose,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      reasoning_tokens, total_tokens, input_cost, output_cost,
      cache_read_cost, cache_write_cost, total_cost, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT DO NOTHING
  `).run(
    usage.usageRecordId,
    event.runId,
    usage.sourceEntryId,
    usage.provider,
    usage.model,
    usage.purpose,
    usage.inputTokens,
    usage.outputTokens,
    usage.cacheReadTokens,
    usage.cacheWriteTokens,
    usage.reasoningTokens,
    usage.totalTokens,
    usage.inputCost,
    usage.outputCost,
    usage.cacheReadCost,
    usage.cacheWriteCost,
    usage.totalCost,
    event.createdAt,
  )
  if (Number(result.changes) === 1)
    return
  throw usageConflict(usage.usageRecordId)
}

function readTerminalErrorCode(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    return null
  const errorCode = (payload as Record<string, unknown>).errorCode
  return typeof errorCode === 'string' && errorCode.length > 0 ? errorCode : null
}
