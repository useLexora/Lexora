import type { DatabaseSync } from 'node:sqlite'
import type { LocalTaskMark, LocalTaskMarkState, TaskMarkClearInput, TaskMarkInput, TaskMarkReadInput, TaskResultReadInput, TaskResultStatus } from '../../../shared/conversation/taskMarkApi'
import type { RunNotificationChange } from './automationRunNotification'
import { randomUUID } from 'node:crypto'
import { SYSTEM_UNREAD_MARK_ID } from '../../../shared/conversation/taskMarkApi'
import { BuddyServiceError } from '../rpc/runtimeRequest'
import { acknowledgeAutomationRun } from './automationRunNotification'
import { afterTransactionCommit, withTransaction } from './transaction'

interface MarkRow {
  revision?: number
  id: string
  name: string
  description: string
  color: string
  created_at: string
  updated_at: string
  task_count: number
}

interface StateRow {
  assignment_revision?: number
  conversation_id: string
  mark_id: string | null
  result_run_id: string | null
  result_status: TaskResultStatus | null
  seen_run_id: string | null
  forced_unread: number
  read_revision: number
}

const RESULT_RUN = `runs.execution_kind = 'root' AND runs.status IN ('completed', 'failed') AND runs.purpose <> 'conversation.compaction'`

function latestResultRun(column: 'id' | 'status') {
  return `(SELECT runs.${column} FROM runs
    WHERE runs.conversation_id = conversations.id
      AND ${RESULT_RUN}
    ORDER BY runs.completed_at DESC, runs.rowid DESC LIMIT 1)`
}

const STATE_QUERY = `
  SELECT conversations.id AS conversation_id, attention.mark_id, attention.seen_run_id,
    COALESCE(attention.forced_unread, 0) AS forced_unread,
    COALESCE(attention.read_revision, 0) AS read_revision,
    ${latestResultRun('id')} AS result_run_id,
    ${latestResultRun('status')} AS result_status
  FROM conversations
  LEFT JOIN task_attention AS attention ON attention.conversation_id = conversations.id
  WHERE conversations.deleted_at IS NULL
`

export function createTaskMarkRepository(database: DatabaseSync, onRunSeen?: (change: RunNotificationChange) => void) {
  const hasRevisions = database.prepare('PRAGMA table_info(task_attention)').all().some(column => column.name === 'assignment_revision')
  const stateQuery = hasRevisions ? STATE_QUERY.replace('attention.mark_id,', 'attention.mark_id, COALESCE(attention.assignment_revision, 0) AS assignment_revision,') : STATE_QUERY
  const listMarks = database.prepare(`
    SELECT task_marks.*, (
      SELECT COUNT(*) FROM task_attention
      INNER JOIN conversations ON conversations.id = task_attention.conversation_id
      WHERE task_attention.mark_id = task_marks.id AND conversations.deleted_at IS NULL
    ) AS task_count
    FROM task_marks ORDER BY created_at, id
  `)
  const readState = database.prepare(`${stateQuery} AND conversations.id = ?`)
  const insert = database.prepare('INSERT INTO task_marks (id, name, description, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
  const update = database.prepare('UPDATE task_marks SET name = ?, description = ?, color = ?, updated_at = ? WHERE id = ?')
  const remove = database.prepare('DELETE FROM task_marks WHERE id = ?')
  const assign = database.prepare(`
    INSERT INTO task_attention (conversation_id, mark_id) VALUES (?, ?)
    ON CONFLICT(conversation_id) DO UPDATE SET mark_id = excluded.mark_id
  `)
  const setRead = database.prepare(`
    INSERT INTO task_attention (conversation_id, seen_run_id, forced_unread, read_revision) VALUES (?, ?, ?, 1)
    ON CONFLICT(conversation_id) DO UPDATE SET
      seen_run_id = CASE WHEN excluded.forced_unread = 1 THEN task_attention.seen_run_id ELSE excluded.seen_run_id END,
      forced_unread = excluded.forced_unread,
      read_revision = task_attention.read_revision + 1
  `)

  function acknowledgeNotification(conversationId: string, runId: string | null): void {
    if (!runId)
      return
    const change = acknowledgeAutomationRun(database, conversationId, runId, new Date().toISOString())
    if (change && onRunSeen)
      afterTransactionCommit(database, () => onRunSeen(change), () => console.error('NOTIFICATION_OBSERVER_FAILED'))
  }

  function list(): LocalTaskMark[] {
    return (listMarks.all() as unknown as MarkRow[]).map(row => ({
      ...(row.revision !== undefined ? { revision: row.revision } : {}),
      id: row.id,
      name: row.name,
      description: row.description,
      color: row.color,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      taskCount: row.task_count,
    }))
  }

  function requireMark(id: string): LocalTaskMark {
    if (id === SYSTEM_UNREAD_MARK_ID)
      throw new BuddyServiceError('VALIDATION_FAILED')
    const mark = list().find(mark => mark.id === id)
    if (!mark)
      throw new BuddyServiceError('VALIDATION_FAILED')
    return mark
  }

  function getState(conversationId: string): LocalTaskMarkState {
    const row = readState.get(conversationId) as StateRow | undefined
    if (!row)
      throw new BuddyServiceError('VALIDATION_FAILED')
    return toState(row)
  }

  function deleteWithReceipt(id: string) {
    return withTransaction(database, () => {
      requireMark(id)
      const affected = database.prepare('SELECT conversation_id FROM task_attention WHERE mark_id = ?').all(id) as { conversation_id: string }[]
      const deleted = Number(remove.run(id).changes) === 1
      return { deleted, conversationIds: affected.map(row => row.conversation_id) }
    })
  }

  return {
    database,
    list,
    getState,
    allStates(): LocalTaskMarkState[] {
      return (database.prepare(stateQuery).all() as unknown as StateRow[]).map(toState)
    },
    states(conversationIds: readonly string[]): LocalTaskMarkState[] {
      if (conversationIds.length === 0)
        return []
      return (database.prepare(`${stateQuery} AND conversations.id IN (${conversationIds.map(() => '?').join(', ')})`)
        .all(...conversationIds) as unknown as StateRow[]).map(toState)
    },
    create(input: TaskMarkInput): LocalTaskMark {
      const id = randomUUID()
      const now = new Date().toISOString()
      insert.run(id, input.name, input.description, input.color, now, now)
      return requireMark(id)
    },
    update(id: string, input: TaskMarkInput): LocalTaskMark {
      requireMark(id)
      update.run(input.name, input.description, input.color, new Date().toISOString(), id)
      return requireMark(id)
    },
    delete(id: string): boolean {
      return deleteWithReceipt(id).deleted
    },
    deleteWithReceipt,
    assign(conversationId: string, markId: string | null): LocalTaskMarkState {
      return withTransaction(database, () => {
        getState(conversationId)
        if (markId !== null)
          requireMark(markId)
        assign.run(conversationId, markId)
        return getState(conversationId)
      })
    },
    acknowledgeRunResult(input: TaskResultReadInput): LocalTaskMarkState {
      return withTransaction(database, () => {
        const state = getState(input.conversationId)
        if (state.resultRunId !== input.resultRunId) {
          if (!database.prepare(`SELECT 1 FROM runs WHERE id = ? AND conversation_id = ? AND ${RESULT_RUN}`).get(input.resultRunId, input.conversationId))
            throw new BuddyServiceError('VALIDATION_FAILED')
        }
        else if (state.unread) {
          if (state.readRevision !== input.readRevision)
            throw new BuddyServiceError('VALIDATION_FAILED')
          setRead.run(input.conversationId, input.resultRunId, 0)
        }
        acknowledgeNotification(input.conversationId, input.resultRunId)
        return getState(input.conversationId)
      })
    },
    clear(input: TaskMarkClearInput): LocalTaskMarkState {
      return withTransaction(database, () => {
        const state = getState(input.conversationId)
        if (state.markId !== null)
          assign.run(input.conversationId, null)
        if (state.resultRunId === input.resultRunId && state.readRevision === input.readRevision) {
          if (state.unread)
            setRead.run(input.conversationId, state.resultRunId, 0)
          acknowledgeNotification(input.conversationId, state.resultRunId)
        }
        return getState(input.conversationId)
      })
    },
    setRead(input: TaskMarkReadInput): LocalTaskMarkState {
      return withTransaction(database, () => {
        const state = getState(input.conversationId)
        if (input.read) {
          if (state.resultRunId !== input.resultRunId || state.readRevision !== input.readRevision)
            return state
          if (state.unread)
            setRead.run(input.conversationId, state.resultRunId, 0)
          acknowledgeNotification(input.conversationId, state.resultRunId)
        }
        else {
          setRead.run(input.conversationId, null, 1)
        }
        return getState(input.conversationId)
      })
    },
  }
}

function toState(row: StateRow): LocalTaskMarkState {
  const resultUnread = row.result_run_id !== null && row.result_run_id !== row.seen_run_id
  return {
    ...(row.assignment_revision !== undefined ? { assignmentRevision: row.assignment_revision } : {}),
    conversationId: row.conversation_id,
    markId: row.mark_id,
    resultRunId: row.result_run_id,
    resultStatus: resultUnread && (row.result_status === 'completed' || row.result_status === 'failed') ? row.result_status : null,
    readRevision: row.read_revision,
    unread: row.forced_unread === 1 || resultUnread,
  }
}

export type TaskMarkRepository = ReturnType<typeof createTaskMarkRepository>
