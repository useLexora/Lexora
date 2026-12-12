import type { TerminalTarget } from '../../../shared/terminal/desktopTerminal'
import type { BuddyDataPaths } from '../storage/BuddyDataPaths'
import type { ComposerDraftRepository } from '../storage/composerDraftRepository'
import type { ConversationRepository } from '../storage/conversationRepository'
import type { SpaceRepository } from '../storage/spaceRepository'
import { mkdir } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { resolveFilePath } from '../../../platform/filesystem/resolveFilePath'
import { BuddyServiceError } from '../rpc/runtimeRequest'
import { requireActiveSpace } from '../spaces/requireActiveSpace'

interface TaskTerminalDirectoryOptions {
  conversations: Pick<ConversationRepository, 'findById'>
  drafts: Pick<ComposerDraftRepository, 'findById'>
  spaces: Pick<SpaceRepository, 'findById'>
  paths: BuddyDataPaths
}

export async function resolveTaskTerminalDirectory(options: TaskTerminalDirectoryOptions, target: TerminalTarget): Promise<string | null> {
  const binding = readBinding(options, target)
  if (binding === null)
    return null

  const denied = () => new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
  let cwd: string
  if (binding.kind === 'primary') {
    const resolved = await resolveFilePath(binding.root, 'existing')
    if (!resolved.isDirectory || resolved.canonicalPath !== binding.canonicalRoot)
      throw denied()
    cwd = resolved.canonicalPath
  }
  else {
    const home = await resolveFilePath(options.paths.root, 'existing')
    const expected = join(home.canonicalPath, relative(options.paths.root, binding.root))
    const resolved = await resolveFilePath(expected, 'create')
    if (!home.isDirectory || resolved.canonicalPath !== expected || resolved.isFile)
      throw denied()
    if (!resolved.isDirectory) {
      await mkdir(expected, { mode: 0o700, recursive: true })
      const created = await resolveFilePath(expected, 'existing')
      if (!created.isDirectory || created.canonicalPath !== expected)
        throw denied()
    }
    cwd = expected
  }
  if (JSON.stringify(readBinding(options, target)) !== JSON.stringify(binding))
    throw denied()
  return cwd
}

function readBinding({ conversations, drafts, spaces, paths }: TaskTerminalDirectoryOptions, target: TerminalTarget) {
  if (target.kind === 'directory')
    return null
  let spaceId: string | null
  if (target.kind === 'conversation') {
    const conversation = conversations.findById(target.id)
    if (!conversation || conversation.deletedAt !== null)
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    spaceId = conversation.spaceId
    if (spaceId === null)
      return { kind: 'owned' as const, root: paths.conversationWorkspace(conversation.id) }
  }
  else {
    const scope = drafts.findById(target.id)?.scope
    if (scope && scope.kind !== 'space' && scope.kind !== 'task' && scope.kind !== 'global')
      throw new BuddyServiceError('DRAFT_CONFLICT')
    spaceId = scope && scope.kind !== 'global' ? scope.spaceId : null
    if (spaceId !== target.spaceId)
      throw new BuddyServiceError('DRAFT_CONFLICT')
    if (spaceId === null)
      return null
  }
  const space = requireActiveSpace(spaces.findById(spaceId))
  if (space.wsl)
    throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
  const primary = space.primaryDirectory
  if (!primary)
    return { kind: 'owned' as const, root: paths.spaceWorkspace(space.id) }
  if (primary.revokedAt !== null)
    throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
  return { kind: 'primary' as const, spaceId, id: primary.id, revision: primary.revision, root: primary.root, canonicalRoot: primary.canonicalRoot }
}
