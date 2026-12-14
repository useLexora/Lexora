import type { BuddyComposerDraftScope } from '../../../../shared/conversation/composerDraft'
import type { WslWorkspace } from '../../../../shared/spaces/wslWorkspace'
import type { TerminalTarget } from '../../../../shared/terminal/desktopTerminal'
import type { WslWorkspaceRuntime } from '../../spaces/WslWorkspaceRuntime'
import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { resolveTerminalLaunch } from '../../../../electron/main/terminal/resolveTerminalLaunch'
import { createBuddyUserContent } from '../../../../shared/conversation/buddyUserContent'
import { terminalLaunchRpc } from '../../../../shared/terminal/terminalLaunch'
import { BuddyDataPaths } from '../../storage/BuddyDataPaths'
import { createComposerDraftRepository } from '../../storage/composerDraftRepository'
import { createConversationRepository } from '../../storage/conversationRepository'
import { openBuddySqliteDatabase } from '../../storage/database'
import { createSpaceRepository } from '../../storage/spaceRepository'
import { resolveTaskTerminalLaunch } from '../resolveTaskTerminalLaunch'

const now = '2026-09-01T00:00:00.000Z'
const conversation = { kind: 'conversation', id: 'task' } as const
const execution = { executionProfile: 'workspace_write', approvalPolicy: 'policy' } as const

async function fixture(wslRuntime?: Pick<WslWorkspaceRuntime, 'prepare'>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lexora-terminal-')))
  const database = openBuddySqliteDatabase({ databasePath: ':memory:' })
  onTestFinished(async () => {
    database.close()
    await rm(root, { force: true, recursive: true })
  })
  const options = { wslRuntime, paths: new BuddyDataPaths(root), conversations: createConversationRepository(database), drafts: createComposerDraftRepository(database), spaces: createSpaceRepository(database) }
  options.conversations.create({ ...execution, branchId: 'branch', id: conversation.id, spaceId: null, title: 'Task', createdAt: now })
  const request = (method: string, target: unknown) => {
    if (method !== terminalLaunchRpc.method)
      throw new Error('Unexpected method')
    return resolveTaskTerminalLaunch(options, terminalLaunchRpc.input.parse(target))
  }
  const unexpectedPicker = async (): Promise<string | null> => {
    throw new Error('Unexpected picker')
  }
  const resolve = (target: TerminalTarget | null | undefined, pickDirectory = unexpectedPicker) => resolveTerminalLaunch(target, { request, pickDirectory })
  const space = (primary?: { root: string, canonicalRoot: string }, wsl?: WslWorkspace) => options.spaces.create({ wsl, id: 'space', name: 'Space', createdAt: now, memoryScope: 'space_only', primaryDirectory: primary ? { ...primary, id: 'binding', accessGrantedAt: now, resourcesTrustedAt: now } : null, additionalDirectories: [] })
  const draft = (draftId: string, scope: BuddyComposerDraftScope) => options.drafts.open({ draftId, scope, initialContent: createBuddyUserContent(), initialModelSelection: null, initialExecutionConfig: execution, now })
  return { ...options, resolve, space, draft, root, database }
}

describe('desktop terminal launch', () => {
  const wsl = { distributionId: '33aec8fe-ef67-43e2-851e-0082765d55af', distributionName: 'Ubuntu', uid: 1000, user: 'user', home: '/home/user' }
  const cwd = '/home/user/项目 \' $demo'
  const runtime = { distribution: { id: wsl.distributionId, name: wsl.distributionName }, uid: wsl.uid, release: { target: 'linux-x64' as const, version: '1.0.0', sha256: 'a'.repeat(64) } }

  it('resolves a WSL task and draft without touching a host directory or opening a picker', async () => {
    const f = await fixture({ prepare: async () => runtime })
    f.space({ root: cwd, canonicalRoot: cwd }, wsl)
    f.conversations.setSpace({ id: conversation.id, spaceId: 'space', updatedAt: now })
    f.draft('draft', { kind: 'space', spaceId: 'space' })
    const launch = { kind: 'wsl', workspace: wsl, cwd, release: runtime.release }
    expect(await f.resolve(conversation)).toEqual(launch)
    expect(await f.resolve({ kind: 'draft', id: 'draft', spaceId: 'space' })).toEqual(launch)
    await expect(stat(f.paths.spaceWorkspace('space'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects a changed binding after WSL preparation instead of launching in either workspace', async () => {
    const gate = Promise.withResolvers<void>()
    const f = await fixture({ prepare: async () => {
      await gate.promise
      return runtime
    } })
    f.space({ root: cwd, canonicalRoot: cwd }, wsl)
    f.conversations.setSpace({ id: conversation.id, spaceId: 'space', updatedAt: now })
    const pending = f.resolve(conversation)
    const moved = '/home/user/moved'
    f.spaces.update({
      id: 'space',
      name: 'Space',
      memoryScope: 'space_only',
      updatedAt: now,
      additionalDirectories: [],
      primaryDirectory: { id: 'replacement', root: moved, canonicalRoot: moved, accessGrantedAt: now, resourcesTrustedAt: now },
      event: { id: 'event', eventType: 'space.config.updated', spaceId: 'space', createdAt: now, payload: {} },
    })
    gate.resolve()
    await expect(pending).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
  })

  it('does not substitute a private or unavailable WSL directory with a local directory', async () => {
    const f = await fixture({ prepare: async () => runtime })
    f.space({ root: '/home/user/.ssh', canonicalRoot: '/home/user/.ssh' }, wsl)
    f.conversations.setSpace({ id: conversation.id, spaceId: 'space', updatedAt: now })
    await expect(f.resolve(conversation)).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
  })

  it('materializes only the current task or Space owned workspace', async () => {
    const f = await fixture()
    expect(await f.resolve(conversation)).toEqual({ kind: 'local', cwd: f.paths.conversationWorkspace('task') })
    f.space()
    f.conversations.setSpace({ id: conversation.id, spaceId: 'space', updatedAt: now })
    expect(await f.resolve(conversation)).toEqual({ kind: 'local', cwd: f.paths.spaceWorkspace('space') })
    f.draft('draft', { kind: 'task', draftId: 'draft', spaceId: 'space' })
    expect(await f.resolve({ kind: 'draft', id: 'draft', spaceId: 'space' })).toEqual({ kind: 'local', cwd: f.paths.spaceWorkspace('space') })
    expect((await stat(f.paths.spaceWorkspace('space'))).isDirectory()).toBe(true)
  })

  it('resolves a bound primary root and refuses retargeted, missing or revoked bindings without falling back', async () => {
    const f = await fixture()
    const project = join(f.root, 'project')
    const alias = join(f.root, 'primary')
    await mkdir(project)
    await symlink(project, alias, 'junction')
    f.space({ root: alias, canonicalRoot: project })
    f.conversations.setSpace({ id: conversation.id, spaceId: 'space', updatedAt: now })
    expect(await f.resolve(conversation)).toEqual({ kind: 'local', cwd: project })
    await rm(alias)
    await symlink(f.root, alias, 'junction')
    await expect(f.resolve(conversation)).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    await rm(alias)
    await expect(f.resolve(conversation)).rejects.toMatchObject({ code: 'PATH_NOT_FOUND' })
    f.spaces.delete('space', now, { id: 'event', createdAt: now, eventType: 'space.deleted', spaceId: 'space', payload: {} })
    await expect(f.resolve(conversation)).rejects.toMatchObject({ code: 'SPACE_UNAVAILABLE' })
    await expect(stat(f.paths.spaceWorkspace('space'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('refuses missing/deleted tasks and stale or unverified draft Space assertions', async () => {
    const f = await fixture()
    f.space()
    f.draft('draft', { kind: 'space', spaceId: 'space' })
    await expect(f.resolve({ kind: 'draft', id: 'draft', spaceId: null })).rejects.toMatchObject({ code: 'DRAFT_CONFLICT' })
    await expect(f.resolve({ kind: 'draft', id: 'missing', spaceId: 'space' })).rejects.toMatchObject({ code: 'DRAFT_CONFLICT' })
    await expect(f.resolve({ kind: 'conversation', id: 'missing' })).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    f.database.prepare('UPDATE conversations SET deleted_at = ? WHERE id = ?').run(now, conversation.id)
    await expect(f.resolve(conversation)).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
  })

  it('refuses an aliased workspace ancestor before creating any directory at its destination', async () => {
    const f = await fixture()
    const other = join(f.root, 'other')
    await mkdir(other)
    await symlink(other, f.paths.conversationsDirectory, 'junction')
    await expect(f.resolve(conversation)).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    await expect(stat(join(other, conversation.id))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('uses an explicit native choice for standalone and unbound unsent drafts; cancellation creates nothing', async () => {
    const f = await fixture()
    f.draft('draft', { kind: 'task', draftId: 'draft', spaceId: null })
    const unbound = { kind: 'draft', id: 'draft', spaceId: null } as const
    for (const target of [null, undefined, { kind: 'directory' } as const, unbound]) {
      expect(await f.resolve(target, async () => null)).toBeNull()
      expect(await f.resolve(target, async () => f.root)).toEqual({ kind: 'local', cwd: f.root })
    }
    await writeFile(join(f.root, 'notes'), 'example')
    await expect(f.resolve(unbound, async () => join(f.root, 'notes'))).rejects.toThrow('DIRECTORY_NOT_AUTHORIZED')
    await expect(stat(f.paths.draftsDirectory)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
