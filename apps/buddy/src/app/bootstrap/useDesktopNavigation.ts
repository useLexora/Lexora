import type { DesktopOpenTarget } from '@buddy-electron/shared/desktopApi'
import type { LocalRun } from '@buddy-shared/runs/runApi'
import type { RouteLocationRaw, Router } from 'vue-router'
import type { NotificationCenterStore } from '@/modules/notifications'
import type { DesktopNotification } from '@/modules/notifications/contracts'
import type { TaskSession } from '@/modules/tasks/contracts'
import { useTimeoutFn } from '@vueuse/core'
import { nextTick, onScopeDispose, readonly, shallowRef, watch } from 'vue'
import { createNotificationActions } from '@/modules/notifications'
import { desktopRouteLocations } from '@/shared/navigation/desktopRoutes'

interface DesktopNavigationOptions {
  router: Router
  ready: Promise<void>
  session: Pick<TaskSession, 'activeTaskId' | 'spaceId' | 'navigationVersion' | 'openTask' | 'startTask'>
  notifications: Pick<NotificationCenterStore, 'markSeen'>
  openUpdate: () => Promise<void>
  getRun: (runId: string) => Promise<RunTarget | null>
  activateRunBranch: (run: RunTarget) => Promise<boolean>
  onError: (error: unknown) => void
}

type RunTarget = Pick<LocalRun, 'conversationId' | 'branchId' | 'triggeringMessageId'>

export function useDesktopNavigation(options: DesktopNavigationOptions) {
  const { router, session } = options
  const notificationTarget = shallowRef<{ conversationId: string, branchId: string, messageId: string } | null>(null)
  const highlightTimer = useTimeoutFn(() => notificationTarget.value = null, 3_000, { immediate: false })
  let pending: { controller: AbortController, taskId: string | null, spaceId?: string, version: number } | null = null
  let disposed = false

  function cancel() {
    pending?.controller.abort()
    pending = null
    highlightTimer.stop()
    notificationTarget.value = null
  }

  const stopNavigationGuard = router.beforeEach((to) => {
    if (to.path !== router.resolve(desktopRouteLocations.tasks()).path)
      cancel()
  })
  watch([session.activeTaskId, session.spaceId], ([taskId, spaceId]) => {
    if (pending && session.navigationVersion() !== pending.version && (taskId !== pending.taskId || (pending.spaceId !== undefined && spaceId !== pending.spaceId)))
      cancel()
  })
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

  async function openTask(conversationId: string, runId?: string): Promise<boolean> {
    let opened = false
    await openWorkspace({ taskId: conversationId }, async (signal) => {
      await session.openTask(conversationId, signal)
      if (signal.aborted || session.activeTaskId.value !== conversationId)
        return
      if (!runId) {
        opened = true
        return
      }
      const run = await options.getRun(runId)
      if (signal.aborted || session.activeTaskId.value !== conversationId || run?.conversationId !== conversationId)
        return
      if (!await options.activateRunBranch(run) || signal.aborted || session.activeTaskId.value !== conversationId)
        return
      notificationTarget.value = { conversationId, branchId: run.branchId, messageId: run.triggeringMessageId }
      highlightTimer.start()
      opened = true
    })
    return opened
  }

  async function openSpace(spaceId: string) {
    await openWorkspace({ taskId: null, spaceId }, () => session.startTask(spaceId))
  }

  async function openWorkspace(target: { taskId: string | null, spaceId?: string }, activate: (signal: AbortSignal) => Promise<void>) {
    cancel()
    if (disposed)
      return
    const controller = new AbortController()
    pending = { ...target, controller, version: session.navigationVersion() }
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
  }

  const actions = createNotificationActions()
  actions.register('open-conversation', action => openTask(action.conversationId, action.runId))
  actions.register('open-model-settings', () => navigate(desktopRouteLocations.settings('models')))
  actions.register('open-app-update', options.openUpdate)

  async function openNotification(notification: DesktopNotification) {
    if (notification.action.type === 'open-conversation') {
      try {
        const opened = await openTask(notification.action.conversationId, notification.action.runId)
        if (opened && notification.attention === 'unseen')
          void options.notifications.markSeen(notification)
      }
      catch (error) {
        options.onError(error)
      }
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
      await openTask(target.conversationId, target.runId)
    await nextTick()
    return !disposed && router.currentRoute.value.path === router.resolve(location).path
      && ('kind' in target || session.activeTaskId.value === target.conversationId)
  }

  return { registerNotificationAction: actions.register, navigate, notificationTarget: readonly(notificationTarget), openNotification, openSpace, openTarget, openTask }
}

export type DesktopNavigation = ReturnType<typeof useDesktopNavigation>
