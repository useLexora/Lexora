import { createInjectionState } from '@vueuse/core'

export interface BrowserDraftAttachmentRequest {
  sourceViewId?: string
  title: string
  preferredConversationId?: string | null
  allowDirectTarget?: boolean
  isSourceValid?: () => boolean
  readFile: () => Promise<File | null>
}

export type BrowserDraftAttachmentOutcome
  = | { status: 'added', targetTitle: string, isNewTask: boolean }
    | { status: 'canceled' }
    | { status: 'import-failed' }
    | { status: 'source-changed' }
    | { status: 'unavailable' }

export interface BrowserDraftAttachmentHost {
  importFileToDraft: (request: BrowserDraftAttachmentRequest) => Promise<BrowserDraftAttachmentOutcome>
  resolveTaskTitle: (conversationId: string) => string | null
  openTask: (conversationId: string) => Promise<void>
}

const [useProvideBrowserDraftAttachmentHost, injectBrowserDraftAttachmentHost] = createInjectionState(
  (host: BrowserDraftAttachmentHost) => host,
)

export { useProvideBrowserDraftAttachmentHost }

export function useBrowserDraftAttachmentHost(): BrowserDraftAttachmentHost | null {
  return injectBrowserDraftAttachmentHost() ?? null
}
