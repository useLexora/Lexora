import type { DatabaseSync } from 'node:sqlite'
import type { SpaceExecutionContext } from '../../../shared/conversation/space'
import { isDeepStrictEqual } from 'node:util'
import { linuxWorkspaceOf } from '../../../shared/spaces/linuxWorkspace'
import { BuddyServiceError } from '../rpc/runtimeRequest'
import { createSpaceExecutionContext } from '../spaces/spaceExecutionContext'
import { createSpaceRepository } from './spaceRepository'

interface RunExecutionTarget {
  context: SpaceExecutionContext | null
  linux: boolean
}

export function canInheritRunTarget(target: RunExecutionTarget, previous: SpaceExecutionContext | null): boolean {
  return previous === null ? !target.linux : isDeepStrictEqual(previous, target.context)
}

export function readRunExecutionTarget(database: DatabaseSync, spaceId: string | null): RunExecutionTarget | null {
  if (spaceId === null)
    return { context: null, linux: false }
  const space = createSpaceRepository(database).findById(spaceId)
  if (!space || space.revokedAt !== null)
    return null
  const linux = Boolean(linuxWorkspaceOf(space))
  if (linux && !space.primaryDirectory)
    return null
  return { context: createSpaceExecutionContext(space), linux }
}

export function resolveTurnExecutionContext(
  database: DatabaseSync,
  input: { spaceId: string | null, executionContext?: SpaceExecutionContext | null },
  inherited?: SpaceExecutionContext | null,
): SpaceExecutionContext | null {
  const target = readRunExecutionTarget(database, input.spaceId)
  if (!target || (input.executionContext !== undefined && !isDeepStrictEqual(input.executionContext, target.context))
    || (inherited !== undefined && !canInheritRunTarget(target, inherited))) {
    throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
  }
  return target.context
}
