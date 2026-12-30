import type { Ref } from 'vue'
import type { WorkspaceDirectories } from '@/modules/files'
import type { TaskChatWorkspace } from '@/modules/tasks/contracts'
import type { FileTreeView } from '@/modules/tasks/model/context-panel/fileTreeView'
import type { TaskFilesContextTab } from '@/modules/tasks/model/context-panel/taskContextPanel'
import type { ExplorerNode } from '@/shared/ui/explorer/treeCollection'
import { computed, nextTick, onScopeDispose, shallowReactive, shallowRef, watch, watchEffect } from 'vue'
import { createFileTreeView } from '@/modules/tasks/model/context-panel/fileTreeView'
import { createDirectorySearch } from './useDirectorySearch'
import { useFileTreeViewPersistence } from './useFileTreeViewPersistence'

export type WorkspaceFilesApi = TaskChatWorkspace['context']['files']
type Source = ReturnType<WorkspaceDirectories['acquire']>
interface FileView extends FileTreeView {
  id: string
  target: TaskFilesContextTab['target']
  location?: TaskFilesContextTab['treeTarget']
  pendingReveal?: TaskFilesContextTab['treeTarget']
  source: Source
  manualTree: boolean
  search: ReturnType<typeof createDirectorySearch>
  wrap: boolean
  readonly nodes: ExplorerNode[]
  readonly treeFailed: boolean
  readonly anchorReady: boolean
  readonly loadingKeys: Set<string>
}

function project(source: Source, keys: string[]) {
  const expanded = new Set(keys)
  const paths = new Set<string>()
  function visit(path: string): ExplorerNode[] | undefined {
    paths.add(path)
    const nodes = source.entry(path)?.nodes
    if (!nodes || !expanded.size)
      return nodes
    return nodes.map(node => node.kind === 'directory' && !node.disabled && expanded.has(node.key)
      ? { ...node, children: visit(node.key) }
      : node)
  }
  const nodes = visit('') ?? []
  return { nodes, paths }
}

function createView(tab: TaskFilesContextTab, source: Source) {
  const tree = computed(visibleTree)
  const status = computed(treeStatus)
  const view: FileView = shallowReactive<FileView>({
    ...createFileTreeView(tab),
    id: tab.id,
    target: tab.target,
    source,
    manualTree: false,
    search: createDirectorySearch(),
    wrap: false,
    get nodes() { return tree.value.nodes },
    get treeFailed() { return status.value.failed },
    get anchorReady() { return status.value.ready },
    get loadingKeys() { return status.value.loading },
  })
  function visibleTree() {
    return project(source, view.expandedKeys)
  }
  function treeStatus() {
    let ready = true
    let failed = false
    const loading = new Set<string>()
    for (const path of tree.value.paths) {
      const entry = source.entry(path)
      if (!entry?.complete || entry.checking)
        ready = false
      if (entry?.failed)
        failed = true
      if (entry?.pending && (!entry.complete || source.feedback.has(path)))
        loading.add(path)
    }
    if (ready && view.pendingReveal?.path) {
      const { path, kind } = view.pendingReveal
      const parent = path.slice(0, Math.max(0, path.lastIndexOf('/')))
      if (!source.entry(parent)?.nodes?.some(node => node.key === path && node.kind === kind && !node.disabled))
        failed = true
    }
    return { ready, failed, loading }
  }
  return { view, tree }
}

function expandAncestors(view: FileView) {
  const location = view.pendingReveal
  const segments = (location?.path ?? view.target.path).split('/').filter(Boolean)
  if (location?.kind !== 'directory')
    segments.pop()
  const expanded = new Set(view.expandedKeys)
  let path = ''
  for (const segment of segments) {
    path = path ? `${path}/${segment}` : segment
    expanded.add(path)
  }
  if (expanded.size !== view.expandedKeys.length)
    view.expandedKeys = [...expanded]
}

function reveal(view: FileView, tab: TaskFilesContextTab) {
  view.target = tab.target
  if (tab.treeTarget && tab.treeTarget === view.location)
    return
  view.location = tab.treeTarget
  view.pendingReveal = tab.treeTarget
  if (tab.treeTarget) {
    view.sidebar = 'files'
    view.treeVisible = true
    view.anchor = null
  }
  expandAncestors(view)
}

export function useWorkspaceFilePreview(tab: Readonly<Ref<TaskFilesContextTab | null>>, directories: WorkspaceDirectories, hasTab: (id: string) => boolean, save?: (tab: TaskFilesContextTab, view: FileTreeView, defer?: boolean) => void) {
  const retained = shallowRef<ReturnType<typeof createView>>()
  const current = computed(() => tab.value ? retained.value?.view ?? null : null)
  const surfaces = shallowRef(0)
  function show() {
    surfaces.value++
    return () => surfaces.value--
  }
  function dispose() {
    retained.value?.view.source.dispose()
    retained.value = undefined
  }
  watch(tab, (value) => {
    if (!value)
      return
    const view = retained.value?.view
    const { spaceId, directoryId, revision } = value.target
    if (!view || view.id !== value.id || view.target.directoryId !== directoryId || view.target.revision !== revision || view.target.spaceId !== spaceId) {
      dispose()
      retained.value = createView(value, directories.acquire(value.target))
      if (value.treeTarget || !value.treeView)
        reveal(retained.value.view, value)
    }
    else if (value.treeTarget !== view.location || value.target.path !== view.target.path) {
      reveal(view, value)
    }
  }, { immediate: true, flush: 'sync' })
  watchEffect(() => {
    if (retained.value && !hasTab(retained.value.view.id))
      dispose()
  })
  onScopeDispose(dispose)
  useFileTreeViewPersistence(tab, current, save)

  const browsing = computed(() => surfaces.value > 0 && current.value?.treeVisible && current.value.sidebar === 'files')
  watch([retained, browsing, () => browsing.value && retained.value?.tree.value.paths], ([state, visible]) => {
    if (state)
      state.view.source.request(visible ? [...state.tree.value.paths] : [])
  }, { immediate: true })

  // A rename can remap expansion before its parent listing changes. Only prune on a confirmed parent snapshot.
  watch(() => {
    const confirmed = new Map<string, ExplorerNode[]>()
    const state = retained.value
    if (state && browsing.value) {
      for (const path of state.tree.value.paths) {
        const entry = state.view.source.entry(path)
        if (entry?.complete && !entry.dirty && !entry.pending && !entry.checking && !entry.failed)
          confirmed.set(path, entry.nodes!)
      }
    }
    return confirmed
  }, (confirmed, previous) => {
    const state = retained.value
    if (!state || !confirmed.size)
      return
    const { view, tree } = state
    const missing = view.expandedKeys.filter((path) => {
      const parent = path.slice(0, Math.max(0, path.lastIndexOf('/')))
      return !tree.value.paths.has(path) && confirmed.has(parent) && confirmed.get(parent) !== previous.get(parent)
    })
    if (missing.length)
      view.expandedKeys = view.expandedKeys.filter(path => !missing.some(key => path === key || path.startsWith(`${key}/`)))
  })

  async function refresh() {
    const view = current.value
    if (view?.pendingReveal)
      expandAncestors(view)
    await nextTick()
    if (view && current.value === view && browsing.value)
      await view.source.refresh()
  }
  return { current, show, refresh, mutation: directories.mutation }
}
