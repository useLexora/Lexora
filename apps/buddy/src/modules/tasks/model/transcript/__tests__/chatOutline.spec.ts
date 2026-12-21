import { expect, it } from 'vitest'
import { projectChatOutlineItems } from '../chatOutline'

it('groups by trigger and retains the sending device and each answering actor', () => {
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
  expect(items.map(i => i.messageId)).toEqual(['q1', 'q2', 'legacy'])
  expect(items[0]).toMatchObject({ sender, text: '继续 · 已验证', answers: [{ id: 'a1', sender: first }, { id: 'a2', sender: second }] })
})
