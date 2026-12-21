import type { ContextPanelSource } from '@buddy-shared/context-panel/contextPanel'
import type { Component } from 'vue'
import type { FileLinkMenuProvider, WebLinkOpenMode } from '@/shared/ui/markdown/fileLinkMenu'
import type { MarkdownImageResolver } from '@/shared/ui/markdown/markdownImage'
import { createInjectionState } from '@vueuse/core'
import { computed, inject, onScopeDispose } from 'vue'
import { mountedTranscriptResourcesKey } from './taskTranscriptProjection'

interface ChatContentContext {
  presentationOnly?: boolean
  terminalRenderer?: Component
  toolImageRenderer?: Component
  openWebLink: (url: string, mode?: WebLinkOpenMode, source?: ContextPanelSource) => void
  canPreviewFile: (path: string) => boolean
  previewFile: (path: string, source?: ContextPanelSource) => void
  fileLinkMenu?: (href: string, source?: ContextPanelSource) => ReturnType<FileLinkMenuProvider>
  webLinkMenu?: (href: string, source?: ContextPanelSource) => ReturnType<FileLinkMenuProvider>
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
  const mounted = inject(mountedTranscriptResourcesKey, null)
  const resolved = new Map<string, string>()
  if (mounted) {
    const read = () => resolved
    mounted.images.add(read)
    onScopeDispose(() => mounted.images.delete(read))
  }
  return computed<MarkdownImageResolver | undefined>(() => {
    const scope = [conversationId.value, branchId.value] as const
    const resolve = context?.createImageResolver?.(...scope)
    if (!mounted || !resolve)
      return resolve
    return async (src) => {
      const value = await resolve(src)
      const key = JSON.stringify([...scope, src])
      if (value.kind === 'local')
        resolved.set(key, value.src)
      else
        resolved.delete(key)
      return value
    }
  })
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
