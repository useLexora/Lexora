import type { LexoraDesktopApi } from '@buddy-electron/shared/desktopApi'
import type { BuddyCatalog } from '@buddy-shared/buddies/buddyApi'
import type { LocalConversation } from '@buddy-shared/conversation/conversationApi'
import type { BuddyPermissionMode } from '@buddy-shared/permissions/permissionMode'
import type { ProductRecoveryEditTarget } from '@buddy-shared/runtime/productRecovery'
import type { JSONContent } from '@tiptap/core'
import type { Ref } from 'vue'
import type { OpenTaskBranch, TaskCapability } from '../contracts'
import type { TaskIndexController } from './task-index/useTaskIndex'
import type { ModelProvidersStore } from '@/modules/models'
import type { ApplicationSettings } from '@/modules/settings'
import type { ChatBlockerKind } from '@/modules/tasks/model/status/typing'
import type { createUserQuestionInteractionState } from '@/modules/tasks/state/runs/useUserQuestions'
import type { RuntimeSupervisorStore } from '@/platform/runtime/useRuntimeSupervisorStore'
import { DEFAULT_DESKTOP_CHAT_WELCOME_ITEMS } from '@buddy-electron/shared/desktopApi'
import { hasBuddyUserContent } from '@buddy-shared/conversation/buddyUserContent'
import { BUDDY_DEFAULT_PERMISSION_MODE } from '@buddy-shared/permissions/permissionMode'
import { linuxWorkspaceOf } from '@buddy-shared/spaces/linuxWorkspace'
import { until } from '@vueuse/core'
import { computed, readonly, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { getChatComposerResourceIds } from '@/modules/prompt-input'
import { resolveChatComposerModelInputIssue } from '@/modules/tasks/model/composer/chatComposerModelCapability'
import {
  reconcileDismissedChatBlocker,
  resolveChatBlocker,
} from '@/modules/tasks/model/status/chatBlocker'
import { useActorInputTarget } from '@/modules/tasks/state/composer/useActorInputTarget'
import { useChatComposerInteractions } from '@/modules/tasks/state/composer/useChatComposerInteractions'
import { useComposerContextOptions } from '@/modules/tasks/state/composer/useComposerContextOptions'
import { useComposerResources } from '@/modules/tasks/state/composer/useComposerResources'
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
import { createHistoryInputRestorer } from './composer/restoreHistoryInput'
import { useChatConversations } from './conversations/useChatConversations'
import { useChatSession } from './conversations/useChatSession'
import { useConversationTree } from './conversations/useConversationTree'
import { useTaskMembers } from './conversations/useTaskMembers'
import { createDraftConflictResolver } from './drafts/matchedDraftRecovery'
import { useChatDrafts } from './drafts/useChatDrafts'
import { useChatPermissionSettings } from './drafts/useChatPermissionSettings'
import { useTaskActorModel } from './drafts/useTaskActorModel'
import { useTaskDraftModelBinding } from './drafts/useTaskDraftModelBinding'

import { useTaskModelPersistence } from './drafts/useTaskModelPersistence'
import { useTaskModelSelection } from './drafts/useTaskModelSelection'
import { useTaskWorkspacePersistence } from './drafts/useTaskWorkspacePersistence'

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
  const isSelectingFiles = shallowRef(false)
  const isClosing = shallowRef(false)
  const cancellingInput = shallowRef<{ runId: string, scopeKey: string } | null>(null)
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
  const getRunTerminationMessage = (errorCode: string | null) =>
    errorCode === 'SESSION_STORAGE_UNAVAILABLE'
      ? t('desktop.chat.sessionStorageUnavailable')
      : t('desktop.chat.runTerminated')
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

  const executionTree = useChatExecutionTree({
    conversationId: activeConversationId,
    branchId: activeBranchId,
    ready: computed(() => runtimeSupervisor.runtimeState.value.status === 'ready' && !runSync.isLoadingConversation.value),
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
  const { composerContent, draft, draftId } = drafts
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
  const isLinuxWorkspace = computed(() => Boolean(linuxWorkspaceOf(activeSpace.value)))
  const composerResources = useComposerResources({
    api: api.localChat.composerResources,
    isLinuxWorkspace,
    onLocalReferenceRejected: () => errorMessage.value = t('desktop.chat.localReferenceUnavailable'),
    draftId,
    getReferencedIds: drafts.resourceIdsForDraft,
    onError: setError,
    onLimitExceeded: () => errorMessage.value = t('desktop.chat.attachmentLimit'),
    onRejected: drafts.rejectResources,
  })
  watch([draftId, () => getChatComposerResourceIds(composerContent.value as JSONContent | null).join('\0')], ([id, references]) => {
    if (references)
      void composerResources.restore(id).catch(setError)
  }, { immediate: true })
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
        : await api.localChat.conversations.list(),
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
    ready: computed(() => !runSync.isLoadingConversation.value && workspacePersistence.restorationState.value === 'ready'),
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
  const composerModelInputIssue = computed(() => resolveChatComposerModelInputIssue({
    isLinuxWorkspace: isLinuxWorkspace.value,
    hasSessionReferences: Boolean(drafts.content.value.sessionReferences?.length),
    model: taskModels.selectedModel.value,
    modelSelection: taskModels.currentSelection(),
    resourceIds: getChatComposerResourceIds(composerContent.value as JSONContent),
    resources: composerResources.resources.value,
  }))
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
  const execution = useChatExecution({
    activeConversation,
    branchActiveRun: computed(() => runs.value.find(run => run.status === 'queued' || run.status === 'running') ?? null),
    actorInput,
    getNewBuddyId: () => activeConversationId.value ? undefined : draftBuddyId.value ?? undefined,
    flushModelSelection,
    activeRun,
    approvalPolicy: permissionSettingsState.approvalPolicy,
    api: api.localChat,
    canSendDraft: computed(() => !activeConversation.value?.archivedAt && !isSelectingBuddy.value && !isClosing.value && workspacePersistence.restorationState.value === 'ready' && composerModelInputIssue.value === null),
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
    cancelActiveRun,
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

  async function selectAttachments() {
    if (isClosing.value)
      return
    const source = drafts.load(draftScopeKey.value)
    await lifecycle.initialLoad
    if (draftId.value !== source.draftId || !drafts.isEditorSessionCurrent(source))
      return
    isSelectingFiles.value = true
    try {
      const resourceIds = await composerResources.selectFiles(source.draftId)
      if (resourceIds.length)
        drafts.appendResourcePanel(source.draftId, resourceIds, source.editorSessionId)
    }
    catch (error) {
      setError(error)
    }
    finally {
      isSelectingFiles.value = false
    }
  }

  async function cancelInputWork() {
    if (execution.composerTarget.followup.value)
      return
    const record = actorInput.execution.value
    const target = actorInput.target.value
    if (!target || record?.kind !== 'actor_child') {
      await cancelActiveRun()
      return
    }
    if (!record.canCancel || cancellingInput.value)
      return
    const pending = { runId: target.runId, scopeKey: draftScopeKey.value }
    cancellingInput.value = pending
    try {
      await api.localChat.executions.cancel(target)
    }
    catch (error) {
      if (!isClosing.value && draftScopeKey.value === pending.scopeKey)
        setError(error)
    }
    finally {
      cancellingInput.value = null
    }
  }

  function setError(error: unknown) {
    errorMessage.value = resolveLocalChatErrorMessage(error, language.value)
  }

  function dispose() {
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

  function flushDrafts(): Promise<boolean> {
    return workspacePersistence.flushPending()
  }

  async function prepareClose(): Promise<boolean> {
    isClosing.value = true
    await until(() => isSending.value || execution.isWritingBranch.value || isSelectingFiles.value).toBe(false)
    if (!await flushDrafts()) {
      isClosing.value = false
      return false
    }
    await until(() => composerResources.resources.value.some(entry => entry.resource.state === 'importing')).toBe(false)
    const saved = await flushDrafts()
    if (!saved)
      isClosing.value = false
    return saved
  }

  async function openSavedEdit(target: ProductRecoveryEditTarget, isFocused: () => boolean) {
    const { conversationId, branchId, userMessageId } = target
    const generation = chatSession.generation()
    await lifecycle.initialLoad
    const canOpen = () => isFocused() && chatSession.isCurrent(generation, conversationId, branchId)
      && workspacePersistence.restorationState.value === 'ready' && !isClosing.value
      && !activeConversation.value?.archivedAt && !isSending.value && !isMutatingBranch.value
    if (!canOpen())
      return false
    const [draft, hasSource] = await Promise.all([
      api.localChat.composerDrafts.get(target.draftId),
      messages.value.some(message => message.id === userMessageId && message.role === 'user')
      || api.localChat.conversations.getNodeDetail({ conversationId, branchId, kind: 'question', messageId: userMessageId })
        .then(detail => detail.items.some(item => item.kind === 'message' && item.id === userMessageId && item.role === 'user')),
    ])
    return canOpen() && hasSource && draft.draftId === target.draftId && String(draft.revision) === target.revision
      && draft.scope.kind === 'message_edit' && draft.scope.conversationId === conversationId
      && draft.scope.branchId === branchId && draft.scope.userMessageId === userMessageId && drafts.openSavedEdit(draft)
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
      content: computed(() => structuredClone(drafts.content.value)),
      hasUnsentContent: computed(() => hasBuddyUserContent(drafts.content.value) || composerResources.resources.value.length > 0),
      composerContent,
      contextUsage: readonly(contextUsage),
      dismissInteraction: composerInteractions.dismissInteraction,
      draft: readonly(draft),
      draftId: readonly(draftId),
      editorKey: readonly(drafts.editorKey),
      resources: composerResources.resources,
      isLinuxWorkspace,
      rejectedResourceIds: composerResources.rejectedIds,
      beginImport: (files: readonly File[], origin?: 'file' | 'clipboard') => !isClosing.value && lifecycle.hasCompletedInitialLoad.value ? composerResources.begin(files, origin) : [],
      importPastedText: (text: string) => !isClosing.value && lifecycle.hasCompletedInitialLoad.value ? composerResources.importText(text) : Promise.resolve(null),
      readResourceText: composerResources.readText,
      selectSource: composerResources.selectSource,
      importFileSnapshot: (file: File) => !isClosing.value && lifecycle.hasCompletedInitialLoad.value ? composerResources.importFileSnapshot(file) : Promise.resolve(null),
      retryResource: composerResources.retry,
      canUpdatePermissionSettings: readonly(canUpdatePermissionSettings),
      isUpdatingPermissionSettings: permissionSettingsState.isUpdating,
      isSelectingFiles: readonly(isSelectingFiles),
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
      selectAttachments,
      selectModel: selectChatModel,
      setSelectedEffort: setChatEffort,
      setSelectedServiceTier: setChatServiceTier,
      permissionMode: permissionSettingsState.permissionMode,
      setPermissionMode,
      updateComposerContent: (text: string, content: JSONContent | null) => {
        if (!isClosing.value && (workspacePersistence.restorationState.value === 'ready' || (freshDraft.value && workspacePersistence.restorationState.value === 'restoring')))
          drafts.updateComposerContent(text, content)
      },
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
      cancelActiveRun: cancelInputWork,
      cancelEditUserMessage,
      editUserMessage,
      beginFollowup: execution.beginFollowup,
      cancelFollowup: execution.cancelFollowup,
      editRecovery: execution.editRecovery,
      editingMessageId,
      isMutatingBranch: readonly(isMutatingBranch),
      isSending: readonly(isSending),
      submissionRevision: execution.submissionRevision,
      stoppingRunId: computed(() => cancellingInput.value?.scopeKey === draftScopeKey.value
        && cancellingInput.value.runId === actorInput.target.value?.runId
        ? cancellingInput.value.runId
        : execution.stoppingRunId.value),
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
      openSavedEdit,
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
      isClosing: readonly(isClosing),
      canRestartRuntime: runtimeSupervisor.canRestartRuntime,
      dismissChatBlocker,
      dismissError: () => { errorMessage.value = null },
      errorMessage: readonly(errorMessage),
      isLoading: computed(() => lifecycle.isLoading.value || runSync.isLoadingConversation.value),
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
    contextTarget: contextUsageTracker.target,
    prepareClose,
    cancelClose: () => isClosing.value = false,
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
