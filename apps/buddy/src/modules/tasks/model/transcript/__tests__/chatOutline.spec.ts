import { expect, it } from 'vitest'
import { projectChatOutlineItems } from '../chatOutline'

it('keeps independent message targets in turn order for late answers from multiple actors', () => {
  const sender = { kind: 'user', deviceId: 'mobile', source: 'mobile' } as const
  const first = { kind: 'assistant', actorId: 'one', name: 'First' } as const
  const second = { kind: 'assistant', actorId: 'two', name: 'Second' } as const
  const items = projectChatOutlineItems([
    { id: 'q1', text: '继续', triggeringMessageId: null, sender },
    { id: 'q2', text: '继续', triggeringMessageId: null, sender },
    { id: 'a1', text: '处理完成', triggeringMessageId: 'q1', sender: first },
    { id: 'a2', text: '已验证', triggeringMessageId: 'q1', sender: second },
    { id: 'legacy', text: '旧回答', triggeringMessageId: null, sender: first },
  ])
  expect(items).toEqual([
    { messageId: 'q1', sender, text: '继续' },
    { messageId: 'a1', sender: first, text: '处理完成' },
    { messageId: 'a2', sender: second, text: '已验证' },
    { messageId: 'q2', sender, text: '继续' },
    { messageId: 'legacy', sender: first, text: '旧回答' },
  ])
})
