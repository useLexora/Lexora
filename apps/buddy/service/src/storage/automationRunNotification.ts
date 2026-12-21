import type { DatabaseSync } from 'node:sqlite'
import type { ObserveNotificationInput } from './notificationAttentionRepository'
import { createNotificationAttentionRepository } from './notificationAttentionRepository'

export interface AutomationRunNotificationSource {
  automationId: string
  automationName: string
  completedAt: string
  conversationId: string
  errorCode: string | null
  runId: string
  status: 'completed' | 'failed'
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

// Called inside the task read transaction. In particular, do not use the paged history
// projection here: an occurrence may not have been projected yet (or be on a later page).
export function acknowledgeAutomationRun(database: DatabaseSync, conversationId: string, runId: string, now: string): RunNotificationChange | null {
  const run = database.prepare(`
    SELECT o.automation_id AS automationId, json_extract(o.execution_snapshot_json, '$.name') AS automationName,
      r.completed_at AS completedAt, r.conversation_id AS conversationId, r.error_code AS errorCode,
      r.id AS runId, r.status
    FROM runs r JOIN automation_occurrences o ON o.run_id = r.id AND o.conversation_id = r.conversation_id
    JOIN conversations c ON c.id = r.conversation_id
    WHERE r.id = ? AND r.conversation_id = ? AND c.deleted_at IS NULL AND o.deleted_at IS NULL
      AND r.execution_kind = 'root' AND r.status IN ('completed', 'failed') AND r.completed_at IS NOT NULL
      AND r.purpose <> 'conversation.compaction'
  `).get(runId, conversationId) as AutomationRunNotificationSource | undefined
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
    attention.observe(observation)
  if (!attention.markSeen(observation.notificationId, observation.revision, now))
    throw new Error('Automation notification acknowledgment was not persisted')
  return { id: observation.notificationId, kind: current ? 'changed' : 'added', unseenCount: attention.countUnseenApplicationNotifications() }
}
