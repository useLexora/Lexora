import type { TaskFilesContextTab } from './taskContextPanel'
import { workspaceRelativePathSchema } from '@buddy-shared/spaces/workspaceProgram'
import { z } from 'zod'

const MAX_EXPANDED = 32
const MAX_EXPANDED_UNITS = 8192

const fileTreePath = workspaceRelativePathSchema.refine(path => !/^[a-z][a-z\d+.-]*:/i.test(path) && !path.startsWith('~/'))

function expandedPaths(value: unknown): string[] {
  if (!Array.isArray(value))
    return []
  const paths = new Set<string>()
  let remaining = MAX_EXPANDED_UNITS
  for (const key of value.slice(0, MAX_EXPANDED * 2)) {
    if (typeof key !== 'string' || key.length > remaining || paths.has(key) || !fileTreePath.safeParse(key).success)
      continue
    paths.add(key)
    remaining -= key.length
    if (paths.size === MAX_EXPANDED)
      break
  }
  return [...paths]
}

export const fileTreeViewSchema = z.object({
  treeWidth: z.number().transform(value => Math.max(120, Math.min(1200, Math.round(value)))).catch(234),
  treeVisible: z.boolean().catch(true),
  expandedKeys: z.unknown().transform(expandedPaths).default(() => []),
  sidebar: z.string().max(180).regex(/^[a-z][a-z0-9.-]+$/).refine(id => id !== 'runtime').catch('files'),
  anchor: z.object({ key: fileTreePath, offset: z.number().min(0).lt(24) }).nullable().catch(null),
})

export type FileTreeView = z.infer<typeof fileTreeViewSchema>

export function createFileTreeView(tab: TaskFilesContextTab): FileTreeView {
  const view = fileTreeViewSchema.parse(tab.treeView ?? {})
  return tab.treeTarget ? { ...view, treeVisible: true, sidebar: 'files', anchor: null } : view
}

export function sameTreePaths(left: NonNullable<TaskFilesContextTab['treeView']>, right: NonNullable<TaskFilesContextTab['treeView']>) {
  return left.anchor?.key === right.anchor?.key && left.anchor?.offset === right.anchor?.offset
    && left.expandedKeys.length === right.expandedKeys.length && left.expandedKeys.every((path, index) => path === right.expandedKeys[index])
}

export function mapFileTreePaths(tab: TaskFilesContextTab, map: (path: string) => string): TaskFilesContextTab {
  const state = tab.treeView
  if (!state)
    return tab
  const anchor = state.anchor
  const treeView = fileTreeViewSchema.parse({
    ...state,
    expandedKeys: state.expandedKeys.map(map),
    anchor: anchor && { key: map(anchor.key), offset: anchor.offset },
  })
  return sameTreePaths(treeView, state) ? tab : { ...tab, treeView }
}
