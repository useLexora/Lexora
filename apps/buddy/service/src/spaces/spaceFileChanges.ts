import type { SpaceFilesChange } from '../../../shared/spaces/spaceFileApi'
import type { FileRoute } from './SpaceDirectorySession'
import { posix, resolve } from 'node:path'
import { privateRoots } from '../../../platform/linuxWorkspace/workspaceDirectories'
import { workspaceRelativePathSchema } from '../../../shared/spaces/workspaceProgram'
import { createSensitivePathMatcher } from '../permissions/sensitivePaths'

export interface EntryChange { path: string, kind: 'content' | 'structure' }
export type ChangeScope = Pick<SpaceFilesChange, 'paths' | 'directories'>

export function publicEntry({ root, workspace }: FileRoute) {
  if (workspace) {
    const excluded = privateRoots(workspace)
    return (path: string) => {
      const absolute = posix.join(root, path)
      return !excluded.some(privateRoot => absolute === privateRoot || absolute.startsWith(`${privateRoot}/`))
    }
  }
  const sensitive = createSensitivePathMatcher()
  return (path: string) => !sensitive.matches(resolve(root, path))
}

/** No detail is a broad invalidation; a private-only batch must not disclose even its parent. */
export function changeScope(route: FileRoute, changes?: readonly EntryChange[]): ChangeScope | undefined {
  if (!changes?.length || changes.length > 256)
    return {}
  const visible = publicEntry(route)
  const paths = new Set<string>()
  const directories = new Set<string>()
  for (const { path, kind } of changes) {
    if (!workspaceRelativePathSchema.safeParse(path).success)
      return {}
    if (!visible(path))
      continue
    paths.add(path)
    if (kind === 'structure') {
      const parent = posix.dirname(path)
      directories.add(parent === '.' ? '' : parent)
    }
  }
  if (paths.size)
    return { paths: [...paths], ...directories.size && { directories: [...directories] } }
}
