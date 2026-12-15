import type { BuddyWorkspaceResource } from '../../../shared/conversation/localResource'
import type { SpaceFileTarget } from '../../../shared/spaces/spaceFileApi'
import type { SpaceRecord } from '../storage/spaceRepository'
import { posix } from 'node:path'
import { linuxWorkspaceOf } from '../../../shared/spaces/linuxWorkspace'
import { BuddyServiceError } from '../rpc/runtimeRequest'

export function requireWorkspaceResource(space: SpaceRecord | null, target: SpaceFileTarget, reference?: BuddyWorkspaceResource) {
  if (!space || space.id !== target.spaceId || space.revokedAt || !linuxWorkspaceOf(space) || !space.primaryDirectory || space.primaryDirectory.revokedAt)
    throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
  const binding = [space.primaryDirectory, ...space.additionalDirectories].find(directory => directory.id === target.directoryId)
  if (!binding || binding.revokedAt || binding.revision !== target.revision || !target.path || posix.normalize(target.path) !== target.path
    || posix.isAbsolute(target.path) || target.path.split('/').includes('..') || target.path.includes('\\') || target.path.includes('\0')) {
    throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
  }
  const path = posix.resolve(binding.canonicalRoot, target.path)
  if (reference && reference.path !== path)
    throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
  return path
}
