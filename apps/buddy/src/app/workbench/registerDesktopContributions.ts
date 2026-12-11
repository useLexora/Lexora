import type { ViewRendererRegistry } from '@/workbench/browser/ViewRendererRegistry'
import type { WorkbenchController } from '@/workbench/services/WorkbenchController'
import type { WorkingCopyService } from '@/workbench/services/WorkingCopyService'
import { builtinFileOpeningProviders } from '@buddy-shared/files/fileOpening'
import { parseWorkbenchUiSelection, workbenchUiSelectionKey, workbenchUiTargetCatalog } from '@buddy-shared/workbench/workbenchUi'
import { computed } from 'vue'
import { contentWindows } from '@/platform/desktop/contentWindows'
import { panes } from '@/workbench/common/workbench'
import { workbenchLabels } from '@/workbench/common/workbenchLabels'
import DesktopExecutionContribution from './DesktopExecutionContribution.vue'
import DesktopFileContribution from './DesktopFileContribution.vue'
import DesktopTaskContribution from './DesktopTaskContribution.vue'

export function registerDesktopContributions(controller: WorkbenchController, renderers: ViewRendererRegistry, copies: WorkingCopyService, language: () => string) {
  const presentation = computed(() => workbenchLabels(language()))
  const labels = () => presentation.value
  function nextPane(paneId = controller.layout.activePane) {
    const windowId = controller.windowOfPane(paneId)
    const root = windowId && controller.windowRoot(windowId)
    if (!root)
      return null
    const members = panes(root)
    const index = members.findIndex(pane => pane.id === paneId)
    return { windowId, pane: members[(index + 1) % members.length]! }
  }
  controller.registry.register('lexora.tasks', (scope) => {
    scope.cleanup(renderers.register('tasks.execution', DesktopExecutionContribution))
    scope.view({ id: 'tasks.execution', renderer: 'tasks.execution', locations: ['context'], label: 'Subtask', supports: resource => resource.scheme === 'execution', multiple: false })
    scope.cleanup(renderers.register('tasks.editor', DesktopTaskContribution))
    scope.view({ id: 'tasks.editor', renderer: 'tasks.editor', locations: ['main'], label: 'Task', supports: resource => ['task', 'draft'].includes(resource.scheme), multiple: false, prepareBeforeOpen: false })
  })
  controller.registry.register('lexora.files', (scope) => {
    scope.configuration({ id: 'files.autoSave', defaultValue: 'afterDelay', validate: value => value === 'off' || value === 'afterDelay' })
    for (const provider of builtinFileOpeningProviders)
      scope.fileOpener(provider)
    scope.cleanup(renderers.register('files.view', DesktopFileContribution))
    scope.view({ id: 'files.preview', renderer: 'files.view', label: 'Preview', locations: ['context'], supports: resource => ['file-preview', 'task-file'].includes(resource.scheme), multiple: true })
    scope.view({ id: 'files.editor', renderer: 'files.view', label: 'Text editor', locations: ['context'], supports: resource => resource.scheme === 'file', multiple: true, priority: 10 })
    scope.command({ id: 'file.save', label: () => labels().save, keybinding: 'Mod+S', shortcutScope: 'context', enabled: context => !!context.view && copies.dirty(context.view.resource), execute: context => copies.save(context.view!.resource) })
  })
  controller.registry.register('lexora.workbench', (scope) => {
    for (const target of workbenchUiTargetCatalog)
      scope.configuration({ id: workbenchUiSelectionKey(target), defaultValue: '', validate: value => parseWorkbenchUiSelection(value, target.selection === 'multiple') !== null })
    scope.command({ id: 'editor.wordWrap', label: () => language() === 'en-US' ? 'Toggle word wrap' : '切换自动换行', enabled: context => context.values['resource.scheme'] === 'file', execute: (context) => {
      const view = context.view!
      controller.updateView(view.id, { state: { ...view.state, wrap: !(view.state.wrap ?? controller.configuration.get('workbench.wordWrap')) } })
    } })
    scope.configuration({ id: 'workbench.tabSize', defaultValue: 2, validate: value => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 8 })
    scope.configuration({ id: 'workbench.wordWrap', defaultValue: false, validate: value => typeof value === 'boolean' })
    scope.command({ id: 'view.close', label: () => labels().closeTask, keybinding: 'Mod+W', shortcutScope: 'main', enabled: context => !!context.pane && context.view?.location === 'main' && (controller.windowOfPane(context.pane.id) !== 'main' || Number(context.values['pane.count'] ?? 1) > 1), execute: context => controller.close(context.view!.id) })
    scope.command({ id: 'view.focusNext', label: () => labels().focusNext, keybinding: 'Mod+J', execute: ({ pane }) => {
      const next = nextPane(pane?.id)
      if (!next)
        return
      controller.activate(next.pane.id)
      const owner = next.windowId === 'main' ? document : contentWindows.windows.value.find(entry => entry.id === next.windowId)?.root.ownerDocument
      owner?.querySelector<HTMLElement>(`[data-pane-id="${CSS.escape(next.pane.id)}"]`)?.focus()
    } })
    scope.command({ id: 'view.moveNext', label: () => labels().moveNext, keybinding: 'Mod+Shift+J', shortcutScope: 'main', enabled: context => !!context.pane && context.view?.location === 'main', execute: (context) => {
      const next = nextPane(context.pane?.id)
      if (next)
        return controller.move(context.view!.id, next.pane.id)
    } })
  })
}
