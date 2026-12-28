import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { LocalConversation } from '@buddy-shared/conversation/conversationApi'
import type { Ref } from 'vue'
import type { ChatSession } from './conversations/useChatSession'
import type { TaskModelSelection } from './drafts/typing'
import type { useTaskWorkspacePersistence } from './drafts/useTaskWorkspacePersistence'
import type { TaskRunSync } from './runs/useChatRunSync'
import type { TaskIndexData } from './task-index/useTaskIndexData'
import { onScopeDispose, readonly, shallowRef } from 'vue'
import { SNAPSHOT_RECONCILIATION_EVENT_TYPES } from './runs/useChatRunSync'

interface TaskLifecycleOptions {
  fresh?: boolean
  api: LocalChatApi
  activeConversation: Readonly<Ref<LocalConversation | null>>
  clearError: () => void
  onError: (error: unknown) => void
  refreshBranches: () => Promise<void>
  runSync: Pick<TaskRunSync, 'clearConversationState' | 'handleRunEvent' | 'refreshActiveConversation' | 'scheduleRefresh'>
  session: ChatSession
  taskIndex: Pick<TaskIndexData, 'initialize'>
  taskModels: Pick<TaskModelSelection, 'currentSelection'>
  restoreScopeModel: (fallback: LocalConversation['modelSelection']) => void
  workspacePersistence: Pick<ReturnType<typeof useTaskWorkspacePersistence>, 'restorationState' | 'restore'>
}

interface RunLookup {
  scope?: { conversationId: string, branchId: string }
  expiry?: ReturnType<typeof setTimeout>
}

const RUN_SCOPE_TTL_MS = 1000
const taskEvents = new WeakMap<LocalChatApi, ReturnType<typeof createTaskEvents>>()

function createTaskEvents(api: LocalChatApi) {
  const tasks = new Set<TaskLifecycleOptions['runSync']>()
  const sourceRevisions = new Map<string, number>()
  const lookups = new Map<string, RunLookup>()

  function reset() {
    for (const lookup of lookups.values())
      clearTimeout(lookup.expiry)
    lookups.clear()
  }

  function refresh(scope?: { conversationId: string, branchId?: string }) {
    for (const task of tasks)
      task.scheduleRefresh(scope)
  }

  function refreshCommittedContent(event: { sourceId: string, revision: number, conversationId: string, branchId?: string }) {
    if ((sourceRevisions.get(event.sourceId) ?? 0) >= event.revision)
      return
    sourceRevisions.set(event.sourceId, event.revision)
    if (sourceRevisions.size > 16)
      sourceRevisions.delete(sourceRevisions.keys().next().value!)
    refresh(event)
  }

  async function refreshUnknownRun(runId: string) {
    const prior = lookups.get(runId)
    if (prior) {
      if (prior.scope)
        refresh(prior.scope)
      return
    }
    const lookup: RunLookup = {}
    lookups.set(runId, lookup)
    for (let attempt = 0; attempt < 2; attempt++) {
      const run = await api.runs.get(runId).catch(() => null)
      if (lookups.get(runId) !== lookup)
        return
      if (run?.id !== runId)
        continue
      lookup.scope = { conversationId: run.conversationId, branchId: run.branchId }
      lookup.expiry = setTimeout(() => lookups.delete(runId), RUN_SCOPE_TTL_MS)
      refresh(lookup.scope)
      return
    }
    lookups.delete(runId)
    refresh()
  }

  const stopRun = api.chat.onRunEvent((event) => {
    let known = false
    for (const task of tasks) {
      if (task.handleRunEvent(event))
        known = true
    }
    if (!known && SNAPSHOT_RECONCILIATION_EVENT_TYPES.has(event.type))
      void refreshUnknownRun(event.runId)
  })
  const stopTimeline = api.conversations.onTimelineChanged(refreshCommittedContent)
  const stopArtifacts = api.artifacts.onChanged(refreshCommittedContent)
  const stopChanges = api.changes.onChanged(refreshCommittedContent)
  return {
    tasks,
    reset,
    dispose() {
      reset()
      stopRun()
      stopTimeline()
      stopArtifacts()
      stopChanges()
      taskEvents.delete(api)
    },
  }
}

export function useTaskLifecycle(options: TaskLifecycleOptions) {
  const events = taskEvents.get(options.api) ?? createTaskEvents(options.api)
  taskEvents.set(options.api, events)
  events.tasks.add(options.runSync)
  const isLoading = shallowRef(true)
  let resolveInitialLoad: () => void
  const initialLoad = new Promise<void>((resolve) => {
    resolveInitialLoad = resolve
  })
  const hasCompletedInitialLoad = shallowRef(false)
  let isDisposed = false
  let initialization: Promise<void> | null = null
  let runtimeRefresh: Promise<void> | null = null

  function initialize(mode: 'reading' | 'interactive' = 'interactive'): Promise<void> {
    initialization ??= loadInitialState()
    return mode === 'reading' ? initialization : initialization.then(() => initialLoad)
  }

  async function loadInitialState() {
    isLoading.value = true
    options.clearError()
    const navigation = options.session.generation()
    const modelSelection = JSON.stringify(options.taskModels.currentSelection())
    const navigationReady = options.taskIndex.initialize()
    const restored = restoreDraft(navigation, modelSelection, navigationReady)
    const content = options.session.activeConversationId.value
      ? refreshConversationContent(navigation)
      : options.fresh ? Promise.resolve() : restored
    void Promise.allSettled([content, restored]).then(() => {
      if (!isDisposed)
        hasCompletedInitialLoad.value = true
      resolveInitialLoad()
    })
    try {
      await content
    }
    finally {
      isLoading.value = false
    }
  }

  function refreshRuntimeDependentState(generationChanged = false): Promise<void> {
    events.reset()
    if (generationChanged)
      options.runSync.clearConversationState()
    else if (runtimeRefresh)
      return runtimeRefresh
    const navigation = options.session.generation()
    const modelSelection = JSON.stringify(options.taskModels.currentSelection())
    const refresh = Promise.all([
      restoreDraft(navigation, modelSelection),
      retryConversation(),
    ]).then(() => {}).finally(() => {
      if (runtimeRefresh === refresh)
        runtimeRefresh = null
    })
    runtimeRefresh = refresh
    return refresh
  }

  async function restoreDraft(navigation: number, modelSelection: string, navigationReady?: Promise<unknown>) {
    if (options.workspacePersistence.restorationState.value === 'failed')
      options.clearError()
    try {
      if (await options.workspacePersistence.restore(navigationReady)
        && !isDisposed && options.session.isCurrent(navigation) && options.session.activeConversationId.value
        && JSON.stringify(options.taskModels.currentSelection()) === modelSelection) {
        options.restoreScopeModel(options.activeConversation.value?.modelSelection ?? null)
      }
    }
    catch (error) {
      if (!isDisposed && options.session.isCurrent(navigation))
        options.onError(error)
    }
  }

  async function retryConversation() {
    const navigation = options.session.generation()
    if (options.session.activeConversationId.value && !options.session.activeBranchId.value)
      options.runSync.clearConversationState()
    try {
      await refreshConversationContent(navigation)
    }
    catch {
      if (!isDisposed && options.session.isCurrent(navigation) && !options.session.activeBranchId.value)
        options.runSync.clearConversationState('failed')
    }
  }

  async function refreshConversationContent(navigation: number) {
    if (isDisposed || !options.session.isCurrent(navigation) || !options.session.activeConversationId.value)
      return
    const selected = options.session.activeBranchId.value
    const conversationId = options.session.activeConversationId.value
    const verifySelection = async () => {
      await options.refreshBranches()
      if (isDisposed || !options.session.isCurrent(navigation, conversationId) || options.session.activeBranchId.value !== selected)
        return
      const branches = options.session.branches.value
      if (selected && !branches.some(branch => branch.id === selected && branch.conversationId === conversationId))
        throw new Error('TASK_BRANCH_UNAVAILABLE')
      if (!selected) {
        const initial = options.activeConversation.value?.activeBranchId
        if (!initial || !branches.some(branch => branch.id === initial))
          throw new Error('TASK_BRANCH_UNAVAILABLE')
        options.session.setActiveBranch(initial)
      }
    }
    if (selected) {
      void verifySelection().catch((error) => {
        if (!isDisposed && options.session.isCurrent(navigation, conversationId))
          options.onError(error)
      })
      await options.runSync.refreshActiveConversation({ waitForEvents: false })
    }
    else {
      await verifySelection()
      if (!isDisposed && options.session.isCurrent(navigation, conversationId))
        await options.runSync.refreshActiveConversation({ waitForEvents: false })
    }
  }

  function dispose() {
    if (isDisposed)
      return
    isDisposed = true
    events.tasks.delete(options.runSync)
    if (!events.tasks.size)
      events.dispose()
  }
  onScopeDispose(dispose, true)

  return {
    hasCompletedInitialLoad: readonly(hasCompletedInitialLoad),
    initialLoad,
    initialize,
    isLoading: readonly(isLoading),
    refreshRuntimeDependentState,
    retryConversation,
    dispose,
  }
}
