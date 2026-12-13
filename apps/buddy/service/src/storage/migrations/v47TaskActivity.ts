import { CONVERSATION_LAST_ACTIVITY_SQL, USER_ACTIVITY_MAILBOX_SQL } from '../conversationActivity'

const recompute = `(SELECT ${CONVERSATION_LAST_ACTIVITY_SQL} FROM conversations WHERE id = task_history_order.conversation_id)`

function terminal(row: 'OLD' | 'NEW') {
  return `${row}.execution_kind = 'root' AND ${row}.purpose <> 'conversation.compaction'
  AND ${row}.status IN ('completed','failed','cancelled') AND ${row}.completed_at IS NOT NULL`
}

const advanceRun = `UPDATE task_history_order SET activity_at = NEW.completed_at
  WHERE conversation_id = NEW.conversation_id AND NEW.completed_at > activity_at AND ${terminal('NEW')};`

export const BUDDY_V47_TASK_ACTIVITY_SQL = `
CREATE INDEX queued_message ON chat_queue(conversation_id, json_extract(prepared_json, '$.userMessageId'));
CREATE INDEX outline_receipts ON command_receipts(json_extract(target_json, '$.conversationId'))
  WHERE decision = 'accepted' AND method IN ('chat.startTurn','chat.submitInput','chat.editUserMessage','chat.queue.enqueue');
DROP TRIGGER task_history_runs_insert;
CREATE TRIGGER task_history_runs_insert AFTER INSERT ON runs WHEN NEW.execution_kind = 'root'
BEGIN
  ${advanceRun}
END;
DROP TRIGGER task_history_runs_update;
CREATE TRIGGER task_history_runs_update AFTER UPDATE OF conversation_id, execution_kind, purpose, completed_at, status ON runs
WHEN NEW.execution_kind = 'root' OR OLD.execution_kind = 'root'
BEGIN
  UPDATE task_history_order SET activity_at = ${recompute}
    WHERE conversation_id IN (OLD.conversation_id, NEW.conversation_id) AND (
      NEW.conversation_id <> OLD.conversation_id OR NEW.execution_kind <> OLD.execution_kind OR NEW.purpose <> OLD.purpose
      OR (activity_at = OLD.completed_at AND ${terminal('OLD')} AND (NOT (${terminal('NEW')}) OR NEW.completed_at < OLD.completed_at))
    );
  ${advanceRun}
END;
DROP TRIGGER task_history_messages_insert;
CREATE TRIGGER task_history_messages_insert AFTER INSERT ON messages WHEN NEW.role = 'user'
BEGIN
  UPDATE task_history_order SET activity_at = CASE
    WHEN EXISTS (SELECT 1 FROM execution_mailbox_sources WHERE id = NEW.id) THEN ${recompute}
    WHEN NEW.created_at > activity_at AND json_extract(NEW.content_json, '$.questionReply') IS NULL
      AND (NEW.run_id IS NULL OR EXISTS (SELECT 1 FROM runs WHERE id = NEW.run_id AND execution_kind = 'root' AND purpose <> 'conversation.compaction'))
      AND NOT EXISTS (SELECT 1 FROM chat_queue WHERE conversation_id = NEW.conversation_id AND json_extract(prepared_json, '$.userMessageId') = NEW.id)
    THEN NEW.created_at ELSE activity_at END WHERE conversation_id = NEW.conversation_id;
END;
DROP TRIGGER task_history_chat_queue_insert;
CREATE TRIGGER task_history_chat_queue_insert AFTER INSERT ON chat_queue
BEGIN
  UPDATE task_history_order SET activity_at = CASE
    WHEN EXISTS (SELECT 1 FROM messages WHERE id = json_extract(NEW.prepared_json, '$.userMessageId') AND created_at = activity_at)
      THEN ${recompute}
    ELSE MAX(activity_at, NEW.created_at) END WHERE conversation_id = NEW.conversation_id;
END;
DROP TRIGGER task_history_chat_queue_update;
CREATE TRIGGER task_history_chat_queue_update AFTER UPDATE OF conversation_id, created_at, prepared_json ON chat_queue
WHEN OLD.conversation_id <> NEW.conversation_id OR OLD.created_at <> NEW.created_at
  OR json_extract(OLD.prepared_json, '$.userMessageId') IS NOT json_extract(NEW.prepared_json, '$.userMessageId')
BEGIN
  UPDATE task_history_order SET activity_at = ${recompute} WHERE conversation_id IN (OLD.conversation_id, NEW.conversation_id);
END;
DROP TRIGGER task_history_execution_mailbox_sources_insert;
CREATE TRIGGER task_history_execution_mailbox_sources_insert AFTER INSERT ON execution_mailbox_sources
WHEN NEW.source_run_id = NEW.target_run_id
BEGIN
  UPDATE task_history_order SET activity_at = NEW.created_at
    WHERE conversation_id = (SELECT conversation_id FROM runs WHERE id = NEW.target_run_id)
    AND NEW.created_at > activity_at AND EXISTS (
      SELECT 1 FROM execution_mailbox_sources activity_mailbox WHERE activity_mailbox.id = NEW.id AND ${USER_ACTIVITY_MAILBOX_SQL}
    );
END;
`
