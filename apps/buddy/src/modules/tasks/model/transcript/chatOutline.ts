import type { LocalOutlineMessage } from '@buddy-shared/conversation/conversationApi'

export interface ChatOutlineItem {
  attachmentOnly: boolean
  kind: 'input' | 'output'
  messageId: string
  text: string
  sender: LocalOutlineMessage['sender']
  answers: LocalOutlineMessage[]
}

export function projectChatOutlineItems(messages: readonly LocalOutlineMessage[]): ChatOutlineItem[] {
  const items: ChatOutlineItem[] = []
  const questions = new Map<string, ChatOutlineItem>()
  for (const message of messages) {
    const user = message.sender.kind === 'user'
    const question = message.triggeringMessageId && questions.get(message.triggeringMessageId)
    if (!user && question) {
      question.answers.push(message)
      continue
    }
    const item: ChatOutlineItem = {
      attachmentOnly: !message.text,
      kind: user ? 'input' : 'output',
      messageId: message.id,
      sender: message.sender,
      text: message.text,
      answers: [],
    }
    if (user)
      questions.set(message.id, item)
    items.push(item)
  }
  for (const item of items) {
    const answer = item.answers.at(-1)
    if (item.text && item.text.length <= 12 && answer?.text)
      item.text += ` · ${answer.text}`
  }
  return items
}
