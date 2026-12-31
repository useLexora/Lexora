import type { ChatDrafts } from '../drafts/typing'
import type { UseChatTurnExecutionOptions } from './useChatTurnExecution'
import type { UseChatBranchMutationsOptions } from '@/modules/tasks/state/conversations/useChatBranchMutations'
import { computed } from 'vue'
import { useChatBranchMutations } from '@/modules/tasks/state/conversations/useChatBranchMutations'
import { useComposerTarget } from '../composer/useComposerTarget'
import { useChatTurnExecution } from './useChatTurnExecution'

type UseChatExecutionOptions = Omit<UseChatTurnExecutionOptions, 'composerTarget'>
  & Omit<UseChatBranchMutationsOptions, 'isSending' | 'composerTarget'>
  & Pick<Parameters<typeof useComposerTarget>[0], 'confirmDelivery' | 'ownsOwner'>
  & { drafts: ChatDrafts, branchActiveRun?: UseChatTurnExecutionOptions['activeRun'] }

export function useChatExecution(options: UseChatExecutionOptions) {
  const composerTarget = useComposerTarget({
    drafts: options.drafts,
    conversationId: options.session.activeConversationId,
    branchId: options.session.activeBranchId,
    persist: options.persistWorkspaceState,
    confirmDelivery: options.confirmDelivery,
    ownsOwner: options.ownsOwner,
  })
  const turnExecution = useChatTurnExecution({
    archived: computed(() => !!options.activeConversation?.value?.archivedAt),
    actorInput: options.actorInput,
    getNewBuddyId: options.getNewBuddyId,
    activeRun: options.activeRun,
    approvalPolicy: options.approvalPolicy,
    api: options.api,
    canSendDraft: options.canSendDraft,
    taskIndexData: options.taskIndexData,
    session: options.session,
    drafts: options.drafts,
    composerTarget,
    draftScopeKey: options.draftScopeKey,
    draftChangedMessage: options.draftChangedMessage,
    executionProfile: options.executionProfile,
    flushModelSelection: options.flushModelSelection,
    getRunTerminationMessage: options.getRunTerminationMessage,
    isUpdatingPermissionSettings: options.isUpdatingPermissionSettings,
    language: options.language,
    modelSelection: options.modelSelection,
    onActionCommandRunStarted: options.onActionCommandRunStarted,
    onDraftCommitted: options.onDraftCommitted,
    persistWorkspaceState: options.persistWorkspaceState,
    runSync: options.runSync,
    runtimeSupervisor: options.runtimeSupervisor,
    setErrorMessage: options.setErrorMessage,
    unavailableCommandMessage: options.unavailableCommandMessage,
  })
  const branchMutations = useChatBranchMutations({
    openBranch: options.openBranch,
    activeConversation: options.activeConversation,
    flushModelSelection: options.flushModelSelection,
    composerTarget,
    activeRun: options.branchActiveRun ?? options.activeRun,
    api: options.api,
    canSendDraft: options.canSendDraft,
    drafts: options.drafts,
    taskIndexData: options.taskIndexData,
    session: options.session,
    isSending: turnExecution.isSending,
    isUpdatingPermissionSettings: options.isUpdatingPermissionSettings,
    language: options.language,
    modelSelection: options.modelSelection,
    refreshBranches: options.refreshBranches,
    persistWorkspaceState: options.persistWorkspaceState,
    selectComposerSource: options.selectComposerSource,
    runSync: options.runSync,
    runtimeSupervisor: options.runtimeSupervisor,
    setErrorMessage: options.setErrorMessage,
  })

  return {
    composerTarget,
    beginFollowup: (target: Parameters<typeof composerTarget.beginFollowup>[0]) => composerTarget.beginFollowup(target, () => branchMutations.canBeginFollowup.value),
    cancelFollowup: composerTarget.cancelFollowup,
    ...branchMutations,
    ...turnExecution,
    canSend: computed(() => turnExecution.canSend.value && !branchMutations.isMutatingBranch.value),
    send: (payload: Parameters<typeof turnExecution.send>[0]) => branchMutations.isMutatingBranch.value
      ? Promise.resolve(false)
      : turnExecution.send(payload),
  }
}
