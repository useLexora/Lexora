import type { DesktopBrowserApi, DesktopBrowserState } from '@buddy-electron/shared/desktopApi'
import type { LocalArtifact } from '@buddy-shared/artifacts/artifactApi'
import type { DesktopBrowserPageIdentity } from '@buddy-shared/browser/browserDesktopApi'
import type { BrowserPreferences } from '@buddy-shared/browser/browserPreferences'
import type { LocalChangeSetSummary } from '@buddy-shared/changes/changeApi'
import type { ContextPanelSource } from '@buddy-shared/context-panel/contextPanel'
import type { ExtensionFileOpeningSource } from '@buddy-shared/extensions/extensionFileOpening'
import type { FileOpeningProvider } from '@buddy-shared/files/fileOpening'
import type { TaskFile, TaskFileLink, TaskFileTarget } from '@buddy-shared/files/taskFileApi'
import type { SpaceFileTarget } from '@buddy-shared/spaces/spaceFileApi'
import type { Ref } from 'vue'
import type { FileSelection } from '../../model/context-panel/fileDocuments'
import type { ContextPanelScope } from '../../model/context-panel/taskContextPanel'
import type { UseTaskContextPanelOptions } from './typing'
import type { PrepareContextMove } from './useContextPanelWindows'
import type { TerminalPanelPort } from './useTaskTerminalSessions'
import type { BrowserGuestCatalog } from '@/platform/browser/BrowserGuestCatalog'
import type { WebLinkOpenMode } from '@/shared/ui/markdown/fileLinkMenu'
import type { WorkbenchContextTarget } from '@/workbench/common/workbench'
import { INCOGNITO_TAB_PREFIX } from '@buddy-shared/browser/browserDesktopApi'
import { localFileLinkPath } from '@buddy-shared/files/fileLink'
import { resolveBuiltinFileOpening } from '@buddy-shared/files/fileOpening'
import { isAbsolutePath } from '@buddy-shared/runtime/apiValidation'
import { linuxWorkspaceOf } from '@buddy-shared/spaces/linuxWorkspace'
import { getActiveSpaceDirectories } from '@buddy-shared/spaces/spaceApi'
import { spaceFileTargetSchema } from '@buddy-shared/spaces/spaceFileApi'
import { computed, onScopeDispose, readonly, shallowRef, watch, watchEffect } from 'vue'
import { documentLinkPath, fileOpeningHandler } from '@/modules/files'
import { artifactFileTarget } from '../../model/artifacts/artifactFileTarget'
import { browserTaskId, snapshotBrowserTab } from '../../model/context-panel/browserTabRestore'
import { browserTabId, contextTabSource, taskContextPanelScope } from '../../model/context-panel/taskContextPanel'
import { resolveChatArtifactTarget, resolveChatToolFileTarget } from '../../model/transcript/chatToolFileTarget'
import { useContextPanelWindows } from './useContextPanelWindows'
import { useTaskBrowserSessions } from './useTaskBrowserSessions'
import { useTaskContextPanel } from './useTaskContextPanel'
import { useTaskTerminalSessions } from './useTaskTerminalSessions'
import { useWorkspaceRuntimeGate } from './useWorkspaceRuntimeGate'

function splitFileLink(href: string) {
  const match = /(?:#L|:)([1-9]\d{0,7})(?:(?:C|:)([1-9]\d{0,7}))?(?:-L?\d+)?$/i.exec(href)
  return {
    path: match ? href.slice(0, match.index) : href,
    selection: match ? { line: Number(match[1]), column: Number(match[2] ?? 1) } : undefined,
  }
}

export interface FileOpeningResource {
  name: string
  kind: 'file' | 'directory'
  source: ExtensionFileOpeningSource
  context?: ContextPanelSource
}

interface TaskResourcePanelOptions extends UseTaskContextPanelOptions {
  guestCatalog: BrowserGuestCatalog
  browserTabTasks?: {
    title: (id: string) => string | null | undefined
    loadTitles: (ids: string[]) => Promise<ReadonlyMap<string, string | null>>
    revealTask: (id: string, signal: AbortSignal) => Promise<void>
    revealDraft: (id: string, signal: AbortSignal) => Promise<boolean>
  }
  terminal: TerminalPanelPort
  fileOpening?: {
    ensureReady: () => Promise<void>
    resolve: (name: string, location: 'standalone') => { provider: FileOpeningProvider | null, candidates?: FileOpeningProvider[] }
    open: (resource: FileOpeningResource, provider: FileOpeningProvider, current: () => boolean, signal: AbortSignal) => Promise<void>
  }
  files: { resolve: (input: TaskFileLink) => Promise<TaskFile> }
  openFile: (file: TaskFile, source: ContextPanelSource | undefined, provider: FileOpeningProvider | null, current: () => boolean, signal: AbortSignal) => Promise<void>
  onError: (error?: unknown) => void
  onInvalidFileLink: () => void
  autoCollapse: Readonly<Ref<boolean>>
  linkOpening: Readonly<Ref<BrowserPreferences['linkOpening']>>
  closeFileViews?: (tabId: string, paths: readonly string[], windowId: string) => Promise<boolean>
  closeContextViews?: (tabIds: readonly string[], signal?: AbortSignal, windowId?: string) => Promise<boolean>
  prepareContextMove?: PrepareContextMove
  browser: Parameters<typeof useTaskBrowserSessions>[0]['browser'] & Pick<DesktopBrowserApi, 'chooseHtml' | 'onGuestsChanged' | 'listGuests' | 'listDetachedSessions'>
}

export function useTaskResourcePanel(options: TaskResourcePanelOptions) {
  let groupWindows: ReturnType<typeof useContextPanelWindows>
  const taskContext = useTaskContextPanel({
    ...options,
    findBrowserTab,
    focusContextGroup: id => groupWindows.focusWindow(id),
    isGroupAvailable: groupId => groupWindows.isGroupAvailable(groupId),
    canOpenInGroup: (tab, groupId) => groupWindows.canOpenInGroup(tab, groupId),
  })
  groupWindows = useContextPanelWindows(taskContext, closeGroup, options.onError, options.prepareContextMove)
  const closingTabs = new Map<string, Promise<boolean>>()
  const terminals = useTaskTerminalSessions({ ...options, context: taskContext, closingTabs })
  const runtimeGate = useWorkspaceRuntimeGate(options.spaces, taskContext.allTabs)
  const groupOperations = new Map<string, number>()
  const fileSpacePickerOpen = shallowRef(false)
  const fileSpacePickerGroup = shallowRef('main')
  const filePickerSpaces = computed(() => {
    const entry = taskContext.fileEntry.value
    return entry?.kind === 'directory' ? taskContext.fileSpaces.value.filter(space => space.id === entry.spaceId) : taskContext.fileSpaces.value
  })
  watch(taskContext.groupIds, (ids) => {
    const live = new Set(ids)
    for (const id of groupOperations.keys()) {
      if (!live.has(id))
        groupOperations.delete(id)
    }
    if (fileSpacePickerOpen.value && fileSpacePickerGroup.value !== 'main' && !live.has(fileSpacePickerGroup.value)) {
      fileSpacePickerOpen.value = false
      fileSpacePickerGroup.value = 'main'
    }
  })
  function setFileSpacePickerOpen(open: boolean) {
    fileSpacePickerOpen.value = open
    if (!open)
      fileSpacePickerGroup.value = 'main'
  }
  function requestFiles(targetGroup = 'main') {
    if (!groupWindows.isGroupAvailable(targetGroup))
      return
    const entry = taskContext.fileEntry.value
    if (entry?.kind === 'space-picker' || (entry?.kind === 'directory' && getActiveSpaceDirectories(filePickerSpaces.value[0]).length > 1)) {
      fileSpacePickerGroup.value = targetGroup
      fileSpacePickerOpen.value = true
    }
    else if (entry?.kind === 'directory') {
      actInGroup(targetGroup, () => taskContext.openFiles(entry.spaceId, undefined, targetGroup))
    }
  }
  let disposed = false
  const browserSessions = useTaskBrowserSessions({ ...options, context: taskContext, closingTabs })
  const { browserStates, updateBrowserState, retainBrowserSession, ensureBrowserSession } = browserSessions
  function findBrowserTab(sessionId: string) {
    return Object.entries(browserStates.value).find(([, state]) => state.sessionId === sessionId)?.[0]
  }
  const activeBrowserState = computed(() => {
    const tab = taskContext.activeTab.value
    return tab?.kind === 'browser' ? browserStates.value[tab.id] ?? null : null
  })
  let fileQueue: { next: Promise<void> } | undefined
  const operation = shallowRef(0)
  let interaction = 0
  watch(() => taskContext.activeTab.value?.id, (_, previous) => {
    operation.value += 1
    if (!previous || !closingTabs.has(previous) || taskContext.hasTab(previous))
      interaction += 1
  }, { flush: 'sync' })
  watch([options.activeConversationId, options.activeBranchId, options.activeDraftId], () => {
    fileQueue = undefined
    operation.value += 1
    interaction += 1
  }, { flush: 'sync' })
  watch(taskContext.selectionScope, () => {
    fileQueue = undefined
    operation.value += 1
    interaction += 1
  }, { flush: 'sync' })
  watch(taskContext.isOpen, (open) => {
    interaction += 1
    if (!open) {
      fileQueue = undefined
      operation.value += 1
    }
  }, { flush: 'sync' })
  onScopeDispose(() => {
    disposed = true
    operation.value += 1
    interaction += 1
  })

  function act<T>(action: () => T): T {
    operation.value += 1
    interaction += 1
    return action()
  }

  function actInGroup<T>(groupId: string, action: () => T): T {
    if (groupId === 'main')
      return act(action)
    groupOperations.set(groupId, (groupOperations.get(groupId) ?? 0) + 1)
    return action()
  }

  function currentOperation() {
    const version = operation.value
    const activeTabId = taskContext.activeTab.value?.id
    return () => !disposed && version === operation.value
      && taskContext.activeTab.value?.id === activeTabId
  }

  function currentOperationFor(groupId: string) {
    if (groupId === 'main')
      return currentOperation()
    const version = groupOperations.get(groupId) ?? 0
    const activeTabId = taskContext.groupActiveTab(groupId)?.id
    return () => !disposed && groupWindows.isGroupAvailable(groupId)
      && (groupOperations.get(groupId) ?? 0) === version
      && taskContext.groupActiveTab(groupId)?.id === activeTabId
  }

  function closeTab(tabId: string): Promise<boolean> {
    const pending = closingTabs.get(tabId)
    if (pending)
      return pending
    const accepted = Promise.withResolvers<boolean>()
    closingTabs.set(tabId, accepted.promise)
    void closeResource(tabId).finally(() => closingTabs.delete(tabId)).then(accepted.resolve, accepted.reject)
    return accepted.promise
  }

  async function closeDocuments(tabId: string, paths: readonly string[]) {
    if (closingTabs.has(tabId) || !paths.length)
      return false
    if (options.closeFileViews && !await options.closeFileViews(tabId, paths, taskContext.groupOf(tabId)))
      return false
    const removed = new Set(paths)
    taskContext.updateFilePaths(tabId, path => removed.has(path) ? '' : path, 'documents')
    return true
  }

  async function closeTabs(tabIds: readonly string[], groupId = 'main'): Promise<void> {
    const requested = new Set(tabIds)
    const targets = taskContext.groupTabs(groupId).filter(tab => requested.has(tab.id) && !tab.pinned)
    let cancelled = false
    const stop = watch(taskContext.selectionScope, () => cancelled = groupId === 'main', { flush: 'sync' })
    try {
      for (const target of targets) {
        if (disposed || cancelled)
          break
        const tab = taskContext.groupTabs(groupId).find(tab => tab.id === target.id)
        if (!tab || tab.pinned)
          continue
        if (!await closeTab(tab.id))
          break
      }
    }
    catch (error) {
      options.onError(error)
    }
    finally {
      stop()
    }
  }

  async function closeGroup(groupId: string, signal: AbortSignal): Promise<boolean> {
    const members = taskContext.groupTabs(groupId)
    if (!members.length) {
      if (!taskContext.groupIds.value.includes(groupId))
        return false
      taskContext.closeEmptyGroup(groupId)
      return true
    }
    if (members.some(tab => closingTabs.has(tab.id)))
      return false
    const accepted = Promise.withResolvers<boolean>()
    for (const tab of members) closingTabs.set(tab.id, accepted.promise)
    const changed = new AbortController()
    const guard = AbortSignal.any([signal, changed.signal])
    const stop = watch(() => taskContext.groupTabs(groupId), (current) => {
      if (current.length !== members.length || current.some((tab, i) => tab !== members[i]))
        changed.abort()
    }, { flush: 'sync' })
    let closed = false
    try {
      if (!await terminals.confirmTabs(members, groupId) || disposed || guard.aborted)
        return false
      const views = members.filter(tab => tab.kind === 'files' || tab.kind === 'view').map(tab => tab.id)
      if (views.length && options.closeContextViews && !await options.closeContextViews(views, guard, groupId))
        return false
      // Closing a workbench view also removes its projected tab during the commit.
      stop()
      const results = await Promise.all(members.filter(tab => taskContext.groupOf(tab.id) === groupId).map(tab => closeResource(tab.id, true)))
      closed = results.every(Boolean) && !taskContext.groupTabs(groupId).length
      if (!closed)
        options.onError()
      return closed
    }
    catch (error) {
      options.onError(error)
      return false
    }
    finally {
      stop()
      for (const tab of members) closingTabs.delete(tab.id)
      accepted.resolve(closed)
    }
  }

  async function closeResource(tabId: string, prepared = false): Promise<boolean> {
    const tab = taskContext.allTabs.value.find(item => item.id === tabId)
    if (!tab)
      return false
    const closingScope = taskContext.selectionScope.value
    const closingSource = contextTabSource(tab) ?? taskContext.getSource()
    const wasVisible = taskContext.tabs.value.some(item => item.id === tabId)
    operation.value += 1
    const version = ++interaction
    const group = taskContext.groupOf(tabId)
    const windowId = group === 'main' ? undefined : group
    if (!prepared && (tab.kind === 'files' || tab.kind === 'view') && options.closeContextViews && !await options.closeContextViews([tab.id], undefined, windowId))
      return false
    if (tab.kind === 'browser' && !await browserSessions.close(tab))
      return false
    if (tab.kind === 'terminal' && ((!prepared && !await terminals.confirmTabs([tab], windowId)) || !await terminals.release(tab)))
      return false
    const current = taskContext.allTabs.value.find(item => item.id === tabId)
    if (current && current !== tab && tab.kind !== 'terminal')
      return true
    operation.value += 1
    taskContext.closeTab(tabId)
    if (options.autoCollapse.value && wasVisible && !disposed && interaction === version
      && taskContext.selectionScope.value === closingScope && !taskContext.tabs.value.length) {
      await taskContext.closePanel(closingSource)
    }
    return true
  }

  function findArtifact(id: string) {
    const tab = taskContext.allTabs.value.find(tab => tab.kind === 'artifact' && tab.artifact.artifactId === id)
    return tab?.kind === 'artifact' ? tab.artifact : options.runOutputs.value.flatMap(output => output.artifacts).find(item => item.artifactId === id)
  }

  async function openArtifact(target: string | LocalArtifact, providerId?: string): Promise<void> {
    const artifact = typeof target === 'string'
      ? findArtifact(target)
      : target
    if (!artifact) {
      options.onError()
      return
    }
    await dispatchArtifact(artifact, providerId)
  }

  function dispatchArtifact(artifact: LocalArtifact, providerId?: string, link?: { selection: FileSelection }) {
    const context = { conversationId: artifact.conversationId, runId: artifact.runId }
    return openResource({ name: artifact.name, kind: artifact.kind, source: { kind: 'artifact', artifactId: artifact.artifactId }, context }, (provider) => {
      const target = link && !providerId && artifactFileTarget(conversationSpace(artifact.conversationId) ?? null, artifact.path)
      if (target)
        act(() => taskContext.locateFile(target, artifact.kind, context, link.selection, false))
      else
        act(() => taskContext.openArtifact(artifact, provider?.id))
    }, providerId)
  }

  async function openResource(resource: FileOpeningResource, document: (provider: FileOpeningProvider | null, current: () => boolean, signal: AbortSignal) => void | Promise<void>, providerId?: string) {
    operation.value += 1
    const isCurrent = currentOperation()
    const cancellation = new AbortController()
    const stop = watchEffect(() => {
      if (!isCurrent())
        cancellation.abort()
    }, { flush: 'sync' })
    try {
      await options.fileOpening?.ensureReady()
      if (!isCurrent())
        return
      const opening = options.fileOpening?.resolve(resource.name, 'standalone') ?? resolveBuiltinFileOpening(resource.name, 'standalone')
      const provider = resource.kind === 'directory'
        ? null
        : providerId
          ? opening.candidates?.find(candidate => candidate.id === providerId) ?? null
          : opening.provider
      if (providerId && !provider)
        throw new Error('FILE_OPENER_UNAVAILABLE')
      const handler = fileOpeningHandler(provider)
      const actions = {
        document: () => document(provider, isCurrent, cancellation.signal),
        browser: async () => {
          const conversationId = resource.source.kind === 'task' ? resource.source.target.conversationId : resource.context?.conversationId
          if (!conversationId)
            throw new Error('FILE_OPENER_UNAVAILABLE')
          const source = resource.source
          if (source.kind === 'artifact')
            await openInTaskBrowser(conversationId, resource.context, id => browserSessions.openLocal(id, { kind: 'artifact', artifactId: source.artifactId }))
          else if (source.kind === 'task')
            await openInTaskBrowser(conversationId, resource.context, id => browserSessions.openLocal(id, { kind: 'file', target: source.target }))
        },
        extension: async () => {
          if (!provider || !options.fileOpening)
            throw new Error('FILE_OPENER_UNAVAILABLE')
          await options.fileOpening.open(resource, provider, isCurrent, cancellation.signal)
        },
      }
      if (handler)
        await handler.open(actions)
      else
        await actions.document()
    }
    catch (error) {
      if (isCurrent())
        options.onError(error)
    }
    finally {
      stop()
    }
  }

  async function openBrowserAddressFile(sessionId: string, path: string) {
    const id = findBrowserTab(sessionId)
    const tab = taskContext.allTabs.value.find(tab => tab.id === id)
    if (tab?.kind !== 'browser' || browserStates.value[tab.id]?.owner)
      throw new Error('BROWSER_PERMISSION_DENIED')
    const conversationId = browserTaskId(tab)
    if (!conversationId) {
      const state = await options.browser.chooseHtml(sessionId, path)
      if (state)
        browserSessions.rememberLocal(state, { kind: 'selection', path })
      return !!state
    }
    const href = path.split('/').map(part => encodeURIComponent(part)).join('/')
    const file = await options.files.resolve({ conversationId, href })
    if (disposed || closingTabs.has(tab.id) || browserStates.value[tab.id]?.sessionId !== sessionId)
      return false
    if (!tab.conversationId)
      await options.browser.setManualTabTask(sessionId, conversationId)
    await browserSessions.openLocal(sessionId, { kind: 'file', target: file.target })
    return true
  }

  async function openInTaskBrowser(
    conversationId: string,
    source: ContextPanelSource | undefined,
    navigate: (sessionId: string) => Promise<DesktopBrowserState>,
    newTab = false,
  ) {
    operation.value += 1
    let isCurrent = currentOperation()
    function select(key?: string) {
      act(() => taskContext.openBrowser(source, key))
      isCurrent = currentOperation()
    }
    try {
      let key = newTab ? crypto.randomUUID() : undefined
      const existing = !newTab && taskContext.hasTab(browserTabId(conversationId))
      if (!existing)
        select(key)
      let state = await ensureBrowserSession(conversationId, key, false)
      retainBrowserSession(state, key)
      if (!isCurrent())
        return
      if (!key) {
        const detached = await options.browser.listDetachedSessions()
        if (!isCurrent())
          return
        if (detached.includes(state.sessionId) || taskContext.groupOf(browserTabId(conversationId)) !== 'main') {
          key = crypto.randomUUID()
          select(key)
          state = await ensureBrowserSession(conversationId, key, false)
          retainBrowserSession(state, key)
          if (!isCurrent())
            return
        }
        else if (existing) {
          select()
        }
      }
      const next = await navigate(state.sessionId)
      if (isCurrent())
        updateBrowserState(next)
    }
    catch (error) {
      if (isCurrent())
        options.onError(error)
    }
  }

  async function openWebLink(
    url: string,
    source?: ContextPanelSource,
    mode: WebLinkOpenMode = 'default',
  ): Promise<void> {
    if (!/^https?:\/\//i.test(url))
      return
    const target = mode === 'default' ? options.linkOpening.value : mode
    if (target === 'system') {
      window.open(url, '_blank', 'noopener,noreferrer')
      return
    }
    const conversationId = source?.conversationId ?? options.activeConversationId.value
    if (!conversationId)
      return
    await openInTaskBrowser(conversationId, source, id => options.browser.navigate(id, url), target === 'in-app-new-tab')
  }

  function fileArtifact(path: string, source?: ContextPanelSource) {
    const conversationId = source?.conversationId ?? options.activeConversationId.value
    return resolveChatArtifactTarget(options.runOutputs.value.flatMap(output => output.artifacts)
      .filter(artifact => artifact.conversationId === conversationId), path)
  }

  function conversationSpace(conversationId: string) {
    if (conversationId === options.activeConversationId.value && options.activeSpace?.value)
      return options.activeSpace.value
    const spaceId = options.scopeSpaceIds.value.get(taskContextPanelScope(conversationId))
    return options.spaces.value.find(space => space.id === spaceId)
  }

  function canPreviewFile(path: string) {
    return Boolean(options.activeConversationId.value && localFileLinkPath(path))
  }

  function previewFile(href: string, source?: ContextPanelSource, providerId?: string) {
    const conversationId = source?.conversationId ?? options.activeConversationId.value
    if (!conversationId || providerId || !conversationSpace(conversationId))
      return openFileLink(href, source, providerId)
    const queue = fileQueue ??= { next: Promise.resolve() }
    const next = queue.next.then(() => {
      if (!disposed && fileQueue === queue)
        return openFileLink(href, source)
    })
    queue.next = next
    return next.finally(() => {
      if (fileQueue === queue && queue.next === next)
        fileQueue = undefined
    })
  }

  function openDocumentLink(tabId: string, document: SpaceFileTarget | TaskFileTarget, href: string) {
    const group = taskContext.groupOf(tabId)
    const tab = taskContext.groupActiveTab(group)
    if (tab?.id !== tabId || closingTabs.has(tabId) || !href || /^[#?]/.test(href))
      return
    const link = splitFileLink(href)
    const path = documentLinkPath(document.path, link.path)
    const source = contextTabSource(tab) ?? undefined
    if (!path)
      return options.onInvalidFileLink()
    if ('conversationId' in document)
      return openTaskFile({ conversationId: document.conversationId, href: encodeURIComponent(path) }, source, link.selection)

    const target = isAbsolutePath(path)
      ? artifactFileTarget(taskContext.fileSpaces.value.find(space => space.id === document.spaceId) ?? null, path)
      : { ...document, path }
    if (!target?.path || !spaceFileTargetSchema.safeParse(target).success)
      return options.onInvalidFileLink()
    if (tab.kind === 'files' && tab.target.spaceId === target.spaceId && tab.target.directoryId === target.directoryId && tab.target.revision === target.revision)
      return actInGroup(group, () => taskContext.selectFile(tabId, target.path, link.selection))
    return act(() => taskContext.locateFile(target, 'file', source, link.selection, false))
  }

  async function openFileLink(href: string, source?: ContextPanelSource, providerId?: string) {
    const { path, selection } = splitFileLink(href)
    const artifact = fileArtifact(path, source)
    if (artifact) {
      await dispatchArtifact(artifact, providerId, { selection })
      return
    }
    const conversationId = source?.conversationId ?? options.activeConversationId.value
    if (!conversationId) {
      options.onError()
      return
    }
    const context = source ?? (options.activeRunId.value ? { conversationId, runId: options.activeRunId.value } : undefined)
    return openTaskFile({ conversationId, href: path }, context, selection, providerId)
  }

  async function openTaskFile(link: TaskFileLink, context: ContextPanelSource | undefined, selection: FileSelection, providerId?: string) {
    const { conversationId, href } = link
    operation.value += 1
    const isCurrent = currentOperation()
    try {
      const space = conversationSpace(conversationId)
      if (space && linuxWorkspaceOf(space)) {
        const target = resolveChatToolFileTarget(space, href)
        if (!target)
          throw new Error('FILE_DIRECTORY_UNAVAILABLE')
        act(() => taskContext.locateFile(target, href.endsWith('/') ? 'directory' : 'file', context, selection, false))
        return
      }
      const file = await options.files.resolve(link)
      if (isCurrent()) {
        await openResource({ name: file.name, kind: file.kind, source: { kind: 'task', target: file.target }, context }, (provider, current, signal) => {
          const target = space && !providerId && artifactFileTarget(space, file.target.path)
          if (target)
            act(() => taskContext.locateFile(target, file.kind, context, selection, false))
          else
            return options.openFile(file, context, provider, current, signal)
        }, providerId)
      }
    }
    catch (error) {
      if (isCurrent())
        options.onError(error)
    }
  }

  return {
    ...taskContext,
    ...groupWindows,
    snapshot: () => taskContext.snapshot(tab => snapshotBrowserTab(tab, browserStates.value[tab.id])),
    openBrowserAddressFile,
    resolveContextTarget({ groupId, scope, fileTabId }: WorkbenchContextTarget) {
      if (fileTabId && (!taskContext.hasTab(fileTabId) || closingTabs.has(fileTabId) || taskContext.groupOf(fileTabId) !== groupId))
        return null
      const current = taskContext.resolveScope(scope)
      return !disposed && current && groupWindows.isGroupAvailable(groupId) ? { groupId, scope: current } : null
    },
    activeBrowserState,
    browserTabTasks: options.browserTabTasks,
    browserGuestSnapshot: options.guestCatalog.snapshot,
    browserStates: readonly(browserStates),
    async revealAgentPage(page: DesktopBrowserPageIdentity) {
      const isCurrent = currentOperation()
      return await browserSessions.revealAgentPage(page) && isCurrent()
    },
    fileSpacePickerOpen: readonly(fileSpacePickerOpen),
    fileSpacePickerGroup: readonly(fileSpacePickerGroup),
    setFileSpacePickerOpen,
    filePickerSpaces,
    requestFiles,
    updateBrowserState,
    retainBrowserSession,
    ensureBrowserSession,
    async addIncognitoTab(sourceId: string, currentUrl = false) {
      const key = INCOGNITO_TAB_PREFIX + crypto.randomUUID()
      const source = browserStates.value[sourceId]
      const url = currentUrl && source?.profileMode === 'default' ? URL.parse(source.url) : null
      if (currentUrl && (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password))
        return
      if (!actInGroup(taskContext.groupOf(sourceId), () => taskContext.registerChildBrowser(sourceId, key, false)) || !url)
        return
      try {
        const state = await ensureBrowserSession(null, key, false)
        retainBrowserSession(state, key)
        if (state.profileMode === 'incognito' && !disposed && taskContext.hasTab(browserTabId(null, key)))
          updateBrowserState(await options.browser.navigate(state.sessionId, url.href))
      }
      catch (error) {
        options.onError(error)
      }
    },
    addBrowser: (groupId = 'main') => actInGroup(groupId, () => taskContext.addBrowser(groupId)),
    runtimeGate,
    resumeTerminal: terminals.resume,
    restartTerminal: terminals.restart,
    isTerminalStarting: terminals.isStarting,
    terminalApi: options.terminal.api,
    addTerminal: async (groupId = 'main') => {
      if (!groupWindows.isGroupAvailable(groupId))
        return
      await actInGroup(groupId, () => terminals.create(currentOperationFor(groupId), groupId))
    },
    confirmTerminalDiscard: terminals.confirmDiscard,
    adoptDraft(id: string, conversationId: string) {
      terminals.adoptDraft(id, conversationId)
      taskContext.adoptDraft(id, conversationId)
    },
    openFiles: (spaceId: string, directoryId?: string, groupId = 'main') => actInGroup(groupId, () => taskContext.openFiles(spaceId, directoryId, groupId)),
    locateFile: (...args: Parameters<typeof taskContext.locateFile>) => act(() => taskContext.locateFile(...args)),
    openWebLink,
    canPreviewFile,
    conversationSpace,
    previewFile,
    openDocumentLink,
    closeTab,
    closeDocuments,
    closeTabs,
    pendingTabClose: (tabId: string) => closingTabs.get(tabId),
    discardDraft: (id: string) => {
      operation.value += 1
      interaction += 1
      const removed = taskContext.discardDraft(id)
      const releaseTerminals = terminals.discard(`draft:${id}`, removed)
      const releaseBrowsers = browserSessions.detachTabs(new Set(removed.map(tab => tab.id)))
      return () => Promise.all([releaseTerminals(), releaseBrowsers()])
    },
    discardConversation: (id: string) => act(() => {
      const removed = taskContext.discardConversation(id)
      void terminals.discard(`task:${id}`, removed)().catch(options.terminal.onError)
      browserSessions.discardConversation(id, new Set(removed.map(tab => tab.id)))
    }),
    findArtifact,
    fileArtifact,
    onFileError: options.onError,
    openArtifact,
    openBrowser: () => act(taskContext.openBrowser),
    openChanges: (target?: string | LocalChangeSetSummary, source?: ContextPanelSource, branchId?: string | null, groupId = 'main') =>
      actInGroup(groupId, () => taskContext.openChanges(target, source, branchId, groupId)),
    openView: (viewId: string, label: string, source?: ContextPanelSource, dirty?: boolean, groupId = 'main', scope?: ContextPanelScope) =>
      actInGroup(groupId, () => taskContext.openView(viewId, label, source, dirty, groupId, scope)),
    selectTab: (id: string) => {
      const group = taskContext.groupOf(id)
      return actInGroup(group, () => taskContext.selectTab(id))
    },
    toggle: () => act(taskContext.toggle),
  }
}

export type TaskResourcePanel = ReturnType<typeof useTaskResourcePanel>
