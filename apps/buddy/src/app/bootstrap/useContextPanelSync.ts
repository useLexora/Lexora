import type { DesktopWorkbench } from '../workbench/desktopWorkbenchContext'
import type { TaskResourcePanel } from '@/modules/tasks/contracts'
import { watch } from 'vue'

export function useContextPanelSync(
  workbench: Pick<DesktopWorkbench, 'controller' | 'initialized'>,
  resources: Pick<TaskResourcePanel, 'activeTab' | 'snapshot'>,
) {
  watch(() => resources.activeTab.value?.id, () => {
    if (workbench.controller.context.values['focus.area'] !== 'context')
      return
    const tab = resources.activeTab.value
    if (tab?.kind === 'view')
      workbench.controller.focus(tab.viewId)
    else
      workbench.controller.focusContext()
  }, { flush: 'sync' })

  watch(() => workbench.initialized ? JSON.stringify(resources.snapshot()) : undefined, (snapshot) => {
    if (snapshot !== undefined)
      workbench.controller.setAuxiliary('context', JSON.parse(snapshot))
  })
}
