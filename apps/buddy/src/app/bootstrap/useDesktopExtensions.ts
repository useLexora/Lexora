import type { JsonValue } from '@buddy-shared/workbench/workbenchState'
import type { Router } from 'vue-router'
import type { DesktopWorkbench } from '../workbench/desktopWorkbenchContext'
import type { ApplicationSettings } from '@/modules/settings/contracts'
import type { TaskResourcePanel } from '@/modules/tasks/contracts'
import type { useDesktopTheme } from '@/theme/useDesktopTheme'
import { useMessage } from 'naive-ui'
import { computed, nextTick, onMounted, onScopeDispose, shallowRef, watch } from 'vue'
import { translateBuddy } from '@/i18n/buddyI18n'
import { ExtensionWindowStyleController, useExtensionState, useExtensionUiContributions, useExtensionViews, useProvideExtensionContext } from '@/modules/extensions'
import { DesktopExtensionControl, DesktopExtensionMenu, DesktopExtensionSlot } from '@/modules/extensions/ui'
import { useSettingsRegistry } from '@/modules/settings'
import { contentWindows } from '@/platform/desktop/contentWindows'
import { useProvideWorkbenchCommands } from '@/shared/ui/contributions/workbenchCommands'
import { useProvideWorkbenchUi } from '@/shared/ui/contributions/workbenchUiContext'
import { useReferenceTargetPicker } from '@/shared/ui/selection/useReferenceTargetPicker'
import { ThemeMaterialController } from '@/theme/ThemeMaterialController'
import { SemanticAnchorRegistry } from '@/workbench/browser/surfaces/SemanticAnchorRegistry'
import { WorkbenchPaneRegistry } from '@/workbench/browser/surfaces/WorkbenchPaneRegistry'
import { contextViewTab } from '@/workbench/common/contextViewTab'
import { commandLabel } from '@/workbench/common/workbench'
import { useDesktopPages } from '../router/useDesktopPages'
import { createWorkbenchDataPort } from '../workbench/createWorkbenchDataPort'
import { useExtensionContributions } from '../workbench/useExtensionContributions'
import { useExtensionReferences } from '../workbench/useExtensionReferences'

function useWorkbenchCommands(controller: DesktopWorkbench['controller'], reportFailure: () => void) {
  const revision = shallowRef(0)
  onScopeDispose(controller.registry.subscribe(() => revision.value++))
  onScopeDispose(controller.subscribe(() => revision.value++))
  useProvideWorkbenchCommands({
    reportFailure,
    entries: computed(() => {
      void revision.value
      return [...controller.registry.commands.values()].flatMap((command) => {
        if (!command.slash || (command.enabled && !command.enabled(controller.context)))
          return []
        const { name, description, origin } = command.slash
        return [{ id: command.id, name, title: commandLabel(command), description, origin }]
      })
    }),
    execute: async (id, argumentsText, instanceId) => {
      const execution = await controller.commands.execute(id, { source: 'slash', arguments: argumentsText, paneId: instanceId })
      if (execution.status === 'unavailable')
        throw new Error('EXTENSION_COMMAND_UNAVAILABLE')
      return (execution.result ?? null) as JsonValue
    },
  })
}

export function useDesktopExtensions(options: {
  workbench: DesktopWorkbench
  router: Router
  settings: ApplicationSettings
  theme: ReturnType<typeof useDesktopTheme>
  resources: () => TaskResourcePanel
}) {
  const { workbench, router, settings, theme, resources } = options
  const { api, controller } = workbench
  const { language } = settings
  const message = useMessage()
  const extensions = useExtensionState(api.extensions)
  const settingsRegistry = useSettingsRegistry(extensions.installed)
  const pages = useDesktopPages(router, extensions.installed, language)
  const paneRegistry = new WorkbenchPaneRegistry(() => controller.layout.activePane)
  onMounted(() => paneRegistry.start())
  onScopeDispose(() => paneRegistry.dispose())
  onScopeDispose(controller.onDidChangeLayout(paneRegistry.invalidate).dispose)
  onScopeDispose(paneRegistry.onDidChange((change) => {
    void api.extensions.updatePanes([...change.snapshot]).catch(() => {})
  }).dispose)
  useWorkbenchCommands(controller, () => message.error(translateBuddy(language.value, 'desktop.command.inputFailed')))

  const extensionViews = useExtensionViews(api.extensions, extensions.installed, computed(() => pages.context.value.values))
  const pageContext = controller.contextKeys.bind()
  onScopeDispose(pageContext.dispose)
  watch(() => pages.context.value.values, values => pageContext.update(values), { immediate: true, flush: 'sync' })
  const anchors = new SemanticAnchorRegistry()
  const windowStyles = new ExtensionWindowStyleController(extensions.installed)
  onScopeDispose(() => windowStyles.dispose())
  const materials = new ThemeMaterialController(anchors)
  onScopeDispose(() => {
    materials.dispose()
    anchors.dispose()
  })
  useProvideWorkbenchUi({ anchors, panes: paneRegistry, controlRenderer: DesktopExtensionControl, slotRenderer: DesktopExtensionSlot, menuRenderer: DesktopExtensionMenu })
  const ui = useExtensionUiContributions(extensions.installed, controller.configuration)

  function extensionWindow(viewId: string) {
    let tabId: string
    if (viewId.startsWith('browser:')) {
      tabId = viewId.slice('browser:'.length)
    }
    else {
      const { views } = controller.layout
      const view = views[viewId]
      if (view?.location !== 'context')
        return null
      tabId = contextViewTab(view, views)
    }
    const group = resources().groupOf(tabId)
    if (group === 'main')
      return null
    return contentWindows.windows.value.find(entry => entry.kind === 'context' && entry.id === group && !entry.window.closed)
  }

  function extensionDocument(viewId: string) {
    const entry = extensionWindow(viewId)
    return entry === null ? document : entry?.root.ownerDocument ?? null
  }

  const { picker, chooseTarget } = useReferenceTargetPicker()
  const extensionReferences = useExtensionReferences({
    references: workbench.selectionReferences,
    controller,
    persistence: workbench.persistence,
    pool: workbench.pool,
    api: api.extensions,
    views: extensionViews,
    installed: extensions.installed,
    writeClipboard: api.clipboard.writeText,
    chooseTarget,
    prepareNewTaskInput: workbench.prepareNewTaskInput,
    showTarget: workbench.showTaskInput,
    showPage: workbench.showReferencePage,
    notifySuccess: result => message.success(result.kind === 'view'
      ? translateBuddy(language.value, 'desktop.chat.quoteAddedToTarget', { title: result.title })
      : translateBuddy(language.value, result.kind === 'clipboard' ? 'desktop.chat.quoteCopied' : 'desktop.chat.quoteAddedToNewTask')),
  })
  useExtensionContributions({
    resources,
    language,
    controller,
    renderers: workbench.renderers,
    persistence: workbench.persistence,
    installed: extensions.installed,
    api: api.extensions,
    views: extensionViews,
    ui,
    ready: () => workbench.initialized,
    receiveReference: extensionReferences.receive,
  })
  useProvideExtensionContext({
    data: createWorkbenchDataPort({
      api: api.localChat,
      copies: workbench.copies,
      language: () => language.value,
      gitExecutable: () => settings.config.value?.desktop.gitExecutable,
      resources,
      controller,
      pool: workbench.pool,
    }),
    settingsLocation: settingsRegistry.extensionLocation,
    authoring: {
      author: computed(() => settings.config.value?.desktop.pluginAuthor ?? ''),
      save: author => settings.updateSettings({ desktop: { pluginAuthor: author } }),
    },
    state: extensions,
    views: extensionViews,
    themeColors: theme.extensionColors,
    themeRevision: theme.revision,
    anchors,
    ui,
    workbench: pages.context,
    language,
    isDark: theme.isDark,
    startCreation: prompt => workbench.startTaskWithSkill('plugin-creator', prompt),
    endInteraction: id => controller.interactions.end(id),
    focusView: (id) => {
      controller.focus(id)
    },
  })
  onScopeDispose(controller.subscribe(() => void nextTick(extensionViews.layout)))
  return { extensions, extensionViews, settingsRegistry, pages, picker, chooseTarget, extensionWindow, extensionDocument }
}
