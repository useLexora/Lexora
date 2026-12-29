import type { PreparedLinuxRuntime } from '../../../platform/linuxWorkspace/workspaceRuntime'
import type { TaskTerminalTarget } from '../../../shared/terminal/desktopTerminal'
import type { TerminalLaunchTarget } from '../../../shared/terminal/terminalLaunch'
import type { LinuxWorkspaceRuntime } from '../spaces/LinuxWorkspaceRuntime'
import type { BuddyDataPaths } from '../storage/BuddyDataPaths'
import type { ComposerDraftRepository } from '../storage/composerDraftRepository'
import type { ConversationRepository } from '../storage/conversationRepository'
import type { SpaceRepository } from '../storage/spaceRepository'
import { mkdir } from 'node:fs/promises'
import { join, posix, relative } from 'node:path'
import { resolveFilePath } from '../../../platform/filesystem/resolveFilePath'
import { isPrivateLinuxPath } from '../../../platform/linuxWorkspace/workspaceDirectories'
import { linuxWorkspaceOf, sameLinuxWorkspace } from '../../../shared/spaces/linuxWorkspace'
import { BuddyServiceError } from '../rpc/runtimeRequest'
import { requireActiveSpace } from '../spaces/requireActiveSpace'

interface TerminalLaunchOptions {
  linuxRuntime?: Pick<LinuxWorkspaceRuntime, 'prepare'>
  conversations: Pick<ConversationRepository, 'findById'>
  drafts: Pick<ComposerDraftRepository, 'findById'>
  spaces: Pick<SpaceRepository, 'findById'>
  paths: BuddyDataPaths
}

export async function resolveTaskTerminalLaunch(options: TerminalLaunchOptions, target: TaskTerminalTarget): Promise<TerminalLaunchTarget | null> {
  const binding = readBinding(options, target)
  if (binding === null)
    return null

  const bindingKey = JSON.stringify(binding)
  const denied = () => new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
  let launch: TerminalLaunchTarget
  if (binding.kind === 'linux') {
    const { workspace, canonicalRoot: cwd } = binding
    if (!options.linuxRuntime || !posix.isAbsolute(cwd) || cwd.includes('\0') || posix.normalize(cwd) !== cwd || binding.root !== cwd || isPrivateLinuxPath(workspace, cwd))
      throw denied()
    let runtime: PreparedLinuxRuntime
    try {
      runtime = await options.linuxRuntime.prepare(workspace)
    }
    catch (error) {
      if ('alias' in workspace) {
        const reason = error instanceof Error ? error.message : undefined
        throw new BuddyServiceError(reason === 'SSH_HOST_DISABLED' || reason === 'SSH_IDENTITY_CHANGED' ? reason : 'SSH_RUNTIME_UNAVAILABLE')
      }
      if (error instanceof Error && error.message === 'WSL_WORKSPACE_USER_CHANGED')
        throw new BuddyServiceError('WSL_WORKSPACE_USER_CHANGED')
      throw new BuddyServiceError('WSL_RUNTIME_UNAVAILABLE')
    }
    const matches = 'ssh' in runtime ? sameLinuxWorkspace(runtime.ssh, workspace) : 'distributionId' in workspace && runtime.distribution.id === workspace.distributionId
    if (!matches || runtime.uid !== workspace.uid)
      throw new BuddyServiceError('alias' in workspace ? 'SSH_IDENTITY_CHANGED' : 'WSL_WORKSPACE_USER_CHANGED')
    const { release } = runtime
    launch = 'alias' in workspace ? { kind: 'ssh', workspace, cwd, release } : { kind: 'wsl', workspace, cwd, release }
  }
  else if (binding.kind === 'primary') {
    const resolved = await resolveFilePath(binding.root, 'existing')
    if (!resolved.isDirectory || resolved.canonicalPath !== binding.canonicalRoot)
      throw denied()
    launch = { kind: 'local', cwd: resolved.canonicalPath }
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
    launch = { kind: 'local', cwd: expected }
  }
  if (JSON.stringify(readBinding(options, target)) !== bindingKey)
    throw denied()
  return launch
}

function readBinding({ conversations, drafts, spaces, paths }: TerminalLaunchOptions, target: TaskTerminalTarget) {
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
  const workspace = linuxWorkspaceOf(space)
  const primary = space.primaryDirectory
  if (!primary) {
    if (workspace)
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    return { kind: 'owned' as const, root: paths.spaceWorkspace(space.id) }
  }
  if (primary.revokedAt !== null)
    throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
  const directory = { spaceId, id: primary.id, revision: primary.revision, root: primary.root, canonicalRoot: primary.canonicalRoot }
  return workspace
    ? { kind: 'linux' as const, workspace, ...directory }
    : { kind: 'primary' as const, ...directory }
}
