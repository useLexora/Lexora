import type { BuddyComposerDraftScope } from '../../../../shared/conversation/composerDraft'
import type { TerminalTarget } from '../../../../shared/terminal/desktopTerminal'
import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { resolveTerminalDirectory } from '../../../../electron/main/terminal/resolveTerminalDirectory'
import { createBuddyUserContent } from '../../../../shared/conversation/buddyUserContent'
import { terminalDirectoryRpc } from '../../../../shared/terminal/terminalDirectory'
import { BuddyDataPaths } from '../../storage/BuddyDataPaths'
import { createComposerDraftRepository } from '../../storage/composerDraftRepository'
import { createConversationRepository } from '../../storage/conversationRepository'
import { openBuddyDatabase } from '../../storage/database'
import { createSpaceRepository } from '../../storage/spaceRepository'
import { resolveTaskTerminalDirectory } from '../resolveTaskTerminalDirectory'

const now = '2026-09-01T00:00:00.000Z'
const conversation = { kind: 'conversation', id: 'task' } as const
const execution = { executionProfile: 'workspace_write', approvalPolicy: 'policy' } as const

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lexora-terminal-')))
  const database = openBuddyDatabase({ databasePath: ':memory:' })
  onTestFinished(async () => {
    database.close()
    await rm(root, { force: true, recursive: true })
  })
  const options = { paths: new BuddyDataPaths(root), conversations: createConversationRepository(database), drafts: createComposerDraftRepository(database), spaces: createSpaceRepository(database) }
  options.conversations.create({ ...execution, branchId: 'branch', id: conversation.id, spaceId: null, title: 'Task', createdAt: now })
  const request = (method: string, target: unknown) => {
    if (method !== terminalDirectoryRpc.method)
      throw new Error('Unexpected method')
    return resolveTaskTerminalDirectory(options, terminalDirectoryRpc.input.parse(target))
  }
  const unexpectedPicker = async (): Promise<string | null> => {
    throw new Error('Unexpected picker')
  }
  const resolve = (target: TerminalTarget | null | undefined, pickDirectory = unexpectedPicker) => resolveTerminalDirectory(target, { request, pickDirectory })
  const space = (primary?: { root: string, canonicalRoot: string }) => options.spaces.create({ id: 'space', name: 'Space', createdAt: now, memoryScope: 'space_only', primaryDirectory: primary ? { ...primary, id: 'binding', accessGrantedAt: now, resourcesTrustedAt: now } : null, additionalDirectories: [] })
  const draft = (draftId: string, scope: BuddyComposerDraftScope) => options.drafts.open({ draftId, scope, initialContent: createBuddyUserContent(), initialModelSelection: null, initialExecutionConfig: execution, now })
  return { ...options, resolve, space, draft, root, database }
}

describe('desktop terminal directory', () => {
  it('materializes only the current task or Space owned workspace', async () => {
    const f = await fixture()
    expect(await f.resolve(conversation)).toBe(f.paths.conversationWorkspace('task'))
    f.space()
    f.conversations.setSpace({ id: conversation.id, spaceId: 'space', updatedAt: now })
    expect(await f.resolve(conversation)).toBe(f.paths.spaceWorkspace('space'))
    f.draft('draft', { kind: 'task', draftId: 'draft', spaceId: 'space' })
    expect(await f.resolve({ kind: 'draft', id: 'draft', spaceId: 'space' })).toBe(f.paths.spaceWorkspace('space'))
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
    expect(await f.resolve(conversation)).toBe(project)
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
      expect(await f.resolve(target, async () => f.root)).toBe(f.root)
    }
    await writeFile(join(f.root, 'notes'), 'example')
    await expect(f.resolve(unbound, async () => join(f.root, 'notes'))).rejects.toThrow('DIRECTORY_NOT_AUTHORIZED')
    await expect(stat(f.paths.draftsDirectory)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
