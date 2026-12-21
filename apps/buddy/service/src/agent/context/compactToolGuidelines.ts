import type { AgentSession } from '@earendil-works/pi-coding-agent'
import { getCurrentSystemMessage } from '@earendil-works/pi-ai'

export function compactToolGuidelines(messages: AgentSession['messages']): AgentSession['messages'] {
  const current = getCurrentSystemMessage(messages)
  const catalog = current?.sections?.codemode
  if (!catalog || !current.toolsAdded?.some(tool => tool.name === 'codemode'))
    return messages

  const inlined = new Set(catalog.split('\n').filter(line => line.startsWith('- ')))
  return messages.map((message) => {
    if (message.role !== 'system')
      return message
    const section = message.sections?.buddy_tool_guidelines
    if (!section)
      return message
    const compact = section.split('\n').filter(line => !inlined.has(line)).join('\n')
    return compact === section ? message : { ...message, sections: { ...message.sections, buddy_tool_guidelines: compact } }
  })
}
