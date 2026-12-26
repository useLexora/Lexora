import type { LocalOutlineMessage } from '@buddy-shared/conversation/conversationApi'

export interface ChatOutlineItem {
  messageId: string
  sender: LocalOutlineMessage['sender']
  text: string
}

export function projectChatOutlineItems(messages: readonly LocalOutlineMessage[]): ChatOutlineItem[] {
  const groups: ChatOutlineItem[][] = []
  const byQuestion = new Map<string, ChatOutlineItem[]>()
  for (const { id, sender, text, triggeringMessageId } of messages) {
    const item = { messageId: id, sender, text }
    const group = sender.kind === 'assistant' && triggeringMessageId && byQuestion.get(triggeringMessageId)
    if (group) {
      group.push(item)
      continue
    }
    const entries = [item]
    groups.push(entries)
    if (sender.kind === 'user')
      byQuestion.set(id, entries)
  }
  return groups.flat()
}
