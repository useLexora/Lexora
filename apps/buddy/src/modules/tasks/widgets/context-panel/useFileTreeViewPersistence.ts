import type { Ref } from 'vue'
import type { FileTreeView } from '../../model/context-panel/fileTreeView'
import type { TaskFilesContextTab } from '../../model/context-panel/taskContextPanel'
import { watch } from 'vue'
import { fileTreeViewSchema, sameTreePaths } from '../../model/context-panel/fileTreeView'

export function useFileTreeViewPersistence(
  tab: Readonly<Ref<TaskFilesContextTab | null>>,
  current: Readonly<Ref<FileTreeView | null>>,
  save?: (tab: TaskFilesContextTab, view: FileTreeView, defer?: boolean) => void,
) {
  if (!save)
    return
  const observed = new WeakMap<FileTreeView, TaskFilesContextTab['treeView']>()
  watch(current, (view, _, cleanup) => {
    const owner = tab.value
    if (!view || !owner)
      return
    const first = !observed.has(view)
    if (first)
      observed.set(view, owner.treeView)
    let applying = false
    let deferred = false
    const publish = (defer: boolean) => {
      deferred = defer
      const { treeWidth, treeVisible, expandedKeys, sidebar, anchor } = view
      save(owner, { treeWidth, treeVisible, expandedKeys, sidebar, anchor }, defer)
    }
    // Rename/move can also happen while another tab is active. Only apply external path changes.
    const receive = watch(() => tab.value?.treeView, (state) => {
      if (!state || state === observed.get(view))
        return
      observed.set(view, state)
      if (sameTreePaths(state, fileTreeViewSchema.parse(view)))
        return
      applying = true
      view.expandedKeys = [...state.expandedKeys]
      view.anchor = state.anchor ? { ...state.anchor } : null
      applying = false
    }, { immediate: true, flush: 'sync' })
    if (first && owner.treeTarget && owner.treeView)
      publish(false)
    const send = watch([() => view.expandedKeys, () => view.sidebar, () => view.treeVisible, () => view.treeWidth, () => view.anchor], (next, previous) => {
      if (!applying && tab.value?.treeView === observed.get(view))
        publish(next[0] === previous[0] && next[1] === previous[1] && next[2] === previous[2])
    }, { flush: 'sync' })
    cleanup(() => {
      receive()
      send()
      if (deferred)
        publish(false)
    })
  }, { immediate: true, flush: 'sync' })
}
