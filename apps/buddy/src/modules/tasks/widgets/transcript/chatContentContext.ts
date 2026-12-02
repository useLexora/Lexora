import type { ContextPanelSource } from '@buddy-shared/context-panel/contextPanel'
import type { Component } from 'vue'
import type { FileLinkMenuProvider } from '@/shared/ui/markdown/fileLinkMenu'
import type { MarkdownImageResolver } from '@/shared/ui/markdown/markdownImage'
import { createInjectionState } from '@vueuse/core'
import { computed } from 'vue'

interface ChatContentContext {
  terminalRenderer?: Component
  toolImageRenderer?: Component
  openWebLink: (url: string) => void
  canPreviewFile: (path: string) => boolean
  previewFile: (path: string, source?: ContextPanelSource) => void
  fileLinkMenu?: (href: string, source?: ContextPanelSource) => ReturnType<FileLinkMenuProvider>
  createImageResolver?: (conversationId?: string, branchId?: string) => MarkdownImageResolver
  onLinkError?: (error: unknown) => void
  writeClipboardText: (text: string, html?: string) => Promise<void>
}

const [useProvideChatContent, injectChatContent] = createInjectionState(
  (context: ChatContentContext) => context,
)

const [provideChatImageScope, injectChatImageScope] = createInjectionState(
  (scope: () => { conversationId: string, branchId: string }) => scope,
)

export { provideChatImageScope, useProvideChatContent }

export function useChatImageResolver(messageConversation?: () => string) {
  const context = injectChatContent()
  const viewScope = injectChatImageScope()
  const conversationId = computed(() => messageConversation?.() ?? viewScope?.()?.conversationId)
  const branchId = computed(() => {
    const view = viewScope?.()
    return view && view.conversationId === conversationId.value ? view.branchId : undefined
  })
  return computed(() => context?.createImageResolver?.(conversationId.value, branchId.value))
}

export function useChatContent(): ChatContentContext {
  const context = injectChatContent()
  if (!context)
    throw new Error('Chat content context is unavailable')
  return context
}

export function tryUseChatContent(): ChatContentContext | null {
  return injectChatContent() ?? null
}
