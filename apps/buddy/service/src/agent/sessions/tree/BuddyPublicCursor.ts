import type { SessionManager } from '@earendil-works/pi-coding-agent'
import { z } from 'zod'
import { BuddyAgentRunError } from '../../../runs/runError'

export const PUBLIC_CURSOR_TYPE = 'lexora.conversation.public-cursor.v1'
const cursorSchema = z.object({
  version: z.literal(1),
  conversationId: z.string().min(1),
  threadId: z.string().min(1),
  branchId: z.string().min(1),
  publicSequence: z.number().int().nonnegative(),
}).strict()

interface CursorTarget {
  conversationId: string
  threadId: string
  branchId: string
  throughSequence: number
}

export function publicCursor(manager: SessionManager, target: CursorTarget) {
  if (!Number.isSafeInteger(target.throughSequence) || target.throughSequence < 0)
    throw new BuddyAgentRunError('CONVERSATION_BINDING_MISMATCH')
  const cursor = { version: 1 as const, conversationId: target.conversationId, threadId: target.threadId, branchId: target.branchId, publicSequence: target.throughSequence }
  const existing = manager.getBranch().findLast(entry => entry.type === 'custom' && entry.customType === PUBLIC_CURSOR_TYPE)
  if (existing?.type === 'custom') {
    const parsed = cursorSchema.safeParse(existing.data)
    if (!parsed.success || parsed.data.conversationId !== target.conversationId || parsed.data.threadId !== target.threadId)
      throw new BuddyAgentRunError('CONVERSATION_BINDING_MISMATCH')
    if (parsed.data.branchId === target.branchId && parsed.data.publicSequence === target.throughSequence)
      return existing.id
  }
  return cursor
}
