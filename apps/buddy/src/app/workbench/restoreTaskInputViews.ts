import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { WorkbenchLayout } from '@/workbench/common/workbench'
import { createPane, panes, removePane, resourceKey } from '@/workbench/common/workbench'
import { isLegacyDraftResource, parseTaskResource, taskResource } from './taskResource'

export async function restoreTaskInputViews(layout: WorkbenchLayout, api: Pick<LocalChatApi['composerDrafts'], 'find'>): Promise<void> {
  function remove(id: string) {
    delete layout.views[id]
    for (const [windowId, window] of [['main', layout] as const, ...Object.entries(layout.windows ?? {})]) {
      const pane = panes(window.root).find(pane => pane.view === id)
      if (!pane)
        continue
      const root = removePane(window.root, pane.id)
      if (root || windowId === 'main') {
        window.root = root ?? createPane(pane.id)
        if (window.activePane === pane.id)
          window.activePane = panes(window.root)[0]!.id
        if ('returnSlots' in window)
          delete window.returnSlots[id]
      }
      else if (layout.windows) {
        delete layout.windows[windowId]
      }
      break
    }
  }
  for (const view of Object.values(layout.views)) {
    const resource = parseTaskResource(view.resource)
    if (!resource || resource.scheme !== 'draft' || isLegacyDraftResource(resource))
      continue
    const draft = await api.find(view.resource.id)
    if (draft?.scope.kind === 'task')
      continue
    if (draft && 'conversationId' in draft.scope) {
      view.resource = taskResource(draft.scope.conversationId, 'branchId' in draft.scope ? draft.scope.branchId : undefined)
      const key = resourceKey(view.resource)
      for (const alias of Object.values(layout.views)) {
        if (alias.id !== view.id && alias.type === view.type && resourceKey(alias.resource) === key)
          remove(alias.id)
      }
      continue
    }
    if (draft)
      continue
    remove(view.id)
  }
}
