import type { FileComparison, FileDocument, TaskFilesContextTab } from './taskContextPanel'

export type FileSelection = TaskFilesContextTab['selection']

export function documentPaths(tab: TaskFilesContextTab): readonly string[] {
  return tab.documents ?? (tab.target.path ? [tab.target.path] : [])
}

export function openDocument(tab: TaskFilesContextTab, path: string, selection?: FileSelection): TaskFilesContextTab {
  const paths = documentPaths(tab)
  const exists = paths.includes(path)
  return {
    ...tab,
    comparisons: tab.comparisons && { items: tab.comparisons.items },
    target: { ...tab.target, path },
    documents: exists || !path ? paths : [...paths, path],
    selection,
    treeTarget: undefined,
  }
}

export function documentKey(item: FileDocument) {
  if (typeof item === 'string')
    return item
  return item.group === 'extension' ? `\0extension:${JSON.stringify([item.viewId, item.key, item.path])}` : `\0${item.group}:${item.path}`
}

export function openComparison(tab: TaskFilesContextTab, active: FileComparison): TaskFilesContextTab {
  const items = [...tab.comparisons?.items ?? []]
  const index = items.findIndex(item => documentKey(item) === documentKey(active))
  items[index < 0 ? items.length : index] = active
  return { ...tab, comparisons: { items, active }, treeTarget: undefined }
}

export function closeComparisons(tab: TaskFilesContextTab, removed: readonly FileComparison[]): TaskFilesContextTab {
  const current = tab.comparisons
  if (!current)
    return tab
  const keys = new Set(removed.map(documentKey))
  const items = current.items.filter(item => !keys.has(documentKey(item)))
  const active = current.active && keys.has(documentKey(current.active))
    ? items[Math.min(current.items.indexOf(current.active), items.length - 1)]
    : current.active ?? (!tab.target.path ? items.at(-1) : undefined)
  return { ...tab, comparisons: items.length ? { items, active } : undefined }
}

export function mapDocuments(tab: TaskFilesContextTab, map: (path: string) => string): TaskFilesContextTab {
  const paths = documentPaths(tab)
  const mapped = paths.map(map)
  const treeTarget = tab.treeTarget
  const location = treeTarget && map(treeTarget.path)
  if (mapped.every((path, i) => path === paths[i]) && location === treeTarget?.path)
    return tab
  const index = paths.indexOf(tab.target.path)
  const path = mapped[index] || mapped.slice(index + 1).find(Boolean) || mapped.slice(0, index).filter(Boolean).at(-1) || ''
  return {
    ...tab,
    comparisons: !path && tab.comparisons && !tab.comparisons.active
      ? { ...tab.comparisons, active: tab.comparisons.items[0] }
      : tab.comparisons,
    documents: [...new Set(mapped.filter(Boolean))],
    target: { ...tab.target, path },
    treeTarget: treeTarget && location ? { ...treeTarget, path: location } : undefined,
    selection: undefined,
  }
}
