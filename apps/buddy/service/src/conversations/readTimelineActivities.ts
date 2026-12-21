import type { DatabaseSync } from 'node:sqlite'
import type { PublicRunEvent } from '../../../shared/runs/publicRunEvent'
import { toPublicRunEvent } from '../../../shared/runs/publicRunEvent'

interface ActivityRow {
  runId: string
  sequence: number
  createdAt: string
  type: string
  payload: string
  deferred: number | null
}

export function readTimelineActivities(database: DatabaseSync, runIds: string[]) {
  const events: Array<PublicRunEvent & { detailDeferred?: true }> = []
  if (!runIds.length)
    return events
  const rows = database.prepare(`
    SELECT run_id AS runId, sequence, created_at AS createdAt, event_type AS type,
      CASE
        WHEN event_type IN ('tool.completed','tool.started','tool.preparing','tool.updated')
          THEN json_replace(payload_json, '$.presentation.output', NULL, '$.presentation.diff', NULL, '$.presentationDelta.outputDelta', '')
        WHEN event_type IN ('message.block.completed', 'message.block.delta') AND json_extract(payload_json, '$.kind') = 'reasoning'
          THEN json_remove(payload_json, '$.content', '$.delta')
        ELSE payload_json
      END AS payload,
      CASE
        WHEN event_type IN ('tool.completed','tool.started','tool.preparing','tool.updated')
          THEN length(json_extract(payload_json, '$.presentation.output')) > 0
            OR length(json_extract(payload_json, '$.presentation.diff')) > 0
            OR length(json_extract(payload_json, '$.presentationDelta.outputDelta')) > 0
        WHEN event_type IN ('message.block.completed', 'message.block.delta') AND json_extract(payload_json, '$.kind') = 'reasoning'
          THEN length(COALESCE(json_extract(payload_json, '$.content'), json_extract(payload_json, '$.delta'))) > 0
      END AS deferred
    FROM run_events
    WHERE run_id IN (SELECT value FROM json_each(?))
      AND (event_type IN ('run.started','run.completed','run.failed','run.cancelled','desktop.panel.changed','session.recovery.degraded',
        'message.started','message.completed','message.interrupted','message.delta',
        'message.block.started','message.block.delta','message.block.completed',
        'approval.requested','approval.resolved','usage.recorded','context.usage.updated')
        OR event_type LIKE 'context.compaction.%' OR event_type LIKE 'tool.%')
    ORDER BY run_id, sequence
  `).iterate(JSON.stringify(runIds)) as unknown as Iterable<ActivityRow>
  for (const row of rows) {
    const event = toPublicRunEvent({ ...row, payload: JSON.parse(row.payload) })
    events.push(row.deferred ? { ...event, detailDeferred: true } : event)
  }
  return events
}
