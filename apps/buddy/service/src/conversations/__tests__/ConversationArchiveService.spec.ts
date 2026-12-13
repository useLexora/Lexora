import type { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { SpaceService } from '../../spaces/SpaceService'
import { createConversationArchiveRepository } from '../../storage/conversationArchiveRepository'
import { createConversationDeletionRepository } from '../../storage/conversationDeletionRepository'
import { createConversationRepository } from '../../storage/conversationRepository'
import { openBuddyDatabase, openBuddySqliteDatabase } from '../../storage/database'
import { createSpaceRepository } from '../../storage/spaceRepository'
import { ConversationArchiveService } from '../ConversationArchiveService'
import { ConversationLifecycleService } from '../ConversationLifecycleService'
import { ConversationMutationGuard } from '../ConversationMutationGuard'
import { ConversationPurgeService } from '../ConversationPurgeService'

const databases: DatabaseSync[] = []
const directories: string[] = []
afterEach(() => {
  for (const database of databases.splice(0)) database.close()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function fixture(storageAuthority: 'legacy_jsonl' | 'sqlite', stop: () => Promise<number> = async () => 0) {
  const database = (storageAuthority === 'sqlite' ? openBuddySqliteDatabase : openBuddyDatabase)({ databasePath: ':memory:' })
  databases.push(database)
  const home = mkdtempSync(join(tmpdir(), 'lexora-archive-service-'))
  directories.push(home)
  const conversations = createConversationRepository(database)
  const repository = createConversationArchiveRepository(database)
  const deletion = createConversationDeletionRepository(database)
  const mutations = new ConversationMutationGuard()
  const purge = new ConversationPurgeService({ database, home, storageAuthority })
  const lifecycle = new ConversationLifecycleService({ conversations, deletion, assertWritable: id => mutations.assertWritable(id), runner: { cancelAndWaitForConversation: stop }, cancelQueuedRuns: async () => {}, sessions: { invalidateConversation: async () => ({ pending: 0, degraded: 0 }) }, purge: id => purge.purge(id) })
  const service = new ConversationArchiveService({ database, repository, conversations, mutations, lifecycle, now: () => new Date('2026-11-15T00:00:00.000Z'), onError: () => {} })
  const seed = (id: string) => {
    conversations.create({ id, branchId: `branch-${id}`, spaceId: null, title: 'Fixture task', createdAt: '2026-10-01T00:00:00.000Z', approvalPolicy: 'policy', executionProfile: 'workspace_write' })
    database.prepare(`INSERT INTO messages (id, conversation_id, branch_id, role, content_json, created_at)
      VALUES (?, ?, ?, 'user', '{}', '2026-10-01T00:00:00.000Z')`).run(`input-${id}`, id, `branch-${id}`)
    database.prepare(`INSERT INTO runs (id, conversation_id, branch_id, triggering_message_id, provider, model, purpose, status, started_at)
      VALUES (?, ?, ?, ?, 'fixture', 'fixture', 'chat', 'queued', '2026-10-01T00:00:00.000Z')`).run(`run-${id}`, id, `branch-${id}`, `input-${id}`)
    database.prepare('INSERT INTO task_attention(conversation_id, seen_run_id) VALUES (?, ?)').run(id, `run-${id}`)
    database.prepare('UPDATE runs SET status = \'completed\' WHERE conversation_id = ?').run(id)
    database.prepare('UPDATE execution_state SET phase = \'closed\', cleanup_state = \'clean\' WHERE run_id = ?').run(`run-${id}`)
    const directory = join(home, 'conversations', id)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'private.txt'), 'fixture content')
    return directory
  }
  return { database, home, conversations, repository, deletion, mutations, lifecycle, service, purge, seed }
}

describe.each(['legacy_jsonl', 'sqlite'] as const)('conversation archive lifecycle (%s)', (storageAuthority) => {
  it('does not clear archives by default and expires only explicitly archived tasks', async () => {
    const f = fixture(storageAuthority)
    const expired = f.seed('expired')
    const recent = f.seed('recent')
    const legacy = f.seed('legacy')
    f.repository.archive('expired', '2026-11-01T00:00:00.000Z')
    f.repository.archive('recent', '2026-11-14T00:00:00.000Z')
    f.conversations.markDeleted('legacy', '2026-10-01T00:00:00.000Z')
    await f.service.sweep()
    expect(f.service.getPolicy()).toEqual({ days: 0 })
    expect(existsSync(expired)).toBe(true)
    f.service.setPolicy(7)
    await f.service.sweep()
    expect(existsSync(expired)).toBe(false)
    expect(f.conversations.findById('expired')).toBeNull()
    expect(existsSync(recent)).toBe(true)
    expect(existsSync(legacy)).toBe(true)
    expect(f.deletion.has('legacy')).toBe(false)
    expect(f.database.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    await f.service.dispose()
    await f.lifecycle.dispose()
  })

  it('honors a policy change on the next event loop turn before deleting another archive', async () => {
    const f = fixture(storageAuthority)
    const ids = ['expired-a', 'expired-b', 'expired-c']
    const paths = ids.map(f.seed)
    for (const id of ids) f.repository.archive(id, '2026-11-01T00:00:00.000Z')
    f.service.setPolicy(7)
    const firstCleanup = Promise.withResolvers<void>()
    f.lifecycle.onDidCleanup((event) => {
      if (event.status === 'completed')
        firstCleanup.resolve()
    })
    const sweeping = f.service.sweep()
    await firstCleanup.promise
    await setImmediate()
    f.service.setPolicy(0)
    await sweeping
    expect(paths.map(existsSync)).toEqual([false, true, true])
    expect(f.repository.list({ kind: 'archived' }).items.map(item => item.id).sort()).toEqual(['expired-b', 'expired-c'])

    f.service.setPolicy(7)
    await f.service.sweep()
    expect(paths.map(existsSync)).toEqual([false, false, false])
    for (const id of ids) expect(f.conversations.findById(id)).toBeNull()
    await f.service.dispose()
    await f.lifecycle.dispose()
  })

  it('preserves files written by a space granted the workspace while a purge is pending', async () => {
    const f = fixture(storageAuthority)
    const spaces = new SpaceService(createSpaceRepository(f.database))
    const space = await spaces.create({ name: 'Space', memoryScope: 'personal_and_space', primaryDirectory: null, primaryDirectorySelectionVerified: false })
    const root = join(f.seed('expired'), 'workspace')
    mkdirSync(root)
    f.deletion.commit('expired', '2026-11-15T00:00:00.000Z')
    const purging = f.purge.purge('expired')
    const { grant } = await spaces.grantAdditionalDirectory({ spaceId: space.id, root })
    const file = join(grant.canonicalRoot, 'keep.txt')
    writeFileSync(file, 'space content')
    await purging
    expect(readFileSync(file, 'utf8')).toBe('space content')
    expect(f.conversations.findById('expired')).toBeNull()
    await spaces.dispose()
    await f.service.dispose()
    await f.lifecycle.dispose()
  })

  it('keeps the purge failure code and files until the space releases its directory', async () => {
    const f = fixture(storageAuthority)
    const root = f.seed('expired')
    const spaces = new SpaceService(createSpaceRepository(f.database))
    const space = await spaces.create({ name: 'Space', memoryScope: 'personal_and_space', primaryDirectory: { id: null, root }, primaryDirectorySelectionVerified: true })
    const failures: string[] = []
    f.lifecycle.onDidCleanup((event) => {
      if (event.status === 'failed' && event.errorCode)
        failures.push(event.errorCode)
    })
    f.repository.archive('expired', '2026-11-01T00:00:00.000Z')
    f.service.setPolicy(7)
    await f.service.sweep()
    expect(f.repository.list({ kind: 'deleting' }).items).toMatchObject([{ id: 'expired', deletionStatus: 'failed', errorCode: 'CONVERSATION_FILES_REFERENCED' }])
    expect(failures).toEqual(['CONVERSATION_FILES_REFERENCED'])
    expect(readFileSync(join(root, 'private.txt'), 'utf8')).toBe('fixture content')

    await spaces.delete(space.id)
    await f.lifecycle.delete('expired')
    expect(f.deletion.has('expired')).toBe(false)
    expect(existsSync(root)).toBe(false)
    await spaces.dispose()
    await f.service.dispose()
    await f.lifecycle.dispose()
  })

  it('persists a stop failure and never turns a legacy tombstone into a purge during recovery', async () => {
    let fail = true
    const f = fixture(storageAuthority, async () => {
      if (fail)
        throw Object.assign(new Error('fixture stop failure'), { code: 'UNTRUSTED_CODE' })
      return 0
    })
    const directory = f.seed('task')
    const legacy = f.seed('legacy')
    f.conversations.markDeleted('legacy', '2026-10-01T00:00:00.000Z')
    await expect(f.lifecycle.delete('task')).rejects.toThrow()
    expect(f.repository.list({ kind: 'deleting' }).items).toMatchObject([{ id: 'task', deletionStatus: 'failed', errorCode: 'OPERATION_FAILED' }])
    expect(existsSync(directory)).toBe(true)
    fail = false
    await f.lifecycle.recover('legacy')
    expect(existsSync(legacy)).toBe(true)
    expect(f.deletion.has('legacy')).toBe(false)
    await f.lifecycle.delete('task')
    expect(existsSync(directory)).toBe(false)
    await f.service.dispose()
    await f.lifecycle.dispose()
  })
})
