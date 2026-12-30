import type { TaskChatWorkspace } from '@/modules/tasks/contracts'
import type { TaskResourcePanel } from '@/modules/tasks/state/context-panel/useTaskResourcePanel'
import type { DocumentReadingPosition } from '@/shared/ui/files/DesktopDocumentContent.vue'
import { computed, effectScope, onScopeDispose, shallowReactive, watch, watchEffect } from 'vue'
import { useWorkspaceDirectories } from '@/modules/files'
import { useContextChanges } from './useContextChanges'
import { useWorkspaceFilePreview } from './useWorkspaceFilePreview'

export function useContextResourceViews(panel: TaskResourcePanel, context: TaskChatWorkspace['context'], hosts: () => Window[]) {
  const directories = useWorkspaceDirectories(context.files, panel.runtimeGate.runtimeReady)
  const browsing = computed(() => directories.visible.value > 0)
  watch(() => browsing.value ? hosts() : [], (windows, _, cleanup) => {
    let leftAt: number | undefined
    function blur() {
      leftAt = Date.now()
    }
    function focus() {
      directories.check(leftAt ?? Date.now())
      leftAt = undefined
    }
    for (const host of windows) {
      host.addEventListener('blur', blur)
      host.addEventListener('focus', focus)
    }
    cleanup(() => {
      for (const host of windows) {
        host.removeEventListener('blur', blur)
        host.removeEventListener('focus', focus)
      }
    })
  })
  function cache<T>(create: (id: string) => T) {
    const entries = new Map<string, { state: T, dispose: () => void }>()
    watchEffect(() => {
      const live = new Set(panel.allTabs.value.map(tab => tab.id))
      for (const [id, entry] of entries) {
        if (!live.has(id)) {
          entry.dispose()
          entries.delete(id)
        }
      }
    })
    onScopeDispose(() => entries.forEach(entry => entry.dispose()))
    return (id: string) => {
      const previous = entries.get(id)
      if (previous)
        return previous.state
      const scope = effectScope(true)
      const state = scope.run(() => create(id))!
      entries.set(id, { state, dispose: () => scope.stop() })
      return state
    }
  }
  function visible(id: string) {
    const selected = panel.groupActiveTab(panel.groupOf(id))
    return selected?.id === id ? selected : null
  }
  const document = cache(() => {
    let current: { version: string, position: DocumentReadingPosition } | undefined
    return (version: string) => {
      if (!current || current.version !== version)
        current = { version, position: shallowReactive<DocumentReadingPosition>({}) }
      return current.position
    }
  })
  return {
    artifact: (id: string, version: string) => document(id)(version),
    saveArtifactPosition: (id: string, version: string, change: Partial<DocumentReadingPosition>) => {
      if (panel.allTabs.value.some(tab => tab.id === id && tab.kind === 'artifact' && tab.artifact.updatedAt === version))
        Object.assign(document(id)(version), change)
    },
    files: cache((id) => {
      const tab = computed(() => {
        const active = visible(id)
        return active?.kind === 'files' && panel.runtimeGate.canLoadFiles(active) ? active : null
      })
      return useWorkspaceFilePreview(tab, directories, panel.hasTab, panel.updateTreeView)
    }),
    changes: cache((id) => {
      const tab = computed(() => {
        const active = visible(id)
        return active?.kind === 'changes' ? active : null
      })
      return useContextChanges({ tab, hasTab: panel.hasTab, getOverview: context.getChangeOverview, getChangeSet: context.getChangeSet })
    }),
  }
}

export type ContextResourceViews = ReturnType<typeof useContextResourceViews>
