import type { DesktopBrowserApi } from '@buddy-shared/browser/browserDesktopApi'
import type { BrowserSource } from '@buddy-shared/browser/session'
import type { BuddyInputMaterial, BuddyQuoteReference } from '@buddy-shared/conversation/buddyInputMaterial'
import type { BuddySessionReference } from '@buddy-shared/conversation/buddyUserContent'
import type { BuddyServiceTier, BuddyThinkingLevel } from '@buddy-shared/conversation/modelSelection'
import type { BuddyPermissionMode } from '@buddy-shared/permissions/permissionMode'
import type { LocalProvider, LocalRuntimeModelOption } from '@buddy-shared/providers/providerApi'
import type { JSONContent } from '@tiptap/core'
import type { Ref } from 'vue'
import type { ChatContextUsage } from '../../model/runs/typing'
import type { RestoreHistoryInput } from '../../state/composer/restoreHistoryInput'
import type { ChatComposerInteraction, ComposerContextLoader, ComposerResourcesState, ComposerResourceView } from '../../state/composer/typing'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { ChatComposerSubmitPayload, ChatComposerTrigger } from '@/modules/prompt-input'

export interface BrowserMentionContext {
  conversationId: string
  preferredSource: BrowserSource
  api: Pick<DesktopBrowserApi, 'discoverForUser' | 'areReferencesCurrent' | 'discardReferences'>
}

export interface UseChatComposerOptions {
  browserMentions?: Readonly<Ref<BrowserMentionContext | undefined>>
  isLinuxWorkspace?: Readonly<Ref<boolean>>
  restoreHistoryInput?: RestoreHistoryInput
  pasteTextAsAttachment: Readonly<Ref<boolean>>
  chineseInputTriggers: Readonly<Ref<boolean>>
  deepSearch: Readonly<Ref<boolean>>
  mentionMultiSelectShortcut?: Readonly<Ref<string>>
  mentionPreviousTabShortcut?: Readonly<Ref<string>>
  mentionNextTabShortcut?: Readonly<Ref<string>>
  mentionBackShortcut?: Readonly<Ref<string>>
  mentionPlatform?: Readonly<Ref<string>>
  canSend: Readonly<Ref<boolean>>
  composerContent: Readonly<Ref<JSONContent>>
  draft: Readonly<Ref<string>>
  draftId: Readonly<Ref<string>>
  editorKey: Readonly<Ref<string>>
  resources: Readonly<Ref<readonly ComposerResourceView[]>>
  rejectedResourceIds: () => ReadonlySet<string>
  isRunning: Readonly<Ref<boolean>>
  isSending: Readonly<Ref<boolean>>
  language: Readonly<Ref<BuddyLocale>>
  selectedModel: Readonly<Ref<LocalRuntimeModelOption | null>>
  selectedEffort: Readonly<Ref<BuddyThinkingLevel | null>>
  selectedServiceTier: Readonly<Ref<BuddyServiceTier | null>>
  loadContextOptions: ComposerContextLoader
  beginImport: (files: readonly File[], origin?: 'file' | 'clipboard') => readonly string[]
  importPastedText: (text: string) => Promise<string | null>
  readResourceText: (resourceId: string) => Promise<string>
  selectSource: ComposerResourcesState['selectSource']
  selectSources: ComposerResourcesState['selectSources']
  onSend: (payload: ChatComposerSubmitPayload) => void
  onUpdateContent: (content: string, value: JSONContent) => void
  onLocateResource?: (resourceId: string) => void
  onLocateMaterial?: (material: Pick<BuddyInputMaterial, 'kind' | 'id'>) => void
}

export interface ChatComposerEditorOptions {
  isLinuxWorkspace?: Readonly<Ref<boolean>>
  restoreHistoryInput?: RestoreHistoryInput
  pasteTextAsAttachment: Readonly<Ref<boolean>>
  chineseInputTriggers: Readonly<Ref<boolean>>
  composerContent: Readonly<Ref<JSONContent>>
  draft: Readonly<Ref<string>>
  draftId: Readonly<Ref<string>>
  editorKey: Readonly<Ref<string>>
  isSending: Readonly<Ref<boolean>>
  language: Readonly<Ref<BuddyLocale>>
  rejectedResourceIds: () => ReadonlySet<string>
  resources: Readonly<Ref<readonly ComposerResourceView[]>>
  onUpdateContent: (content: string, value: JSONContent) => void
  onTrigger: (trigger: ChatComposerTrigger | null) => void
  browserPickerPending: Readonly<Ref<boolean>>
  onSuggestionKeydown: (event: KeyboardEvent) => boolean
  onPasteFiles: (files: readonly File[]) => void
  onPasteText: (text: string) => void
  onPasteSessionReferences: (references: readonly BuddySessionReference[], text: string) => void
  onSubmit: () => void
  onLocateResource?: (resourceId: string) => void
  onLocateQuote?: (reference: BuddyQuoteReference) => void
}

export interface DesktopComposerInputDelivery {
  mode: 'current' | 'next'
  answering: boolean
}

export interface DesktopChatComposerProps {
  browserMentions?: BrowserMentionContext
  isLinuxWorkspace?: boolean
  restoreHistoryInput?: RestoreHistoryInput
  inputDelivery?: DesktopComposerInputDelivery
  speechEnabled?: boolean
  isActorInput?: boolean
  isLoadingModel?: boolean
  isUpdatingModel?: boolean
  pasteTextAsAttachment: boolean
  chineseInputTriggers: boolean
  mentionMultiSelectShortcut?: string
  mentionPreviousTabShortcut?: string
  mentionNextTabShortcut?: string
  mentionBackShortcut?: string
  mentionPlatform?: string
  manageSkills?: () => void
  hasQueuedMessages?: boolean
  inlineMaterials?: boolean
  welcomeLayout?: boolean
  canUpdatePermissionSettings: boolean
  canSend: boolean
  composerContent: JSONContent
  contextUsage: ChatContextUsage | null
  draft: string
  draftId: string
  editorKey: string
  resources: readonly ComposerResourceView[]
  rejectedResourceIds: ReadonlySet<string>
  beginImport: (files: readonly File[], origin?: 'file' | 'clipboard') => readonly string[]
  importPastedText: (text: string) => Promise<string | null>
  readResourceText: (resourceId: string) => Promise<string>
  selectSource: ComposerResourcesState['selectSource']
  selectSources: ComposerResourcesState['selectSources']
  isRunning: boolean
  isStopping: boolean
  isSelectingFiles: boolean
  isSending: boolean
  isUpdatingPermissionSettings: boolean
  interaction: ChatComposerInteraction | null
  language: BuddyLocale
  loadContextOptions: UseChatComposerOptions['loadContextOptions']
  models: ReadonlyArray<LocalRuntimeModelOption>
  permissionMode: BuddyPermissionMode
  providers: ReadonlyArray<LocalProvider>
  selectedEffort: BuddyThinkingLevel | null
  selectedModel: LocalRuntimeModelOption | null
  selectedModelId: string | null
  selectedServiceTier: BuddyServiceTier | null
}
