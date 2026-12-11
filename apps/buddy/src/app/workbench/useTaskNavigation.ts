import type { LexoraDesktopApi } from '@buddy-electron/shared/desktopApi'
import type { BuddyUserContentV1 } from '@buddy-shared/conversation/buddyUserContent'
import type { Router } from 'vue-router'
import type { TaskWorkspaceResource } from './taskResource'
import type { TaskWorkspacePool } from './TaskWorkspacePool'
import type { SplitDirection, WorkbenchView } from '@/workbench/common/workbench'
import type { WorkbenchController } from '@/workbench/services/WorkbenchController'
import { buddyUserContentToText, hasBuddyUserContent } from '@buddy-shared/conversation/buddyUserContent'
import { onScopeDispose } from 'vue'
import { userContentToChatComposerDocument } from '@/modules/prompt-input'
import { resourceKey } from '@/workbench/common/workbench'
import { parseTaskResource, resolveTaskResource } from './taskResource'

export function useTaskNavigation(options: {
  api: LexoraDesktopApi
  controller: WorkbenchController
  pool: TaskWorkspacePool
  router: Router
  center: () => string
  focusWindow?: (viewId: string) => boolean
  chooseReplacement: (windowId?: string, signal?: AbortSignal) => Promise<'split' | 'discard' | 'cancel'>
  confirmDiscard: (windowId?: string, signal?: AbortSignal) => Promise<boolean>
  onError: (error: unknown) => void
}) {
  const { api, controller, pool, router, onError } = options
  const confirmedDraftCloses = new WeakMap<AbortSignal, string>()
  let navigationVersion = 0
  let routeVersion = 0
  onScopeDispose(router.beforeEach((to) => {
    if (to.path !== '/tasks') {
      navigationVersion += 1
      routeVersion += 1
      controller.cancelNavigation()
    }
  }))
  async function isDraftDirty(view: WorkbenchView): Promise<boolean> {
    if (view.resource.scheme !== 'draft')
      return false
    const task = pool.peek(view.resource)
    if (task)
      return task.workspace.composer.hasUnsentContent.value
    try {
      const draft = await api.localChat.composerDrafts.get(view.resource.id)
      return hasBuddyUserContent(draft.content)
    }
    catch {
      return false
    }
  }

  async function activateTask(resource: TaskWorkspaceResource, title: string, destination: { paneId?: string, direction?: SplitDirection, state?: WorkbenchView['state'], move?: boolean, signal?: AbortSignal, initialContent?: BuddyUserContentV1, prepareInput?: (viewId: string) => Promise<boolean> } = {}): Promise<string | null> {
    if (destination.signal?.aborted)
      return null
    resource = resolveTaskResource(controller, resource)
    const targetPaneId = destination.paneId ?? options.center()
    const targetPane = controller.pane(targetPaneId)
    const windowId = controller.windowOfPane(targetPaneId)
    if (!targetPane || !windowId)
      return null
    const currentViewId = targetPane.view
    const currentView = currentViewId ? controller.layout.views[currentViewId] : null

    const existingTask = Object.values(controller.layout.views).find(view =>
      resourceKey(view.resource) === resourceKey(resource)
      && (view.location === 'main' || view.location === undefined),
    )

    const isExistingTask = !!existingTask
    const existingPane = existingTask && controller.owner(existingTask.id)
    const showRoute = async () => {
      const destinationWindow = existingPane && !destination.move ? controller.windowOfPane(existingPane.id) : windowId
      if (destinationWindow === 'main')
        await router.push('/tasks')
    }
    if (existingTask && !destination.move && options.focusWindow?.(existingTask.id)) {
      navigationVersion++
      try {
        await pool.open(existingTask.resource)
        return existingTask.id
      }
      catch (error) {
        onError(error)
        return null
      }
    }
    let discardConfirmed = false
    const currentResource = currentView ? parseTaskResource(currentView.resource) : null
    if (!destination.direction && !isExistingTask && currentView && currentResource?.scheme === 'draft') {
      if (resource.scheme === 'draft' && !destination.initialContent && !destination.prepareInput) {
        const currentSpaceId = currentResource.data.spaceId
        const targetSpaceId = resource.data.spaceId
        if (currentSpaceId === targetSpaceId) {
          controller.focus(currentView.id)
          await showRoute()
          return currentView.id
        }
      }
      if (await isDraftDirty(currentView)) {
        if (destination.initialContent || destination.prepareInput)
          return activateTask(resource, title, { ...destination, direction: 'right' })
        const action = await options.chooseReplacement(windowId, destination.signal)
        if (destination.signal?.aborted || controller.pane(targetPaneId)?.view !== currentView.id)
          return null
        if (action === 'cancel') {
          controller.focus(currentView.id)
          return null
        }
        if (action === 'split') {
          return activateTask(resource, title, { ...destination, direction: 'right' })
        }
        discardConfirmed = true
      }
    }

    navigationVersion += 1
    const version = routeVersion
    let id: string | null = null
    let release: (() => void) | undefined
    const preload = currentView && !destination.direction && !existingTask && resource.scheme === 'task' && (destination.move || currentResource?.scheme === 'draft')
    try {
      if (!destination.prepareInput)
        await showRoute()
      if (destination.signal?.aborted || version !== routeVersion || controller.pane(targetPaneId)?.view !== targetPane.view
        || (destination.move && existingTask && controller.owner(existingTask.id)?.id !== existingPane?.id)) {
        return null
      }
      id = await controller.open(resource, title, { ...destination, paneId: targetPaneId }, preload || discardConfirmed
        ? async (signal) => {
          if (preload) {
            const prepared = await pool.prepare(resource)
            release = prepared.release
            resource = prepared.resource
          }
          if (signal.aborted)
            return null
          if (discardConfirmed && currentView)
            confirmedDraftCloses.set(signal, currentView.id)
          return resource
        }
        : undefined)
    }
    catch (error) {
      if (!destination.signal?.aborted)
        onError(error)
      return null
    }
    finally { release?.() }
    if (!id || (!destination.prepareInput && (destination.signal?.aborted || version !== routeVersion)))
      return null
    let prepared = !destination.prepareInput
    try {
      const opened = controller.layout.views[id]
      if (!opened)
        return null
      if (controller.context.view?.id === id)
        options.focusWindow?.(id)
      const task = await pool.open(opened.resource)
      if (!destination.signal?.aborted && controller.layout.views[id] && version === routeVersion) {
        if (destination.prepareInput) {
          prepared = await destination.prepareInput(id)
          if (!prepared)
            return null
          await showRoute()
        }
        if (destination.initialContent) {
          task.workspace.composer.updateComposerContent(buddyUserContentToText(destination.initialContent), userContentToChatComposerDocument(destination.initialContent))
          await task.flushDrafts()
        }
      }
    }
    catch (error) {
      if (controller.layout.views[id])
        onError(error)
      return null
    }
    finally {
      if (!prepared && !isExistingTask && controller.layout.views[id]) {
        const view = controller.layout.views[id]!
        if (view.resource.scheme !== 'draft' || !await isDraftDirty(view)) {
          await controller.close(id)
          if (version === routeVersion && currentView && controller.layout.views[currentView.id])
            controller.focus(currentView.id)
        }
      }
    }
    return id
  }

  async function prepareClose(view: WorkbenchView, windowId?: string, signal?: AbortSignal): Promise<boolean> {
    if (view.resource.scheme !== 'draft' || (signal && confirmedDraftCloses.get(signal) === view.id) || !await isDraftDirty(view))
      return true
    return options.confirmDiscard(windowId, signal)
  }

  return { activateTask, prepareClose, get version() {
    return navigationVersion
  } }
}
