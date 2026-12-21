import type { TaskResourcePanel } from '@/modules/tasks/contracts'
import type { WorkbenchController, WorkbenchLayoutChange } from '@/workbench/services/WorkbenchController'
import { contextPanelSourceSchema } from '@buddy-shared/context-panel/contextPanel'
import { executionTargetSchema } from '@buddy-shared/executions/executionPresentationApi'
import { extensionDocumentInfoSchema } from '@buddy-shared/extensions/extensionDocumentInfo'

export class ContextTabProjection {
  readonly #subscriptions: (() => void)[]

  constructor(readonly controller: WorkbenchController, readonly resources: () => TaskResourcePanel, readonly ready: () => boolean) {
    this.#subscriptions = [
      controller.onDidChangeLayout((change) => {
        if (change.changedViewIds.length || change.removedViewIds.length || change.kind === 'restored')
          this.reconcile(change.contextOpen)
      }).dispose,
      controller.onDidChangeFocus(() => this.#select()).dispose,
    ]
  }

  reconcile(contextOpen?: WorkbenchLayoutChange['contextOpen']): void {
    if (!this.ready())
      return
    const resources = this.resources()
    for (const tab of resources.allTabs.value) {
      if (tab.kind === 'view' && !this.controller.layout.views[tab.viewId])
        resources.removeView(tab.id)
    }
    for (const view of Object.values(this.controller.layout.views)) {
      if (view.location !== 'context' || typeof view.state.contextTabId === 'string' || typeof view.state.inlineOwner === 'string')
        continue
      const info = extensionDocumentInfoSchema.safeParse(view.state.documentInfo)
      const dirty = info.success && info.data.dirty
      if (!resources.hasTab(view.id)) {
        const target = view.resource.scheme === 'execution' ? executionTargetSchema.safeParse(view.resource.data) : null
        const source = contextPanelSourceSchema.safeParse(view.state.contextSource)
        const origin = target?.success ? { conversationId: target.data.conversationId, runId: target.data.runId } : source.success ? source.data : undefined
        const destination = contextOpen?.viewId === view.id ? contextOpen : undefined
        resources.openView(view.id, view.title, origin, dirty, destination?.groupId, destination?.scope)
      }
      else if (resources.allTabs.value.some(tab => tab.id === view.id && tab.kind === 'view' && (tab.label !== view.title || !!tab.dirty !== dirty))) {
        resources.updateView(view.id, view.title, dirty)
      }
    }
    this.#select()
  }

  dispose(): void { for (const stop of this.#subscriptions) stop() }

  #select(): void {
    if (!this.ready())
      return
    const view = this.controller.context.view
    if (view?.location === 'context' && typeof view.state.inlineOwner !== 'string')
      this.resources().selectTab(typeof view.state.contextTabId === 'string' ? view.state.contextTabId : view.id)
  }
}
