import type { LexoraDesktopApi } from '@buddy-electron/shared/desktopApi'
import type { BuddyCatalog } from '@buddy-shared/buddies/buddyApi'
import type { BuddyUserContentV1 } from '@buddy-shared/conversation/buddyUserContent'
import type { ClosePreparation } from '@buddy-shared/lifecycle/closePreparation'
import type { ApplicationEvents } from '@buddy-shared/observability/ApplicationEvents'
import type { SpaceFileTarget } from '@buddy-shared/spaces/spaceFileApi'
import type { ReadonlyJsonObject } from '@buddy-shared/workbench/workbenchState'
import type { Ref } from 'vue'
import type { Router } from 'vue-router'
import type { DesktopStores } from '../bootstrap/useDesktopAppState'
import type { useProvideFileOpening } from '@/modules/files'
import type { TaskIndexController } from '@/modules/tasks'
import type { TaskResourcePanel } from '@/modules/tasks/contracts'
import type { ChatReadingPositions } from '@/modules/tasks/ui'
import type { SelectionReferenceNavigate } from '@/shared/ui/selection/workbenchSelectionReferences'
import type { CommandContext, DropPosition, ResourceRef, SplitDirection, WorkbenchContextTarget, WorkbenchView } from '@/workbench/common/workbench'
import type { ViewCloseDecision } from '@/workbench/services/WorkbenchController'
import { contentWindowPlacementSchema } from '@buddy-electron/shared/contentWindowPlacement'
import { buddyUserContentToText, getBuddyUserContentResourceIds } from '@buddy-shared/conversation/buddyUserContent'
import { resolveBuiltinFileOpening } from '@buddy-shared/files/fileOpening'
import { isSkillAvailable } from '@buddy-shared/skills/skillApi'
import { spaceFileTargetSchema } from '@buddy-shared/spaces/spaceFileApi'
import { computed, onScopeDispose, provide, shallowReactive, shallowRef, watch } from 'vue'
import { translateBuddy } from '@/i18n/buddyI18n'
import { fileOpeningHandler } from '@/modules/files'
import { documentPaths, taskWindowActionsKey, useTaskCapability } from '@/modules/tasks'
import { contentWindows } from '@/platform/desktop/contentWindows'
import { desktopRouteLocations } from '@/shared/navigation/desktopRoutes'
import { TextEditorPool } from '@/workbench/browser/TextEditorPool'
import { TextModelPool } from '@/workbench/browser/TextModelPool'
import { ViewRendererRegistry } from '@/workbench/browser/ViewRendererRegistry'
import { workbenchWindowTargetKey } from '@/workbench/browser/workbenchWindowTarget'
import { fileResourceId, panes, resourceKey } from '@/workbench/common/workbench'
import { workbenchLabels } from '@/workbench/common/workbenchLabels'
import { ContributionRegistry } from '@/workbench/services/ContributionRegistry'
import { WorkbenchController } from '@/workbench/services/WorkbenchController'
import { WorkbenchPersistence } from '@/workbench/services/WorkbenchPersistence'
import { WorkingCopyService } from '@/workbench/services/WorkingCopyService'
import { ActiveTaskProjection } from './ActiveTaskProjection'
import { ContextTabProjection } from './ContextTabProjection'
import { createDesktopSelectionReferences } from './createDesktopSelectionReferences'
import { absolute, contains, FileOperationService } from './FileOperationService'
import { createFileClosePreparation } from './prepareFileClose'
import { registerDesktopContributions } from './registerDesktopContributions'
import { restoreTaskInputViews } from './restoreTaskInputViews'
import { draftResource, isLegacyDraftResource, parseTaskResource, resolveTaskResource, taskResource } from './taskResource'
import { TaskWindows } from './TaskWindows'
import { TaskWorkspacePool } from './TaskWorkspacePool'
import { useTaskInputLifecycle } from './useTaskInputLifecycle'
import { useTaskNavigation } from './useTaskNavigation'
import { useWorkbenchDialogs } from './useWorkbenchDialogs'
import { WorkbenchDiagnostics } from './WorkbenchDiagnostics'
import { WorkbenchResourceLifetime } from './WorkbenchResourceLifetime'
import { WorkingCopyAutoSave } from './WorkingCopyAutoSave'

export function useDesktopWorkbench(options: { beforeExtensionClose?: (viewId: string, signal?: AbortSignal) => Promise<ClosePreparation | false>, fileOpening?: ReturnType<typeof useProvideFileOpening>, buddyCatalog?: Readonly<Ref<BuddyCatalog | null>>, api: LexoraDesktopApi, events: ApplicationEvents, stores: DesktopStores, taskIndex: TaskIndexController, router: Router, resources: () => TaskResourcePanel, onError: (error: unknown) => void }) {
  const { api, stores, router } = options
  const language = stores.applicationSettings.language
  const dialogs = useWorkbenchDialogs(language)
  const presentation = computed(() => workbenchLabels(language.value))
  const labels = () => presentation.value
  const readingPositions: ChatReadingPositions = new Map()
  const backupError = shallowRef(false)
  const fileToolbarTargets = shallowReactive(new Map<string, HTMLElement>())
  const openingFiles = new Map<string, { tabId?: string, path: string, cancellation: AbortController, result: Promise<string | null | undefined> }>()
  const copies = new WorkingCopyService({
    read: resource => api.localChat.spaces.readDocument(spaceFileTargetSchema.strip().parse(resource.data)),
    save: (resource, document, operationId) => api.localChat.spaces.saveDocument({ ...spaceFileTargetSchema.strip().parse(resource.data), ...document, operationId }),
  })
  const controller = new WorkbenchController(new ContributionRegistry(), beforeClose, undefined, target => options.resources().resolveContextTarget(target))
  if (api.contentWindows) {
    const placements = (): ReadonlyJsonObject => {
      const stored = controller.layout.auxiliary.windowBounds
      return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored as ReadonlyJsonObject : {}
    }
    onScopeDispose(contentWindows.bindHost(api.contentWindows, {
      read: id => contentWindowPlacementSchema.safeParse(placements()[id]).data,
      write(id, bounds) {
        if (contentWindows.windows.value.find(entry => entry.id === id)?.kind === 'terminal')
          return
        if (!bounds && controller.windowRoot(id))
          return
        const next = { ...placements() }
        if (bounds)
          next[id] = { ...bounds }
        else
          delete next[id]
        controller.setAuxiliary('windowBounds', next)
      },
    }, options.onError))
  }
  const title = (resource: ResourceRef) => options.taskIndex.index.tasks.value.find(task => task.id === resource.id)?.title ?? labels().newTask
  const taskWindows = new TaskWindows(controller, contentWindows, resource => resolveTaskResource(controller, resource), title)
  const diagnostics = new WorkbenchDiagnostics({ controller, copies, events: options.events })
  const models = new TextModelPool(copies)
  const editors = new TextEditorPool()
  const renderers = new ViewRendererRegistry()
  registerDesktopContributions(controller, renderers, copies, () => language.value)
  const persistence = new WorkbenchPersistence(api.workbench, controller, copies, error => backupError.value = error !== null)
  const autoSave = new WorkingCopyAutoSave(copies, controller.configuration)
  const pool: TaskWorkspacePool = new TaskWorkspacePool({
    conversations: api.localChat.conversations,
    index: options.taskIndex.data,
    createTask: initial => useTaskCapability({
      ...initial,
      buddyCatalog: options.buddyCatalog,
      api,
      index: options.taskIndex,
      applicationSettings: stores.applicationSettings,
      modelProviders: stores.modelProviders,
      runtimeSupervisor: stores.runtimeSupervisor,
      onDraftCommitted: (draftId, id) => options.resources().adoptDraft(draftId, id),
      openBranch: async (id, branchId, target): Promise<boolean> => {
        const sourceKey = resourceKey(taskResource(id, target.sourceBranchId))
        const source = Object.values(controller.layout.views).find(view => resourceKey(view.resource) === sourceKey && view.location === 'main')
        const pane = source && controller.owner(source.id)
        const sourceWindow = source && taskWindows.windowId(source.id)
        if (!source || !pane || target.signal?.aborted || (!sourceWindow && router.currentRoute.value.path !== '/tasks') || controller.navigation.entries.has(pane.id))
          return false
        const canvas = source.state.viewMode === 'canvas'
        await openTask(id, { branchId, paneId: pane.id, signal: target.signal, ...(canvas ? { state: { viewMode: 'canvas' } } : {}), ...(target.beside ? { direction: 'right' as const } : {}) })
        if (target.signal?.aborted)
          return false
        if (sourceWindow && controller.context.pane && controller.windowOfPane(controller.context.pane.id) === 'main')
          contentWindows.focus('main')
        const resource = taskResource(id, branchId)
        const task = pool.peek(resource)
        const selected = controller.context.view
        if (!task || !selected || resourceKey(selected.resource) !== resourceKey(resource))
          return false
        if (canvas && selected.state.viewMode !== 'canvas')
          controller.updateView(selected.id, { state: { ...selected.state, viewMode: 'canvas' } })
        if (!target.editMessageId)
          return true
        await task.initialize('interactive')
        return !target.signal?.aborted && controller.context.view?.id === selected.id && pool.peek(resource) === task && task.workspace.restoration.state.value === 'ready'
          && task.workspace.execution.editUserMessage(target.editMessageId)
      },
    }),
  }, (previous, task, resource) => {
    for (const view of Object.values(controller.layout.views)) {
      if (resourceKey(view.resource) === resourceKey(previous))
        controller.adoptMainResource(view.id, resource, task.session.currentTitle.value)
    }
    void options.taskIndex.index.refresh()
  }, () => persistence.flush())
  const inputs = useTaskInputLifecycle({
    api,
    controller,
    persistence,
    pool,
    resources: options.resources,
    onError: options.onError,
  })
  const deletedTasks = new Set<string>()
  const initialized = shallowRef(false)
  const activity = new ActiveTaskProjection(controller, pool)
  const taskSearch = shallowRef<{ viewId: string } | null>(null)
  watch(activity.viewId, () => {
    taskSearch.value = null
  })
  const activeTask = activity.current
  const activeTaskId = activity.taskId
  function localBranches(): ReadonlyJsonObject {
    const value = controller.layout.auxiliary.taskBranches
    return value && typeof value === 'object' && !Array.isArray(value) ? value as ReadonlyJsonObject : {}
  }
  watch(() => [activeTask.value?.workspace.session.activeConversationId.value, activeTask.value?.workspace.session.activeBranchId.value] as const, ([id, branchId]) => {
    if (id && branchId && localBranches()[id] !== branchId)
      controller.setAuxiliary('taskBranches', { ...localBranches(), [id]: branchId })
  }, { flush: 'sync' })
  const contextTabs = new ContextTabProjection(controller, options.resources, () => initialized.value)
  const resourceLifetime = new WorkbenchResourceLifetime(controller, pool, copies, () => initialized.value)
  const projections = { reconcile: () => {
    resourceLifetime.reconcile()
    activity.reconcile()
    contextTabs.reconcile()
  } }
  const fileOperations = new FileOperationService({
    api: api.localChat.spaces,
    spaces: () => options.resources().fileSpaces.value,
    copies,
    controller,
    flush: () => persistence.flush(),
    confirmSave: dialogs.confirmSaveFiles,
    updateSelection: (source, destination, spaceId) => {
      for (const tab of options.resources().allTabs.value) {
        if (tab.kind !== 'files' || !fileOperations.sameEnvironment(spaceId, tab.target.spaceId))
          continue
        try {
          const root = fileOperations.root(tab.target)
          const base = absolute(root, '')
          options.resources().updateFilePaths(tab.id, (relative) => {
            const path = absolute(root, relative)
            if (!contains(source, path))
              return relative
            const next = destination ? destination + path.slice(source.length) : ''
            return next && contains(base, next) ? next.slice(base.length + 1) : ''
          })
        }
        catch {}
      }
    },
  })
  const staleFiles = new Set<string>()
  onScopeDispose(copies.onDidRelease(({ copy }) => staleFiles.delete(copy.key)).dispose)
  const fileRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const stopFileChanges = api.localChat.spaces.onFilesChanged((event) => {
    if (event.kind !== 'changed')
      return
    const key = `${event.directoryId}:${event.directoryRevision}`
    clearTimeout(fileRefreshTimers.get(key))
    fileRefreshTimers.set(key, setTimeout(() => {
      fileRefreshTimers.delete(key)
      const visible = new Set<string>()
      const resources = options.resources()
      for (const tab of resources.allTabs.value) {
        if (tab.kind === 'files' && !tab.comparisons?.active && tab.target.directoryId === event.directoryId && resources.groupActiveTab(resources.groupOf(tab.id))?.id === tab.id)
          visible.add(tab.target.path)
      }
      const standalone = new Set(Object.values(controller.layout.views).filter(view => view.resource.scheme === 'file' && !view.state.contextTabId).map(view => resourceKey(view.resource)))
      for (const copy of copies.copies.values()) {
        if (copy.resource.data.directoryId !== event.directoryId || copy.resource.data.revision !== event.directoryRevision)
          continue
        if (copy.dirty || visible.has(String(copy.resource.data.path)) || standalone.has(copy.key))
          void copies.refresh(copy.resource).catch(options.onError)
        else
          staleFiles.add(copy.key)
      }
    }, 200))
  })
  const navigation = useTaskNavigation({ api, controller, pool, router, center, focusWindow: id => taskWindows.focus(id), chooseReplacement: dialogs.promptUnsentDraftAction, confirmDiscard: dialogs.promptUnsentDraftCloseAction, onError: options.onError })
  provide(workbenchWindowTargetKey, id => taskWindows.entry(id))
  provide(taskWindowActionsKey, {
    locate: (resource) => {
      void contentWindows.windows.value
      void activity.viewId.value
      const id = taskWindows.resourceView(resource)
      return id ? { source: { viewId: id }, windowId: taskWindows.windowId(id) } : { source: { resource }, windowId: null }
    },
    async move(source, target, zone) {
      try {
        if (target === null)
          return await ('viewId' in source ? taskWindows.detachView(source.viewId, zone) : taskWindows.detachResource(source.resource, zone))
        const { paneId, position = 'center' } = zone
        if (target === 'main' && paneId === undefined) {
          const id = 'viewId' in source ? source.viewId : taskWindows.resourceView(source.resource)
          if (id && taskWindows.entry(id)) {
            const returned = taskWindows.returnView(id)
            if (returned)
              await router.push('/tasks')
            return returned
          }
        }
        const destination = paneId ?? controller.windowActivePane(target)
        if (!destination || controller.windowOfPane(destination) !== target)
          return false
        const resource = 'resource' in source ? source.resource : controller.layout.views[source.viewId]?.resource
        const opened = resource && await dropResource(resource, destination, position)
        if (opened && target === 'main' && controller.context.view?.id === opened)
          contentWindows.focus(target)
        return !!opened
      }
      catch (error) {
        options.onError(error)
        return false
      }
    },
  })
  function focusMainWindow() {
    const focused = controller.context.view
    if (focused && taskWindows.entry(focused.id))
      controller.activate(center())
  }
  window.addEventListener('focus', focusMainWindow)
  const { activateTask } = navigation
  const beforeFileClose = createFileClosePreparation({ controller, copies, persistence, confirm: dialogs.confirmFileClose, onError: options.onError })

  function center(): string {
    return controller.pane(controller.layout.activePane)?.id ?? panes(controller.layout.root)[0]!.id
  }
  async function openTask(id: string, destination: { signal?: AbortSignal, paneId?: string, direction?: SplitDirection, branchId?: string, state?: WorkbenchView['state'] } = {}): Promise<void> {
    const { branchId, ...placement } = destination
    await activateTask(taskResource(id, branchId), options.taskIndex.index.tasks.value.find(task => task.id === id)?.title ?? labels().tasks, placement)
  }
  function revealTask(id: string, signal: AbortSignal, branchId?: string): Promise<void> {
    const target = taskWindows.resourceView(taskResource(id, branchId))
    const sibling = !target && branchId
      ? panes(controller.layout.root).find((pane) => {
          const resource = pane.view && controller.layout.views[pane.view]?.resource
          return resource && resource.scheme === 'task' && resource.id === id
        })
      : undefined
    return openTask(id, { signal, branchId, paneId: sibling?.id })
  }
  async function openRecoveredDraft(id: string, signal: AbortSignal): Promise<boolean> {
    await activateTask(draftResource(id), labels().newTask, { direction: 'right', signal })
    const opened = () => {
      const view = controller.context.view
      return !signal.aborted && router.currentRoute.value.path === '/tasks'
        && view?.resource.scheme === 'draft' && view.resource.id === id
        && activeTask.value?.workspace.composer.draftId.value === id
    }
    if (!opened())
      return false
    await persistence.flush()
    return opened()
  }
  async function newTask(destination: { spaceId?: string | null, paneId?: string, direction?: SplitDirection } = {}): Promise<void> {
    const { spaceId = null, paneId = center(), direction } = destination
    await pool.newDraft(spaceId, resource => activateTask(resource, labels().newTask, { paneId, direction }))
  }
  function newTaskWindow(spaceId: string | null = null) {
    return pool.newDraft(spaceId, resource => taskWindows.openDraft(resource, () => pool.open(resource)))
  }
  async function prepareNewTaskInput(sourceViewId: string, prepare: (viewId: string) => Promise<boolean>, signal: AbortSignal): Promise<boolean> {
    let accepted = false
    const resource = draftResource(crypto.randomUUID())
    await activateTask(resource, labels().newTask, {
      signal,
      paneId: controller.owner(sourceViewId)?.id,
      direction: 'right',
      prepareInput: async (id) => {
        accepted = await prepare(id)
        return accepted
      },
    })
    return accepted
  }
  async function showTaskInput(id: string): Promise<void> {
    const view = controller.layout.views[id]
    if (!view || !pool.peek(view.resource))
      return
    if (!taskWindows.focus(id)) {
      controller.focus(id)
      await router.push('/tasks')
    }
  }
  async function showReferencePage(extensionId: string, navigate: SelectionReferenceNavigate): Promise<boolean> {
    const location = desktopRouteLocations.extensionPage(extensionId)
    const target = router.resolve(location).fullPath
    const origin = router.currentRoute.value.fullPath
    const valid = shallowRef(true)
    const stop = router.beforeEach((to) => {
      if (to.fullPath !== target)
        valid.value = false
    })
    try {
      return await navigate(async () => {
        await router.push(location)
        return router.currentRoute.value.fullPath === target
      }, () => valid.value && [origin, target].includes(router.currentRoute.value.fullPath))
    }
    finally { stop() }
  }
  function taskDestination(context: CommandContext) {
    const pane = context.pane ?? controller.pane(center())
    const view = pane?.view ? controller.layout.views[pane.view] : undefined
    const task = view ? pool.peek(view.resource) : undefined
    return task && pane ? { spaceId: task.session.spaceId.value, paneId: pane.id } : null
  }
  async function startTaskWithSkill(name: string, prompt: string, spaceId: string | null = null): Promise<void> {
    const version = navigation.version
    const catalog = await api.localChat.skills.list(spaceId, true)
    if (version !== navigation.version)
      return
    const skill = catalog.skills.find(skill => skill.name === name && isSkillAvailable(skill))
    if (!skill)
      throw new Error('SKILL_UNAVAILABLE')
    const content: BuddyUserContentV1 = { version: 1, panelResourceIds: [], body: [{ type: 'paragraph', content: [
      { type: 'prompt_directive', directive: 'skill', value: skill.name, skill: { id: skill.id, name: skill.name, revision: skill.revision } },
      { type: 'text', text: ` ${prompt}` },
    ] }] }
    await activateTask(draftResource(crypto.randomUUID(), spaceId), labels().newTask, { initialContent: content })
  }
  function dropResource(resource: ResourceRef, paneId: string, position: DropPosition) {
    const target = parseTaskResource(resource)
    if (!target)
      return
    return activateTask(target, options.taskIndex.index.tasks.value.find(task => task.id === resource.id)?.title ?? labels().newTask, { paneId, direction: position === 'center' ? undefined : position, move: true })
  }
  function fileView(target: SpaceFileTarget, tabId?: string) {
    return Object.values(controller.layout.views).find(view => ['file', 'file-preview'].includes(view.resource.scheme)
      && view.resource.id === fileResourceId(target)
      && view.state.contextTabId === tabId)
  }
  function contextViews(tabIds: readonly string[]) {
    const ids = new Set(tabIds)
    return Object.values(controller.layout.views).filter(view => ids.has(view.id) || (typeof view.state.contextTabId === 'string' && ids.has(view.state.contextTabId))).map(view => view.id)
  }
  async function closeContextViews(tabIds: readonly string[], signal?: AbortSignal, windowId?: string) {
    const opening = [...openingFiles.values()].filter(entry => entry.tabId && tabIds.includes(entry.tabId))
    if (opening.length)
      await Promise.all(opening.map(entry => entry.result))
    return (await controller.closeMany(contextViews(tabIds), signal, windowId)).committed
  }
  async function closeFileViews(tabId: string, paths: readonly string[], windowId: string) {
    const selected = new Set(paths)
    const views = Object.values(controller.layout.views).filter(view => view.state.contextTabId === tabId && ['file', 'file-preview'].includes(view.resource.scheme) && selected.has(String(view.resource.data.path)))
    if (views.length && !(await controller.closeMany(views.map(view => view.id), undefined, windowId)).committed)
      return false
    for (const [key, opening] of openingFiles) {
      if (opening.tabId === tabId && selected.has(opening.path)) {
        opening.cancellation.abort()
        openingFiles.delete(key)
      }
    }
    return true
  }
  function openFile(target: SpaceFileTarget, tabId?: string): Promise<string | null | undefined> {
    const key = JSON.stringify([tabId, target.directoryId, target.revision, target.path])
    const pending = openingFiles.get(key)
    if (pending)
      return pending.result
    if (tabId) {
      const resources = options.resources()
      const closing = resources.pendingTabClose(tabId)
      if (closing)
        return closing.then(() => resources.hasTab(tabId) ? openFile(target, tabId) : null)
    }
    const cancellation = new AbortController()
    const result = createFile(target, { tabId, current: () => !cancellation.signal.aborted, signal: cancellation.signal }).finally(() => {
      if (openingFiles.get(key)?.cancellation === cancellation)
        openingFiles.delete(key)
    })
    openingFiles.set(key, { tabId, path: target.path, cancellation, result })
    return result
  }
  async function createFile(target: SpaceFileTarget, { tabId, contextTarget, current = () => true, signal }: { tabId?: string, contextTarget?: WorkbenchContextTarget, current?: () => boolean, signal?: AbortSignal } = {}) {
    if (!current())
      return null
    const panel = options.resources()
    const resourceId = fileResourceId(target)
    function existingView() {
      if (!contextTarget)
        return fileView(target, tabId)
      for (const tab of panel.groupTabs(contextTarget.groupId)) {
        const view = tab.kind === 'view' && controller.layout.views[tab.viewId]
        if (view && view.resource.id === resourceId && ['file', 'file-preview'].includes(view.resource.scheme))
          return view
      }
    }
    const previous = existingView()
    if (previous) {
      if (staleFiles.delete(resourceKey(previous.resource)))
        void copies.refresh(previous.resource).catch(options.onError)
      if (!tabId)
        controller.focus(previous.id)
      return previous.id
    }
    let resource: ResourceRef = { scheme: 'file', id: resourceId, data: { ...target, canonicalRoot: fileOperations.root(target) } }
    await options.fileOpening?.ensureReady()
    if (!current())
      return null
    const provider = (options.fileOpening?.resolve(target.path, 'inline') ?? resolveBuiltinFileOpening(target.path, 'inline')).provider
    if (fileOpeningHandler(provider)?.input === 'resource' && !copies.get(resource))
      resource = { ...resource, scheme: 'file-preview' }
    const release = resourceLifetime.acquire(resource)
    try {
      if (resource.scheme === 'file') {
        const copy = await copies.open(resource)
        if (!copy.etag && copy.error) {
          copies.release(resource)
          resource = { ...resource, scheme: 'file-preview' }
        }
      }
      if (!current())
        return null
      if (tabId) {
        const owner = panel.allTabs.value.find(tab => tab.id === tabId)
        if (owner?.kind !== 'files' || !documentPaths(owner).includes(target.path))
          return null
        return await controller.open(resource, target.path.split('/').at(-1) ?? target.path, { duplicate: true, focus: false, signal, state: { contextTabId: tabId } })
      }
      const existing = existingView()
      if (existing) {
        controller.focus(existing.id)
        return existing.id
      }
      return await controller.open(resource, target.path.split('/').at(-1) ?? target.path, {
        duplicate: true,
        contextTarget,
        state: contextTarget ? { mode: 'preview', wrap: fileView(target, contextTarget.fileTabId)?.state.wrap ?? false } : undefined,
      })
    }
    finally { release() }
  }

  controller.registry.register('lexora.navigation', (scope) => {
    scope.command({ id: 'task.moveToWindow', label: () => translateBuddy(language.value, 'desktop.tasks.moveToWindow'), enabled: ({ view, pane }) => !!pane && !!view && !!parseTaskResource(view.resource), execute: ({ view }) => taskWindows.detachView(view!.id) })
    scope.command({ id: 'task.returnToMain', label: () => translateBuddy(language.value, 'desktop.tasks.returnToMain'), enabled: ({ view }) => !!view && !!taskWindows.entry(view.id), execute: async ({ view }) => {
      if (taskWindows.returnView(view!.id))
        await router.push('/tasks')
    } })
    scope.command({ id: 'task.new', label: () => labels().newTask, keybinding: 'Mod+N', execute: context => newTask({ paneId: context.pane?.id }) })
    scope.command({
      id: 'chat.find',
      label: () => translateBuddy(language.value, 'desktop.search.inConversation'),
      keybinding: 'Mod+F',
      shortcutScope: 'main',
      enabled: ({ view }) => view?.resource.scheme === 'task' && view.state.viewMode !== 'canvas'
        && !!pool.peek(view.resource)?.workspace.session.activeBranchId.value,
      execute: ({ view }) => {
        taskSearch.value = { viewId: view!.id }
      },
    })
    scope.command({
      id: 'task.newInSpace',
      label: () => labels().newTaskInSpace,
      slash: { name: 'new' },
      enabled: context => taskDestination(context) !== null,
      execute: (context) => {
        if (context.arguments?.trim())
          throw new Error('COMMAND_ARGUMENTS_UNSUPPORTED')
        const destination = taskDestination(context)
        if (!destination)
          throw new Error('TASK_UNAVAILABLE')
        return newTask(destination)
      },
    })
    for (const direction of ['left', 'right', 'up', 'down'] as const) {
      scope.command({ id: `view.split.${direction}`, label: () => labels()[direction === 'right' ? 'split' : direction === 'down' ? 'splitDown' : direction === 'left' ? 'splitLeft' : 'splitUp'], keybinding: direction === 'right' ? 'Mod+\\' : direction === 'down' ? 'Mod+Shift+\\' : undefined, execute: context => newTask({ ...taskDestination(context), paneId: context.pane?.id ?? center(), direction }) })
    }
    scope.command({
      id: 'file.openInTab',
      label: () => translateBuddy(language.value, 'desktop.files.openInTab'),
      hidden: true,
      execute: async ({ contextTarget, arguments: path }) => {
        const panel = options.resources()
        const owner = contextTarget?.fileTabId && panel.allTabs.value.find(tab => tab.id === contextTarget.fileTabId)
        if (!contextTarget || !owner || owner.kind !== 'files' || !path)
          return
        return createFile({ ...owner.target, path }, { contextTarget, current: () => !!panel.resolveContextTarget(contextTarget) })
      },
    })
    scope.command({ id: 'context.close', label: () => labels().closeContext, keybinding: 'Mod+W', shortcutScope: 'context', enabled: context => context.values['focus.area'] === 'context' && !!options.resources().focusedTab.value, execute: () => {
      const tab = options.resources().focusedTab.value
      if (tab?.kind === 'files' && tab.comparisons?.active)
        return options.resources().removeComparisons(tab.id, [tab.comparisons.active])
      if (tab?.kind === 'files' && tab.target.path)
        return options.resources().closeDocuments(tab.id, [tab.target.path])
      if (tab)
        return options.resources().closeTab(tab.id)
    } })
  })

  async function initialize() {
    if (initialized.value)
      return
    const restored = await persistence.restore(layout => restoreTaskInputViews(layout, api.localChat.composerDrafts))
    const legacyDraftViews = Object.values(controller.layout.views).flatMap((view) => {
      const resource = parseTaskResource(view.resource)
      return resource?.scheme === 'draft' && isLegacyDraftResource(resource) ? [{ view, resource }] : []
    })
    if (legacyDraftViews.length) {
      const drafts = await api.localChat.composerDrafts.list()
      for (const { view, resource } of legacyDraftViews) {
        const previous = drafts.find(draft => draft.scope.kind === 'task'
          && draft.scope.spaceId === resource.data.spaceId
          && (buddyUserContentToText(draft.content).trim() || getBuddyUserContentResourceIds(draft.content).length))
        controller.updateView(view.id, { resource: { ...view.resource, id: previous?.draftId ?? crypto.randomUUID() } })
      }
    }
    const resources = options.resources()
    resources.restoreSnapshot(controller.layout.auxiliary.context)
    const legacy = controller.layout.auxiliary.legacyResources
    if (Array.isArray(legacy))
      legacy.forEach(resources.restoreTab)
    controller.removeAuxiliary('legacyResources')
    if (!restored && !panes(controller.layout.root).some(pane => pane.view)) {
      const previous = await api.localChat.workspaceState.read()
      const id = previous?.value.activeConversationId
      if (id)
        await openTask(id)
      else
        await newTask({ spaceId: previous?.value.spaceId })
    }
    initialized.value = true
    projections.reconcile()
    await inputs.restore(restored)
    if (restored)
      await taskWindows.restore(options.onError)
    autoSave.start()
  }

  async function prepareTaskDeletion(id: string): Promise<boolean> {
    if (!await options.resources().confirmTerminalDiscard(`task:${id}`))
      return false
    return (await controller.closeMany(contextViews(options.resources().allTabs.value.filter(tab => tab.scope === `task:${id}`).map(tab => tab.id)))).status === 'closed'
  }

  async function discardTask(id: string, { openDraftIfEmpty = false } = {}): Promise<void> {
    const remaining = { ...localBranches() }
    delete remaining[id]
    controller.setAuxiliary('taskBranches', remaining)
    deletedTasks.add(id)
    options.resources().discardConversation(id)
    const removed = Object.values(controller.layout.views).filter(view => view.resource.scheme === 'task' && view.resource.id === id).map(view => view.id)
    if (!removed.length)
      return
    if (openDraftIfEmpty && router.currentRoute.value.path === '/tasks' && panes(controller.layout.root).every(pane => pane.view && removed.includes(pane.view)))
      await controller.open(draftResource(crypto.randomUUID()), labels().newTask, { paneId: center() }).catch(options.onError)
    const remainingViews = removed.filter(viewId => controller.layout.views[viewId])
    if (remainingViews.length)
      await controller.closeMany(remainingViews).catch(options.onError)
  }

  async function beforeClose(view: WorkbenchView, closing?: ReadonlySet<string>, signal?: AbortSignal, windowId?: string): Promise<ViewCloseDecision> {
    const files = [...closing ?? []].map(id => controller.layout.views[id]?.resource).filter(resource => resource?.scheme === 'file')
    const prepare = () => prepareViewClose(view, closing, signal, windowId)
    return view.resource.scheme === 'file' || files.length ? autoSave.prepareClose(view.resource, prepare, files) : prepare()
  }

  async function prepareViewClose(view: WorkbenchView, closing?: ReadonlySet<string>, signal?: AbortSignal, windowId?: string): Promise<ViewCloseDecision> {
    if (view.resource.scheme === 'task' && deletedTasks.has(view.resource.id))
      return true
    if (!await navigation.prepareClose(view, windowId, signal))
      return false
    try {
      const extension = view.resource.scheme === 'extension' ? await options.beforeExtensionClose?.(view.id, signal) : undefined
      if (extension === false || signal?.aborted)
        return false
      const preparedView = extension ? controller.layout.views[view.id] : undefined
      const decision = ['task', 'draft'].includes(view.resource.scheme) ? await inputs.prepareClose(view, windowId) : await beforeFileClose(view, closing, windowId, signal)
      if (!decision || (extension && !preparedView))
        return false
      const children = Object.values(controller.layout.views).filter(child => child.state.inlineOwner === view.id).map(child => child.id)
      if (!children.length && !extension)
        return decision
      const plan = typeof decision === 'object' ? decision : {}
      return {
        ...plan,
        ...(extension ? { preparedView, validate: () => extension.validate() && (plan.validate?.() ?? true) } : {}),
        views: [...plan.views ?? [], ...children],
      }
    }
    catch (error) {
      options.onError(error)
      return false
    }
  }

  onScopeDispose(controller.onDidSettleClose((result) => {
    if (result.committed && result.status === 'cleanup-pending')
      options.onError(new AggregateError(result.failures, 'Workbench cleanup pending'))
  }).dispose)
  let disposal: Promise<void> | undefined
  function dispose(): Promise<void> {
    window.removeEventListener('focus', focusMainWindow)
    taskWindows.dispose()
    autoSave.dispose()
    controller.stop()
    stopFileChanges()
    for (const timer of fileRefreshTimers.values()) clearTimeout(timer)
    disposal ??= (async () => {
      await fileOperations.dispose()
      const failures: unknown[] = []
      const release = async (operation: () => unknown) => {
        try {
          await operation()
        }
        catch (error) { failures.push(error) }
      }
      await release(() => controller.dispose())
      activity.dispose()
      contextTabs.dispose()
      resourceLifetime.dispose()
      await release(() => pool.flush())
      await release(() => pool.dispose())
      await release(() => editors.dispose())
      await release(() => models.dispose())
      await release(() => copies.stop())
      if (persistence.ready)
        await release(() => persistence.flush())
      await release(() => persistence.dispose())
      await release(() => copies.dispose())
      await release(() => controller.registry.dispose())
      diagnostics.dispose()
      if (failures.length)
        throw new AggregateError(failures, 'WORKBENCH_DISPOSAL_FAILED')
    })()
    return disposal
  }
  onScopeDispose(() => {
    void dispose().catch(options.onError)
  })
  async function flush() {
    const saved = await pool.flush()
    await controller.settle()
    await persistence.flush()
    await inputs.flush().catch(options.onError)
    return saved
  }
  const selectionReferences = createDesktopSelectionReferences({ controller, pool, language, focusView: (id) => {
    if (!taskWindows.focus(id)) {
      controller.focus(id)
      contentWindows.focus('main')
    }
  }, openFile: (target, current) => createFile(target, { current }), browser: api.browser, resources: options.resources, ready: () => initialized.value, independent: () => stores.applicationSettings.config.value?.desktop.contextPanelMode === 'independent', locateFile: target => api.localChat.spaces.readFile(target), navigationVersion: () => navigation.version })
  return { taskWindows, taskSearch, selectionReferences, api, renderers, autoSave, fileOperations, fileToolbarTargets, fileView, closeFileViews, closeContextViews, readingPositions, discardTask, prepareTaskDeletion, focusedTask: activity.focused, activeViewId: activity.viewId, activeTask, activeTaskId, backupError, controller, copies, models, editors, pool, persistence, initialize, flush, dispose, openTask, revealTask, openRecoveredDraft, newTask, newTaskWindow, prepareNewTaskInput, showTaskInput, showReferencePage, startTaskWithSkill, openFile, dropResource, language, get initialized() {
    return initialized.value
  }, get navigationVersion() {
    return navigation.version
  } }
}
