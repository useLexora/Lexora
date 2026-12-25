import type { BuddyInputReferenceV1 } from '../context/BuddyInputReference'
import type { BuddyInProcessExtension } from './BuddyInProcessExtension'
import { supportsModelToolCalls } from '../../providers/modelCapabilities'
import { createBuddyInputReferenceMessage } from '../context/BuddyInputReference'
import { buildBuddySystemSections } from '../context/buddySystemSections'
import { compactToolGuidelines } from '../context/compactToolGuidelines'
import { contextReaderFactory } from '../native/contextHandlers'

export function createSystemSectionsExtension(getPendingInput?: () => BuddyInputReferenceV1 | null, getPermissionPrompt?: (activeToolNames: readonly string[]) => string, getActorPrompt?: () => string, workspaceCwd?: string): BuddyInProcessExtension {
  return {
    name: 'lexora-system-sections',
    factory: contextReaderFactory((pi) => {
      pi.on('context_with_system', event => ({ messages: compactToolGuidelines(event.messages) }))
      pi.on('before_agent_start', (event, context) => {
        if (workspaceCwd)
          event.systemPromptOptions.cwd = workspaceCwd
        const messages = context.sessionManager.buildSessionProjection().messages
        if (event.messageType === 'user') {
          const pending = getPendingInput?.()
          messages.push(pending
            ? createBuddyInputReferenceMessage(pending, Date.now())
            : { role: 'user', content: [{ type: 'text', text: event.prompt }, ...event.images ?? []], timestamp: Date.now() })
        }
        const active = new Set(pi.getActiveTools())
        const tools = context.model && supportsModelToolCalls(context.model) ? pi.getAllTools().filter(tool => active.has(tool.name)) : []
        Object.assign(event.systemPromptOptions.sections, buildBuddySystemSections(messages, tools, !!workspaceCwd))
        event.systemPromptOptions.sections.buddy_actor = getActorPrompt?.() ?? ''
        if (getPermissionPrompt)
          event.systemPromptOptions.sections.buddy_permissions = getPermissionPrompt(tools.map(tool => tool.name))
      })
    }),
  }
}
