import type { SpaceFileTarget } from '@buddy-shared/spaces/spaceFileApi'
import type { TaskResourcePanel } from '@/modules/tasks/contracts'
import type { WorkbenchContextTarget } from '@/workbench/common/workbench'
import { absolutePathBasename } from '@buddy-shared/files/fileName'
import { getActiveSpaceDirectories } from '@buddy-shared/spaces/spaceApi'

export function resolveExtensionDirectory(panel: TaskResourcePanel, { groupId, fileTabId }: WorkbenchContextTarget) {
  const tab = panel.groupActiveTab(groupId)
  let target: SpaceFileTarget | undefined
  if (tab?.kind === 'files' && (!fileTabId || tab.id === fileTabId)) {
    target = tab.target
  }
  else if (!fileTabId) {
    const entry = panel.fileEntry.value
    const space = entry?.kind === 'directory' && panel.fileSpaces.value.find(item => item.id === entry.spaceId)
    const primary = space && getActiveSpaceDirectories(space)[0]
    target = space && primary
      ? { spaceId: space.id, directoryId: primary.id, revision: primary.revision, path: '' }
      : panel.groupTabs(groupId).find(item => item.kind === 'files')?.target
  }
  if (!target)
    return
  const root = resolveBoundRoot(panel, target)
  if (root)
    return { name: absolutePathBasename(root.root), target: { ...target, path: '' } }
}

export function resolveBoundRoot(panel: TaskResourcePanel, target: SpaceFileTarget) {
  const space = panel.fileSpaces.value.find(item => item.id === target.spaceId)
  return getActiveSpaceDirectories(space).find(dir => dir.id === target.directoryId && dir.revision === target.revision)
}
