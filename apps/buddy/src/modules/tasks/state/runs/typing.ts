import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { LocalChangeSetSummary } from '@buddy-shared/changes/changeApi'
import type { LocalTurnStart } from '@buddy-shared/conversation/chatApi'
import type { LocalConversationTimelineItem, LocalMessage } from '@buddy-shared/conversation/conversationApi'
import type { LocalApproval } from '@buddy-shared/permissions/approvalApi'
import type { LocalRun, LocalRunEvent, LocalRunOutput } from '@buddy-shared/runs/runApi'
import type { Ref } from 'vue'
import type { ChatRunEventBuckets } from '../../model/runs/typing'

export interface ChatRunSyncOptions {
  activeBranchId: Readonly<Ref<string | null>>
  activeConversationId: Readonly<Ref<string | null>>
  api: {
    approvals: Pick<LocalChatApi['approvals'], 'list'>
    conversations: Pick<LocalChatApi['conversations'], 'listTimeline' | 'readEventPage'>
  }
  onError: (error: unknown) => void
}

export interface ChatRunProjectionState {
  approvals: Readonly<Ref<ReadonlyArray<LocalApproval>>>
  changeSets: Readonly<Ref<ReadonlyArray<LocalChangeSetSummary>>>
  hasNewerMessages: Readonly<Ref<boolean>>
  hasOlderMessages: Readonly<Ref<boolean>>
  messages: Readonly<Ref<ReadonlyArray<LocalMessage>>>
  runEventBuckets: Readonly<Ref<ChatRunEventBuckets>>
  runOutputs: Readonly<Ref<ReadonlyArray<LocalRunOutput>>>
  runs: Readonly<Ref<ReadonlyArray<LocalRun>>>
  runSignalEvents: Readonly<Ref<ReadonlyArray<LocalRunEvent>>>
  latestItemId: Readonly<Ref<string | null>>
  timelineItems: Readonly<Ref<ReadonlyArray<LocalConversationTimelineItem>>>
}

export interface ChatRunSync extends ChatRunProjectionState {
  isLoadingConversation: Readonly<Ref<boolean>>
  conversationLoadFailed: Readonly<Ref<boolean>>
  isLoadingOlderMessages: Readonly<Ref<boolean>>
  applyEditedTurn: (turn: LocalTurnStart, userMessageId: string) => void
  applyRegeneratedTurn: (turn: LocalTurnStart) => void
  applyRunStart: (turn: LocalTurnStart) => void
  clearConversationState: (state?: 'loading' | 'failed') => void
  dispose: () => void
  handleRunEvent: (event: LocalRunEvent) => void
  loadActivityDetail: (details: readonly { runId: string, sequence: number }[]) => Promise<void>
  seekMessage: (id: string, current: () => boolean) => Promise<boolean>
  loadNewerMessages: () => Promise<boolean>
  showLatest: () => void
  loadOlderMessages: () => Promise<boolean>
  refreshActiveConversation: (options?: { waitForEvents?: boolean }) => Promise<void>
  upsertRuns: (incoming: ReadonlyArray<LocalRun>) => void
}
