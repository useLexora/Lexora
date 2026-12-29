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

export function createWorkbenchDataPort(options: { api: LocalChatApi, copies?: WorkingCopyService, language?: () => string, gitExecutable?: () => string | undefined, resources?: () => TaskResourcePanel, controller: WorkbenchController, pool: TaskWorkspacePool }): ExtensionDataPort {
  const { api, controller, pool } = options
  const stamps = new WeakMap<object, string>()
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
    return { panel, target, owner, key: JSON.stringify([target, owner, options.gitExecutable?.()]) }
  }

  function binding(input: ExtensionViewInput, source: ExtensionDataSource): ExtensionDataBinding | null {
    if (source === 'repository.changes' || source === 'repository.history') {
      const root = directory(input)
      if (!root)
        return null
      const { target, owner, key } = root
      return {
        key,
        read: async () => {
          const snapshot = await api.spaces.repository({ ...target, path: '', history: source === 'repository.history' })
          if (snapshot === 'git_missing' || snapshot === 'git_invalid')
            return { source, status: snapshot, value: null }
          if (source === 'repository.history')
            return { source, status: 'ready', value: snapshot && { branch: snapshot.branch, commits: snapshot.commits, limited: snapshot.limited } }
          const value = snapshot && { branch: snapshot.branch, changes: snapshot.changes, limited: snapshot.limited }
          if (value && snapshot?.stamp)
            stamps.set(value, snapshot.stamp)
          return { source, status: 'ready', value }
        },
        apply: source === 'repository.changes' && typeof owner === 'string'
          ? async ({ value }, action, current) => {
            const stamp = value && stamps.get(value)
            const group = root.panel.groupOf(owner)
            if (!stamp || !group || root.panel.groupActiveTab(group)?.id !== owner)
              return 'denied'
            const zh = options.language?.() !== 'en-US'
            const cancel = zh ? '取消' : 'Cancel'
            const dirty = () => action.kind !== 'commit' && action.kind !== 'unstage' && [...options.copies?.copies.values() ?? []].some(({ resource, dirty }) =>
              dirty && resource.data.directoryId === target.directoryId && resource.data.revision === target.revision && resource.data.path === action.path)
            if (dirty())
              return 'unsaved'
            if (action.kind === 'commit') {
              const count = value.changes.filter(file => file.index).length
              if (!count || value.limited || value.changes.some(file => file.working === 'U'))
                return 'denied'
              const accepted = await confirmViewClose({
                title: zh ? `将 ${count} 个已暂存文件提交到 ${value.branch}？` : `Commit ${count} staged files to ${value.branch}?`,
                content: action.message,
                cancel,
                choices: [{ label: zh ? '提交' : 'Commit', type: 'primary' }],
              }, group)
              if (!accepted)
                return 'cancelled'
            }
            else {
              const item = value.changes.find(file => file.path === action.path)
              if (!item || (action.kind === 'unstage' ? !item.index : !item.working || item.working === 'U'))
                return 'denied'
              if (action.kind === 'discard') {
                if (item.working !== 'M' && item.working !== 'D')
                  return 'denied'
                const accepted = await confirmViewClose({
                  title: zh ? '丢弃未暂存的更改？' : 'Discard unstaged changes?',
                  content: zh ? `${action.path} 将恢复为暂存区中的版本。此操作无法撤销。` : `Restore ${action.path} from the index. This cannot be undone.`,
                  cancel,
                  choices: [{ label: zh ? '丢弃更改' : 'Discard Changes', type: 'error' }],
                }, group)
                if (!accepted)
                  return 'cancelled'
              }
            }
            if (!current() || root.panel.groupActiveTab(group)?.id !== owner || directory(input)?.key !== key)
              return 'denied'
            if (dirty())
              return 'unsaved'
            const result = await api.spaces.repositoryAction({ ...target, path: '', stamp, action })
            if (result === 'ok') {
              const tab = root.panel.allTabs.value.find(item => item.id === owner)
              const active = tab?.kind === 'files' && tab.comparisons?.active
              if (active && (action.kind === 'commit' || active.path === action.path))
                root.panel.selectComparison(owner, { ...active })
            }
            return result
          }
          : undefined,
        open: source === 'repository.changes' && typeof owner === 'string'
          ? async (snapshot, path, mode) => {
            const items = snapshot.source === 'repository.changes' && snapshot.value?.changes
            if (!items || directory(input)?.key !== key)
              return false
            if (mode === 'working' || mode === 'index') {
              const change = items.find(item => item.path === path && item[mode])
              if (!change)
                return false
              const status = change[mode] === 'D' ? 'deleted' : change[mode] === '?' ? 'untracked' : undefined
              root.panel.selectComparison(owner, { path, group: mode, status, viewId: input.viewId })
              return true
            }
            if (!items.some(item => item.path === path && (item.working || item.index) !== 'D'))
              return false
            if (mode === 'preview') {
              const groupId = root.panel.groupOf(owner)
              if (!groupId)
                return false
              const contextTarget = { fileTabId: owner, groupId, scope: root.panel.scope.value }
              const result = await controller.commands.execute('file.openInTab', { contextTarget, arguments: path })
              return result.status === 'completed' && !!result.result
            }
            root.panel.selectFile(owner, path)
            return true
          }
          : undefined,
      }
    }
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
      const active = () => !!group && panel.groupActiveTab(group)?.id === tabId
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
          return accepted && active() && directory(input)?.key === root.key
        },
        async openFile(path) {
          if (typeof owner !== 'string' || !group || !active())
            return false
          const contextTarget = { fileTabId: owner, groupId: group, scope: panel.scope.value }
          const result = await controller.commands.execute('file.openInTab', { contextTarget, arguments: path })
          return result.status === 'completed' && !!result.result
        },
        openDiff(item, read) {
          if (typeof owner !== 'string' || !active())
            return false
          panel.selectComparison(owner, { ...item, group: 'extension', viewId: input.viewId, read })
          return true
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
