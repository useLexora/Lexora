import type { Ref } from 'vue'
import type { BuddyChatMessageListHandle } from '../transcript/chatMessageViewport'
import type { ChatWorkspaceProps } from './typing'
import { computed, shallowRef, watch } from 'vue'
import { selectDesktopChatWelcomeVariant } from '@/shared/branding/welcome/desktopChatWelcomeVariants'
import { useChatViewport } from './useChatViewport'

export function useChatWorkspace(
  props: Readonly<ChatWorkspaceProps>,
  messageList: Readonly<Ref<BuddyChatMessageListHandle | null>>,
) {
  const workspace = computed(() => props.workspace)
  const execution = computed(() => workspace.value.execution)
  const session = computed(() => workspace.value.session)
  const status = computed(() => workspace.value.status)
  const transcript = computed(() => workspace.value.transcript)
  const isEmpty = computed(() => session.value.activeConversationId.value === null)
  const welcomeVariant = shallowRef(selectDesktopChatWelcomeVariant(workspace.value.welcomePreference.value, workspace.value.welcomeItems.value))
  const isLoading = computed(() => status.value.isLoading.value)
  const contentUnavailable = computed(() => isLoading.value || status.value.conversationLoadFailed.value)
  const viewport = useChatViewport({
    readingPositions: props.readingPositions,
    activeBranchId: computed(() => session.value.activeBranchId.value),
    activeConversationId: computed(() => session.value.activeConversationId.value),
    revealMessageId: computed(() => props.revealTarget?.messageId ?? null),
    get onRevealed() { return props.revealTarget?.onRevealed },
    get searchQuery() { return props.revealTarget?.searchQuery },
    resultIntent: computed(() => {
      const intent = props.resultIntent
      const location = intent?.location
      return props.active !== false && props.viewMode !== 'canvas' && location && location.branchId === session.value.activeBranchId.value
        && (!location.viewId || location.viewId === props.viewId)
        ? intent
        : null
    }),
    hasOlderMessages: computed(() => transcript.value.hasOlderMessages.value),
    isLoading: contentUnavailable,
    isLoadingOlderMessages: computed(() => transcript.value.isLoadingOlderMessages.value),
    list: messageList,
    loadOlderMessages: () => transcript.value.loadOlderMessages(),
    hasNewerMessages: computed(() => transcript.value.hasNewerMessages?.value ?? false),
    loadNewerMessages: () => transcript.value.loadNewerMessages(),
    seekMessage: (id, current) => transcript.value.seekMessage(id, current),
    showLatest: () => transcript.value.showLatest?.(),
    timelineItems: computed(() => transcript.value.timelineItems.value),
  })

  function regenerateAssistant(sourceRunId: string) {
    return execution.value.regenerateAssistant(sourceRunId, (turn) => {
      viewport.prepareTurnReplacement(turn.run.triggeringMessageId, turn.branchId)
    })
  }

  watch(() => execution.value.canMutateBranch.value, (canMutate) => {
    if (canMutate)
      viewport.finishTurnReplacement()
  }, { flush: 'post' })

  watch(() => [execution.value, execution.value.submissionRevision.value] as const, ([current, revision], [previous, previousRevision]) => {
    if (current === previous && revision !== previousRevision)
      viewport.resetToTail()
  }, { flush: 'sync' })

  watch(() => [
    session.value.activeConversationId.value,
    workspace.value.welcomePreference.value,
    JSON.stringify(workspace.value.welcomeItems.value),
  ] as const, ([conversationId, preference, items], [previousId, previousPreference, previousItems]) => {
    if (conversationId === null
      && (previousId !== null || preference !== previousPreference || items !== previousItems)) {
      welcomeVariant.value = selectDesktopChatWelcomeVariant(preference, workspace.value.welcomeItems.value)
    }
  })

  const language = computed(() => workspace.value.language.value)
  const transcriptBindings = computed(() => {
    const currentSession = session.value
    const currentTranscript = transcript.value
    const currentExecution = execution.value
    const activeBranchId = currentSession.activeBranchId.value
    const conversationId = currentSession.activeConversationId.value
    if (!activeBranchId || !conversationId)
      return null
    return {
      activeBranchId,
      conversationId,
      actionsDisabled: !currentExecution.canMutateBranch.value,
      branchNavigationDisabled: !currentExecution.canNavigateBranches.value || status.value.isClosing.value,
      editingMessageId: currentExecution.editingMessageId.value,
      branches: currentTranscript.branches.value,
      changeSets: currentTranscript.changeSets.value,
      hasOlderMessages: currentTranscript.hasOlderMessages.value,
      isLoadingOlderMessages: currentTranscript.isLoadingOlderMessages.value,
      isRestoringPosition: viewport.isRestoringPosition.value,
      language: language.value,
      loadOutlineMessages: currentSession.listActiveOutline,
      runEventBuckets: currentTranscript.runEventBuckets.value,
      runOutputs: currentTranscript.runOutputs.value,
      runs: currentTranscript.runs.value,
      showReturnToLatest: viewport.showReturnToLatest.value,
      latestItemId: currentTranscript.latestItemId?.value,
      timelineItems: currentTranscript.timelineItems.value,
      userQuestions: workspace.value.questions.records.value,
    }
  })

  return { contentUnavailable, isEmpty, isLoading, language, regenerateAssistant, transcriptBindings, viewport, welcomeVariant }
}
