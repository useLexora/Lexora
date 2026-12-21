import type { DesktopBrowserApi } from '@buddy-shared/browser/browserDesktopApi'
import type { SpaceFileTarget } from '@buddy-shared/spaces/spaceFileApi'
import type { TaskWorkspacePool } from './TaskWorkspacePool'
import type { TaskResourcePanel } from '@/modules/tasks/contracts'
import type { SelectionReferenceLocateRequest, SelectionReferenceProvider, WorkbenchSelectionReferences } from '@/shared/ui/selection/workbenchSelectionReferences'
import type { WorkbenchController } from '@/workbench/services/WorkbenchController'
import { isTextArtifactMimeType } from '@buddy-shared/artifacts/artifactApi'
import { buddyArtifactQuoteSchema, buddyBrowserQuoteSchema, buddyFileQuoteSchema, buddyMessageQuoteSchema } from '@buddy-shared/conversation/buddyUserContent'
import { isMarkdownFile } from '@/shared/ui/files/fileDocumentPresentation'
import { mainViews } from '@/workbench/common/workbench'

export interface BuiltinSelectionReferenceOptions {
  focusView?: (id: string) => void
  controller: WorkbenchController
  pool: TaskWorkspacePool
  openFile: (target: SpaceFileTarget, current: () => boolean) => Promise<string | null | undefined>
  resources: () => TaskResourcePanel
  independent: () => boolean
  ready: () => boolean
  locateFile: (target: SpaceFileTarget) => Promise<unknown>
  browser?: DesktopBrowserApi
  navigationVersion: () => number
}

function sourceOwner(scope: string | undefined, independent: boolean): string | null {
  return !independent && scope && /^(?:task|draft):/.test(scope) ? scope : null
}

function captureTabScope(options: BuiltinSelectionReferenceOptions, request: SelectionReferenceLocateRequest) {
  const resources = options.resources()
  let activeTabId = resources.focusedTab.value?.id
  return {
    resources,
    current: () => request.current() && resources.focusedTab.value?.id === activeTabId,
    acceptTab(id: string): boolean {
      const selected = resources.focusedTab.value?.id
      if (!request.current() || (selected !== activeTabId && selected !== id))
        return false
      activeTabId = selected
      return true
    },
  }
}

function createFileProvider(options: BuiltinSelectionReferenceOptions): SelectionReferenceProvider {
  const captureSource: NonNullable<SelectionReferenceProvider['captureSource']> = (viewId) => {
    const view = options.controller.layout.views[viewId]
    if (!view || !['file', 'file-preview'].includes(view.resource.scheme))
      return null
    const tabId = typeof view.state.contextTabId === 'string' ? view.state.contextTabId : view.id
    const tab = options.resources().allTabs.value.find(tab => tab.id === tabId)
    if (view.location === 'context' && !tab)
      return null
    const independent = options.independent()
    return {
      identity: JSON.stringify([view.id, view.resource, view.state.mode, view.state.preview, independent, tab?.scope]),
      owner: sourceOwner(tab?.scope, independent),
    }
  }
  return {
    captureSource,
    resolveLocate(quote) {
      const parsed = buddyFileQuoteSchema.safeParse(quote)
      if (!parsed.success)
        return null
      const reference = parsed.data
      return async (request) => {
        const scope = captureTabScope(options, request)
        await options.locateFile(reference.source.file)
        if (!scope.current())
          return false
        const id = await options.openFile(reference.source.file, scope.current)
        const view = id ? options.controller.layout.views[id] : null
        if (!view)
          return false
        const tabId = typeof view.state.contextTabId === 'string' ? view.state.contextTabId : view.id
        if (!scope.acceptTab(tabId))
          return false
        options.controller.updateView(view.id, { state: { ...view.state, mode: reference.source.format === 'markdown' ? 'preview' : 'source' } })
        const identity = captureSource(view.id)?.identity
        return !!identity && await request.reveal(view.id, reference, () => scope.current() && captureSource(view.id)?.identity === identity)
      }
    },
  }
}

function createArtifactProvider(options: BuiltinSelectionReferenceOptions): SelectionReferenceProvider {
  const captureSource: NonNullable<SelectionReferenceProvider['captureSource']> = (viewId) => {
    const resources = options.resources()
    const tab = resources.allTabs.value.find(tab => tab.id === viewId && tab.kind === 'artifact')
    if (!tab || tab.kind !== 'artifact' || resources.groupActiveTab(resources.groupOf(tab.id))?.id !== tab.id
      || tab.artifact.kind !== 'file' || (!isTextArtifactMimeType(tab.artifact.mimeType) && !isMarkdownFile(tab.artifact.name))) {
      return null
    }
    const independent = options.independent()
    return {
      identity: JSON.stringify([tab.id, tab.scope, tab.artifact, tab.viewMode, independent]),
      owner: sourceOwner(tab.scope, independent),
    }
  }
  return {
    captureSource,
    resolveLocate(quote) {
      const parsed = buddyArtifactQuoteSchema.safeParse(quote)
      if (!parsed.success)
        return null
      const reference = parsed.data
      return async (request) => {
        const scope = captureTabScope(options, request)
        const { resources } = scope
        const source = reference.source
        const artifact = resources.findArtifact(source.artifactId)
        if (!artifact || artifact.conversationId !== source.conversationId || artifact.runId !== source.runId || artifact.path !== source.path)
          return false
        await resources.openArtifact(artifact)
        const tab = resources.focusedTab.value
        if (tab?.kind !== 'artifact' || tab.artifact.artifactId !== source.artifactId || !scope.acceptTab(tab.id))
          return false
        resources.setArtifactViewMode(tab.id, source.format === 'markdown' ? 'preview' : 'source')
        const identity = captureSource(tab.id)?.identity
        return !!identity && await request.reveal(tab.id, reference, () => scope.current() && captureSource(tab.id)?.identity === identity)
      }
    },
  }
}

function createBrowserProvider(options: BuiltinSelectionReferenceOptions): SelectionReferenceProvider {
  function identity(resources: TaskResourcePanel, tabId: string): string | null {
    const tab = resources.allTabs.value.find(tab => tab.id === tabId && tab.kind === 'browser')
    const state = resources.browserStates.value[tabId]
    if (!tab || !state || state.status !== 'ready')
      return null
    return JSON.stringify([tab.id, tab.scope, state.sessionId, state.pageId, state.documentVersion, state.url, options.independent()])
  }
  return {
    captureSource(viewId) {
      if (!viewId.startsWith('browser:'))
        return null
      const tabId = viewId.slice('browser:'.length)
      const resources = options.resources()
      const sourceIdentity = identity(resources, tabId)
      if (!sourceIdentity || resources.groupActiveTab(resources.groupOf(tabId))?.id !== tabId)
        return null
      const tab = resources.allTabs.value.find(tab => tab.id === tabId)
      return { identity: sourceIdentity, owner: sourceOwner(tab?.scope, options.independent()) }
    },
    resolveLocate(quote) {
      const parsed = buddyBrowserQuoteSchema.safeParse(quote)
      if (!parsed.success)
        return null
      const reference = parsed.data
      return async (request) => {
        const scope = captureTabScope(options, request)
        const { resources } = scope
        const tab = resources.allTabs.value.find(tab => tab.kind === 'browser' && resources.browserStates.value[tab.id]?.sessionId === reference.source.sessionId && resources.groupTabs(resources.groupOf(tab.id)).some(visible => visible.id === tab.id))
        const sourceIdentity = tab && identity(resources, tab.id)
        if (!tab || !sourceIdentity)
          return false
        const located = await options.browser?.locateElement({ source: reference.source, element: reference.element, text: reference.text })
        if (!located || !scope.current() || identity(resources, tab.id) !== sourceIdentity)
          return false
        const groupId = resources.groupOf(tab.id)
        resources.selectTab(tab.id)
        resources.focusGroup(groupId)
        resources.focusWindow(groupId)
        if (!scope.acceptTab(tab.id))
          return false
        if (groupId === 'main' && !resources.isOpen.value)
          resources.toggle()
        return request.current()
      }
    },
  }
}

function createChatProvider(options: BuiltinSelectionReferenceOptions): SelectionReferenceProvider {
  const captureSource: NonNullable<SelectionReferenceProvider['captureSource']> = (viewId) => {
    const view = options.controller.layout.views[viewId]
    if (!view || !['task', 'draft'].includes(view.resource.scheme))
      return null
    const task = options.pool.peek(view.resource)
    const conversationId = task?.workspace.session.activeConversationId.value
    if (!task || task.workspace.status.isClosing.value || !conversationId)
      return null
    return {
      identity: JSON.stringify([view.id, conversationId, task.workspace.session.activeBranchId?.value, view.state.viewMode, task.session.navigationVersion()]),
      owner: `task:${conversationId}`,
    }
  }
  return {
    captureSource,
    resolveMessageLocate(quote) {
      const parsed = buddyMessageQuoteSchema.safeParse(quote)
      if (!parsed.success)
        return null
      const reference = parsed.data
      return async (request) => {
        const candidates = mainViews(options.controller.layout).flatMap((view) => {
          const task = options.pool.peek(view.resource)
          if (!task || task.workspace.status.isClosing.value
            || task.workspace.session.activeConversationId.value !== reference.source.conversationId) {
            return []
          }
          return [{ view, version: task.session.navigationVersion(), exactBranch: task.workspace.session.activeBranchId?.value === reference.source.branchId }]
        }).toSorted((a, b) => Number(b.exactBranch) - Number(a.exactBranch))
        for (const candidate of candidates) {
          const stillSameTask = () => {
            const view = options.controller.layout.views[candidate.view.id]
            const task = view && options.pool.peek(view.resource)
            return !!view && !!task && !task.workspace.status.isClosing.value
              && task.workspace.session.activeConversationId.value === reference.source.conversationId
              && task.session.navigationVersion() === candidate.version
          }
          if (!stillSameTask())
            continue
          if (await request.revealMessage(candidate.view.id, reference, stillSameTask)) {
            return await request.navigate(async () => {
              if (options.focusView)
                options.focusView(candidate.view.id)
              else options.controller.focus(candidate.view.id)
              return true
            }, stillSameTask)
          }
        }
        return false
      }
    },
  }
}

export function registerBuiltinSelectionReferenceProviders(references: WorkbenchSelectionReferences, options: BuiltinSelectionReferenceOptions): () => void {
  const registrations = [
    references.registerProvider('builtin:chat', createChatProvider(options)),
    references.registerProvider('builtin:file', createFileProvider(options)),
    references.registerProvider('builtin:artifact', createArtifactProvider(options)),
    references.registerProvider('builtin:browser', createBrowserProvider(options)),
  ]
  return () => registrations.forEach(dispose => dispose())
}
