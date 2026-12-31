import type { DesktopChatWelcomeItem, DesktopChatWelcomePreference, DesktopTaskPinnedItem, DesktopTaskSidebarPreferences, DesktopTaskSidebarSection } from '@buddy-electron/shared/desktopApi'
import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { LocalChangeSetSummary } from '@buddy-shared/changes/changeApi'
import type { BuddyUserContentV1 } from '@buddy-shared/conversation/buddyUserContent'
import type { BuddyInputDelivery, LocalTurnStart } from '@buddy-shared/conversation/chatApi'
import type { LocalChatQueueItem } from '@buddy-shared/conversation/chatQueueApi'
import type { BuddyComposerDraftScope } from '@buddy-shared/conversation/composerDraft'
import type { LocalContextUsageSnapshotRequest } from '@buddy-shared/conversation/contextApi'
import type { LocalConversation, LocalConversationBranch, LocalConversationSummary, LocalConversationTimelineItem, LocalMessage, LocalOutlineMessage } from '@buddy-shared/conversation/conversationApi'
import type { LocalConversationTree } from '@buddy-shared/conversation/conversationTree'
import type { BuddyServiceTier, BuddyThinkingLevel } from '@buddy-shared/conversation/modelSelection'
import type { LocalTaskMark, LocalTaskMarkState, TaskMarkInput } from '@buddy-shared/conversation/taskMarkApi'
import type { LocalExecutionInputReceipt } from '@buddy-shared/executions/executionInputReceipt'
import type { ExecutionTarget, LocalExecution } from '@buddy-shared/executions/executionPresentationApi'
import type { LocalApproval } from '@buddy-shared/permissions/approvalApi'
import type { BuddyPermissionMode } from '@buddy-shared/permissions/permissionMode'
import type { LocalProvider, LocalRuntimeModelOption } from '@buddy-shared/providers/providerApi'
import type { LocalRun, LocalRunEvent, LocalRunOutput } from '@buddy-shared/runs/runApi'
import type { ProductRecoveryItem } from '@buddy-shared/runtime/productRecovery'
import type { LocalBuddyServiceSupervisorState } from '@buddy-shared/runtime/serviceState'
import type { LocalSpace } from '@buddy-shared/spaces/spaceApi'
import type { JSONContent } from '@tiptap/core'
import type { DeepReadonly, Ref } from 'vue'
import type { ExecutionGroups } from './model/executions/executionGroups'
import type { ChatApprovalDecision, ChatContextUsage, ChatRunEventBuckets } from './model/runs/typing'
import type { ChatBlocker } from './model/status/typing'
import type { RestoreHistoryInput } from './state/composer/restoreHistoryInput'
import type { ChatComposerInteraction, ComposerContextLoader, ComposerResourcesState, ComposerResourceView } from './state/composer/typing'
import type { AcceptedDraftSubmission, StoredDraftSubmission } from './state/drafts/submissionRecovery'
import type { DraftRestorationChoice, DraftRestorationConflict, DraftRestorationState } from './state/drafts/typing'
import type { UserQuestionsController } from './state/runs/useUserQuestions'
import type { TaskSpaceInput } from './state/task-index/typing'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { ChatComposerSubmitPayload } from '@/modules/prompt-input'

export type { ChatAgentTurn } from './model/transcript/chatAgentTurn'

type State<T> = Readonly<Ref<DeepReadonly<T>>>

// Present from the start of notification navigation, before the task/branch is opened.
export interface TaskResultIntent {
  conversationId: string
  resultRunId: string
  location?: { branchId: string, triggeringMessageId: string, viewId?: string }
  current: () => boolean
  cancel: () => void
}

export interface TaskMessageTarget {
  conversationId: string
  branchId: string
  messageId: string
  viewId?: string
  searchQuery?: string
  onRevealed?: (found: boolean) => void
}

export interface TaskResultObservation {
  current: () => boolean
  targeted: boolean
}

export interface TaskMarks {
  items: State<readonly LocalTaskMark[]>
  states: State<ReadonlyMap<string, LocalTaskMarkState>>
  busy: State<boolean>
  loading: State<boolean>
  error: State<string | null>
  refresh: () => Promise<void>
  save: (input: TaskMarkInput, id?: string, expectedRevision?: number) => Promise<boolean>
  remove: (id: string, expectedRevision?: number) => Promise<boolean>
  assign: (conversationId: string, markId: string | null) => Promise<boolean>
  clear: (conversationId: string) => Promise<boolean>
  setRead: (conversationId: string, read: boolean) => Promise<boolean>
  readResult: (conversationId: string, resultRunId: string, readRevision: number, observation?: TaskResultObservation) => Promise<boolean>
  beginVisit: (conversationId: string) => void
}

export interface TaskHistoryScopeState {
  initialized: boolean
  loading: boolean
  hasMore: boolean
}

export interface TaskHistoryAnchor {
  rowKey: string
  offsetWithinRow: number
}

export interface TaskHistory {
  scopes: State<ReadonlyMap<string, TaskHistoryScopeState>>
  anchors: State<Readonly<Record<DesktopTaskSidebarSection, TaskHistoryAnchor | null>>>
  ensureScope: (spaceId: string | null) => Promise<void>
  loadMore: (spaceId: string | null) => Promise<void>
  setActiveTask: (id: string | null) => Promise<void>
  search: LocalChatApi['conversations']['searchHistory']
  recordAnchor: (section: DesktopTaskSidebarSection, anchor: TaskHistoryAnchor | null) => void
}

export type TaskActivity = LocalConversationSummary['activity'] | 'awaiting_answer'

export interface TaskArchiveActions {
  ready: State<boolean>
  onChanged: (listener: () => void) => () => void
  archive: (id: string, expectedRevision?: number) => Promise<boolean>
  restore: (id: string, expectedRevision?: number) => Promise<boolean>
  delete: (id: string, expectedRevision?: number) => Promise<boolean>
  list: LocalChatApi['conversations']['listArchived']
  get: LocalChatApi['conversations']['get']
  getPolicy: LocalChatApi['conversations']['getArchivePolicy']
  setPolicy: LocalChatApi['conversations']['setArchivePolicy']
}

export type TaskSidebarLayoutPatch = Partial<Pick<DesktopTaskSidebarPreferences, 'collapsed' | 'width'>>

export interface TaskIndex {
  archive: TaskArchiveActions
  activities: Readonly<Ref<ReadonlyMap<string, TaskActivity>>>
  history: TaskHistory
  marks: TaskMarks
  pinnedItems: State<readonly DesktopTaskPinnedItem[]>
  setPinnedItems: (items: DesktopTaskPinnedItem[]) => Promise<boolean>
  sidebar: {
    collapsed: State<boolean>
    collapsedSections: State<ReadonlySet<DesktopTaskSidebarSection>>
    collapsedSpaceIds: State<ReadonlySet<string>>
    width: State<number | null>
    pruneSpaces: (validSpaceIds: ReadonlySet<string>) => void
    setLayout: (layout: TaskSidebarLayoutPatch) => Promise<boolean>
    setSectionExpanded: (section: DesktopTaskSidebarSection, expanded: boolean) => Promise<boolean>
    setSpaceExpanded: (spaceId: string, expanded: boolean) => Promise<boolean>
  }
  spaces: State<readonly LocalSpace[]>
  tasks: State<readonly LocalConversationSummary[]>
  createSpace: (input: TaskSpaceInput) => Promise<boolean>
  updateSpace: (input: TaskSpaceInput & { spaceId: string }) => Promise<boolean>
  deleteSpace: (spaceId: string) => Promise<boolean>
  deleteTask: (taskId: string, expectedRevision?: number) => Promise<void>
  renameTask: (taskId: string, title: string, expectedTitleRevision?: number) => Promise<boolean>
  moveTaskToSpace: (taskId: string, spaceId: string, expectedRevision?: number) => Promise<boolean>
  selectSpaceDirectory: () => Promise<string | null>
  openSpaceDirectory: (spaceId: string) => Promise<boolean>
  refresh: () => Promise<void>
}

export interface TaskSession {
  navigationVersion: () => number
  activeSpace: State<LocalSpace | null>
  activeTask: State<LocalConversation | null>
  activeTaskId: State<string | null>
  currentTitle: State<string>
  spaceId: State<string | null>
  openTask: (taskId: string, signal?: AbortSignal) => Promise<void>
  startTask: (spaceId: string | null) => Promise<void>
}

export interface TaskWorkspaceSession {
  members: {
    memberIds: State<readonly string[]>
    busy: State<boolean>
    error: State<string>
    refresh: () => Promise<void>
    add: (id: string) => Promise<boolean>
    remove: (id: string, expectedRevision?: number) => Promise<boolean>
  }
  selectedBuddyId: State<string | null>
  isSelectingBuddy: State<boolean>
  selectBuddy: (buddyId: string) => Promise<boolean>
  activeBranchId: State<string | null>
  activeConversation: State<LocalConversation | null>
  activeConversationId: State<string | null>
  activeSpace: State<LocalSpace | null>
  currentTitle: State<string>
  spaceId: State<string | null>
  listActiveOutline: () => Promise<readonly LocalOutlineMessage[]>
  openConversation: (conversationId: string) => Promise<void>
}

export interface TaskComposer {
  restoreHistoryInput: RestoreHistoryInput
  target: State<BuddyComposerDraftScope>
  content: Readonly<Ref<BuddyUserContentV1>>
  hasUnsentContent: State<boolean>
  composerContent: Readonly<Ref<JSONContent>>
  contextUsage: State<ChatContextUsage | null>
  draft: State<string>
  draftId: State<string>
  editorKey: State<string>
  resources: Readonly<Ref<readonly ComposerResourceView[]>>
  rejectedResourceIds: ReadonlySet<string>
  canUpdatePermissionSettings: State<boolean>
  isUpdatingPermissionSettings: State<boolean>
  isSelectingFiles: State<boolean>
  isLinuxWorkspace: State<boolean>
  interaction: State<ChatComposerInteraction | null>
  models: State<readonly LocalRuntimeModelOption[]>
  isLoadingModel: State<boolean>
  isUpdatingModel: State<boolean>
  providers: State<readonly LocalProvider[]>
  selectedEffort: State<BuddyThinkingLevel | null>
  selectedModel: State<LocalRuntimeModelOption | null>
  selectedModelId: State<string | null>
  selectedServiceTier: State<BuddyServiceTier | null>
  permissionMode: State<BuddyPermissionMode>
  beginImport: (files: readonly File[], origin?: 'file' | 'clipboard') => readonly string[]
  importPastedText: (text: string) => Promise<string | null>
  importFileSnapshot: (file: File) => Promise<string | null>
  readResourceText: (resourceId: string) => Promise<string>
  dismissInteraction: (id: string) => void
  setDeepSearch: (value: boolean) => Promise<void>
  listContextOptions: ComposerContextLoader
  retryResource: (resourceId: string) => Promise<void>
  selectAttachments: () => Promise<void>
  selectModel: (modelId: string) => Promise<void>
  selectSource: ComposerResourcesState['selectSource']
  selectSources: ComposerResourcesState['selectSources']
  setSelectedEffort: (effort: BuddyThinkingLevel | null) => Promise<void>
  setSelectedServiceTier: (tier: BuddyServiceTier | null) => Promise<void>
  setPermissionMode: (mode: BuddyPermissionMode) => Promise<boolean>
  updateComposerContent: (text: string, content: JSONContent | null) => void
}

export type OpenTaskBranch = (conversationId: string, branchId: string, options: { sourceBranchId: string, editMessageId?: string, beside?: boolean, signal?: AbortSignal }) => Promise<boolean>

export interface LegacySubmission {
  item: ProductRecoveryItem
  openTask?: (signal: AbortSignal) => Promise<boolean>
}

export interface TaskExecution {
  inputDelivery: State<BuddyInputDelivery | undefined>
  isActorInput: State<boolean>
  inputExecution: State<LocalExecution | null>
  stoppingRunId: State<string | null>
  queuedMessages: State<readonly LocalChatQueueItem[]>
  queueRecipientNames: State<ReadonlyMap<string, string>>
  pendingQueueActions: State<ReadonlySet<string>>
  cancelQueuedMessage: (id: string) => Promise<void>
  steerQueuedMessage: (id: string) => Promise<void>
  beginFollowup: (target: Extract<BuddyComposerDraftScope, { kind: 'message_followup' }>) => Promise<boolean>
  cancelFollowup: () => void
  activeRun: State<LocalRun | null>
  approvalViews: State<readonly LocalApproval[]>
  canBeginFollowup: State<boolean>
  canMutateBranch: State<boolean>
  canNavigateBranches: State<boolean>
  canSend: State<boolean>
  editingMessageId: State<string | null>
  checkingSubmission: State<boolean>
  blockedSubmission: State<Pick<LegacySubmission, 'openTask'> | null>
  isMutatingBranch: State<boolean>
  isSending: State<boolean>
  submissionRevision: State<number>
  resolvingApprovalActions: State<ReadonlyMap<string, ChatApprovalDecision>>
  resolvingApprovalIds: State<ReadonlySet<string>>
  cancelActiveRun: () => Promise<void>
  cancelEditUserMessage: () => void
  editUserMessage: (messageId: string, sourceBranchId?: string) => Promise<boolean>
  regenerateAssistant: (runId: string, beforeApply?: (turn: LocalTurnStart) => void) => Promise<boolean>
  resolveApproval: (approvalId: string, decision: ChatApprovalDecision) => Promise<void>
  send: (payload: ChatComposerSubmitPayload | string) => Promise<boolean>
  submitEditedMessage: (payload: ChatComposerSubmitPayload) => Promise<boolean>
}

export interface TaskTranscript {
  branches: State<readonly LocalConversationBranch[]>
  changeSets: State<readonly LocalChangeSetSummary[]>
  hasNewerMessages: State<boolean>
  hasOlderMessages: State<boolean>
  isLoadingOlderMessages: State<boolean>
  messages: State<readonly LocalMessage[]>
  runEventBuckets: State<ChatRunEventBuckets>
  runSignalEvents: State<readonly LocalRunEvent[]>
  runOutputs: State<readonly LocalRunOutput[]>
  runs: State<readonly LocalRun[]>
  latestItemId: State<string | null>
  timelineItems: State<readonly LocalConversationTimelineItem[]>
  activateBranch: (branchId: string, beside?: boolean, signal?: AbortSignal) => Promise<boolean>
  refreshBranches: () => Promise<void>
  loadActivityDetail: (details: readonly { runId: string, sequence: number }[]) => Promise<void>
  seekMessage: (id: string, current: () => boolean) => Promise<boolean>
  loadNewerMessages: () => Promise<boolean>
  showLatest: () => void
  loadOlderMessages: () => Promise<boolean>
}

export interface TaskStatus {
  isClosing: State<boolean>
  canRestartRuntime: State<boolean>
  errorMessage: State<string | null>
  isLoading: State<boolean>
  conversationLoadFailed: State<boolean>
  retryConversation: () => Promise<void>
  runtimeError: State<string | null>
  runtimeState: State<LocalBuddyServiceSupervisorState>
  visibleChatBlocker: State<ChatBlocker | null>
  dismissChatBlocker: () => void
  dismissError: () => void
  restartRuntime: () => Promise<boolean>
}

export interface TaskDraftRestoration {
  freshDraft?: State<boolean>
  state: State<DraftRestorationState>
  conflict: State<DraftRestorationConflict | null>
  restore: () => Promise<void>
  resolveConflict: (targetKey: string, choice: DraftRestorationChoice, reviewed?: ProductRecoveryItem) => Promise<boolean>
}

export interface TaskConversationTree {
  data: State<LocalConversationTree | null>
  loading: State<boolean>
  error: State<string | null>
  refresh: () => Promise<void>
  setVisible: (value: boolean) => void
}

export interface TaskExecutionTree {
  groups: State<ExecutionGroups>
  records: State<readonly LocalExecution[]>
  inputs: State<readonly LocalExecutionInputReceipt[]>
  revision: State<number>
  ready: State<boolean>
  conversationId: State<string | null>
  branchId: State<string | null>
  byParent: State<ReadonlyMap<string, readonly LocalExecution[]>>
  target: (record: LocalExecution) => ExecutionTarget
  onError: (error: unknown) => void
  refresh: () => Promise<void>
  api: LocalChatApi['executions']
}

export interface TaskChatWorkspace {
  questions: UserQuestionsController
  executionTree: TaskExecutionTree
  marks: TaskMarks
  tree: TaskConversationTree
  restoration: TaskDraftRestoration
  context: {
    getChangeOverview: LocalChatApi['changes']['overview']
    files: Pick<LocalChatApi['spaces'], 'searchDirectory' | 'readDocument' | 'saveDocument' | 'listDirectory' | 'revalidateDirectories' | 'readFile' | 'revealFile' | 'copyFilePath' | 'fileHistory' | 'acknowledgeFileOperation' | 'cancelFileOperation' | 'onFilesChanged'>
    getNodeDetail: LocalChatApi['conversations']['getNodeDetail']
    getChangeSet: LocalChatApi['changes']['get']
    readArtifactText: LocalChatApi['artifacts']['readText']
    resolveTaskFile?: LocalChatApi['taskFiles']['resolve']
  }
  composer: TaskComposer
  execution: TaskExecution
  language: State<BuddyLocale>
  session: TaskWorkspaceSession
  welcomePreference: State<DesktopChatWelcomePreference>
  welcomeItems: State<DesktopChatWelcomeItem[]>
  welcomeEnabled: State<boolean>
  welcomeGreetingEnabled: State<boolean>
  welcomeCompanionEnabled: State<boolean>
  welcomeCompanionImage: State<string>
  status: TaskStatus
  transcript: TaskTranscript
}

export interface TaskCapability {
  submissionRecovery: {
    pendingId: State<string | null>
    setLegacy: (items: readonly LegacySubmission[]) => void
    settle: (id: string, release: boolean) => void
    finishStored: (stored: StoredDraftSubmission) => void
    apply: (submission: AcceptedDraftSubmission, canFollow: () => boolean, current?: () => boolean) => Promise<boolean>
  }
  contextTarget: Readonly<Ref<LocalContextUsageSnapshotRequest | null>>
  prepareClose: () => Promise<boolean>
  cancelClose: () => void
  index: TaskIndex
  language: State<BuddyLocale>
  session: TaskSession
  workspace: TaskChatWorkspace
  initialize: (mode?: 'reading' | 'interactive') => Promise<void>
  refreshRuntimeDependentState: (generationChanged?: boolean) => Promise<void>
  flushDrafts: () => Promise<boolean>
  dispose: () => void
}
export type { DesktopTerminalShell } from './model/transcript/typing'

export type { TaskResourcePanel } from './state/context-panel/useTaskResourcePanel'

export type { TaskSpaceInput }
