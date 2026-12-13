import { CONVERSATION_LAST_ACTIVITY_SQL } from '../conversationActivity'

type Row = 'NEW' | 'OLD'
interface ActivitySource {
  table: string
  columns: string[]
  owner: (row: Row) => string
  relevant?: (row: Row) => string
}

const direct = (row: Row) => `${row}.conversation_id`
const runOwner = (column: string) => (row: Row) => `(SELECT conversation_id FROM runs WHERE id = ${row}.${column})`
const sources: ActivitySource[] = [
  { table: 'messages', columns: ['conversation_id', 'role', 'run_id', 'created_at', 'content_json'], owner: direct, relevant: row => `${row}.role = 'user'` },
  { table: 'runs', columns: ['conversation_id', 'execution_kind', 'purpose', 'completed_at', 'status'], owner: direct, relevant: row => `${row}.execution_kind = 'root'` },
  { table: 'chat_queue', columns: ['conversation_id', 'created_at', 'prepared_json'], owner: direct },
  { table: 'execution_mailbox_sources', columns: ['source_run_id', 'target_run_id', 'created_at', 'payload_json'], owner: runOwner('target_run_id'), relevant: row => `${row}.source_run_id = ${row}.target_run_id` },
  { table: 'user_questions', columns: ['run_id', 'request_json'], owner: runOwner('run_id') },
]

const triggers = sources.flatMap(({ table, columns, owner, relevant }) => ['insert', 'update', 'delete'].map((operation) => {
  const rows: Row[] = operation === 'insert' ? ['NEW'] : operation === 'delete' ? ['OLD'] : ['OLD', 'NEW']
  const changed = operation === 'update' ? ` OF ${columns.join(', ')}` : ''
  const name = `task_history_${table}_${operation}`
  return {
    name,
    sql: `CREATE TRIGGER ${name} AFTER ${operation.toUpperCase()}${changed} ON ${table}
      ${relevant ? `WHEN ${rows.map(relevant).join(' OR ')}` : ''}
      BEGIN
        UPDATE task_history_order SET activity_at = (
          SELECT ${CONVERSATION_LAST_ACTIVITY_SQL} FROM conversations WHERE id = task_history_order.conversation_id
        ) WHERE conversation_id IN (${rows.map(owner).join(', ')});
      END;`,
  }
}))

export const TASK_HISTORY_TRIGGERS = ['task_history_create', 'task_history_move', ...triggers.map(trigger => trigger.name)]

export const BUDDY_V46_TASK_HISTORY_SQL = `
CREATE TABLE task_history_order (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  space_id TEXT,
  created_at TEXT NOT NULL,
  activity_at TEXT
) STRICT;
CREATE INDEX task_history_space ON task_history_order(space_id, activity_at DESC, created_at DESC, conversation_id DESC);
CREATE INDEX task_history_global ON task_history_order(activity_at DESC, created_at DESC, conversation_id DESC);
CREATE INDEX task_history_pending ON task_history_order(conversation_id) WHERE activity_at IS NULL;
INSERT INTO task_history_order(conversation_id, space_id, created_at) SELECT id, space_id, created_at FROM conversations;
CREATE TRIGGER task_history_create AFTER INSERT ON conversations BEGIN
  INSERT INTO task_history_order VALUES (NEW.id, NEW.space_id, NEW.created_at, NEW.created_at);
END;
CREATE TRIGGER task_history_move AFTER UPDATE OF space_id, created_at ON conversations BEGIN
  UPDATE task_history_order SET space_id = NEW.space_id, created_at = NEW.created_at,
    activity_at = CASE WHEN NEW.created_at = OLD.created_at THEN activity_at ELSE
      (SELECT ${CONVERSATION_LAST_ACTIVITY_SQL} FROM conversations WHERE id = NEW.id) END
    WHERE conversation_id = NEW.id;
END;
${triggers.map(trigger => trigger.sql).join('\n')}
`
