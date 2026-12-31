import type { SpaceRecord } from '../../../storage/spaceRepository'
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveGrantedPath } from '../../../directories/resolveGrantedPath'
import { SessionDirectoryGrants } from '../../../directories/SessionDirectoryGrants'
import { createSpaceExecutionContext } from '../../../spaces/spaceExecutionContext'
import { BuddyDataPaths } from '../../../storage/BuddyDataPaths'
import { toBuddySessionIdentity } from '../BuddySessionBlueprint'
import { BuddySessionBlueprintService } from '../BuddySessionBlueprintService'
import { BuddySessionRegistry } from '../BuddySessionRegistry'

const directories: string[] = []

afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { force: true, recursive: true })))
})

describe('buddySessionBlueprintService', () => {
  it('resolves a Space directory, grants and trusted resources as one session contract', async () => {
    const { spaceRoot, extraRoot, paths, create } = await spaceFixture()
    await writeFile(join(spaceRoot, 'AGENTS.md'), 'Primary instructions')
    await writeFile(join(extraRoot, 'AGENTS.md'), 'Additional instructions must not be preloaded')
    const blueprint = await create()
    const scratchRoot = await realpath(paths.spaceWorkspace('space-1'))

    expect(blueprint).toMatchObject({
      canonicalRoot: spaceRoot,
      grants: [
        { canonicalRoot: spaceRoot, grantId: 'directory-1', kind: 'workspace' as const, root: spaceRoot },
        { canonicalRoot: extraRoot, grantId: 'additional-1', kind: 'granted' as const, root: extraRoot },
        { canonicalRoot: scratchRoot, grantId: 'space-1', kind: 'workspace' as const, root: scratchRoot },
      ],
      resources: { skillReadRoots: [], skillReferences: [], approvedSkills: [] },
      scratchRoot,
      space: {
        additionalDirectoryBindings: [{ id: 'additional-1', revision: 1 }],
        id: 'space-1',
        memoryScope: 'space_only',
        primaryDirectoryBinding: { id: 'directory-1', revision: 1 },
      },
    })
    expect(blueprint.resources.directoryContext).toContain(`Working directory: ${spaceRoot}`)
    expect(blueprint.resources.context.agentsFiles).toEqual([expect.objectContaining({ path: join(spaceRoot, 'AGENTS.md'), content: 'Primary instructions' })])
  })

  it('accepts a previously selected alias with a trailing separator only while its canonical target matches', async () => {
    const { root, extraRoot, space, create } = await spaceFixture()
    const alias = join(root, 'selected')
    await symlink(extraRoot, alias, 'junction')
    space.additionalDirectories = [{ ...space.additionalDirectories[0]!, root: `${alias}${sep}` }]
    const selected = await create()
    expect(selected.grants.find(grant => grant.kind === 'granted')).toMatchObject({ root: `${alias}${sep}`, canonicalRoot: extraRoot })
    await rm(extraRoot, { recursive: true })
    await expect(create()).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
  })

  it('uses the same effective roots in drafts and runs without changing the saved bindings or exposing unavailable paths', async () => {
    const { root, space, extraRoot, service, input, create } = await spaceFixture()
    const parent = join(root, 'file-parent')
    const hidden = join(parent, 'hidden-child')
    const missing = join(root, 'missing-parent', 'private-child')
    space.additionalDirectories = [extraRoot, hidden, missing].map((path, index) => ({
      ...space.additionalDirectories[0]!,
      id: `extra-${index}`,
      root: path,
      canonicalRoot: path,
    }))
    const saved = structuredClone(space.additionalDirectories)
    await rm(extraRoot, { recursive: true })
    await writeFile(extraRoot, 'not a directory')
    await writeFile(parent, 'not a directory either')
    const run = await create()
    const draft = await service.createForDraft({ ...input, draftId: 'draft-1' })
    expect(draft.grants).toEqual(run.grants)
    expect(run.grants.map(grant => grant.grantId)).toEqual(['directory-1', 'space-1'])
    expect(run.space?.additionalDirectoryBindings).toEqual([])
    expect(run.unavailableDirectories).toEqual(saved.map(({ root, canonicalRoot }) => ({ root, canonicalRoot })))
    expect(run.resources.directoryContext).toContain('Unavailable additional directories this turn: 3')
    expect(draft.resources.directoryContext).toBe(run.resources.directoryContext)
    for (const directory of saved)
      expect(run.resources.directoryContext).not.toContain(directory.root)
    expect(space.additionalDirectories).toEqual(saved)
    await expect(realpath(missing)).rejects.toMatchObject({ code: 'ENOENT' })
    space.additionalDirectories = [...saved.slice(0, 2), { ...saved[2]!, revision: 2 }]
    expect((await create()).grantRevision).not.toBe(run.grantRevision)
    const different = join(root, 'another-missing')
    space.additionalDirectories = [...saved.slice(0, 2), { ...saved[2]!, canonicalRoot: different, root: different }]
    expect((await create()).grantRevision).not.toBe(run.grantRevision)
  })

  it('verifies the complete admitted configuration even if a missing grant would have been omitted', async () => {
    const { space, extraRoot, service, input, create } = await spaceFixture()
    const executionContext = createSpaceExecutionContext(space)
    await rm(extraRoot, { recursive: true })
    space.additionalDirectories = []
    await expect(service.createForConversation({ ...input, executionContext })).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    await mkdir(extraRoot)
    const current = await create()
    expect(current.grants.some(grant => grant.root === extraRoot)).toBe(false)
    expect(current.resources.directoryContext).not.toContain(extraRoot)
    expect(current.resources.directoryContext).not.toContain('Unavailable additional directories')
  })

  it.each(['revoked', 'wrong-owner', 'redirected', 'dangling', 'redirected-parent'] as const)('rejects a %s additional binding rather than treating it as simply missing', async (kind) => {
    const { root, space, extraRoot, create } = await spaceFixture()
    const directory = space.additionalDirectories[0]!
    await rm(extraRoot, { recursive: true })
    if (kind === 'revoked' || kind === 'wrong-owner') {
      space.additionalDirectories = [kind === 'revoked' ? { ...directory, revokedAt: space.createdAt } : { ...directory, spaceId: 'wrong-space' }]
    }
    else {
      const target = join(root, 'other')
      await mkdir(target)
      await symlink(target, extraRoot, 'junction')
      if (kind === 'dangling')
        await rm(target, { recursive: true })
      if (kind === 'redirected-parent') {
        const child = join(extraRoot, 'missing')
        space.additionalDirectories = [{ ...directory, root: child, canonicalRoot: child }]
      }
    }
    await expect(create()).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
  })

  it.each(['missing', 'file', 'redirected'] as const)('does not replace a %s primary directory with the managed workspace', async (kind) => {
    const { spaceRoot, extraRoot, paths, create } = await spaceFixture()
    await rm(spaceRoot, { recursive: true })
    if (kind === 'file')
      await writeFile(spaceRoot, 'not a directory')
    if (kind === 'redirected')
      await symlink(extraRoot, spaceRoot, 'junction')
    await expect(create()).rejects.toMatchObject({ code: kind === 'redirected' ? 'DIRECTORY_NOT_AUTHORIZED' : 'WORKSPACE_DIRECTORY_UNAVAILABLE' })
    await expect(realpath(paths.spaceWorkspace('space-1'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('binds the existing grant revision to physical directory identities even at the same canonical path', async () => {
    const { root, extraRoot, create } = await spaceFixture()
    const before = await create()
    expect((await create()).grantRevision).toBe(before.grantRevision)
    await rename(extraRoot, join(root, 'previous'))
    await mkdir(extraRoot)
    const after = await create()
    expect(after.resources.revision).toBe(before.resources.revision)
    expect(after.grantRevision).not.toBe(before.grantRevision)
    await expect(resolveGrantedPath(before.grants, extraRoot, 'existing')).rejects.toMatchObject({ code: 'PATH_OUTSIDE_GRANTED_DIRECTORY' })
    await expect(resolveGrantedPath(after.grants, extraRoot, 'existing')).resolves.toMatchObject({ grantId: 'additional-1' })
  })

  it('replaces a runtime-shrunk session when the original directory returns before the next launch', async () => {
    const { root, extraRoot, create } = await spaceFixture()
    const before = await create()
    const registry = new BuddySessionRegistry()
    const signal = new AbortController().signal
    const snapshot = new SessionDirectoryGrants(before.grants)
    await snapshot.initialize(signal)
    const journal = join(root, 'session.jsonl')
    try {
      const identity = toBuddySessionIdentity(before)
      const original = await registry.getOrCreate(identity, null, async () => ({
        piSessionFile: journal,
        isDirectorySnapshotCurrent: () => snapshot.isInitialSnapshot,
        session: { shutdown: async () => snapshot.dispose() },
      }))
      const saved = join(root, 'saved')
      await rename(extraRoot, saved)
      await snapshot.refreshForShell(true, signal)
      expect(snapshot.snapshot.some(grant => grant.root === extraRoot)).toBe(false)
      await rename(saved, extraRoot)
      const restored = toBuddySessionIdentity(await create())
      expect(restored).toEqual(identity)
      const replacement = await registry.getOrCreate(restored, journal, async () => ({ piSessionFile: journal, session: { shutdown: async () => {} } }))
      expect(replacement).not.toBe(original)
      expect(snapshot.snapshot).toEqual([])
    }
    finally {
      await registry.dispose()
    }
  })

  it('refreshes the managed workspace identity after a same-path rebuild without trusting a redirect', async () => {
    const { root, space, extraRoot, create } = await spaceFixture()
    space.primaryDirectory = null
    await rm(extraRoot, { recursive: true })
    const first = await create()
    expect(first.grants.map(grant => grant.grantId)).toEqual([space.id])
    expect(first.canonicalRoot).toBe(first.scratchRoot)
    await rename(first.scratchRoot, join(root, 'previous-owned'))
    const next = await create()
    expect(next.grantRevision).not.toBe(first.grantRevision)
    expect(next.canonicalRoot).toBe(first.canonicalRoot)
    await rm(next.scratchRoot, { recursive: true })
    await symlink(join(root, 'previous-owned'), first.scratchRoot, 'junction')
    await expect(create()).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
  })

  it('creates an owned conversation workspace and grant without a Space', async () => {
    const root = await createDirectory()
    await mkdir(join(root, 'outside'))
    const paths = new BuddyDataPaths(join(root, 'buddy-home'))
    const service = new BuddySessionBlueprintService({
      conversationGrants: {
        listActive: conversationId => conversationId === 'conversation-1'
          ? [{
              canonicalRoot: join(root, 'outside'),
              conversationId,
              createdAt: '2026-09-03T00:00:00.000Z',
              id: 'conversation-grant-1',
              revokedAt: null,
              root: join(root, 'outside'),
            }]
          : [],
      },
      paths,
      skills: {
        materializeForSpace: async () => [],
        loadForSpace: async () => ({
          diagnostics: [],
          readRoots: [],
          references: [],
          paths: [],
          revision: 'skills-revision-1',
          skills: [],
        }),
      },
      spaces: { findById: () => null },
    })

    const blueprint = await service.createForConversation({
      branchId: 'branch-1',
      conversationId: 'conversation-1',
      approvalPolicy: 'policy' as const,
      executionProfile: 'full_access',
      sessionMode: 'interactive',
      spaceId: null,
    })

    expect(blueprint.canonicalRoot).toBe(await realpath(paths.conversationWorkspace('conversation-1')))
    expect(blueprint.scratchRoot).toBe(blueprint.canonicalRoot)
    expect(blueprint.grants).toEqual([
      {
        canonicalRoot: blueprint.canonicalRoot,
        grantId: 'conversation-1',
        identity: expect.objectContaining({ device: expect.any(String), inode: expect.any(String) }),
        kind: 'workspace' as const,
        root: blueprint.canonicalRoot,
      },
      {
        canonicalRoot: join(root, 'outside'),
        grantId: 'conversation-grant-1',
        identity: expect.objectContaining({ device: expect.any(String), inode: expect.any(String) }),
        kind: 'granted' as const,
        root: join(root, 'outside'),
      },
    ])
    expect(blueprint.space).toBeNull()
  })
})

async function spaceFixture() {
  const root = await createDirectory()
  const spaceRoot = join(root, 'space')
  const extraRoot = join(root, 'additional')
  await Promise.all([mkdir(spaceRoot), mkdir(extraRoot)])
  const space = createSpace(spaceRoot)
  space.additionalDirectories = [{ ...space.primaryDirectory!, id: 'additional-1', canonicalRoot: extraRoot, root: extraRoot }]
  const paths = new BuddyDataPaths(join(root, 'buddy-home'))
  const service = new BuddySessionBlueprintService({
    conversationGrants: { listActive: () => [] },
    paths,
    skills: {
      loadForSpace: async () => ({ diagnostics: [], readRoots: [], references: [], paths: [], revision: 'skills-revision-1', skills: [] }),
      materializeForSpace: async () => [],
    },
    spaces: { findById: id => id === space.id ? space : null },
  })
  const input = {
    branchId: 'branch-1',
    conversationId: 'conversation-1',
    approvalPolicy: 'policy',
    executionProfile: 'workspace_write',
    sessionMode: 'interactive',
    spaceId: space.id,
  } as const
  const create = () => service.createForConversation({ ...input, executionContext: createSpaceExecutionContext(space) })
  return { root, spaceRoot, extraRoot, space, paths, service, input, create }
}

function createSpace(root: string): SpaceRecord {
  const timestamp = '2026-08-28T00:00:00.000Z'
  return {
    activeRunCount: 0,
    icon: 'folder',
    iconColor: 'default',
    additionalDirectories: [],
    createdAt: timestamp,
    id: 'space-1',
    memoryScope: 'space_only',
    name: 'Space',
    primaryDirectory: {
      accessGrantedAt: timestamp,
      canonicalRoot: root,
      createdAt: timestamp,
      id: 'directory-1',
      resourcesTrustedAt: timestamp,
      revision: 1,
      revokedAt: null,
      root,
      spaceId: 'space-1',
      updatedAt: timestamp,
    },
    revokedAt: null,
    updatedAt: timestamp,
  }
}

async function createDirectory(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'buddy-session-blueprint-')))
  directories.push(root)
  return root
}
