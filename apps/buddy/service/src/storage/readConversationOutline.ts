import type { DatabaseSync } from 'node:sqlite'
import type { LocalOutlineMessage } from '../../../shared/conversation/conversationApi'
import type { VisibleConversationBranchSegment } from './conversationHistoryRepository'
import { readPublicMessageText } from '../conversations/publicConversationContext'

type Sender = LocalOutlineMessage['sender']
type User = Extract<Sender, { kind: 'user' }>

function userSenders(database: DatabaseSync, conversationId: string) {
  const senders = new Map<string, User>()
  if (!database.prepare('SELECT 1 FROM sqlite_master WHERE name=\'command_receipts\'').get())
    return senders
  const rows = database.prepare(`
    SELECT COALESCE(json_extract(c.target_json, '$.messageId'), json_extract(q.prepared_json, '$.userMessageId'),
      r.triggering_message_id) AS messageId,
      c.actor_id AS deviceId, CASE
        WHEN c.actor_id = s.local_actor_id THEN 'desktop'
        WHEN p.platform IN ('android','ios') THEN 'mobile'
        WHEN d.id IS NOT NULL THEN 'remote'
        ELSE 'unknown' END AS source
    FROM command_receipts c
    JOIN storage_profile s ON s.id = 1
    LEFT JOIN remote_devices d ON d.id = c.actor_id
    LEFT JOIN remote_device_profiles p ON p.device_id = d.id
    LEFT JOIN chat_queue q ON q.id = json_extract(c.target_json, '$.queueId') AND q.conversation_id = ?
    LEFT JOIN runs r ON r.id = json_extract(c.target_json, '$.runId') AND r.conversation_id = ?
      AND r.branch_id = json_extract(c.target_json, '$.branchId') AND r.purpose = 'chat'
    WHERE json_extract(c.target_json, '$.conversationId') = ? AND c.decision = 'accepted'
      AND c.method IN ('chat.startTurn','chat.submitInput','chat.editUserMessage','chat.queue.enqueue')
    ORDER BY c.decided_at, c.command_id
  `).iterate(conversationId, conversationId, conversationId) as unknown as Iterable<User & { messageId: string | null }>
  for (const { messageId, deviceId, source } of rows) {
    if (messageId && !senders.has(messageId))
      senders.set(messageId, { kind: 'user', deviceId, source })
  }
  return senders
}

interface OutlineRow {
  id: string
  role: 'user' | 'assistant'
  content: string
  runId: string | null
  triggerId: string | null
  actorId: string | null
  name: string | null
}

export function readConversationOutline(database: DatabaseSync, conversationId: string, segments: readonly VisibleConversationBranchSegment[]): LocalOutlineMessage[] {
  const senders = userSenders(database, conversationId)
  const query = database.prepare(`
    SELECT m.id, m.role, m.content_json AS content, m.run_id AS runId,
      COALESCE(root.triggering_message_id,r.triggering_message_id) AS triggerId,
      COALESCE(p.author_actor_id,r.buddy_id) AS actorId, json_extract(r.actor_snapshot_json,'$.name') AS name
    FROM messages m
    JOIN conversation_publications p ON p.message_id = m.id AND p.kind = 'message'
    LEFT JOIN runs r ON r.id = m.run_id
    LEFT JOIN runs root ON root.id = r.root_run_id AND root.id <> r.id
    LEFT JOIN run_events e ON e.run_id = p.run_id AND e.sequence = p.source_sequence
    WHERE m.conversation_id = ? AND m.branch_id = ?
      AND (? IS NULL OR (m.created_at,m.id) <= (?,?))
      AND ((m.role='user' AND json_extract(m.content_json,'$.questionReply') IS NULL)
        OR (m.role='assistant'
          AND COALESCE(json_extract(e.payload_json,'$.phase'), json_extract(m.content_json,'$.phase'),
            CASE WHEN json_extract(e.payload_json,'$.stopReason') = 'tool_use' THEN 'commentary' ELSE 'final_answer' END) <> 'commentary'))
    ORDER BY m.created_at,m.id
  `)
  const messages: LocalOutlineMessage[] = []
  const last = new Map<string, string>()
  const superseded = new Set<string>()
  for (const { branchId, throughMessage } of segments) {
    const time = throughMessage?.createdAt ?? null
    const rows = query.iterate(conversationId, branchId, time, time, throughMessage?.id ?? null) as unknown as Iterable<OutlineRow>
    for (const row of rows) {
      const user = row.role === 'user'
      const content = JSON.parse(row.content)
      const summary = readPublicMessageText(content, row.role, row.id).trim().replace(/\s+/g, ' ')
      const references = content?.userContent
      if (!summary && !content?.resourceSnapshots?.length && !content?.attachmentIds?.length
        && !references?.sessionReferences?.length && !references?.quotes?.length && !references?.resourceQuotes?.length) {
        continue
      }
      if (!user && row.runId) {
        const previous = last.get(row.runId)
        if (previous)
          superseded.add(previous)
        last.set(row.runId, row.id)
      }
      messages.push({
        id: row.id,
        text: Array.from(summary.slice(0, 160)).slice(0, 64).join(''),
        triggeringMessageId: user ? null : row.triggerId,
        sender: user ? senders.get(row.id) ?? { kind: 'user', deviceId: null, source: 'unknown' } : { kind: 'assistant', actorId: row.actorId, name: row.name },
      })
    }
  }
  return messages.filter(message => !superseded.has(message.id))
}
