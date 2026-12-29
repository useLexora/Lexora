import type { DesktopOpenTarget } from '@buddy-electron/shared/desktopApi'
import type { HistorySearchHit } from '@buddy-shared/conversation/historySearchApi'
import type { LocalRun } from '@buddy-shared/runs/runApi'
import type { Ref } from 'vue'
import type { RouteLocationRaw, Router } from 'vue-router'
import type { NotificationCenterStore } from '@/modules/notifications'
import type { DesktopNotification } from '@/modules/notifications/contracts'
import type { TaskMessageTarget, TaskResultIntent, TaskSession } from '@/modules/tasks/contracts'
import { useTimeoutFn } from '@vueuse/core'
import { nextTick, onScopeDispose, readonly, shallowRef, watch } from 'vue'
import { createNotificationActions } from '@/modules/notifications'
import { desktopRouteLocations } from '@/shared/navigation/desktopRoutes'

interface DesktopNavigationOptions {
  router: Router
  ready: Promise<void>
  session: Pick<TaskSession, 'activeTaskId' | 'spaceId' | 'navigationVersion' | 'startTask'> & {
    openTask: (conversationId: string, signal: AbortSignal, branchId?: string) => Promise<void>
  }
  activeViewId: Readonly<Ref<string | null>>
  activeBranchId: Readonly<Ref<string | null>>
  notifications: Pick<NotificationCenterStore, 'markSeen'>
  openUpdate: () => Promise<void>
  getRun: (runId: string) => Promise<RunTarget | null>
  activateRunBranch: (run: RunTarget, signal?: AbortSignal) => Promise<boolean>
  onError: (error: unknown) => void
  onSearchMiss?: () => void
}

type RunTarget = Pick<LocalRun, 'conversationId' | 'branchId' | 'triggeringMessageId'>

export function useDesktopNavigation(options: DesktopNavigationOptions) {
  const { router, session } = options
  const notificationTarget = shallowRef<TaskMessageTarget | null>(null)
  const resultIntent = shallowRef<TaskResultIntent | null>(null)
  const highlightTimer = useTimeoutFn(() => notificationTarget.value = null, 3_000, { immediate: false })
  let pending: { controller: AbortController, taskId: string | null, spaceId?: string, version: number } | null = null
  let disposed = false

  function cancel() {
    pending?.controller.abort()
    pending = null
    highlightTimer.stop()
    notificationTarget.value = null
    resultIntent.value = null
  }

  const stopNavigationGuard = router.beforeEach((to) => {
    if (to.path !== router.resolve(desktopRouteLocations.tasks()).path)
      cancel()
  })
  watch([session.activeTaskId, session.spaceId], ([taskId, spaceId]) => {
    if (pending && (resultIntent.value?.location || session.navigationVersion() !== pending.version) && (taskId !== pending.taskId || (pending.spaceId !== undefined && spaceId !== pending.spaceId)))
      cancel()
  }, { flush: 'sync' })
  watch([options.activeBranchId, options.activeViewId], ([id, viewId]) => {
    const location = resultIntent.value?.location ?? notificationTarget.value
    if (location && (location.branchId !== id || (location.viewId && location.viewId !== viewId)))
      cancel()
  }, { flush: 'sync' })
  onScopeDispose(() => {
    disposed = true
    cancel()
    stopNavigationGuard()
  })

  async function navigate(location: RouteLocationRaw) {
    cancel()
    if (disposed)
      return
    try {
      await router.push(location)
    }
    catch (error) {
      if (!disposed)
        options.onError(error)
    }
  }

  function openTask(conversationId: string, runId?: string): Promise<void> {
    return openConversation(conversationId, runId, false)
  }

  async function openConversation(conversationId: string, runId: string | undefined, result: boolean): Promise<void> {
    await openWorkspace({ taskId: conversationId }, async (signal) => {
      const version = session.navigationVersion()
      const stopLookup = runId ? watch([session.activeTaskId, options.activeBranchId, options.activeViewId], cancel, { flush: 'sync' }) : undefined
      const run = runId ? await options.getRun(runId).finally(stopLookup) : null
      if (signal.aborted || version !== session.navigationVersion())
        return
      await session.openTask(conversationId, signal, run?.conversationId === conversationId ? run.branchId : undefined)
      if (signal.aborted || session.activeTaskId.value !== conversationId || run?.conversationId !== conversationId)
        return
      if (!await options.activateRunBranch(run, signal) || signal.aborted || session.activeTaskId.value !== conversationId)
        return
      if (result && resultIntent.value) {
        if (options.activeBranchId.value === run.branchId) {
          const viewId = options.activeViewId.value
          resultIntent.value = { ...resultIntent.value, location: { branchId: run.branchId, triggeringMessageId: run.triggeringMessageId, ...(viewId ? { viewId } : {}) } }
        }
      }
      else {
        notificationTarget.value = { conversationId, branchId: run.branchId, messageId: run.triggeringMessageId }
        highlightTimer.start()
      }
    }, (signal) => {
      if (result && runId) {
        const current = () => !signal.aborted
        resultIntent.value = {
          conversationId,
          resultRunId: runId,
          current,
          cancel: () => {
            if (current())
              cancel()
          },
        }
      }
    })
  }

  async function openSearchHit(hit: HistorySearchHit, query: string): Promise<boolean> {
    const { conversationId, branchId } = hit
    let opened = false
    await openWorkspace({ taskId: conversationId }, async (signal) => {
      await session.openTask(conversationId, signal, hit.kind === 'message' ? branchId : undefined)
      if (signal.aborted || session.activeTaskId.value !== conversationId)
        return
      if (hit.kind === 'message') {
        if (options.activeBranchId.value !== branchId) {
          options.onSearchMiss?.()
          return
        }
        notificationTarget.value = {
          conversationId,
          branchId,
          messageId: hit.messageId,
          searchQuery: query,
          viewId: options.activeViewId.value ?? undefined,
          onRevealed(found) {
            if (signal.aborted)
              return
            notificationTarget.value = null
            if (!found)
              options.onSearchMiss?.()
          },
        }
      }
      opened = true
    })
    return opened
  }

  async function openSpace(spaceId: string) {
    await openWorkspace({ taskId: null, spaceId }, () => session.startTask(spaceId))
  }

  async function openWorkspace(target: { taskId: string | null, spaceId?: string }, activate: (signal: AbortSignal) => Promise<void>, start?: (signal: AbortSignal) => void) {
    cancel()
    if (disposed)
      return
    const controller = new AbortController()
    pending = { ...target, controller, version: session.navigationVersion() }
    start?.(controller.signal)
    try {
      await router.push(desktopRouteLocations.tasks())
      await options.ready
      if (!controller.signal.aborted) {
        await activate(controller.signal)
      }
    }
    catch (error) {
      if (!controller.signal.aborted)
        options.onError(error)
    }
    finally {
      if (!controller.signal.aborted && resultIntent.value && !resultIntent.value.location)
        cancel()
    }
  }

  const actions = createNotificationActions()
  actions.register('open-conversation', action => openTask(action.conversationId, action.runId))
  actions.register('open-model-settings', () => navigate(desktopRouteLocations.settings('models')))
  actions.register('open-app-update', options.openUpdate)

  async function openNotification(notification: DesktopNotification) {
    if (notification.kind === 'automation.run.completed' || notification.kind === 'automation.run.failed') {
      await openConversation(notification.action.conversationId, notification.action.runId, true)
      return
    }
    if (notification.attention === 'unseen')
      void options.notifications.markSeen(notification)
    try {
      await actions.dispatch(notification.action)
    }
    catch (error) {
      options.onError(error)
    }
  }

  async function openTarget(target: DesktopOpenTarget): Promise<boolean> {
    const location = 'kind' in target && target.kind === 'settings' ? desktopRouteLocations.settings('general') : desktopRouteLocations.tasks()
    if ('kind' in target)
      await navigate(location)
    else
      await openConversation(target.conversationId, target.runId, target.reveal === 'result')
    await nextTick()
    return !disposed && router.currentRoute.value.path === router.resolve(location).path
      && ('kind' in target || session.activeTaskId.value === target.conversationId)
  }

  const reviewOperation = (recoveryId: string) => actions.dispatch({ type: 'review-operation', recoveryId })
  return { reviewOperation, registerNotificationAction: actions.register, navigate, resultIntent: readonly(resultIntent), notificationTarget: readonly(notificationTarget), openNotification, openSearchHit, openSpace, openTarget, openTask }
}

export type DesktopNavigation = ReturnType<typeof useDesktopNavigation>
