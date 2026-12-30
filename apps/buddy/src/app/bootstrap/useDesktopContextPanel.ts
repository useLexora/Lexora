import type { Ref } from 'vue'
import type { DesktopWorkbench } from '../workbench/desktopWorkbenchContext'
import type { ExtensionViews } from '@/modules/extensions'
import type { FileOpeningState } from '@/modules/files'
import type { ApplicationSettings } from '@/modules/settings/contracts'
import type { TaskIndex, TaskResourcePanel } from '@/modules/tasks/contracts'
import type { BrowserGuestCatalog } from '@/platform/browser/BrowserGuestCatalog'
import { executionTargetSchema } from '@buddy-shared/executions/executionPresentationApi'
import { terminalLaunchFailureSchema } from '@buddy-shared/terminal/desktopTerminal'
import { useMessage } from 'naive-ui'
import { computed, nextTick, onScopeDispose, watch } from 'vue'
import { translateBuddy } from '@/i18n/buddyI18n'
import { provideExecutionEnvironment, useTaskResourcePanel } from '@/modules/tasks'
import { resolveLocalChatErrorMessage } from '@/shared/lib/localChatError'
import { confirmViewClose } from '../workbench/closeConfirmation'
import { createContextMovePreparation } from '../workbench/prepareContextMove'
import { registerResourceContributions } from '../workbench/registerResourceContributions'
import { draftResource } from '../workbench/taskResource'
import { useTaskResourceSpaces } from '../workbench/useTaskResourceSpaces'
import { useContextPanelSync } from './useContextPanelSync'

type PanelOptions = Parameters<typeof useTaskResourcePanel>[0]

function createTerminal({ api, pool, language }: DesktopWorkbench, showError: (reason: string) => void): PanelOptions['terminal'] {
  return {
    api: {
      ...api.terminal,
      async create(target) {
        if (target.kind === 'draft') {
          await nextTick()
          const task = pool.peek(draftResource(target.id, target.spaceId))
          if (task?.workspace.composer.draftId.value !== target.id || !await task.flushDrafts())
            throw new Error(translateBuddy(language.value, 'desktop.recovery.unsavedInput'))
        }
        return api.terminal.create(target)
      },
    },
    onError(error) {
      const locale = language.value
      const failure = terminalLaunchFailureSchema.safeParse(error)
      const reason = failure.success ? translateBuddy(locale, `desktop.terminal.launch.${failure.data}`) : error instanceof Error ? error.message : String(error)
      showError(translateBuddy(locale, 'desktop.terminal.error', { reason }))
    },
    confirmClose: (count, windowId) => {
      const locale = language.value
      return confirmViewClose({
        title: translateBuddy(locale, 'desktop.terminal.closeTitle'),
        content: translateBuddy(locale, 'desktop.terminal.closeDetail', { count }),
        cancel: translateBuddy(locale, 'common.cancel'),
        choices: [{ label: translateBuddy(locale, 'desktop.terminal.endSession'), type: 'error' }],
      }, windowId)
    },
  }
}

function createFileOpening({ api, controller }: DesktopWorkbench, fileOpening: Pick<FileOpeningState, 'ensureReady' | 'resolve'>): Pick<PanelOptions, 'openFile' | 'fileOpening'> {
  return {
    openFile: async (file, source, provider, current, signal) => {
      if (!current())
        return
      const state = { mode: provider?.renderer === 'text' ? 'source' : 'preview', fileOpeningProvider: provider?.id ?? null, ...(source ? { contextSource: { ...source } } : {}) }
      const id = await controller.open({ scheme: 'task-file', id: JSON.stringify([file.target.conversationId, file.target.path]), data: { ...file.target, kind: file.kind } }, file.name, { location: 'context', state, signal })
      if (!id)
        throw new Error('FILE_OPENER_UNAVAILABLE')
      const view = controller.layout.views[id]
      if (view)
        controller.updateView(id, { state: { ...view.state, ...state } })
    },
    fileOpening: {
      ensureReady: fileOpening.ensureReady,
      resolve: fileOpening.resolve,
      open: async (resource, provider, current, signal) => {
        const prepared = await api.extensions.prepareFileOpening({ providerId: provider.id, location: 'standalone', source: resource.source })
        if (!current())
          return
        const id = await controller.open({ scheme: 'extension', id: JSON.stringify([resource.source, provider.id]), data: { extensionId: prepared.extensionId, viewType: prepared.viewType, resource: prepared.resource } }, resource.name, { viewType: prepared.viewType, location: 'context', signal, state: { version: 0, value: {}, ...(resource.context ? { contextSource: { ...resource.context } } : {}) } })
        if (!id)
          throw new Error('FILE_OPENER_UNAVAILABLE')
      },
    },
  }
}

export function useDesktopContextPanel(options: {
  workbench: DesktopWorkbench
  index: Pick<TaskIndex, 'tasks' | 'spaces'>
  config: ApplicationSettings['config']
  currentPage: Readonly<Ref<string>>
  runtimeReady: Readonly<Ref<boolean>>
  guestCatalog: BrowserGuestCatalog
  extensionViews: Pick<ExtensionViews, 'surfaces' | 'prepareClosePlan'>
  fileOpening: Pick<FileOpeningState, 'ensureReady' | 'resolve'>
}) {
  const { workbench, index, config, currentPage, runtimeReady, guestCatalog, extensionViews, fileOpening } = options
  const { api, controller, activeTask, language } = workbench
  const message = useMessage()
  const resources: TaskResourcePanel = useTaskResourcePanel({
    guestCatalog,
    browserTabTasks: {
      title: id => index.tasks.value.find(task => task.id === id)?.title,
      loadTitles: async ids => new Map((await api.localChat.conversations.getHistoryEntries(ids)).map(({ conversation }) => [conversation.id, conversation.title])),
      revealTask: workbench.revealTask,
      revealDraft: workbench.openRecoveredDraft,
    },
    scopeSpaceIds: useTaskResourceSpaces({ controller, pool: workbench.pool, tasks: index.tasks }),
    activeConversationId: workbench.activeTaskId,
    activeDraftId: computed(() => activeTask.value?.workspace.composer.draftId.value ?? null),
    activeBranchId: computed(() => activeTask.value?.workspace.session.activeBranchId.value ?? null),
    activeRunId: computed(() => {
      const workspace = activeTask.value?.workspace
      return workspace?.execution.activeRun.value?.id
        ?? workspace?.transcript.runs.value.findLast(run => run.branchId === workspace.session.activeBranchId.value
          && run.purpose !== 'conversation.compaction')?.id ?? null
    }),
    activeSpace: computed(() => activeTask.value?.session.activeSpace.value ?? null),
    spaces: index.spaces,
    mode: computed(() => config.value?.desktop.contextPanelMode ?? 'task'),
    linkOpening: computed(() => config.value?.browser.linkOpening ?? 'in-app'),
    autoCollapse: computed(() => config.value?.desktop.contextPanelAutoCollapse ?? false),
    taskVisible: computed(() => currentPage.value === 'lexora.tasks' || !!config.value?.desktop.contextPanelGlobal),
    control: api.contextPanel,
    browser: api.browser,
    terminal: createTerminal(workbench, reason => message.error(reason)),
    files: api.localChat.taskFiles,
    ...createFileOpening(workbench, fileOpening),
    closeFileViews: workbench.closeFileViews,
    closeContextViews: workbench.closeContextViews,
    prepareContextMove: createContextMovePreparation(
      () => controller.layout.views,
      extensionViews,
      async (tabId, signal, reason) => {
        const locale = language.value
        await confirmViewClose({
          title: translateBuddy(locale, 'desktop.context.reloadTitle'),
          content: translateBuddy(locale, reason === 'busy' ? 'desktop.context.waitBeforeMove' : 'desktop.context.saveBeforeMove'),
          cancel: translateBuddy(locale, 'common.close'),
          choices: [],
        }, resources.groupOf(tabId), signal)
      },
      (tabId, signal): Promise<boolean> => {
        const locale = language.value
        return confirmViewClose({
          title: translateBuddy(locale, 'desktop.context.reloadTitle'),
          content: translateBuddy(locale, 'desktop.context.reloadDetail'),
          cancel: translateBuddy(locale, 'common.cancel'),
          choices: [{ label: translateBuddy(locale, 'desktop.context.reloadMove'), type: 'primary' }],
        }, resources.groupOf(tabId), signal)
      },
    ),
    changeSets: computed(() => activeTask.value?.workspace.transcript.changeSets.value ?? []),
    runOutputs: computed(() => activeTask.value?.workspace.transcript.runOutputs.value ?? []),
    onError: error => message.error(error ? resolveLocalChatErrorMessage(error, language.value) : translateBuddy(language.value, 'desktop.context.controlFailed')),
    onInvalidFileLink: () => message.error(translateBuddy(language.value, 'desktop.fileLink.unavailable')),
  })
  watch(runtimeReady, resources.runtimeGate.setRuntimeReady, { immediate: true, flush: 'sync' })
  onScopeDispose(registerResourceContributions(controller.registry, () => resources, () => language.value))
  provideExecutionEnvironment({
    api: api.localChat.executions,
    ready: runtimeReady,
    selectedTarget: computed(() => {
      if (!resources.isOpen.value)
        return null
      const tab = resources.activeTab.value
      const view = tab?.kind === 'view' ? controller.layout.views[tab.viewId] : null
      if (view?.resource.scheme !== 'execution')
        return null
      const target = executionTargetSchema.safeParse(view.resource.data)
      return target.success ? target.data : null
    }),
    open: async (target, label) => {
      const view = await controller.open({ scheme: 'execution', id: `${target.branchId}:${target.runId}`, data: { ...target } }, label)
      if (!view)
        throw new Error('Execution detail is unavailable')
      resources.openView(view, label, { conversationId: target.conversationId, runId: target.runId })
    },
    onError: () => message.error(translateBuddy(language.value, 'desktop.command.failed')),
  })
  useContextPanelSync(workbench, resources)
  return resources
}
