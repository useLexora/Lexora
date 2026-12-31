import type { BuddyUserContentV1 } from '@buddy-shared/conversation/buddyUserContent'
import type { LocalTurnStart } from '@buddy-shared/conversation/chatApi'
import type { BuddyComposerDraft as LocalComposerDraft } from '@buddy-shared/conversation/composerDraft'
import type { LocalConversation } from '@buddy-shared/conversation/conversationApi'
import type { BuddyServiceTier, BuddyThinkingLevel } from '@buddy-shared/conversation/modelSelection'
import type { BuddyPermissionSettings } from '@buddy-shared/permissions/permissionMode'
import type { LocalRuntimeModelOption } from '@buddy-shared/providers/providerApi'
import type { JSONContent } from '@tiptap/core'
import type { ComputedRef, Ref } from 'vue'

export interface ChatDraftState {
  approvalPolicy: LocalComposerDraft['executionConfig']['approvalPolicy']
  confirmedSnapshot: string | null
  content: BuddyUserContentV1
  draftId: string
  editorSessionId: string
  editVersion: number
  executionProfile: LocalComposerDraft['executionConfig']['executionProfile']
  modelSelection: LocalComposerDraft['modelSelection']
  participants?: LocalComposerDraft['participants']
  revision: number | null
  slotRevision?: number
}

export interface ChatDraftSnapshot extends ChatDraftState {
  targetKey: string
}

export type ChatDraftVersion = Pick<ChatDraftSnapshot, 'targetKey' | 'draftId' | 'editorSessionId' | 'editVersion'>

export type ComposerDraftReceipt = NonNullable<LocalTurnStart['draftReceipt']>

export interface ChatDrafts {
  approvalPolicy: ComputedRef<ChatDraftState['approvalPolicy']>
  content: ComputedRef<BuddyUserContentV1>
  composerContent: ComputedRef<JSONContent>
  draft: ComputedRef<string>
  draftId: ComputedRef<string>
  editorKey: ComputedRef<string>
  executionProfile: ComputedRef<ChatDraftState['executionProfile']>
  modelSelection: ComputedRef<ChatDraftState['modelSelection']>
  participants: ComputedRef<LocalComposerDraft['participants']>
  setParticipants: (value: LocalComposerDraft['participants']) => void
  targetKey: ComputedRef<string>
  acknowledgeSend: (receipt: ComposerDraftReceipt, targetKey: string, submitted?: ChatDraftVersion) => boolean
  appendResourcePanel: (draftId: string, resourceIds: readonly string[], editorSessionId?: string) => void
  beginIsolated: (targetKey: string, content: BuddyUserContentV1) => boolean
  resumeIsolated: (targetKey: string) => void
  cancelIsolated: (targetKey: string) => boolean
  completeIsolated: (receipt: ComposerDraftReceipt, targetKey: string, sourceKey: string, submitted?: ChatDraftVersion) => boolean
  confirmOpen: (submitted: ChatDraftSnapshot, remote: LocalComposerDraft, preserveLocalContent?: boolean) => boolean
  confirmSave: (submitted: ChatDraftSnapshot, remote: LocalComposerDraft) => boolean
  discard: (targetKey: string) => Promise<void>
  discardConversation: (conversationId: string) => Promise<void>
  restoreSnapshot: (value: ChatDraftSnapshot) => boolean
  hydrate: (values: ReadonlyArray<{ draft: LocalComposerDraft, targetKey: string }>) => void
  isEditorSessionCurrent: (value: Pick<ChatDraftState, 'draftId' | 'editorSessionId'>) => boolean
  isPersisted: (value: ChatDraftSnapshot) => boolean
  findSnapshot: (targetKey: string) => ChatDraftSnapshot | undefined
  findUnopenedTarget: (isWritable: (targetKey: string) => boolean) => string | undefined
  isUnchanged: (value: ChatDraftVersion) => boolean
  listVersions: () => ChatDraftVersion[]
  listSnapshots: () => ChatDraftSnapshot[]
  load: (targetKey: string) => ChatDraftState
  rejectResources: (draftId: string, resourceIds: readonly string[]) => void
  resourceIdsForDraft: (draftId: string) => string[]
  setModelSelection: (modelSelection: LocalComposerDraft['modelSelection']) => void
  setPermissionSettings: (settings: BuddyPermissionSettings, targetKey?: string) => void
  setUserContent: (content: BuddyUserContentV1) => void
  snapshot: (targetKey: string) => ChatDraftSnapshot
  updateComposerContent: (text: string, value: JSONContent | null) => void
}

export type DraftRestorationState = 'pending' | 'restoring' | 'ready' | 'failed' | 'conflict'

export type DraftRestorationChoice = 'local' | 'saved' | 'empty'

export interface DraftRestorationConflict {
  canUseLocal: boolean
  targetKey: string
  local: ChatDraftSnapshot
  remote: LocalComposerDraft
}

export interface TaskModelSelection {
  selectedEffort: Readonly<Ref<BuddyThinkingLevel | null>>
  selectedModel: Readonly<Ref<LocalRuntimeModelOption | null>>
  selectedModelOption: Readonly<Ref<LocalRuntimeModelOption | null>>
  selectedModelId: Readonly<Ref<string | null>>
  selectedServiceTier: Readonly<Ref<BuddyServiceTier | null>>
  restoreConversationModelSelection: (value: LocalConversation['modelSelection']) => void
  selectDefaultModel: () => void
  selectModel: (value: string) => Promise<boolean>
  setSelectedEffort: (value: BuddyThinkingLevel | null) => Promise<boolean>
  setSelectedServiceTier: (value: BuddyServiceTier | null) => void
  currentSelection: () => LocalConversation['modelSelection']
  dispose: () => void
}
