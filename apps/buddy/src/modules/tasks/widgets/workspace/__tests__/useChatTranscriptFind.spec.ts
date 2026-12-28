import type { LocalConversationTimelineItem } from '@buddy-shared/conversation/conversationApi'
import { describe, expect, it } from 'vitest'
import { collectChatFindMatches } from '../useChatTranscriptFind'

function message(id: string, role: 'user' | 'assistant', text: string): LocalConversationTimelineItem {
  return {
    attachments: [],
    branchId: 'branch-1',
    content: text,
    conversationId: 'conversation-1',
    createdAt: '2026-08-14T00:00:00.000Z',
    id,
    kind: 'message',
    role,
    runId: null,
  } as LocalConversationTimelineItem
}

describe('collectChatFindMatches', () => {
  it('matches message display text case-insensitively and skips non-messages', () => {
    const items = [
      message('u1', 'user', 'Hello World'),
      { kind: 'divider', id: 'd1' } as LocalConversationTimelineItem,
      message('a1', 'assistant', 'hello again'),
      message('a2', 'assistant', 'nope'),
    ]

    expect(collectChatFindMatches(items, 'HELLO')).toEqual([
      { messageId: 'u1' },
      { messageId: 'a1' },
    ])
    expect(collectChatFindMatches(items, '  ')).toEqual([])
  })
})
