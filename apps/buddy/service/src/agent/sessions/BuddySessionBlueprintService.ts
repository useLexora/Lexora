import type { SpaceExecutionContext } from '../../../../shared/conversation/space'
import type { BuddyApprovalPolicy } from '../../../../shared/permissions/approvalPolicy'
import type { BuddyExecutionProfile } from '../../../../shared/permissions/executionProfile'
import type { BuddySessionMode } from '../../../../shared/permissions/sessionMode'
import type { BuddyExecutionDefinition } from '../../buddies/BuddyExecutionDefinition'
import type { DirectoryGrant } from '../../directories/resolveGrantedPath'
import type { SkillService } from '../../skills/SkillService'
import type { SpaceFileService } from '../../spaces/SpaceFileService'
import type { BuddyDataPaths } from '../../storage/BuddyDataPaths'
import type {
  ConversationDirectoryGrantRecord,
  ConversationDirectoryGrantRepository,
} from '../../storage/conversationDirectoryGrantRepository'
import type { ExecutionKind } from '../../storage/runRecord'
import type { SpaceAdditionalDirectoryBindingRecord, SpaceRecord, SpaceRepository } from '../../storage/spaceRepository'
import type { BuddySessionBlueprint } from './BuddySessionBlueprint'
import { createHash } from 'node:crypto'
import { lstat, mkdir, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { linuxWorkspaceOf } from '../../../../shared/spaces/linuxWorkspace'
import { directoryIdentityFromStats } from '../../directories/directoryIdentity'
import { PathClassificationError } from '../../permissions/classifyPath'
import { BuddyAgentRunError } from '../../runs/runError'
import { LinuxSessionWorkspace } from '../../spaces/LinuxSessionWorkspace'
import { linuxWorkspaceFailure } from '../../spaces/linuxWorkspaceFailure'
import { requireActiveSpace } from '../../spaces/requireActiveSpace'
import {
  createSpaceExecutionContext,
  matchesSpaceExecutionContext,
} from '../../spaces/spaceExecutionContext'
import { resolveBuddySessionResources } from '../resources/BuddySessionResources'

export interface CreateConversationSessionBlueprintInput {
  threadId?: string
  contextMode?: 'execution' | 'compaction'
  actor?: BuddyExecutionDefinition
  executionKind?: ExecutionKind
  approvalPolicy: BuddyApprovalPolicy
  branchId: string
  conversationId: string
  executionProfile: BuddyExecutionProfile
  executionContext?: SpaceExecutionContext | null
  sessionMode: BuddySessionMode
  spaceId: string | null
}

export interface CreateDraftSessionBlueprintInput {
  actor?: BuddyExecutionDefinition
  approvalPolicy: BuddyApprovalPolicy
  draftId: string
  executionProfile: BuddyExecutionProfile
  spaceId: string | null
}

export interface BuddySessionBlueprintServiceOptions {
  files?: SpaceFileService
  conversationGrants: Pick<ConversationDirectoryGrantRepository, 'listActive'>
  paths: Pick<BuddyDataPaths, 'conversationWorkspace' | 'draftAttachments' | 'spaceWorkspace'>
  skills: Pick<SkillService, 'loadForSpace' | 'materializeForSpace'>
  spaces: Pick<SpaceRepository, 'findById'>
}

export class BuddySessionBlueprintService {
  readonly #options: BuddySessionBlueprintServiceOptions

  constructor(options: BuddySessionBlueprintServiceOptions) {
    this.#options = options
  }

  createForConversation(
    input: CreateConversationSessionBlueprintInput,
  ): Promise<BuddySessionBlueprint> {
    return this.#create({
      ...input,
      conversationDirectories: input.spaceId
        ? []
        : this.#options.conversationGrants.listActive(input.conversationId),
      ownedRoot: input.spaceId
        ? this.#options.paths.spaceWorkspace(input.spaceId)
        : this.#options.paths.conversationWorkspace(input.conversationId),
    })
  }

  createForDraft(input: CreateDraftSessionBlueprintInput): Promise<BuddySessionBlueprint> {
    return this.#create({
      actor: input.actor,
      branchId: 'context-preview',
      approvalPolicy: input.approvalPolicy,
      conversationDirectories: [],
      conversationId: input.draftId,
      executionProfile: input.executionProfile,
      ownedRoot: input.spaceId
        ? this.#options.paths.spaceWorkspace(input.spaceId)
        : this.#options.paths.draftAttachments(input.draftId),
      sessionMode: 'interactive',
      spaceId: input.spaceId,
    })
  }

  async #create(input: CreateConversationSessionBlueprintInput & {
    conversationDirectories: readonly ConversationDirectoryGrantRecord[]
    ownedRoot: string
  }): Promise<BuddySessionBlueprint> {
    const space = input.spaceId
      ? requireActiveSpace(this.#options.spaces.findById(input.spaceId))
      : null
    if (
      input.executionContext
      && (!space || !matchesSpaceExecutionContext(space, input.executionContext))
    ) {
      throw new BuddyAgentRunError('DIRECTORY_NOT_AUTHORIZED')
    }
    let linuxWorkspace: LinuxSessionWorkspace | undefined
    if (space && linuxWorkspaceOf(space)) {
      if (!space.primaryDirectory || !this.#options.files)
        throw new BuddyAgentRunError('DIRECTORY_NOT_AUTHORIZED')
      linuxWorkspace = new LinuxSessionWorkspace(space, this.#options.files)
    }
    // Admission checks the saved binding above. Only this turn's usable roots can reach execution.
    const activeSpace = space && await resolveSpaceDirectories(space, linuxWorkspace)
    const primaryDirectory = activeSpace?.primaryDirectory ?? null
    const additionalDirectories = activeSpace?.additionalDirectories ?? await resolveConversationDirectories(input.conversationDirectories)
    const activeIds = new Set(additionalDirectories.map(directory => directory.id))
    const unavailable = (space?.additionalDirectories ?? input.conversationDirectories).filter(directory => !activeIds.has(directory.id))
    const ownedGrant = await resolveOwnedDirectoryGrant(input.ownedRoot, space?.id ?? input.conversationId)
    const scratchRoot = ownedGrant.canonicalRoot
    const canonicalRoot = linuxWorkspace ? scratchRoot : primaryDirectory?.canonicalRoot ?? scratchRoot
    const grants = linuxWorkspace
      ? [ownedGrant]
      : [
          primaryDirectory ? toPrimaryDirectoryGrant(primaryDirectory) : ownedGrant,
          ...additionalDirectories.map(toDirectoryGrant),
          ...canonicalRoot === scratchRoot ? [] : [ownedGrant],
        ]
    const resources = await resolveBuddySessionResources({
      contextMode: input.contextMode,
      actor: input.actor,
      additionalDirectories,
      unavailableDirectoryCount: unavailable.length,
      executionKind: input.executionKind,
      canonicalRoot,
      cwd: linuxWorkspace?.cwd ?? canonicalRoot,
      linux: linuxWorkspace?.environment,
      loadContext: linuxWorkspace ? () => linuxWorkspace.context() : undefined,
      loadDirectoryContext: Boolean(primaryDirectory),
      primaryDirectory,
      skills: this.#options.skills,
      spaceId: space?.id ?? null,
    })
    const grantRevision = createGrantRevision(linuxWorkspace
      ? [...grants, toPrimaryDirectoryGrant(primaryDirectory!), ...additionalDirectories.map(toDirectoryGrant)]
      : grants, [
      ...(primaryDirectory ? [primaryDirectory] : []),
      ...additionalDirectories,
    ], unavailable)
    const executionContext = activeSpace && createSpaceExecutionContext(activeSpace)

    return {
      linuxWorkspace,
      threadId: input.threadId,
      actor: input.actor,
      approvalPolicy: input.approvalPolicy,
      branchId: input.branchId,
      canonicalRoot,
      conversationId: input.conversationId,
      executionProfile: input.executionProfile,
      grantRevision,
      grants,
      ...(unavailable.length ? { unavailableDirectories: unavailable.map(({ root, canonicalRoot }) => ({ root, canonicalRoot })) } : {}),
      resources,
      scratchRoot,
      sessionMode: input.sessionMode,
      space: activeSpace && executionContext
        ? {
            additionalDirectoryBindings: executionContext.additionalDirectoryBindings,
            id: activeSpace.id,
            memoryScope: activeSpace.memoryScope,
            primaryDirectoryBinding: executionContext.primaryDirectoryBinding,
          }
        : null,
    }
  }
}

async function resolveSpaceDirectories(
  space: SpaceRecord,
  linuxWorkspace?: LinuxSessionWorkspace,
): Promise<SpaceRecord> {
  try {
    const resolveDirectory = async <Directory extends SpaceAdditionalDirectoryBindingRecord>(directory: Directory) => {
      if (linuxWorkspace) {
        await linuxWorkspace.checkDirectory(directory.canonicalRoot, directory.id)
        return directory
      }
      if (directory.revokedAt || directory.spaceId !== space.id)
        throw new BuddyAgentRunError('DIRECTORY_NOT_AUTHORIZED')
      return resolveLocalDirectory(directory)
    }
    const [primaryDirectory, additional] = await Promise.all([
      space.primaryDirectory ? resolveDirectory(space.primaryDirectory) : null,
      Promise.all(space.additionalDirectories.map(resolveDirectory)),
    ])
    if (space.primaryDirectory && !primaryDirectory)
      throw new BuddyAgentRunError('WORKSPACE_DIRECTORY_UNAVAILABLE')
    return { ...space, primaryDirectory, additionalDirectories: additional.filter(directory => directory !== null) }
  }
  catch (error) {
    if (error instanceof BuddyAgentRunError)
      throw error
    if (!linuxWorkspace)
      throw new BuddyAgentRunError('DIRECTORY_NOT_AUTHORIZED')
    if (error instanceof PathClassificationError)
      throw new BuddyAgentRunError(error.code === 'PATH_NOT_FOUND' ? 'WORKSPACE_DIRECTORY_UNAVAILABLE' : 'DIRECTORY_NOT_AUTHORIZED')
    const code = linuxWorkspaceFailure(error)
    if (code)
      throw new BuddyAgentRunError(code)
    throw error
  }
}

interface SessionDirectory extends Pick<DirectoryGrant, 'canonicalRoot' | 'identity' | 'root'> {
  id: string
  revision?: number
}

async function resolveLocalDirectory<Directory extends SessionDirectory>(directory: Directory) {
  const { root, canonicalRoot } = directory
  if (!isAbsolute(root) || !isAbsolute(canonicalRoot))
    throw new BuddyAgentRunError('DIRECTORY_NOT_AUTHORIZED')
  try {
    if (await realpath(root) !== canonicalRoot)
      throw new BuddyAgentRunError('DIRECTORY_NOT_AUTHORIZED')
    const metadata = await lstat(canonicalRoot, { bigint: true })
    if (metadata.isSymbolicLink())
      throw new BuddyAgentRunError('DIRECTORY_NOT_AUTHORIZED')
    if (!metadata.isDirectory())
      return null
    return { ...directory, identity: directoryIdentityFromStats(metadata) }
  }
  catch (error) {
    if (isMissingPath(error) && await matchesMissingRoot(resolve(root), canonicalRoot))
      return null
    throw error
  }
}

// realpath also reports ENOENT for a dangling link or a redirected parent with a missing leaf.
async function matchesMissingRoot(root: string, canonicalRoot: string): Promise<boolean> {
  let cursor = root
  while (true) {
    try {
      await lstat(cursor)
      break
    }
    catch (error) {
      const parent = dirname(cursor)
      if (!isMissingPath(error) || parent === cursor)
        return false
      cursor = parent
    }
  }
  return cursor !== root && resolve(await realpath(cursor), relative(cursor, root)) === canonicalRoot
}

function isMissingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

async function resolveOwnedDirectoryGrant(root: string, ownerId: string): Promise<DirectoryGrant> {
  await mkdir(root, { mode: 0o700, recursive: true })
  const [canonicalRoot, metadata] = await Promise.all([realpath(root), lstat(root, { bigint: true })])
  if (!metadata.isDirectory())
    throw new BuddyAgentRunError('DIRECTORY_NOT_AUTHORIZED')
  return { canonicalRoot, grantId: ownerId, identity: directoryIdentityFromStats(metadata), kind: 'workspace', root: canonicalRoot }
}

function toDirectoryGrant(directory: SessionDirectory): DirectoryGrant {
  return {
    canonicalRoot: directory.canonicalRoot,
    grantId: directory.id,
    ...(directory.identity ? { identity: directory.identity } : {}),
    kind: 'granted',
    root: directory.root,
  }
}

function toPrimaryDirectoryGrant(directory: SessionDirectory): DirectoryGrant {
  return { ...toDirectoryGrant(directory), kind: 'workspace' }
}

function createGrantRevision(
  grants: readonly DirectoryGrant[],
  directories: readonly SessionDirectory[],
  unavailable: readonly SessionDirectory[],
): string {
  const revisions = new Map(directories.map(directory => [directory.id, directory.revision]))
  const hash = createHash('sha256')
  for (const grant of grants) {
    hash.update(grant.grantId)
    hash.update('\0')
    hash.update(grant.canonicalRoot)
    hash.update('\0')
    hash.update(String(revisions.get(grant.grantId) ?? 1))
    hash.update('\0')
    if (grant.identity) {
      hash.update(JSON.stringify(grant.identity))
      hash.update('\0')
    }
  }
  // Different excluded roots cannot reuse a session with the old exclusion policy.
  for (const directory of unavailable)
    hash.update(`excluded\0${directory.id}\0${directory.revision ?? 1}\0${directory.root}\0${directory.canonicalRoot}\0`)
  return hash.digest('hex')
}

async function resolveConversationDirectories(
  directories: readonly ConversationDirectoryGrantRecord[],
): Promise<ConversationDirectoryGrantRecord[]> {
  const resolved = await Promise.all(directories.map(async (directory) => {
    try {
      return directory.revokedAt ? null : await resolveLocalDirectory(directory)
    }
    catch {
      return null
    }
  }))
  return resolved.filter(directory => directory !== null)
}
