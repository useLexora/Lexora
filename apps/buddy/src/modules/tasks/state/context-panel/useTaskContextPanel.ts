import type { LocalArtifact } from '@buddy-shared/artifacts/artifactApi'
import type { LocalChangeSetSummary } from '@buddy-shared/changes/changeApi'
import type { ContextPanelSource } from '@buddy-shared/context-panel/contextPanel'
import type { LocalSpace } from '@buddy-shared/spaces/spaceApi'
import type { SpaceFileTarget } from '@buddy-shared/spaces/spaceFileApi'
import type { BrowserLocalRestore } from '../../model/context-panel/browserTabRestore'
import type { FileTreeView } from '../../model/context-panel/fileTreeView'
import type { ArtifactViewMode, ContextPanelScope, FileComparison, TaskBrowserContextTab, TaskContextTab, TaskFilesContextTab, TaskTerminalContextTab } from '../../model/context-panel/taskContextPanel'
import type { UseTaskContextPanelOptions } from './typing'
import { absolutePathBasename } from '@buddy-shared/files/fileName'
import { linuxWorkspaceOf, sameLinuxWorkspace } from '@buddy-shared/spaces/linuxWorkspace'
import { getActiveSpaceDirectories } from '@buddy-shared/spaces/spaceApi'
import { computed, onScopeDispose, readonly, watch } from 'vue'
import { useContextPanelControl } from '@/platform/desktop/useContextPanelControl'
import { closeComparisons, fitsComparisonBudget, mapDocuments, openComparison, openDocument } from '../../model/context-panel/fileDocuments'
import { fileTreeViewSchema, mapFileTreePaths, sameTreePaths } from '../../model/context-panel/fileTreeView'
import { readContextSelection, readContextTab } from '../../model/context-panel/readContextTab'
import { agentBrowserTab, artifactTabId, browserTabId, contextTabSource, spaceTaskBrowserTab, taskContextPanelScope } from '../../model/context-panel/taskContextPanel'
import { useContextPanelTabs } from './useContextPanelTabs'

export interface TaskContextPanelOptions extends UseTaskContextPanelOptions {
  findBrowserTab?: (sessionId: string) => string | undefined
  isGroupAvailable?: (groupId: string) => boolean
  canOpenInGroup?: (tab: TaskContextTab, groupId: string) => boolean
}

export function useTaskContextPanel(options: TaskContextPanelOptions) {
  const store = useContextPanelTabs({ mode: options.mode, scopeSpaceIds: options.scopeSpaceIds, conversationId: options.activeConversationId, draftId: options.activeDraftId })
  const linked = computed(() => options.mode.value !== 'independent')
  const getSource = () => contextTabSource(store.activeTab.value)
    ?? (linked.value && options.taskVisible.value ? currentSource() ?? null : null)
  const control = useContextPanelControl({
    api: options.control,
    getSource,
    onError: options.onError,
    onTarget: (target) => {
      const current = options.taskVisible.value && target.source.conversationId === options.activeConversationId.value
      if (target.manualSessionId) {
        const id = options.findBrowserTab?.(target.manualSessionId)
        if (id && current) {
          store.select(id)
          const group = store.groupOf(id)
          if (group !== 'main')
            options.focusContextGroup?.(group)
        }
        return
      }
      store.put(agentBrowserTab(target.source), options.mode.value === 'task' || current)
    },
  })
  const fileSpaces = computed(() => options.spaces.value.filter(space => getActiveSpaceDirectories(space).length > 0))
  const currentFileSpace = computed(() => fileSpaces.value.find(space => space.id === options.activeSpace?.value?.id) ?? null)
  const fileEntry = computed(() => {
    if (!linked.value)
      return { kind: 'space-picker' as const }
    return options.taskVisible.value && currentFileSpace.value
      ? { kind: 'directory' as const, spaceId: currentFileSpace.value.id }
      : null
  })
  const canAddChanges = computed(() => linked.value && options.taskVisible.value
    && Boolean(options.activeConversationId.value)
    && !store.tabs.value.some(tab => tab.kind === 'changes' && tab.conversationId === options.activeConversationId.value))
  const changeRevision = computed(() => options.changeSets.value.filter(set => set.conversationId === options.activeConversationId.value)
    .map(set => `${set.changeSetId}:${set.updatedAt}`)
    .join('|'))

  watch(options.spaces, (_, previous) => store.retain(tab => isAvailable(tab, previous)))
  watch([changeRevision, options.activeBranchId, options.activeConversationId, options.mode], ([revision, branchId]) => {
    store.update((tab) => {
      if (tab.kind !== 'changes' || tab.changeSet || tab.conversationId !== options.activeConversationId.value)
        return tab
      if (tab.branchId !== branchId)
        return linked.value && store.groupOf(tab.id) === 'main' ? { ...tab, branchId, revision, changeSet: null, source: currentSource() } : tab
      return tab.revision !== revision ? { ...tab, revision } : tab
    })
  })

  function resolveTargetGroup(tab: TaskContextTab, targetGroup = 'main') {
    if (targetGroup === 'main')
      return 'main'
    if (!(options.isGroupAvailable?.(targetGroup) ?? store.groupIds.value.includes(targetGroup)))
      return null
    if (hasTab(tab.id))
      return store.groupOf(tab.id)
    return options.canOpenInGroup?.(tab, targetGroup) === false ? 'main' : targetGroup
  }

  function revealTab(id: string, targetGroup?: string) {
    const group = store.groupOf(id)
    if (group === 'main') {
      void control.open()
      if (targetGroup && targetGroup !== 'main')
        options.focusContextGroup?.('main')
    }
    else {
      store.focusGroup(group)
      options.focusContextGroup?.(group)
    }
  }

  function openTab(tab: TaskContextTab, targetGroup?: string, activate = true) {
    const destination = resolveTargetGroup(tab, targetGroup)
    if (destination === null)
      return false
    store.put(tab, activate, destination)
    if (!hasTab(tab.id))
      return false
    if (activate)
      revealTab(tab.id, targetGroup)
    return true
  }

  function replaceTerminal(id: string, tab: TaskTerminalContextTab) {
    const source = store.resources.value.find(item => item.id === id)
    if (source?.kind !== 'terminal' || source.scope !== tab.scope)
      return false
    const active = store.groupActiveTab(store.groupOf(id))?.id === id
    if (!store.insertAfter(source, { ...tab, pinned: source.pinned }, active))
      return false
    store.close(id)
    return true
  }

  function presentTerminal(tab: TaskTerminalContextTab) {
    const current = options.taskVisible.value && options.activeConversationId.value !== null
      && tab.scope === taskContextPanelScope(options.activeConversationId.value)
    const group = store.groupOf(tab.id)
    if (!hasTab(tab.id) && !openTab(current ? tab : { ...tab, background: true }, undefined, false))
      return
    if (current || (group === 'main' && options.mode.value === 'task'))
      store.rememberSelection(tab)
    if (!current)
      return
    store.focusGroup(group)
    if (group === 'main')
      void control.open(null)
    options.focusContextGroup?.(group)
  }

  function currentSource(): ContextPanelSource | undefined {
    const conversationId = options.activeConversationId.value
    const runId = options.activeRunId.value
    return conversationId && runId ? { conversationId, runId } : undefined
  }

  function openArtifact(target: string | LocalArtifact, providerId?: string, targetGroup?: string) {
    const artifact = typeof target === 'string'
      ? options.runOutputs.value.flatMap(output => output.artifacts).find(item => item.artifactId === target)
      : target
    if (!artifact)
      return
    const id = artifactTabId(artifact.artifactId)
    const previous = store.resources.value.find(tab => tab.id === id)
    openTab({ artifact, id, scope: taskContextPanelScope(artifact.conversationId), kind: 'artifact', label: artifact.name, providerId, viewMode: previous?.kind === 'artifact' && previous.providerId === providerId ? previous.viewMode : 'preview' }, targetGroup)
  }

  function setArtifactViewMode(tabId: string, viewMode: ArtifactViewMode) {
    store.update(tab => tab.id === tabId && tab.kind === 'artifact' ? { ...tab, viewMode } : tab)
  }

  function openBrowser(source = currentSource(), browserKey?: string, targetGroup?: string) {
    const tab = spaceTaskBrowserTab(source?.conversationId ?? options.activeConversationId.value, browserKey)
    if (tab)
      openTab({ ...tab, source }, targetGroup)
  }

  function openChanges(target?: string | LocalChangeSetSummary, source?: ContextPanelSource, branchId = options.activeBranchId.value, targetGroup?: string) {
    const conversationId = source?.conversationId ?? options.activeConversationId.value
    if (!conversationId)
      return
    const changeSet = typeof target === 'string'
      ? options.changeSets.value.find(set => set.changeSetId === target)
      : target
    if (target && (!changeSet || changeSet.conversationId !== conversationId))
      return
    const overviewId = `changes:${conversationId}`
    const existing = store.resources.value.find(tab => tab.kind === 'changes' && tab.conversationId === conversationId && !tab.changeSet && (store.groupOf(tab.id) === 'main' || tab.branchId === branchId))
    const id = source && changeSet ? `change-set:${changeSet.changeSetId}` : existing?.id ?? (store.groupOf(overviewId) === 'main' ? overviewId : `${overviewId}:${crypto.randomUUID()}`)
    openTab({
      id,
      scope: taskContextPanelScope(conversationId),
      kind: 'changes',
      conversationId,
      branchId,
      revision: source && changeSet ? changeSet.updatedAt : changeRevision.value,
      changeSet: changeSet ?? null,
      source: source ?? currentSource(),
    }, targetGroup)
  }

  function manualBrowser(scope: ContextPanelScope, browserKey: string): TaskBrowserContextTab {
    return { id: browserTabId(null, browserKey), scope, kind: 'browser', conversationId: null, browserKey }
  }

  function addBrowser(targetGroup?: string) {
    openTab(manualBrowser(store.scope.value, crypto.randomUUID()), targetGroup)
  }

  function registerChildBrowser(sourceId: string, browserKey: string, background: boolean) {
    const source = store.resources.value.find(tab => tab.id === sourceId)
    if (source?.kind !== 'browser')
      return false
    const group = store.groupOf(sourceId)
    const tab = manualBrowser(source.scope, browserKey)
    if (resolveTargetGroup(tab, group) !== group)
      return false
    const activate = !background && store.focusedTab.value?.id === sourceId
      && (group !== 'main' || (control.isOpen.value && options.taskVisible.value))
    return store.insertAfter(source, tab, activate)
  }

  function openFiles(spaceId: string, directoryId?: string, targetGroup?: string) {
    const space = fileSpaces.value.find(space => space.id === spaceId)
    const directories = getActiveSpaceDirectories(space)
    const directory = directoryId ? directories.find(directory => directory.id === directoryId) : directories[0]
    if (!space || !directory)
      return
    openTab({
      id: `files:${crypto.randomUUID()}`,
      scope: store.scope.value,
      kind: 'files',
      rootName: absolutePathBasename(directory.root) || directory.root,
      target: { spaceId: space.id, directoryId: directory.id, revision: directory.revision, path: '' },
      source: linked.value ? currentSource() : undefined,
    }, targetGroup)
  }

  function locateFile(target: SpaceFileTarget, kind: 'file' | 'directory', source?: ContextPanelSource, selection?: TaskFilesContextTab['selection'], reveal = true) {
    const space = fileSpaces.value.find(space => space.id === target.spaceId)
    const directory = getActiveSpaceDirectories(space).find(directory => directory.id === target.directoryId && directory.revision === target.revision)
    if (!directory)
      throw new Error('FILE_DIRECTORY_UNAVAILABLE')
    const candidates = store.tabs.value.filter((tab): tab is TaskFilesContextTab => tab.kind === 'files' && tab.target.spaceId === target.spaceId
      && tab.target.directoryId === target.directoryId && tab.target.revision === target.revision)
    const previous = candidates.find(tab => tab.id === store.activeTab.value?.id) ?? candidates[0]
    const tab: TaskFilesContextTab = previous ?? {
      id: `files:${crypto.randomUUID()}`,
      scope: source && linked.value ? taskContextPanelScope(source.conversationId) : store.scope.value,
      kind: 'files',
      rootName: absolutePathBasename(directory.root) || directory.root,
      target: { ...target, path: '' },
    }
    openTab({
      ...kind === 'file' ? openDocument(tab, target.path, selection) : tab,
      treeTarget: reveal || kind === 'directory' ? { path: target.path, kind } : undefined,
      source: source ?? previous?.source ?? currentSource(),
    })
  }

  function selectFile(tabId: string, path: string, selection?: TaskFilesContextTab['selection']) {
    store.update(tab => tab.id === tabId && tab.kind === 'files' ? openDocument(tab, path, selection) : tab)
  }

  function selectComparison(tabId: string, comparison: FileComparison) {
    const current = store.resources.value.find(tab => tab.id === tabId)
    if (current?.kind !== 'files')
      return false
    const next = openComparison(current, comparison)
    if (!fitsComparisonBudget(store.resources.value, next))
      return false
    store.update(tab => tab.id === tabId ? next : tab)
    return true
  }

  function removeComparisons(tabId: string, removed: readonly FileComparison[]) {
    store.update(tab => tab.id === tabId && tab.kind === 'files' ? closeComparisons(tab, removed) : tab)
  }

  const pendingTrees = new Map<string, { target: SpaceFileTarget, view: FileTreeView }>()
  let treeTimer: ReturnType<typeof setTimeout> | undefined
  onScopeDispose(() => {
    clearTimeout(treeTimer)
    pendingTrees.clear()
  })

  function flushTreeViews() {
    clearTimeout(treeTimer)
    treeTimer = undefined
    if (!pendingTrees.size)
      return
    const changes = new Map<string, FileTreeView>()
    for (const tab of store.resources.value) {
      const pending = pendingTrees.get(tab.id)
      if (!pending || tab.kind !== 'files' || !isAvailable(tab))
        continue
      const { spaceId, directoryId, revision } = pending.target
      if (spaceId !== tab.target.spaceId || directoryId !== tab.target.directoryId || revision !== tab.target.revision)
        continue
      const next = fileTreeViewSchema.parse(pending.view)
      const current = tab.treeView
      if (!current || current.treeWidth !== next.treeWidth || current.treeVisible !== next.treeVisible || current.sidebar !== next.sidebar || !sameTreePaths(current, next))
        changes.set(tab.id, next)
    }
    pendingTrees.clear()
    if (changes.size)
      store.update(tab => tab.kind === 'files' && changes.has(tab.id) ? { ...tab, treeView: changes.get(tab.id) } : tab)
  }

  function updateTreeView(tab: TaskFilesContextTab, view: FileTreeView, defer = false) {
    pendingTrees.set(tab.id, { target: tab.target, view })
    // Only resize and scroll need coalescing before the workbench snapshots all tabs.
    if (defer)
      treeTimer ??= setTimeout(flushTreeViews, 250)
    else
      flushTreeViews()
  }

  function updateFilePaths(tabId: string, map: (path: string) => string, scope: 'all' | 'documents' = 'all') {
    flushTreeViews()
    store.update((tab) => {
      if (tab.id !== tabId || tab.kind !== 'files')
        return tab
      const next = mapDocuments(tab, map)
      return scope === 'documents' ? next : mapFileTreePaths(next, map)
    })
  }

  function revealInTree(tabId: string, path: string, kind: 'file' | 'directory') {
    store.update(tab => tab.id === tabId && tab.kind === 'files' ? { ...tab, treeTarget: { path, kind } } : tab)
  }

  function isAvailable(tab: TaskContextTab, previous?: readonly LocalSpace[]): boolean {
    if (tab.kind !== 'files')
      return true
    const space = fileSpaces.value.find(space => space.id === tab.target.spaceId)
    const directory = getActiveSpaceDirectories(space).find(directory => directory.id === tab.target.directoryId)
    if (!directory || directory.spaceId !== tab.target.spaceId || directory.revision !== tab.target.revision)
      return false
    const old = previous?.find(item => item.id === tab.target.spaceId)
    if (!old)
      return true
    const prior = getActiveSpaceDirectories(old).find(item => item.id === directory.id && item.revision === directory.revision)
    return !prior || (prior.canonicalRoot === directory.canonicalRoot && prior.accessGrantedAt === directory.accessGrantedAt
      && sameLinuxWorkspace(linuxWorkspaceOf(old), linuxWorkspaceOf(space)))
  }

  function hasTab(id: string) {
    return store.resources.value.some(tab => tab.id === id)
  }

  function restoreTab(value: unknown) {
    const tab = readContextTab(value)
    if (tab && isAvailable(tab) && !hasTab(tab.id))
      store.put(tab, false)
  }

  return {
    restoreSnapshot(value: unknown) {
      if (!value || typeof value !== 'object')
        return
      const snapshot = value as { tabs?: unknown, selections?: unknown, groups?: unknown }
      if (Array.isArray(snapshot.tabs))
        snapshot.tabs.slice(0, 512).forEach(restoreTab)
      store.restoreGroups(snapshot.groups)
      if (Array.isArray(snapshot.selections)) {
        for (const selection of snapshot.selections) {
          const parsed = readContextSelection(selection)
          if (parsed)
            store.restoreSelections([parsed])
        }
      }
    },
    place: store.place,
    acceptsSlot: store.acceptsSlot,
    originOf: store.originOf,
    openEmptyGroup: store.openEmptyGroup,
    closeEmptyGroup: store.closeEmptyGroup,
    groupIds: store.groupIds,
    groupOf: store.groupOf,
    groupTabs: store.groupTabs,
    groupActiveTab: store.groupActiveTab,
    focusedTab: store.focusedTab,
    focusGroup: store.focusGroup,
    openPanel: () => control.open(),
    snapshot: store.snapshot,
    rememberBrowserFile(id: string, restore: BrowserLocalRestore) {
      store.update(tab => tab.kind === 'browser' && tab.id === id ? { ...tab, restore } : tab)
    },
    restoreSelections: store.restoreSelections,
    openView(viewId: string, label: string, source?: ContextPanelSource, dirty = false, targetGroup?: string, scope: ContextPanelScope = store.scope.value) {
      openTab({ kind: 'view', id: viewId, viewId, label, dirty, scope: source ? taskContextPanelScope(source.conversationId) : scope, ...(source ? { source } : {}) }, targetGroup)
    },
    updateView: (viewId: string, label: string, dirty = false) => store.update(tab => tab.kind === 'view' && tab.viewId === viewId && (tab.label !== label || !!tab.dirty !== dirty) ? { ...tab, label, dirty } : tab),
    removeView: store.close,
    allTabs: store.resources,
    activeTab: store.activeTab,
    tabs: store.tabs,
    selectionScope: store.selectionScope,
    isOpen: control.isOpen,
    mode: options.mode,
    fileEntry: readonly(fileEntry),
    fileSpaces: readonly(fileSpaces),
    canAddChanges: readonly(canAddChanges),
    scope: store.scope,
    resolveScope: store.resolveScope,
    registerTerminal: (tab: TaskTerminalContextTab, activate: boolean, targetGroup?: string) => openTab(tab, targetGroup, activate),
    presentTerminal,
    replaceTerminal,
    setTerminalRuntimeTarget(id: string, runtimeTarget?: TaskTerminalContextTab['runtimeTarget']) {
      store.update(tab => tab.id === id && tab.kind === 'terminal' ? { ...tab, runtimeTarget } : tab)
    },
    adoptDraft: store.adoptDraft,
    discardDraft: store.discardDraft,
    addBrowser,
    closeTab: store.close,
    setTabPinned: store.setPinned,
    moveTab: store.move,
    discardConversation: (id: string) => store.discard(taskContextPanelScope(id)),
    hasTab,
    openArtifact,
    openBrowser,
    registerChildBrowser,
    registerAgentBrowser(source: ContextPanelSource) {
      const tab = agentBrowserTab(source)
      if (!hasTab(tab.id))
        store.put(tab, false)
    },
    openChanges,
    openFiles,
    locateFile,
    selectFile,
    selectComparison,
    removeComparisons,
    updateFilePaths,
    updateTreeView,
    flushTreeViews,
    revealInTree,
    consumeFileSelection(tabId: string) {
      store.update(tab => tab.id === tabId && tab.kind === 'files' ? { ...tab, selection: undefined } : tab)
    },
    setArtifactViewMode,
    restoreTab,
    selectTab: store.select,
    closePanel: control.close,
    getSource,
    toggle: control.toggle,
  }
}
