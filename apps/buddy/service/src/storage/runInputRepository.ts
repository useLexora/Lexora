import type { DatabaseSync } from 'node:sqlite'
import type { BuddyServiceTier, BuddyThinkingLevel } from '../../../shared/conversation/modelSelection'
import { z } from 'zod'
import { BUDDY_SERVICE_TIERS, BUDDY_THINKING_LEVELS } from '../../../shared/conversation/modelSelection'
import { skillReferenceSchema } from '../../../shared/skills/skillApi'

const contextItemSchema = z.object({
  kind: z.enum(['file', 'skill', 'slashCommand']),
  value: z.string().min(1),
  skill: skillReferenceSchema.optional(),
}).strict()

const attachmentIdsSchema = z.array(z.string().min(1))
const contextItemsSchema = z.array(contextItemSchema).max(64)
const reasoningSchema = z.enum(BUDDY_THINKING_LEVELS).nullable()
const serviceTierSchema = z.enum(BUDDY_SERVICE_TIERS).nullable()

export type RunInputContextItem = z.infer<typeof contextItemSchema>

export interface RunInputRecord {
  attachmentIds: string[]
  contextItems: RunInputContextItem[]
  createdAt: string
  prompt: string
  reasoning: BuddyThinkingLevel | null
  runId: string
  serviceTier: BuddyServiceTier | null
}

interface RunInputRow {
  attachment_ids_json: string
  context_items_json: string
  created_at: string
  prompt: string
  reasoning: string | null
  run_id: string
  service_tier: string | null
}

export interface RunInputRepository {
  findByMessageId: (messageId: string) => RunInputRecord | null
  findByMessageIds: (conversationId: string, messageIds: readonly string[]) => ReadonlyMap<string, RunInputRecord>
  findByRunId: (runId: string) => RunInputRecord | null
  findByTriggeringMessageId: (messageId: string) => RunInputRecord | null
  listReasoningByRunIds: (runIds: readonly string[]) => ReadonlyMap<string, BuddyThinkingLevel | null>
}

export function createRunInputRepository(database: DatabaseSync): RunInputRepository {
  const findByRunId = database.prepare('SELECT * FROM run_inputs WHERE run_id = ?')
  const listReasoning = database.prepare(`
    SELECT run_id, reasoning FROM run_inputs WHERE run_id IN (SELECT value FROM json_each(?))
  `)
  const findByMessage = database.prepare(`
    SELECT run_inputs.*
    FROM run_inputs
    JOIN runs ON runs.id = run_inputs.run_id
    WHERE runs.triggering_message_id = ?
    ORDER BY runs.started_at DESC, runs.id DESC
    LIMIT 1
  `)
  const queuedFields = `run_id, created_at,
      json_extract(prepared_json, '$.runInput.attachmentIds') AS attachment_ids_json,
      json_extract(prepared_json, '$.runInput.contextItems') AS context_items_json,
      json_extract(prepared_json, '$.runInput.prompt') AS prompt,
      json_extract(prepared_json, '$.runInput.reasoning') AS reasoning,
      json_extract(prepared_json, '$.runInput.serviceTier') AS service_tier`
  const findQueuedInput = database.prepare(`
    SELECT ${queuedFields} FROM chat_queue WHERE id = ? AND state = 'sent' AND run_id IS NOT NULL
  `)

  return {
    findByMessageId(messageId) {
      return toRunInputRecord(findByMessage.get(messageId) ?? findQueuedInput.get(messageId))
    },
    findByMessageIds(conversationId, messageIds) {
      const inputs = new Map<string, RunInputRecord>()
      if (!messageIds.length)
        return inputs
      const latest = database.prepare(`
        WITH ranked AS (
          SELECT runs.triggering_message_id AS messageId, runs.id,
            row_number() OVER (PARTITION BY runs.triggering_message_id ORDER BY runs.started_at DESC, runs.id DESC) AS rank
          FROM runs JOIN run_inputs ON run_inputs.run_id = runs.id
          WHERE runs.conversation_id = ? AND runs.triggering_message_id IN (SELECT value FROM json_each(?))
        )
        SELECT ranked.messageId, run_inputs.* FROM ranked
        JOIN run_inputs ON run_inputs.run_id = ranked.id WHERE ranked.rank = 1
      `)
      for (const row of latest.iterate(conversationId, JSON.stringify(messageIds)))
        inputs.set(String(row.messageId), toRunInputRecord(row)!)
      const remaining = messageIds.filter(id => !inputs.has(id))
      if (remaining.length) {
        const queued = database.prepare(`
          SELECT id, ${queuedFields} FROM chat_queue
          WHERE conversation_id = ? AND id IN (SELECT value FROM json_each(?)) AND state = 'sent' AND run_id IS NOT NULL
        `)
        for (const row of queued.iterate(conversationId, JSON.stringify(remaining)))
          inputs.set(String(row.id), toRunInputRecord(row)!)
      }
      return inputs
    },
    findByRunId(runId) {
      return toRunInputRecord(findByRunId.get(runId))
    },
    findByTriggeringMessageId(messageId) {
      return toRunInputRecord(findByMessage.get(messageId))
    },
    listReasoningByRunIds(runIds) {
      if (!runIds.length)
        return new Map()
      const rows = listReasoning.all(JSON.stringify(runIds)) as Pick<RunInputRow, 'run_id' | 'reasoning'>[]
      return new Map(rows.map(row => [row.run_id, reasoningSchema.parse(row.reasoning)]))
    },
  }
}

export function toRunInputRecord(value: unknown): RunInputRecord | null {
  if (!value)
    return null
  const row = value as RunInputRow
  return {
    attachmentIds: attachmentIdsSchema.parse(JSON.parse(row.attachment_ids_json)),
    contextItems: contextItemsSchema.parse(JSON.parse(row.context_items_json)),
    createdAt: row.created_at,
    prompt: row.prompt,
    reasoning: reasoningSchema.parse(row.reasoning),
    runId: row.run_id,
    serviceTier: serviceTierSchema.parse(row.service_tier),
  }
}
