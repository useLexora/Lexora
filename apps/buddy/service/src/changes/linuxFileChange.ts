import type { SpaceExecutionContext } from '../../../shared/conversation/space'
import type { EventSnapshot } from '../../../shared/events/eventTypes'
import type { LinuxTextChange } from '../spaces/linuxFileMutation'
import type { LinuxSessionWorkspace } from '../spaces/LinuxSessionWorkspace'
import { Buffer } from 'node:buffer'
import { posix } from 'node:path'
import { linuxWorkspaceKey } from '../../../shared/spaces/linuxWorkspace'
import { describeChangeContent } from './captureChangeFile'
import { isSensitivePath } from './changeFileContent'
import { hashSnapshotText } from './changeSnapshotPack'

export interface LinuxFileScope {
  kind: 'linux-file'
  workspaceKey: string
  binding: EventSnapshot<SpaceExecutionContext>
  path: string
}

export function linuxFileScope(workspace: Pick<LinuxSessionWorkspace, 'environment' | 'binding'>, path: unknown): LinuxFileScope {
  if (typeof path !== 'string' || !path)
    throw new Error('VALIDATION_FAILED')
  const { environment, binding } = workspace
  return {
    kind: 'linux-file',
    workspaceKey: linuxWorkspaceKey(environment),
    binding,
    path: path === '~' || path.startsWith('~/') ? posix.join(environment.home, path.slice(1)) : posix.resolve(environment.cwd, path),
  }
}

export function describeLinuxChange(scope: LinuxFileScope, change: LinuxTextChange) {
  const { target, before, after } = change
  const { directoryId, revision, spaceId, path, expected } = target
  const primary = scope.binding.primaryDirectoryBinding?.id === directoryId
  const grant = primary ? scope.binding.primaryDirectoryBinding : scope.binding.additionalDirectoryBindings.find(directory => directory.id === directoryId)
  if (grant?.revision !== revision || scope.binding.spaceId !== spaceId || linuxWorkspaceKey(expected.workspace) !== scope.workspaceKey
    || JSON.stringify(expected.binding) !== JSON.stringify(scope.binding) || posix.join(expected.root, path) !== scope.path) {
    throw new Error('DIRECTORY_GRANT_CHANGED')
  }
  const relativePath = primary ? path : posix.join(posix.basename(expected.root), path)
  if (!relativePath || relativePath.length > 4096)
    throw new Error('VALIDATION_FAILED')
  const sensitive = isSensitivePath(scope.path)
  const describe = (version: LinuxTextChange['after']) => describeChangeContent(version.etag, Buffer.byteLength(version.text), sensitive, version.text)
  const grantKey = JSON.stringify([scope.workspaceKey, spaceId, directoryId, revision, expected.root])
  return {
    directoryGrantId: `linux:${hashSnapshotText(grantKey)}`,
    relativePath,
    before: before && describe(before),
    after: describe(after),
  }
}
