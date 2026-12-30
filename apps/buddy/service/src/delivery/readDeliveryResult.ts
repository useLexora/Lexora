import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { publicRunEventSchema } from '../../../shared/runs/publicRunEvent'
import { publicMessageText } from '../conversations/publicMessageText'
import { RUN_EVENT_PROJECTION_VERSION } from '../events/RunEventRecovery'
import { createConversationHistoryStore } from '../storage/conversationHistoryRepository'
import { assertCommittedRead } from '../storage/transaction'

// Pick the last message boundary *before* testing publication or success. A missing,
// interrupted or non-final last reply must never expose an earlier segment instead.
const finalSource = `SELECT r.conversation_id, r.branch_id, r.triggering_message_id,
    m.id AS message_id, m.content_json, e.payload_json, e.sequence, e.created_at
  FROM runs r
  JOIN conversations c ON c.id = r.conversation_id AND c.active_branch_id = r.branch_id
  JOIN run_event_maintenance v ON v.run_id = r.id AND v.recovery_pending = 0 AND v.projection_version = :version
  JOIN run_events t ON t.run_id = r.id AND t.sequence = (
    SELECT sequence FROM run_events WHERE run_id = r.id AND event_type IN ('run.completed','run.failed','run.cancelled')
    ORDER BY sequence DESC LIMIT 1)
  JOIN run_events e ON e.run_id = r.id AND e.sequence = (
    SELECT sequence FROM run_events WHERE run_id = r.id
      AND (event_type GLOB 'message.*' OR event_type GLOB 'tool.*' OR event_type = 'run.started')
    ORDER BY sequence DESC LIMIT 1)
  JOIN conversation_publications p INDEXED BY conversation_publications_run ON p.run_id = r.id AND p.source_sequence = e.sequence
    AND p.conversation_id = r.conversation_id AND p.branch_id = r.branch_id AND p.author_actor_id = r.buddy_id
  JOIN conversation_public_heads h ON h.conversation_id = c.id AND h.sequence >= p.sequence
  JOIN messages m ON m.id = p.message_id AND m.run_id = r.id AND m.conversation_id = c.id AND m.branch_id = r.branch_id
  WHERE r.id = :run AND r.execution_kind = 'root' AND r.root_run_id = r.id AND r.parent_run_id IS NULL
    AND r.status = 'completed' AND r.error_code IS NULL AND c.deleted_at IS NULL AND c.archived_at IS NULL
    AND (r.purpose = 'chat' OR (r.purpose = 'automation' AND EXISTS (
      SELECT 1 FROM automation_occurrences o JOIN automations a ON a.id = o.automation_id
      WHERE o.run_id = r.id AND o.conversation_id = c.id AND o.status = 'bound' AND o.deleted_at IS NULL AND a.deleted_at IS NULL)))
    AND r.next_event_sequence <= :max AND NOT EXISTS (
      SELECT 1 FROM run_events WHERE run_id = r.id AND sequence >= r.next_event_sequence)
    AND t.event_type = 'run.completed' AND t.format_version = 1 AND t.created_at = r.completed_at
    AND e.event_type = 'message.completed' AND e.format_version = 1 AND e.sequence < t.sequence
    AND p.kind = 'message' AND p.source_id = 'message:' || m.id AND m.role = 'assistant' AND m.created_at = e.created_at
    AND NOT EXISTS (SELECT 1 FROM conversation_publications later WHERE later.run_id = r.id
      AND later.source_sequence > e.sequence AND later.kind = 'message')`

// Pi may combine unphased text with commentary when no final_answer block exists.
// In that case the complete public message is not a provably final-only reply.
const mixedCommentary = `SELECT 1 FROM run_events
  WHERE run_id = :run AND sequence < :end AND sequence > COALESCE((
    SELECT sequence FROM run_events WHERE run_id = :run AND sequence < :end
      AND event_type IN ('message.started','message.completed','message.interrupted') ORDER BY sequence DESC LIMIT 1), 0)
    AND event_type = 'message.block.completed' AND (CASE WHEN json_valid(payload_json)
      THEN payload_json ->> 'messageId' = :message AND payload_json ->> 'phase' = 'commentary' ELSE 1 END)
  LIMIT 1`

export function readDeliveryResult(database: DatabaseSync, runId: string, content: 'preview' | 'result'): string | null {
  assertCommittedRead(database)
  const row = database.prepare(finalSource).get({ run: runId, version: RUN_EVENT_PROJECTION_VERSION, max: Number.MAX_SAFE_INTEGER })
  if (!row)
    return null
  try {
    const history = createConversationHistoryStore(database).repository
    if (history.findVisibleMessageRole(String(row.conversation_id), String(row.branch_id), String(row.triggering_message_id)) !== 'user')
      return null
    const event = publicRunEventSchema.safeParse({
      runId,
      type: 'message.completed',
      createdAt: row.created_at,
      sequence: row.sequence,
      payload: JSON.parse(String(row.payload_json)),
    })
    if (!event.success)
      return null
    const { role, messageId, stopReason, phase, content: source } = event.data.payload
    const message: unknown = JSON.parse(String(row.content_json))
    if (role !== 'assistant' || messageId !== row.message_id || stopReason !== 'completed'
      || (phase !== undefined && phase !== 'final_answer') || !isDeepStrictEqual(source, message)) {
      return null
    }
    if (phase === undefined && database.prepare(mixedCommentary).get({ run: runId, end: row.sequence, message: row.message_id }))
      return null
    const text = publicMessageText(message)
    if (!text?.trim())
      return null
    if (content === 'result')
      return text
    const preview = text.trim()
    return `【回复预览】\n${preview.length > 240 ? `${preview.slice(0, 240).replace(/[\uD800-\uDBFF]$/, '')}…` : preview}`
  }
  catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && error.name === 'ConversationHistoryError'))
      return null
    throw error
  }
}
