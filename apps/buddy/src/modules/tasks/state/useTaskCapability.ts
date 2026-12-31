import type { LexoraDesktopApi } from '@buddy-electron/shared/desktopApi'
import type { BuddyCatalog } from '@buddy-shared/buddies/buddyApi'
import type { LocalConversation } from '@buddy-shared/conversation/conversationApi'
import type { BuddyPermissionMode } from '@buddy-shared/permissions/permissionMode'
import type { Ref } from 'vue'
import type { OpenTaskBranch, TaskCapability } from '../contracts'
import type { TaskIndexController } from './task-index/useTaskIndex'
import type { ModelProvidersStore } from '@/modules/models'
import type { ApplicationSettings } from '@/modules/settings'
import type { ChatBlockerKind } from '@/modules/tasks/model/status/typing'
import type { createUserQuestionInteractionState } from '@/modules/tasks/state/runs/useUserQuestions'
import type { RuntimeSupervisorStore } from '@/platform/runtime/useRuntimeSupervisorStore'
import { DEFAULT_DESKTOP_CHAT_WELCOME_ITEMS } from '@buddy-electron/shared/desktopApi'
import { BUDDY_DEFAULT_PERMISSION_MODE } from '@buddy-shared/permissions/permissionMode'
import { computed, readonly, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import {
  reconcileDismissedChatBlocker,
  resolveChatBlocker,
} from '@/modules/tasks/model/status/chatBlocker'
import { useActorInputTarget } from '@/modules/tasks/state/composer/useActorInputTarget'
import { useChatComposerInteractions } from '@/modules/tasks/state/composer/useChatComposerInteractions'
import { useComposerContextOptions } from '@/modules/tasks/state/composer/useComposerContextOptions'
import { useChatApprovals } from '@/modules/tasks/state/runs/useChatApprovals'
import { useChatExecution } from '@/modules/tasks/state/runs/useChatExecution'
import { useChatExecutionTree } from '@/modules/tasks/state/runs/useChatExecutionTree'
import { useChatRunSync } from '@/modules/tasks/state/runs/useChatRunSync'
import { useTaskContextUsage } from '@/modules/tasks/state/runs/useTaskContextUsage'
import { useUserQuestions } from '@/modules/tasks/state/runs/useUserQuestions'
import { useTaskSpaces } from '@/modules/tasks/state/task-index/useTaskSpaces'
import { resolveLocalChatErrorMessage } from '@/shared/lib/localChatError'
import { createSessionContextOptions } from '../model/composer/sessionContextOptions'
import { createDraftScopeKey } from '../model/drafts/draftScope'
import { resolveChatAgentTurnFailurePresentation } from '../model/transcript/chatAgentTurnDisclosure'
import { createHistoryInputRestorer } from './composer/restoreHistoryInput'
import { useChatConversations } from './conversations/useChatConversations'
import { useChatSession } from './conversations/useChatSession'
import { useConversationTree } from './conversations/useConversationTree'
import { useTaskMembers } from './conversations/useTaskMembers'
import { createDraftConflictResolver } from './drafts/matchedDraftRecovery'
import { matchesSubmittedDraft } from './drafts/submissionRecovery'
import { useChatDrafts } from './drafts/useChatDrafts'
import { useChatPermissionSettings } from './drafts/useChatPermissionSettings'
import { useTaskActorModel } from './drafts/useTaskActorModel'
import { useTaskDraftModelBinding } from './drafts/useTaskDraftModelBinding'
import { useTaskModelPersistence } from './drafts/useTaskModelPersistence'
import { useTaskModelSelection } from './drafts/useTaskModelSelection'
import { useTaskWorkspacePersistence } from './drafts/useTaskWorkspacePersistence'
import { useTaskClose } from './useTaskClose'
import { useTaskDraftEditor } from './useTaskDraftEditor'
import { useTaskInputCancellation } from './useTaskInputCancellation'
import { useTaskInputResources } from './useTaskInputResources'
import { useTaskLifecycle } from './useTaskLifecycle'

export interface UseTaskCapabilityOptions {
  questionInteraction?: ReturnType<typeof createUserQuestionInteractionState>
  buddyCatalog?: Readonly<Ref<BuddyCatalog | null>>
  index: TaskIndexController
  initialConversation?: LocalConversation | null
  prepareNewDraft?: () => Promise<void>
  initialTarget: { draftKey?: string, conversationId: string | null, branchId: string | null, spaceId: string | null }
  api: LexoraDesktopApi
  applicationSettings: ApplicationSettings
  modelProviders: ModelProvidersStore
  runtimeSupervisor: RuntimeSupervisorStore
  onDraftCommitted?: (draftId: string, conversationId: string) => void
  openBranch?: OpenTaskBranch
}

export function useTaskCapability(options: UseTaskCapabilityOptions): TaskCapability {
  const {
    api,
    applicationSettings,
    modelProviders,
    runtimeSupervisor,
  } = options
  const { chatModelCatalog } = modelProviders
  const taskModels = useTaskModelSelection(modelProviders)
  const taskIndexData = options.index.data
  const { conversations } = taskIndexData
  const chatSession = useChatSession()
  chatSession.hydrate({ activeConversationId: options.initialTarget.conversationId, activeBranchId: options.initialTarget.branchId, spaceId: options.initialTarget.spaceId })
  const {
    activeBranchId,
    activeConversationId,
    branches,
    spaceId,
  } = chatSession
  const errorMessage = shallowRef<string | null>(null)
  const dismissedChatBlockerKind = shallowRef<ChatBlockerKind | null>(null)
  const { language } = applicationSettings
  const welcomePreference = computed(() => (
    applicationSettings.config.value?.desktop.chat.welcome ?? 'random'
  ))
  const welcomeItems = computed(() => (
    applicationSettings.config.value?.desktop.chat.welcomeItems ?? [...DEFAULT_DESKTOP_CHAT_WELCOME_ITEMS]
  ))
  const welcomeEnabled = computed(() => applicationSettings.config.value?.desktop.chat.welcomeEnabled ?? true)
  const welcomeGreetingEnabled = computed(() => (
    applicationSettings.config.value?.desktop.chat.welcomeGreetingEnabled ?? true
  ))
  const welcomeCompanionEnabled = computed(() => (
    applicationSettings.config.value?.desktop.chat.welcomeCompanionEnabled ?? true
  ))
  const welcomeCompanionImage = computed(() => applicationSettings.config.value?.desktop.chat.welcomeCompanionImage ?? 'lexora')
  const { t } = useBuddyI18n(language)
  const taskMarks = options.index.index.marks
  function getRunTerminationMessage(errorCode: string | null) {
    const { messageKey } = resolveChatAgentTurnFailurePresentation(errorCode, null)
    return t(messageKey === 'desktop.chat.runFailed' ? 'desktop.chat.runTerminated' : messageKey)
  }
  const runSync = useChatRunSync({
    activeBranchId,
    activeConversationId,
    api: api.localChat,
    onError: setError,
  })
  const {
    approvals,
    changeSets,
    hasOlderMessages,
    isLoadingOlderMessages,
    messages,
    runEventBuckets,
    runSignalEvents,
    runOutputs,
    runs,
    timelineItems,
  } = runSync

  const conversationReady = computed(() => !runSync.isLoadingConversation.value && !runSync.conversationLoadFailed.value)
  const executionTree = useChatExecutionTree({
    conversationId: activeConversationId,
    branchId: activeBranchId,
    ready: computed(() => runtimeSupervisor.runtimeState.value.status === 'ready' && conversationReady.value),
    rootRunIds: computed(() => runs.value.map(run => run.id)),
    api: api.localChat.executions,
    onError: setError,
  })
  const questions = useUserQuestions({
    interaction: options.questionInteraction,
    api: api.localChat.questions,
    conversationId: activeConversationId,
    branchId: activeBranchId,
    ready: computed(() => runtimeSupervisor.runtimeState.value.status === 'ready'),
  })
  const hasAvailableProvider = computed(() => modelProviders.providers.value.some(
    provider => provider.enabled && provider.status === 'available',
  ))
  const hasAvailableModels = computed(() => chatModelCatalog.models.value.length > 0)
  const isModelUnavailable = computed(() =>
    taskModels.selectedModelId.value !== null && taskModels.selectedModel.value === null,
  )
  const chatBlocker = computed(() => resolveChatBlocker({
    hasAvailableProvider: hasAvailableProvider.value,
    hasAvailableModels: hasAvailableModels.value,
    hasSelectedModel: taskModels.selectedModel.value !== null,
    isModelUnavailable: isModelUnavailable.value,
    runtimeError: runtimeSupervisor.runtimeError.value,
    runtimeStatus: runtimeSupervisor.runtimeState.value.status,
  }))
  const visibleChatBlocker = computed(() => (
    chatBlocker.value?.kind === dismissedChatBlockerKind.value ? null : chatBlocker.value
  ))
  const draftScopeKey = computed(() => createDraftScopeKey({
    draftKey: options.initialTarget.draftKey,
    conversationId: activeConversationId.value,
    branchId: activeBranchId.value,
    spaceId: spaceId.value,
  }))
  let persistDraftChanges = () => {}
  let persistLocalDraftChanges = () => {}
  const defaultPermissionMode = computed(() => (
    applicationSettings.config.value?.desktop.chat.permissionMode ?? BUDDY_DEFAULT_PERMISSION_MODE
  ))
  const drafts = useChatDrafts({
    defaultPermissionMode,
    onChange: () => persistDraftChanges(),
    onLocalChange: () => persistLocalDraftChanges(),
    targetKey: draftScopeKey,
    defaultActorId: getDefaultActorId,
  })
  const { draftId } = drafts
  const draftBuddyId = computed(() => drafts.participants.value?.leaderId ?? null)
  const {
    activateDraftScope,
    activateGlobalDraft,
    activeConversation,
    applyConversation,
    listActiveOutline,
    openConversation,
    refreshBranches,
  } = useChatConversations({
    initialConversation: options.initialConversation,
    api: api.localChat,
    taskIndexData,
    clearError: () => errorMessage.value = null,
    onError: setError,
    persistWorkspaceState,
    restoreConversationModelSelection: restoreScopeModel,
    runSync,
    selectDefaultModel: restoreScopeModel,
    session: chatSession,
  })
  const taskSpaces = useTaskSpaces({
    activateDraftScope,
    index: options.index,
    draftId,
    onError: setError,
    persistWorkspaceState,
    spaceId,
    selectDefaultModel: restoreScopeModel,
  })
  const {
    activeSpace,
    createSpace,
    activateSpaceDraft,
  } = taskSpaces
  const { composerModelInputIssue, composerResources, isImportingResources, isLinuxWorkspace } = useTaskInputResources({
    activeSpace,
    api: api.localChat.composerResources,
    drafts,
    models: taskModels,
    onError: setError,
    onLimitExceeded: () => errorMessage.value = t('desktop.chat.attachmentLimit'),
    onLocalReferenceRejected: () => errorMessage.value = t('desktop.chat.localReferenceUnavailable'),
  })
  const actorInput = useActorInputTarget({
    content: drafts.content,
    scopeKey: drafts.targetKey,
    defaultActorId: computed(getDefaultActorId),
    followUpBehavior: computed(() => applicationSettings.config.value?.desktop.chat.followUpBehavior ?? 'steer'),
    tree: executionTree,
  })
  const { addressedActorId } = actorInput
  const actorModel = useTaskActorModel({
    activeConversation,
    api: api.localChat.conversations,
    buddyCatalog: options.buddyCatalog,
    actorId: actorInput.actorId,
    restoreModel: (selection) => {
      if (drafts.modelSelection.value === null)
        taskModels.restoreConversationModelSelection(selection)
    },
    onError: setError,
  })
  const draftModelBinding = useTaskDraftModelBinding({
    drafts,
    isModelCatalogReady: computed(() => !modelProviders.isLoadingModelCatalog.value && chatModelCatalog.models.value.length > 0),
    selection: taskModels,
    conversationModel: () => actorModel.modelSelection.value,
  })
  const activeRun = computed(() => {
    const actorId = actorInput.actorId.value
    const active = runs.value.filter(run => run.status === 'queued' || run.status === 'running')
    return actorId ? active.find(run => run.buddyId === actorId) ?? null : active.length === 1 ? active[0]! : null
  })
  const stopConversationChanges = api.localChat.conversations.onChanged((conversation) => {
    if (conversation.id !== activeConversationId.value)
      return
    applyConversation(conversation)
    chatSession.setSpaceId(conversation.spaceId)
    void refreshBranches().catch(setError)
  })
  const workspacePersistence = useTaskWorkspacePersistence({
    prepareNewDraft: options.prepareNewDraft,
    beforePersist: composerResources.whenAccepted,
    onDraftRestored: draftModelBinding.restoreOpenedDraft,
    initialModelSelection: draftModelBinding.initialModelSelection,
    api: api.localChat,
    drafts,
    getConversation: id => activeConversation.value?.id === id
      ? activeConversation.value
      : conversations.value.find(conversation => conversation.id === id) ?? null,
    onError: setError,
    session: chatSession,
  })
  persistDraftChanges = workspacePersistence.persistIfHydrated
  persistLocalDraftChanges = workspacePersistence.persistLocalChanges
  watch(spaceId, () => persistDraftChanges())
  function persistWorkspaceState() {
    return workspacePersistence.persist()
  }
  function restoreScopeModel(selection?: LocalConversation['modelSelection']) {
    draftModelBinding.restoreScope(selection)
  }
  function getDefaultActorId() {
    return activeConversation.value?.buddyId ?? draftBuddyId.value ?? options.buddyCatalog?.value?.defaultBuddyId ?? null
  }
  watch(addressedActorId, () => draftModelBinding.restoreScope(actorModel.modelSelection.value), { flush: 'sync' })
  watch(() => [activeConversation.value?.buddyId ?? draftBuddyId.value, draftId.value] as const, ([actorId, id], [previousActorId, previousId]) => {
    if (id === previousId && actorId !== previousActorId && !addressedActorId.value)
      drafts.setModelSelection(null)
  }, { flush: 'sync' })
  watch(activeSpace, (space, previous) => {
    if (!activeConversationId.value && previous && !previous.revokedAt && (!space || space.revokedAt))
      void activateGlobalDraft().catch(setError)
  })
  const taskMembers = useTaskMembers({
    api: api.localChat.conversations,
    conversationId: activeConversationId,
    leaderId: computed(() => getDefaultActorId()),
    ready: computed(() => runtimeSupervisor.runtimeState.value.status === 'ready' && workspacePersistence.restorationState.value === 'ready'),
    drafts,
    persist: persistWorkspaceState,
    language,
  })
  const { listContextOptions } = useComposerContextOptions({
    activeBranchId,
    activeConversationId,
    draftId,
    spaceId,
    sessionOptions: async (query, scope) => createSessionContextOptions({
      conversations: scope
        ? await api.localChat.conversations.list(101, { spaceId: scope.spaceId, query, excludeConversationId: activeConversationId.value ?? undefined })
        : query.trim() ? await api.localChat.conversations.list() : [],
      spaces: taskIndexData.spaces.value,
      activeConversationId: activeConversationId.value,
      query,
      scope,
      noSpaceTitle: t('desktop.chat.sessionReferencesNoSpace'),
      untitled: t('desktop.tasks.newTask'),
    }),
    listSources: api.localChat.composerResources.listSources,
    listSkills: api.localChat.skills.list,
    listBuddies: api.localChat.buddies.list,
    memberIds: taskMembers.memberIds,
  })
  const isSelectingBuddy = shallowRef(false)
  async function selectBuddy(buddyId: string) {
    if (isSelectingBuddy.value || !taskMembers.memberIds.value.includes(buddyId))
      return false
    const conversationId = activeConversationId.value
    const sourceDraftId = drafts.draftId.value
    if (!conversationId) {
      drafts.setParticipants({ leaderId: buddyId, actorIds: [...taskMembers.memberIds.value] })
      if (!addressedActorId.value)
        drafts.setModelSelection(null)
      draftModelBinding.restoreScope(actorModel.modelSelection.value)
      return persistWorkspaceState()
    }
    isSelectingBuddy.value = true
    try {
      const expectedRevision = activeConversation.value?.metadataRevision
      const conversation = await api.localChat.conversations.setBuddy(conversationId, buddyId, ...expectedRevision !== undefined ? [expectedRevision] as const : [])
      applyConversation(conversation)
      if (activeConversationId.value !== conversationId || drafts.draftId.value !== sourceDraftId)
        return true
      if (!addressedActorId.value)
        drafts.setModelSelection(null)
      draftModelBinding.restoreScope(actorModel.modelSelection.value)
      return true
    }
    catch (error) {
      setError(error)
      return false
    }
    finally { isSelectingBuddy.value = false }
  }
  watch(() => options.buddyCatalog?.value?.revision, () => draftModelBinding.restoreScope(actorModel.modelSelection.value))
  const currentTitle = computed(() => activeConversation.value?.title?.trim()
    || t('desktop.tasks.newTask'))
  const permissionSettingsState = useChatPermissionSettings({
    activeConversation,
    activeConversationId,
    activeRun,
    applyConversation,
    api: api.localChat.conversations,
    drafts,
    onError: setError,
    persistWorkspaceState,
  })
  const {
    approvalViews,
    resolveApproval,
    resolvingApprovalActions,
    resolvingApprovalIds,
  } = useChatApprovals({
    api: api.localChat,
    approvals: computed(() => activeConversation.value?.archivedAt ? [] : approvals.value),
    onError: setError,
    refresh: runSync.refreshActiveConversation,
  })
  const contextUsageTracker = useTaskContextUsage({
    ready: computed(() => conversationReady.value && workspacePersistence.restorationState.value === 'ready'),
    actorInput,
    executionTree,
    runs,
    activeBranchId,
    activeConversationId,
    approvalPolicy: permissionSettingsState.approvalPolicy,
    api: api.localChat.context,
    draftId,
    executionProfile: permissionSettingsState.executionProfile,
    models: chatModelCatalog.models,
    spaceId,
    runSignalEvents,
    runtimeState: runtimeSupervisor.runtimeState,
    selectedEffort: taskModels.selectedEffort,
    selectedModel: taskModels.selectedModel,
    selectedServiceTier: taskModels.selectedServiceTier,
  })
  const { contextUsage } = contextUsageTracker
  const composerInteractions = useChatComposerInteractions({ runs })
  const { selectChatModel, setChatEffort, setChatServiceTier, flushModelSelection, isUpdating: isUpdatingModel } = useTaskModelPersistence({
    target: actorModel.target,
    canUpdate: actorModel.canUpdate,
    persistTarget: actorModel.persistTarget,
    onPersisted: actorModel.refresh,
    activeConversationId,
    api: api.localChat.conversations,
    applyConversation,
    drafts,
    onError: setError,
    selection: taskModels,
  })
  const { isClosing, canUseRestoredDraft, prepareClose, cancelClose, flushDrafts } = useTaskClose({
    activeConversation,
    isImportingResources,
    persistence: workspacePersistence,
  })
  let disposed = false
  const execution = useChatExecution({
    activeConversation,
    branchActiveRun: computed(() => runs.value.find(run => run.status === 'queued' || run.status === 'running') ?? null),
    actorInput,
    getNewBuddyId: () => activeConversationId.value ? undefined : draftBuddyId.value ?? undefined,
    flushModelSelection,
    activeRun,
    approvalPolicy: permissionSettingsState.approvalPolicy,
    api: api.localChat,
    canSendDraft: computed(() => canUseRestoredDraft.value && !isSelectingBuddy.value && composerModelInputIssue.value === null),
    taskIndexData,
    session: chatSession,
    drafts,
    draftScopeKey: drafts.targetKey,
    draftChangedMessage: () => t('desktop.chat.draftChanged'),
    executionProfile: permissionSettingsState.executionProfile,
    getRunTerminationMessage,
    isUpdatingPermissionSettings: permissionSettingsState.isUpdating,
    language,
    persistWorkspaceState,
    modelSelection: taskModels,
    onActionCommandRunStarted: composerInteractions.trackActionCommand,
    onDraftCommitted: options.onDraftCommitted,
    ownsOwner: owner => workspacePersistence.ownsSubmission({ owner }),
    async confirmDelivery(id, delivery) {
      if (await workspacePersistence.finishSubmission(delivery) && !disposed
        && workspacePersistence.deliveryFlushed(delivery.previousSession, delivery.nextSession)) {
        await api.localChat.runtime.acknowledgeRecovery(id)
      }
    },
    openBranch: options.openBranch,
    refreshBranches,
    selectComposerSource: composerResources.selectSource,
    runSync,
    setErrorMessage: message => errorMessage.value = message,
    runtimeSupervisor,
    unavailableCommandMessage: () => t('desktop.chat.commandUnavailable'),
  })
  const {
    activateBranch,
    canMutateBranch,
    canSend,
    pendingQueueActions,
    cancelQueuedMessage,
    steerQueuedMessage,
    cancelEditUserMessage,
    editUserMessage,
    editingMessageId,
    isMutatingBranch,
    isSending,
    regenerateAssistant,
    send,
    submitEditedMessage,
  } = execution
  const queuedMessages = computed<typeof execution.queuedMessages.value>(() => {
    const items = execution.queuedMessages.value
    if (!items.length)
      return items
    const committedIds = new Set(messages.value.filter(message => message.role === 'user').map(message => message.id))
    const pending: (typeof items)[number][] = []
    for (const item of items) {
      if (!committedIds.has(item.id))
        pending.push(item)
    }
    return pending
  })
  const canUpdatePermissionSettings = computed(() => (
    !activeConversation.value?.archivedAt
    && permissionSettingsState.canUpdate.value
    && !isSending.value
    && !isMutatingBranch.value
  ))

  async function setPermissionMode(value: BuddyPermissionMode): Promise<boolean> {
    if (!canUpdatePermissionSettings.value)
      return false
    return permissionSettingsState.setPermissionMode(value)
  }

  const freshDraftId = options.prepareNewDraft ? options.initialTarget.draftKey : undefined
  const freshDraft = computed(() => !!freshDraftId && !activeConversationId.value && drafts.draftId.value === freshDraftId)
  const lifecycle = useTaskLifecycle({
    fresh: !!freshDraftId,
    api: api.localChat,
    activeConversation,
    clearError: () => errorMessage.value = null,
    onError: setError,
    refreshBranches,
    runSync,
    session: chatSession,
    taskIndex: taskIndexData,
    taskModels,
    restoreScopeModel: draftModelBinding.restoreScope,
    workspacePersistence,
  })

  watch(chatBlocker, (value) => {
    dismissedChatBlockerKind.value = reconcileDismissedChatBlocker(
      dismissedChatBlockerKind.value,
      value,
    )
  })

  const draftEditor = useTaskDraftEditor({
    drafts,
    draftScopeKey,
    resources: composerResources,
    lifecycle,
    restorationState: workspacePersistence.restorationState,
    freshDraft,
    isClosing,
    onError: setError,
  })

  const { cancelActiveRun, stoppingRunId } = useTaskInputCancellation({
    actorInput,
    api: api.localChat.executions,
    draftScopeKey,
    execution,
    isClosing,
    onError: setError,
  })

  function setError(error: unknown) {
    errorMessage.value = resolveLocalChatErrorMessage(error, language.value)
  }

  function dispose() {
    disposed = true
    stopConversationChanges()
    composerResources.dispose()
    lifecycle.dispose()
    workspacePersistence.dispose()
    draftModelBinding.dispose()
    actorModel.dispose()
    taskModels.dispose()
    contextUsageTracker.dispose()
    runSync.dispose()
  }

  const submissionRecovery: TaskCapability['submissionRecovery'] = {
    pendingId: computed(() => execution.composerTarget.pending.value?.id ?? null),
    setLegacy: execution.composerTarget.setLegacy,
    settle: execution.composerTarget.settle,
    finishStored: workspacePersistence.finishStored,
    async apply(submission, canFollow, current) {
      const { sourceKey, destinationKey, receipt, scope, target } = submission
      // Reading mode exposes the pane before its journal is ready. Never retire
      // a snapshot while that same pane is still loading it from disk.
      if ((drafts.targetKey.value === sourceKey || drafts.targetKey.value === destinationKey)
        && workspacePersistence.restorationState.value === 'restoring') {
        await workspacePersistence.restore()
        if (disposed || (current && !current()))
          return false
      }
      const source = drafts.findSnapshot(sourceKey)
      if (source?.draftId !== receipt.draftId) {
        const destination = drafts.findSnapshot(destinationKey)
        if (destination?.draftId !== receipt.draftId || destination.revision !== receipt.committedRevision)
          return true
        if (disposed || !workspacePersistence.ownsSubmission(submission))
          return false
        await workspacePersistence.flushLocalChanges()
        return !disposed
      }
      if (disposed || !workspacePersistence.ownsSubmission(submission))
        return false
      if (source.revision === receipt.committedRevision)
        return workspacePersistence.finishSubmission(submission)
      if (source.revision !== null && source.revision > receipt.committedRevision) {
        await workspacePersistence.flushLocalChanges()
        return !disposed
      }
      const active = execution.composerTarget.inFlight(submission.commandId)
      if (!matchesSubmittedDraft(submission, source) || (!active && (isSending.value || isMutatingBranch.value || isClosing.value)))
        return false
      if (scope.kind === 'task' && !activeConversationId.value && spaceId.value !== scope.spaceId)
        return true
      const pending = execution.composerTarget.pending.value
      const original = active?.draft ?? (pending?.id === submission.id ? pending.draft : undefined)
      const follow = drafts.targetKey.value === sourceKey && canFollow()
        && (scope.kind === 'task' || !!original)
      execution.composerTarget.complete(receipt, destinationKey, sourceKey, original)
      const committed = drafts.findSnapshot(destinationKey)
      if (committed?.draftId !== receipt.draftId || committed.revision !== receipt.committedRevision)
        return false
      active?.take()
      if (follow && destinationKey !== sourceKey)
        chatSession.acceptTurn(target.conversationId, target.branchId)
      if (activeConversationId.value === target.conversationId && activeBranchId.value === target.branchId) {
        if (submission.method === 'chat.queue.enqueue')
          void execution.refreshQueue().catch(() => {})
        if (destinationKey !== sourceKey) {
          // A receipt has no turn projection. A scheduled refresh only updates
          // an already selected branch, so open its first page explicitly.
          void runSync.refreshActiveConversation()
          void refreshBranches().catch(() => {})
        }
        else {
          runSync.scheduleRefresh(target)
        }
      }
      return workspacePersistence.finishSubmission(submission)
    },
  }

  function dismissChatBlocker() {
    if (visibleChatBlocker.value?.dismissible)
      dismissedChatBlockerKind.value = visibleChatBlocker.value.kind
  }

  async function startTask(spaceId: string | null): Promise<void> {
    if (spaceId === null) {
      await activateGlobalDraft()
      return
    }
    await activateSpaceDraft(spaceId)
  }

  const index = { ...options.index.index, createSpace }

  const session = {
    navigationVersion: chatSession.generation,
    activeSpace: readonly(activeSpace),
    activeTask: readonly(activeConversation),
    activeTaskId: readonly(activeConversationId),
    currentTitle: readonly(currentTitle),
    openTask: openConversation,
    spaceId: readonly(spaceId),
    startTask,
  } as const

  const chatWorkspaceSession = {
    selectedBuddyId: computed(() => getDefaultActorId()),
    members: taskMembers,
    isSelectingBuddy: readonly(isSelectingBuddy),
    selectBuddy,
    activeBranchId: readonly(activeBranchId),
    activeConversation: readonly(activeConversation),
    activeConversationId: readonly(activeConversationId),
    activeSpace: readonly(activeSpace),
    currentTitle: readonly(currentTitle),
    listActiveOutline,
    openConversation,
    spaceId: readonly(spaceId),
  } as const

  const tree = useConversationTree({
    api: api.localChat.conversations,
    onRunEvent: api.localChat.chat.onRunEvent,
    getRun: api.localChat.runs.get,
    conversationId: activeConversationId,
    branchId: activeBranchId,
    ready: computed(() => runtimeSupervisor.runtimeState.value.status === 'ready'),
    language,
  })
  const workspace = {
    executionTree,
    questions,
    marks: taskMarks,
    tree,
    context: {
      getChangeOverview: api.localChat.changes.overview,
      files: api.localChat.spaces,
      getNodeDetail: api.localChat.conversations.getNodeDetail,
      getChangeSet: api.localChat.changes.get,
      readArtifactText: api.localChat.artifacts.readText,
      resolveTaskFile: api.localChat.taskFiles.resolve,
    },
    composer: {
      restoreHistoryInput: createHistoryInputRestorer({
        scope: () => execution.composerTarget.current.value,
        draftId: () => draftId.value,
        memberIds: () => taskMembers.memberIds.value,
        conversations: api.localChat.conversations,
        selectSource: composerResources.selectSource,
      }),
      target: execution.composerTarget.current,
      ...draftEditor,
      contextUsage: readonly(contextUsage),
      dismissInteraction: composerInteractions.dismissInteraction,
      isLinuxWorkspace,
      canUpdatePermissionSettings: readonly(canUpdatePermissionSettings),
      isUpdatingPermissionSettings: permissionSettingsState.isUpdating,
      interaction: composerInteractions.interaction,
      listContextOptions,
      async setDeepSearch(deepSearch: boolean) {
        if (!await applicationSettings.updateSettings({ desktop: { chat: { deepSearch } } }))
          errorMessage.value = t('desktop.settings.saveFailed')
      },
      models: chatModelCatalog.models,
      isLoadingModel: actorModel.isLoading,
      isUpdatingModel,
      providers: chatModelCatalog.providers,
      selectedEffort: taskModels.selectedEffort,
      selectedModel: taskModels.selectedModel,
      selectedModelId: taskModels.selectedModelId,
      selectedServiceTier: taskModels.selectedServiceTier,
      selectModel: selectChatModel,
      setSelectedEffort: setChatEffort,
      setSelectedServiceTier: setChatServiceTier,
      permissionMode: permissionSettingsState.permissionMode,
      setPermissionMode,
    },
    execution: {
      isActorInput: computed(() => actorInput.mailboxTarget.value !== null),
      inputExecution: actorInput.execution,
      inputDelivery: actorInput.delivery,
      activeRun: readonly(activeRun),
      approvalViews: readonly(approvalViews),
      canBeginFollowup: execution.canBeginFollowup,
      canMutateBranch: readonly(canMutateBranch),
      canNavigateBranches: execution.canNavigateBranches,
      canSend: readonly(canSend),
      queuedMessages,
      queueRecipientNames: computed(() => new Map([
        ...executionTree.records.value.map(record => [record.buddyId, record.buddyName] as const),
        ...(options.buddyCatalog?.value?.buddies ?? []).map(buddy => [buddy.id, buddy.name] as const),
      ])),
      pendingQueueActions,
      cancelQueuedMessage,
      steerQueuedMessage,
      cancelActiveRun,
      cancelEditUserMessage,
      editUserMessage,
      beginFollowup: execution.beginFollowup,
      cancelFollowup: execution.cancelFollowup,
      checkingSubmission: execution.composerTarget.checkingSubmission,
      blockedSubmission: execution.composerTarget.blockedSubmission,
      editingMessageId,
      isMutatingBranch: readonly(isMutatingBranch),
      isSending: readonly(isSending),
      submissionRevision: execution.submissionRevision,
      stoppingRunId,
      regenerateAssistant,
      resolveApproval,
      resolvingApprovalActions: readonly(resolvingApprovalActions),
      resolvingApprovalIds: readonly(resolvingApprovalIds),
      send,
      submitEditedMessage,
    },
    language,
    session: chatWorkspaceSession,
    welcomePreference: readonly(welcomePreference),
    welcomeItems: readonly(welcomeItems),
    welcomeEnabled: readonly(welcomeEnabled),
    welcomeGreetingEnabled: readonly(welcomeGreetingEnabled),
    welcomeCompanionEnabled: readonly(welcomeCompanionEnabled),
    welcomeCompanionImage: readonly(welcomeCompanionImage),
    restoration: {
      freshDraft,
      state: workspacePersistence.restorationState,
      conflict: workspacePersistence.restorationConflict,
      restore: lifecycle.refreshRuntimeDependentState,
      resolveConflict: createDraftConflictResolver({
        conflict: workspacePersistence.restorationConflict,
        resolve: workspacePersistence.resolveConflict,
        runtime: api.localChat.runtime,
        source: () => ({ conversationId: activeConversationId.value, branchId: activeBranchId.value, spaceId: spaceId.value }),
        onError: setError,
      }),
    },
    status: {
      isClosing,
      canRestartRuntime: runtimeSupervisor.canRestartRuntime,
      dismissChatBlocker,
      dismissError: () => { errorMessage.value = null },
      errorMessage: readonly(errorMessage),
      isLoading: computed(() => lifecycle.isLoading.value || runSync.isLoadingConversation.value),
      conversationLoadFailed: runSync.conversationLoadFailed,
      retryConversation: lifecycle.retryConversation,
      restartRuntime: runtimeSupervisor.restartRuntime,
      runtimeError: runtimeSupervisor.runtimeError,
      runtimeState: runtimeSupervisor.runtimeState,
      visibleChatBlocker: readonly(visibleChatBlocker),
    },
    transcript: {
      activateBranch,
      refreshBranches,
      branches: readonly(branches),
      changeSets: readonly(changeSets),
      hasNewerMessages: runSync.hasNewerMessages,
      hasOlderMessages: readonly(hasOlderMessages),
      isLoadingOlderMessages: readonly(isLoadingOlderMessages),
      loadActivityDetail: runSync.loadActivityDetail,
      seekMessage: runSync.seekMessage,
      showLatest: runSync.showLatest,
      loadNewerMessages: runSync.loadNewerMessages,
      loadOlderMessages: runSync.loadOlderMessages,
      messages: readonly(messages),
      runEventBuckets: readonly(runEventBuckets),
      runSignalEvents: readonly(runSignalEvents),
      runOutputs: readonly(runOutputs),
      runs: readonly(runs),
      latestItemId: runSync.latestItemId,
      timelineItems: readonly(timelineItems),
    },
  } as const

  return {
    submissionRecovery,
    contextTarget: contextUsageTracker.target,
    prepareClose: () => prepareClose(execution, draftEditor),
    cancelClose,
    dispose,
    flushDrafts,
    index,
    initialize: lifecycle.initialize,
    language,
    refreshRuntimeDependentState: lifecycle.refreshRuntimeDependentState,
    session,
    workspace,
  }
}

export type { TaskCapability, TaskChatWorkspace } from '../contracts'
