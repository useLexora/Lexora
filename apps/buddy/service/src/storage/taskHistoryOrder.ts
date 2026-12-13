import type { DatabaseSync } from 'node:sqlite'
import { CONVERSATION_LAST_ACTIVITY_SQL } from './conversationActivity'
import { withTransaction } from './transaction'

function hasHistoryOrder(database: DatabaseSync) {
  return !!database.prepare('SELECT 1 FROM sqlite_master WHERE type = \'table\' AND name = \'task_history_order\'').get()
}

export function taskHistoryReady(database: DatabaseSync) {
  return hasHistoryOrder(database) && !database.prepare('SELECT 1 FROM task_history_order WHERE activity_at IS NULL LIMIT 1').get()
}

export function taskActivitySql(database: DatabaseSync) {
  return hasHistoryOrder(database)
    ? `COALESCE((SELECT activity_at FROM task_history_order WHERE conversation_id = conversations.id), ${CONVERSATION_LAST_ACTIVITY_SQL})`
    : CONVERSATION_LAST_ACTIVITY_SQL
}

export function resetTaskHistoryOrder(database: DatabaseSync) {
  database.exec(`DELETE FROM task_history_order;
    INSERT INTO task_history_order(conversation_id, space_id, created_at) SELECT id, space_id, created_at FROM conversations`)
}

export function startHistoryBackfill(database: DatabaseSync, onFailure: (error: Error) => void) {
  const batch = database.prepare(`UPDATE task_history_order SET activity_at = (
    SELECT ${CONVERSATION_LAST_ACTIVITY_SQL} FROM conversations WHERE id = task_history_order.conversation_id
  ) WHERE conversation_id IN (SELECT conversation_id FROM task_history_order WHERE activity_at IS NULL LIMIT 4)`)
  let timer = setTimeout(step, 1)
  function step() {
    try {
      if (withTransaction(database, () => batch.run().changes))
        timer = setTimeout(step, 1)
    }
    catch (error) {
      onFailure(error instanceof Error ? error : new Error('TASK_HISTORY_BACKFILL_FAILED', { cause: error }))
    }
  }
  return () => clearTimeout(timer)
}
