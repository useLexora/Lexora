import type { MessageRecord } from '../storage/conversationHistoryRepository'
import { buddyUserContentToText, buddyUserMessageContentV1Schema } from '../../../shared/conversation/buddyUserContent'
import { redactSensitiveText } from '../../../shared/permissions/approvalReviewPayload'

export const SEARCH_PUBLIC_MESSAGE_SQL = `m.role IN ('user', 'assistant') AND (m.run_id IS NULL OR EXISTS (
  SELECT 1 FROM runs r WHERE r.id = m.run_id AND r.conversation_id = m.conversation_id AND r.branch_id = m.branch_id
    AND r.execution_kind IN ('root', 'actor_child') AND (r.execution_kind = 'root' OR m.role = 'assistant' OR EXISTS (
      SELECT 1 FROM conversation_publications p WHERE p.message_id = m.id AND p.kind = 'message'
        AND p.conversation_id = m.conversation_id AND p.branch_id = m.branch_id))))`

export function visibleMessageText(message: Pick<MessageRecord, 'role' | 'content'>): string | null {
  if (message.role !== 'user' && message.role !== 'assistant')
    return null
  const user = message.role === 'user' ? buddyUserMessageContentV1Schema.safeParse(message.content) : null
  return user?.success ? buddyUserContentToText(user.data.userContent) : publicMessageText(message.content)
}

export function publicMessageText(value: unknown): string | null {
  if (typeof value === 'string')
    return value
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return null
  const source = value as Record<string, unknown>
  return typeof source.text === 'string' && Object.keys(source).every(key => ['text', 'attachmentIds', 'modelId', 'providerId', 'state', 'truncated'].includes(key)) ? source.text : null
}

export function searchableText(value: string): string {
  return redactSensitiveText(value)
    .replace(/(?:\b[A-Z]:[\\/]|\\\\|(?<![\w:/])\/(?!\/))[^\s<>"'`]+/gi, '[path]')
}
