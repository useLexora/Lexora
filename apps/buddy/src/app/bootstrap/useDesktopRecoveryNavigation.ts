import type { Router } from 'vue-router'
import type { DesktopWorkbench } from '../workbench/desktopWorkbenchContext'
import { computed } from 'vue'

export function useDesktopRecoveryNavigation(
  router: Pick<Router, 'currentRoute'>,
  ready: Promise<void>,
  workbench: Pick<DesktopWorkbench, 'focusedTask' | 'activeViewId' | 'revealTask' | 'controller'>,
) {
  const recoveryWorkspace = computed(() => router.currentRoute.value.path === '/tasks' ? workbench.focusedTask.value?.workspace ?? null : null)

  async function openRecoveryTask(id: string, branchId: string, signal: AbortSignal) {
    await ready
    if (signal.aborted)
      return false
    await workbench.revealTask(id, signal, branchId)
    const workspace = recoveryWorkspace.value
    const viewId = workbench.activeViewId.value
    const view = viewId && workbench.controller.layout.views[viewId]
    if (signal.aborted || !view || view.resource.scheme !== 'task' || view.resource.id !== id || view.resource.data.branchId !== branchId
      || workspace?.session.activeConversationId.value !== id || workspace.session.activeBranchId.value !== branchId) {
      return false
    }
    if (view.state.viewMode === 'canvas')
      workbench.controller.updateView(view.id, { state: { ...view.state, viewMode: 'chat' } })
    return true
  }

  return { recoveryWorkspace, openRecoveryTask }
}
