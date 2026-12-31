import type { LocalArtifact } from '@buddy-shared/artifacts/artifactApi'
import type { LocalChangeSetSummary } from '@buddy-shared/changes/changeApi'
import type { TaskChatWorkspace, TaskComposer, TaskExecution, TaskIndex, TaskMessageTarget, TaskResultIntent, TaskStatus } from '../../contracts'
import type { ConversationSearchScope } from '../task-index/useTaskHistorySearch'
import type { ChatReadingPositions } from '../transcript/chatMessageViewport'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { DesktopSettingsCategory } from '@/shared/navigation/desktopRoutes'

export interface ChatFindRequest {
  scope: ConversationSearchScope
  search: TaskIndex['history']['search']
}

export interface ChatWorkspaceProps {
  find?: ChatFindRequest
  workspaceUnavailable?: boolean
  checkWorkspace?: () => Promise<boolean>
  active?: boolean
  viewId?: string
  readingPositions?: ChatReadingPositions
  viewMode?: 'chat' | 'canvas'
  unseenRunIds?: ReadonlySet<string>
  resultIntent?: TaskResultIntent | null
  revealTarget: TaskMessageTarget | null
  workspace: TaskChatWorkspace
}

export interface ChatWorkspaceEmits {
  closeSearch: []
  ready: []
  showCanvas: []
  openNodeArtifact: [artifact: LocalArtifact]
  openNodeChanges: [changes: LocalChangeSetSummary]
  openArtifact: [artifact: LocalArtifact]
  openChanges: [changeSetId: string]
  openSettings: [category: DesktopSettingsCategory]
}

export interface TaskComposerHostProps {
  workspaceUnavailable?: boolean
  checkWorkspace?: () => Promise<boolean>
  inlineMaterials?: boolean
  welcomeLayout?: boolean
  skillScopeId?: string | null
  composer: TaskComposer
  focusReady: boolean
  execution: Pick<TaskExecution, 'inputDelivery' | 'inputExecution' | 'queueRecipientNames' | 'isActorInput' | 'activeRun' | 'stoppingRunId' | 'canSend' | 'editingMessageId' | 'isMutatingBranch' | 'isSending' | 'cancelActiveRun' | 'send' | 'submitEditedMessage' | 'queuedMessages' | 'pendingQueueActions' | 'cancelQueuedMessage' | 'steerQueuedMessage'>
  language: BuddyLocale
}

export interface TaskNoticesProps {
  execution: Pick<TaskExecution, 'editingMessageId' | 'checkingSubmission' | 'blockedSubmission' | 'cancelEditUserMessage'>
  language: BuddyLocale
  status: TaskStatus
}
