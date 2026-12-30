import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { ExtensionViewInput } from '@buddy-shared/extensions/extensionApi'
import type { ExtensionDataSource } from '@buddy-shared/extensions/extensionData'
import type { TaskWorkspacePool } from './TaskWorkspacePool'
import type { ExtensionDataBinding, ExtensionDataPort } from '@/modules/extensions'
import type { TaskResourcePanel } from '@/modules/tasks/contracts'
import type { WorkbenchController } from '@/workbench/services/WorkbenchController'
import type { WorkingCopyService } from '@/workbench/services/WorkingCopyService'
import { spaceFileTargetSchema } from '@buddy-shared/spaces/spaceFileApi'
import { shallowRef, watch } from 'vue'
import { confirmViewClose } from './closeConfirmation'
import { resolveBoundRoot } from './extensionDirectory'

export function createWorkbenchDataPort(options: { api: LocalChatApi, copies?: WorkingCopyService, language?: () => string, resources?: () => TaskResourcePanel, controller: WorkbenchController, pool: TaskWorkspacePool }): ExtensionDataPort {
  const { api, controller, pool } = options
  function task(input: ExtensionViewInput) {
    const pane = input.instanceId ? controller.pane(input.instanceId) : null
    const view = pane?.view ? controller.layout.views[pane.view] : null
    return view?.resource.scheme === 'task' ? pool.peek(view.resource) : undefined
  }
  function directory(input: ExtensionViewInput) {
    const view = controller.layout.views[input.viewId]
    if (!options.resources || !view || view.resource.scheme !== 'extension' || view.resource.data.extensionId !== input.extensionId || view.type !== input.viewType)
      return
    const parsed = spaceFileTargetSchema.safeParse(view.resource.data.directory)
    const panel = options.resources()
    if (!parsed.success || parsed.data.path || !resolveBoundRoot(panel, parsed.data))
      return
    const target = parsed.data
    const owner = view.state.contextTabId
    if (typeof owner === 'string') {
      const tab = panel.allTabs.value.find(tab => tab.id === owner)
      if (tab?.kind !== 'files' || tab.target.spaceId !== target.spaceId || tab.target.directoryId !== target.directoryId || tab.target.revision !== target.revision)
        return
    }
    return { panel, target, owner, key: JSON.stringify([target, owner]) }
  }

  function binding(input: ExtensionViewInput, source: ExtensionDataSource): ExtensionDataBinding | null {
    const current = task(input)
    if (!current || current.workspace.restoration.state.value !== 'ready')
      return null
    const conversationId = current.session.activeTaskId.value
    const branchId = current.workspace.session.activeBranchId.value
    if (!conversationId || !branchId)
      return null
    const runtime = current.workspace.status.runtimeState.value.status
    if (source === 'task.metrics') {
      return {
        key: JSON.stringify([conversationId, branchId, runtime]),
        read: async () => {
          if (runtime !== 'ready')
            return { source, status: 'unavailable', value: null }
          const { conversationId: taskId, ...metrics } = await api.runs.metrics({ conversationId, branchId })
          if (taskId !== conversationId || metrics.branchId !== branchId)
            return { source, status: 'unavailable', value: null }
          return { source, status: 'ready', value: { taskId, ...metrics } }
        },
      }
    }
    const target = current.contextTarget.value
    if (!target?.actorId || target.conversationId !== conversationId || target.branchId !== branchId)
      return null
    const actorId = target.actorId
    const usage = current.workspace.composer.contextUsage.value
    return {
      key: JSON.stringify([runtime, target, usage]),
      read: async () => {
        if (runtime !== 'ready')
          return { source, status: 'unavailable', value: null }
        if (usage?.status !== 'ready' || usage.totalTokens === null || usage.contextWindow <= 0)
          return { source, status: 'unavailable', value: null }
        return { source, status: 'ready', value: { taskId: conversationId, branchId, actorId, runId: target.runId ?? null, tokens: usage.totalTokens, window: usage.contextWindow, percent: usage.totalTokens / usage.contextWindow * 100 } }
      },
    }
  }
  return {
    binding,
    workspace(input) {
      const root = directory(input)
      const bound = input.directory
      if (!root || !bound || bound.spaceId !== root.target.spaceId || bound.directoryId !== root.target.directoryId || bound.revision !== root.target.revision)
        return
      const { owner, target, panel } = root
      const tabId = typeof owner === 'string' ? owner : panel.allTabs.value.find(item => item.kind === 'view' && item.viewId === input.viewId)?.id
      const group = tabId && panel.groupOf(tabId)
      const active = () => !!group && panel.groupActiveTab(group)?.id === tabId && directory(input)?.key === root.key
      const space = panel.fileSpaces.value.find(item => item.id === target.spaceId)
      return {
        local: !!space && !space.ssh && !space.wsl,
        dirty(paths) {
          return [...options.copies?.copies.values() ?? []].some(({ resource, dirty }) => {
            const { directoryId, revision, path } = resource.data
            return dirty && directoryId === target.directoryId && revision === target.revision
              && typeof path === 'string' && paths.some(entry => path === entry || path.startsWith(`${entry}/`))
          })
        },
        async confirm(prompt, signal) {
          if (!active())
            return false
          const accepted = await confirmViewClose({
            title: prompt.title,
            content: prompt.content,
            cancel: options.language?.() === 'en-US' ? 'Cancel' : '取消',
            choices: [{ label: prompt.accept, type: prompt.destructive ? 'error' : 'primary' }],
          }, group, signal)
          return accepted && active()
        },
        async openFile(path) {
          if (typeof owner !== 'string' || !group || !active())
            return false
          const contextTarget = { fileTabId: owner, groupId: group, scope: panel.scope.value }
          const result = await controller.commands.execute('file.openInTab', { contextTarget, arguments: path })
          return result.status === 'completed' && !!result.result
        },
        openDiff(item) {
          if (typeof owner !== 'string' || !active())
            return false
          return panel.selectComparison(owner, { ...item, group: 'extension', viewId: input.viewId })
        },
        closeDiffs() {
          const tab = panel.allTabs.value.find(tab => tab.id === owner)
          const items = tab?.kind === 'files' && tab.comparisons?.items.filter(item => item.group === 'extension' && item.viewId === input.viewId)
          if (items && items.length)
            panel.removeComparisons(tab.id, items)
        },
      }
    },
    observeChanges(input, listener) {
      const revision = shallowRef(0)
      const invalidate = () => {
        revision.value++
      }
      const stopLayout = controller.onDidChangeLayout(invalidate).dispose
      if (controller.layout.views[input.viewId]?.resource.data.directory) {
        const stopRoot = watch(() => {
          void revision.value
          return directory(input)?.key
        }, listener, { flush: 'sync' })
        const stopFiles = api.spaces.onFilesChanged((event) => {
          const target = directory(input)?.target
          if (target && event.directoryId === target.directoryId && event.directoryRevision === target.revision)
            listener()
        })
        return () => {
          stopRoot()
          stopFiles()
          stopLayout()
        }
      }
      const stopPool = pool.onDidChange(invalidate).dispose
      const stopBinding = watch(() => {
        void revision.value
        return [binding(input, 'task.metrics')?.key, binding(input, 'context.usage')?.key]
      }, listener, { flush: 'sync' })
      const stopMetrics = api.runs.onMetricsChanged((notice) => {
        if (task(input)?.session.activeTaskId.value === notice.conversationId)
          listener()
      })
      return () => {
        stopMetrics()
        stopBinding()
        stopPool()
        stopLayout()
      }
    },
  }
}
