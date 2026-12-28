import type { WorkbenchContext } from './workbenchContext'
import type { ContentDragMove, PinnedInsertion } from '@/platform/desktop/contentWindowDrop'
import type { DropPosition, PaneReturnPlan } from '@/workbench/common/workbench'
import { inject } from 'vue'
import { useContentTabDrag } from '@/platform/desktop/useContentTabDrag'
import { panes } from '../common/workbench'
import { workbenchKey } from './workbenchContext'

function createTaskDragHandlers(
  workbench: Pick<WorkbenchContext, 'controller' | 'dropPosition' | 'panels'>,
  viewId?: () => string,
) {
  const preview = workbench.dropPosition
  function planTaskReturn(paneId: string, position: DropPosition, targetHostId: string): PaneReturnPlan | null {
    const root = workbench.controller.windowRoot(targetHostId)
    const pane = root && panes(root).find(item => item.id === paneId)
    if (!pane || (pane.view && pane.view === viewId?.()))
      return null
    return !pane.view || position === 'center' ? { targetId: paneId, position: 'center' } : { targetId: paneId, position, ratio: 0.5 }
  }
  function showTaskReturn(plan: PaneReturnPlan | null) {
    const ratio = plan && plan.position !== 'center' ? plan.ratio : undefined
    if (preview.value?.paneId !== plan?.targetId || preview.value?.position !== plan?.position || preview.value?.ratio !== ratio)
      preview.value = plan ? { paneId: plan.targetId, position: plan.position, ratio } : null
  }
  return {
    planTaskReturn,
    showTaskReturn,
    clearPreview: () => showTaskReturn(null),
    onDragActive(active: boolean) {
      if (active)
        workbench.panels.beginDrag()
      else
        workbench.panels.endDrag(false)
    },
  }
}

export function useTaskTitleDrag(
  moveAction: () => ContentDragMove | undefined,
  title: () => string,
  viewId?: () => string,
  previewElement?: () => HTMLElement | null,
  extra?: { pinnedInsertion?: PinnedInsertion, reuseWindow?: () => boolean, subtitle?: string, taskId?: string },
) {
  const workbench = inject(workbenchKey, null)
  return useContentTabDrag(() => {
    const move = moveAction()
    if (!workbench || !move)
      return null
    return {
      kind: 'task',
      title: title(),
      move,
      previewElement,
      ...extra,
      ...createTaskDragHandlers(workbench, viewId),
    }
  }, () => Boolean(moveAction()))
}
