import type { DatabaseSync } from 'node:sqlite'
import type { ObserveNotificationInput } from './notificationAttentionRepository'
import { createNotificationAttentionRepository } from './notificationAttentionRepository'
import { taskHistoryReady } from './taskHistoryOrder'

export interface AutomationRunNotificationSource {
  automationId: string
  automationName: string
  completedAt: string
  conversationId: string
  errorCode: string | null
  runId: string
  status: 'completed' | 'failed'
}

export type AutomationRunCursor
  = | { source: 'activity', activityAt: string, createdAt: string, conversationId: string }
    | { source: 'bound', scheduledFor: string, occurrenceId: string }

export interface AutomationRunNotifications {
  find: (runIds: readonly string[]) => AutomationRunNotificationSource[]
  page: (cutoff: string, cursor: AutomationRunCursor | null) => { runs: AutomationRunNotificationSource[], next: AutomationRunCursor | null }
}

export interface RunNotificationChange {
  id: string
  kind: 'added' | 'changed'
  unseenCount: number
}

export function notificationRetentionCutoff(now: string): number {
  return Date.parse(now) - 7 * 24 * 60 * 60 * 1000
}

// Projection and exact reads must agree on identity, revision, payload and retention.
export function automationRunObservation(run: AutomationRunNotificationSource, now: string): ObserveNotificationInput | null {
  if (Date.parse(run.completedAt) < notificationRetentionCutoff(now))
    return null
  return {
    kind: `automation.run.${run.status}`,
    notificationId: `local:automation-run:${run.runId}`,
    observedAt: now,
    occurredAt: run.completedAt,
    origin: 'local-runtime',
    payload: {
      automationId: run.automationId,
      automationName: run.automationName,
      errorCode: run.errorCode,
      conversationId: run.conversationId,
      runId: run.runId,
    },
    resolvedAt: run.completedAt,
    revision: run.completedAt,
  }
}

// Drive the join from the small ID batch. An IN subquery lets SQLite walk all
// visible occurrences via the deleted_at index on every recovery page.
function sourceQuery(batch: boolean) {
  return `
    SELECT o.automation_id AS automationId, json_extract(o.execution_snapshot_json, '$.name') AS automationName,
      r.completed_at AS completedAt, r.conversation_id AS conversationId, r.error_code AS errorCode,
      r.id AS runId, r.status
    FROM ${batch ? 'json_each(?) ids CROSS JOIN' : ''} automation_occurrences o
    CROSS JOIN runs r ON r.id = o.run_id AND r.conversation_id = o.conversation_id
    JOIN conversations c ON c.id = r.conversation_id
    WHERE o.run_id = ${batch ? 'ids.value' : '?'} AND c.deleted_at IS NULL AND o.deleted_at IS NULL
      AND r.execution_kind = 'root' AND r.status IN ('completed', 'failed') AND r.completed_at IS NOT NULL
      AND r.purpose <> 'conversation.compaction'`
}

const pageSize = 100

export function createAutomationRunNotifications(database: DatabaseSync): AutomationRunNotifications {
  const byId = database.prepare(sourceQuery(false))
  const byIds = database.prepare(sourceQuery(true))
  const hasBound = database.prepare(`SELECT 1 FROM automation_occurrences WHERE status = 'bound' LIMIT 1`)

  function find(runIds: readonly string[]) {
    if (!runIds.length)
      return []
    return (runIds.length === 1 ? byId.all(runIds[0]!) : byIds.all(JSON.stringify([...new Set(runIds)]))) as unknown as AutomationRunNotificationSource[]
  }

  return {
    find,
    page(cutoff, cursor) {
      if (!cursor && !hasBound.get())
        return { runs: [], next: null }
      // Activity includes every terminal root. Bound the candidate page *before* filtering
      // so even a long gap without an automation result yields to the event loop.
      if (cursor?.source === 'activity' || (!cursor && taskHistoryReady(database))) {
        const rows = database.prepare(`
          SELECT h.activity_at AS activityAt, h.created_at AS createdAt, h.conversation_id AS conversationId, o.run_id AS runId
          FROM task_history_order h LEFT JOIN automation_occurrences o ON o.conversation_id = h.conversation_id
          WHERE h.activity_at >= ? ${cursor ? 'AND (h.activity_at, h.created_at, h.conversation_id) < (?, ?, ?)' : ''}
          ORDER BY h.activity_at DESC, h.created_at DESC, h.conversation_id DESC LIMIT ?
        `).all(cutoff, ...(cursor ? [cursor.activityAt, cursor.createdAt, cursor.conversationId] : []), pageSize)
        const last = rows.at(-1)
        return {
          runs: find(rows.flatMap(row => typeof row.runId === 'string' ? [row.runId] : [])),
          next: last && rows.length === pageSize
            ? { source: 'activity', activityAt: String(last.activityAt), createdAt: String(last.createdAt), conversationId: String(last.conversationId) }
            : null,
        }
      }
      // Older databases and incomplete activity backfills only have the bound occurrence
      // index. A scheduled time is not a safe retention cutoff for a late completion.
      const rows = database.prepare(`
        SELECT scheduled_for AS scheduledFor, id, run_id AS runId FROM automation_occurrences
        WHERE status = 'bound' ${cursor ? 'AND (scheduled_for, id) < (?, ?)' : ''}
        ORDER BY scheduled_for DESC, id DESC LIMIT ?
      `).all(...(cursor ? [cursor.scheduledFor, cursor.occurrenceId] : []), pageSize)
      const last = rows.at(-1)
      return {
        runs: find(rows.map(row => String(row.runId))),
        next: last && rows.length === pageSize ? { source: 'bound', scheduledFor: String(last.scheduledFor), occurrenceId: String(last.id) } : null,
      }
    },
  }
}

// A receipt can precede projection and can address a run on any page.
export function acknowledgeAutomationRun(database: DatabaseSync, conversationId: string, runId: string, now: string): RunNotificationChange | null {
  const run = database.prepare(`${sourceQuery(false)} AND r.conversation_id = ?`).get(runId, conversationId) as AutomationRunNotificationSource | undefined
  if (!run)
    return null
  const observation = automationRunObservation(run, now)
  if (!observation)
    return null
  const attention = createNotificationAttentionRepository(database)
  const current = attention.findById(observation.notificationId)
  if (current?.revision === observation.revision && current.seenRevision === observation.revision)
    return null
  if (current?.revision !== observation.revision)
    attention.observe(observation, current)
  if (current?.seenRevision !== observation.revision && !attention.markSeen(observation.notificationId, observation.revision, now))
    throw new Error('Automation notification acknowledgment was not persisted')
  return { id: observation.notificationId, kind: current ? 'changed' : 'added', unseenCount: attention.countUnseenApplicationNotifications() }
}
