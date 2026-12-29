import type { BuddyComposerResource, BuddyComposerSource, BuddySpaceFileSource } from '@buddy-shared/conversation/composerResource'
import type { Ref } from 'vue'
import type { MentionTab } from '../../model/composer/mentionTypeFilter'
import type { BuddyI18nKey } from '@/i18n/buddyI18n'
import type { ChatComposerContextOptions, ChatComposerSessionScope } from '@/modules/prompt-input'

export interface ComposerSearchSession {
  tab: MentionTab
  id: string
  signal: AbortSignal
  onProgress: (context: ChatComposerContextOptions) => void
}

export type ComposerContextLoader = (fileQuery: string | null, deepSearch?: boolean, sessionScope?: ChatComposerSessionScope, entryKind?: 'file' | 'directory', search?: ComposerSearchSession) => Promise<ChatComposerContextOptions>

export interface ComposerResourceView {
  readonly accepted: boolean
  readonly canRetry: boolean
  readonly resource: BuddyComposerResource
}

export interface ChatComposerNoticeInteraction {
  autoDismissMs: number | null
  dismissible: boolean
  id: string
  kind: 'notice'
  messageKey: BuddyI18nKey
  tone: 'info' | 'warning'
}

export type ChatComposerInteraction = ChatComposerNoticeInteraction

export interface ComposerResourcesState {
  dispose: () => void
  begin: (files: readonly File[], origin?: 'file' | 'clipboard') => readonly string[]
  importText: (text: string) => Promise<string | null>
  importFileSnapshot: (file: File) => Promise<string | null>
  readText: (resourceId: string) => Promise<string>
  rejectedIds: ReadonlySet<string>
  resources: Readonly<Ref<readonly ComposerResourceView[]>>
  retry: (resourceId: string) => Promise<void>
  restore: (draftId: string) => Promise<void>
  selectFiles: (draftId: string) => Promise<string[]>
  selectSource: (source: BuddyComposerSource, draftId?: string, pending?: readonly string[]) => Promise<string | null>
  selectSources: (sources: readonly BuddyComposerSource[], draftId: string, pending: readonly string[]) => Promise<readonly string[]>
  selectSpaceFile: (source: BuddySpaceFileSource, draftId?: string) => Promise<string | null>
  whenAccepted: () => Promise<void>
}
