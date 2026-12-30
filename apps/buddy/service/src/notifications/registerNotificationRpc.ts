import type { DatabaseSync } from 'node:sqlite'
import type { RuntimeRequestRegistrar } from '../rpc/runtimeRequest'
import type { ConversationRepository } from '../storage/conversationRepository'
import type { AttentionNotificationService } from './AttentionNotificationService'
import { desktopNotificationContextRpc, notificationsRpc } from '../../../shared/notifications/notificationApi'
import { registerRuntimeRequest } from '../rpc/runtimeRequest'

export interface RegisterNotificationRpcOptions {
  rpc: RuntimeRequestRegistrar
  service: Pick<
    AttentionNotificationService,
    'list' | 'markAllSeen' | 'markSeen'
  >
}

export function registerNotificationRpc(options: RegisterNotificationRpcOptions): () => void {
  const disposers = [
    registerRuntimeRequest(options.rpc, notificationsRpc.list, () => {
      return options.service.list()
    }),
    registerRuntimeRequest(options.rpc, notificationsRpc.markSeen, (input) => {
      return options.service.markSeen(input.notificationId, input.revision)
    }),
    registerRuntimeRequest(options.rpc, notificationsRpc.markAllSeen, () => {
      return options.service.markAllSeen()
    }),
  ]
  return () => disposers.splice(0).forEach(dispose => dispose())
}

export function registerDesktopNotificationContextRpc(options: {
  rpc: RuntimeRequestRegistrar
  database: DatabaseSync
  conversations: Pick<ConversationRepository, 'hasBranch' | 'listVisibleRootIds'>
}): () => void {
  const { database, conversations } = options
  const find = database.prepare(`
    SELECT r.conversation_id, r.branch_id, r.root_run_id, r.execution_kind, r.purpose, c.title
    FROM run_events e JOIN runs r ON r.id = e.run_id
    JOIN execution_state s ON s.run_id = r.id
    JOIN conversations c ON c.id = r.conversation_id AND c.deleted_at IS NULL
    WHERE e.run_id = ? AND e.sequence = ? AND e.event_type = ? AND e.created_at = ?
      AND CASE e.event_type
        WHEN 'run.completed' THEN r.status = 'completed'
        WHEN 'run.failed' THEN r.status = 'failed'
        WHEN 'approval.requested' THEN r.status IN ('queued', 'running')
          AND s.cancel_requested_at IS NULL AND s.phase NOT IN ('closing', 'closed')
          AND EXISTS (SELECT 1 FROM approvals a WHERE a.id = json_extract(e.payload_json, '$.id')
            AND a.run_id = r.id AND a.status = 'pending')
      END`)
  // Match executionOrdinal's admission order without loading a tree of private inputs and progress.
  const child = database.prepare(`
    SELECT b.name AS buddyName, substr(coalesce(i.prompt, ''), 1, 300) AS task,
      (SELECT count(*) FROM runs member WHERE member.root_run_id = r.root_run_id
        AND member.execution_kind IN ('npc_child', 'actor_child') AND member.rowid <= r.rowid) AS ordinal
    FROM runs r JOIN buddies b ON b.id = r.buddy_id
    LEFT JOIN run_inputs i ON i.run_id = r.id WHERE r.id = ?`)
  return registerRuntimeRequest(options.rpc, desktopNotificationContextRpc, (input) => {
    const { runId, sequence, type, createdAt } = input
    const row = find.get(runId, sequence, type, createdAt)
    if (!row)
      return null
    const { conversation_id: conversationId, branch_id: branchId, root_run_id: rootId, execution_kind: kind, title } = row
    const isChild = kind === 'npc_child' || kind === 'actor_child'
    if ((isChild && !input.includeSubtasks) || typeof conversationId !== 'string' || typeof branchId !== 'string' || typeof rootId !== 'string'
      || !conversations.hasBranch(conversationId, branchId) || !conversations.listVisibleRootIds(conversationId, branchId, [rootId]).includes(rootId)) {
      return null
    }
    const target = { conversationId, runId, title, kind }
    if (!isChild) {
      const revealResult = kind === 'root' && row.purpose !== 'conversation.compaction' && type !== 'approval.requested'
      return desktopNotificationContextRpc.response.parse({ ...target, revealResult })
    }
    const details = child.get(runId)
    if (!details || typeof details.task !== 'string')
      return null
    return desktopNotificationContextRpc.response.parse({ ...target, ...details, task: details.task.slice(0, 300) })
  })
}
