import type { DatabaseSync } from 'node:sqlite'
import type { ProductSearchPage } from '../../../../shared/productProtocol/queries'
import { Buffer } from 'node:buffer'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createBuddyUserContent } from '../../../../shared/conversation/buddyUserContent'
import { historySearchPageSchema } from '../../../../shared/conversation/historySearchApi'
import { PRODUCT_QUERY_METHODS, productBuddyPageSchema, productMemberPageSchema, productMessageWindowSchema, productSearchPageSchema } from '../../../../shared/productProtocol/queries'
import { PRODUCT_TOPIC_SCHEMAS } from '../../../../shared/productProtocol/topics'
import { productActivityStepsPageSchema } from '../../../../shared/productProtocol/turns'
import { SqliteRunEventWriter } from '../../events/SqliteRunEventWriter'
import { seedSqliteRun } from '../../storage/__tests__/sqliteRunFixture'
import { createArtifactRepository } from '../../storage/artifactRepository'
import { createBuddyRepository } from '../../storage/buddyRepository'
import { ConversationCommandRepository } from '../../storage/ConversationCommandRepository'
import { createConversationRepository } from '../../storage/conversationRepository'
import { openBuddyMigrationCandidate } from '../../storage/database'
import { hasHistorySearchBacklog, registerHistorySearchCache } from '../../storage/historySearchCache'
import { createProductSynchronization } from '../createProductSynchronization'
import { ProductConnection } from '../ProductConnection'
import { ProductQueries } from '../ProductQueries'

const databases: DatabaseSync[] = []
const directories: string[] = []
afterEach(() => {
  for (const database of databases.splice(0)) database.close()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
const now = '2026-11-01T00:00:00.000Z'
function fixture(file = false) {
  const directory = file ? mkdtempSync(join(tmpdir(), 'lexora-discovery-')) : null
  if (directory)
    directories.push(directory)
  const database = openBuddyMigrationCandidate({ databasePath: directory ? join(directory, 'buddy.sqlite3') : ':memory:' })
  databases.push(database)
  database.exec('UPDATE storage_profile SET authority = \'sqlite\', migration_state = \'ready\'')
  seedSqliteRun(database, 'root', { conversationId: 'task' })
  const queries = new ProductQueries(database, 'desktop-local', 'instance')
  const conversations = createConversationRepository(database)
  const read = (method: keyof typeof PRODUCT_QUERY_METHODS, input: unknown) => queries.read(method, PRODUCT_QUERY_METHODS[method].input.parse(input) as Record<string, unknown>)
  const message = (id: string, content: unknown, branchId = 'branch-task', runId: string | null = null) => conversations.createMessage({ id, conversationId: 'task', branchId, runId, role: 'assistant', content, createdAt: now })
  const search = (query: string, extra: Record<string, unknown> = {}): ProductSearchPage => productSearchPageSchema.parse(read('conversations.search', { query, ...extra }))
  const history = (query: string, extra: Record<string, unknown> = {}) => historySearchPageSchema.parse(read('conversations.searchHistory', { query, ...extra }))
  return { database, queries, conversations, read, message, search, history }
}

describe('product discovery read contracts', () => {
  it('keeps pagination stable while trigrams build and invalidates changed pages', async () => {
    const f = fixture()
    f.message('a', 'MaGpie 代码, 100%_，说 "hello"')
    f.message('b', 'Magpie')
    seedSqliteRun(f.database, 'root2', { conversationId: 'second' })
    f.database.exec('UPDATE conversations SET title = \'Magpie\' WHERE id = \'second\'')
    const first = f.history('magpie', { limit: 1 })
    expect(first).toMatchObject({ total: 2, indexing: false, items: [{ kind: 'task', conversationId: 'second', matchCount: 0 }] })
    expect(first.nextCursor).toBeTruthy()
    await expect.poll(() => f.database.prepare('SELECT fts_after FROM history_search_state').get()?.fts_after).toBeNull()
    const second = f.history('magpie', { cursor: first.nextCursor })
    expect(second).toMatchObject({
      total: 2,
      nextCursor: null,
      items: [{ kind: 'message', messageId: 'b', matchCount: 2 }],
    })
    expect(() => f.history('magpie', { cursor: first.nextCursor, spaceId: null })).toThrow('CURSOR_EXPIRED')
    for (const query of ['代码', '码', '10', '%_', '100%_', '"hello"', 'MaGpIe 代码'])
      expect(f.history(query).items).toMatchObject([{ messageId: 'a' }])
    expect(f.history('1000%').total).toBe(0)
    expect(f.history('magpie', { cursor: first.nextCursor })).toEqual(second)
    f.database.exec('UPDATE conversations SET title = \'New title\' WHERE id = \'second\'')
    expect(() => f.history('magpie', { cursor: first.nextCursor })).toThrow('CURSOR_EXPIRED')
    expect(f.history('magpie').total).toBe(1)
    expect(f.history('new title').items).toMatchObject([{ conversationId: 'second' }])
  })

  it('resumes only complete tasks from a contentless cache and rechecks changed visibility against the source', async () => {
    const f = fixture(true)
    const databasePath = f.database.location()!
    const directory = join(dirname(databasePath), 'history-search')
    const failures: string[] = []
    f.message('old', 'original marker', 'branch-task', 'root')
    f.message('change', 'previous wording')
    seedSqliteRun(f.database, 'other', { conversationId: 'unchanged' })
    f.conversations.createMessage({
      id: 'untouched',
      conversationId: 'unchanged',
      branchId: 'branch-unchanged',
      runId: null,
      role: 'assistant',
      content: 'unrelated conversation',
      createdAt: now,
    })

    async function reopen(check: (database: DatabaseSync, search: (text: string) => ReturnType<typeof f.history>) => void) {
      const database = openBuddyMigrationCandidate({ databasePath })
      const dispose = registerHistorySearchCache(database, directory, () => failures.push('cache'))
      const queries = new ProductQueries(database, 'desktop-local', 'instance')
      try {
        check(database, query => historySearchPageSchema.parse(queries.read('conversations.searchHistory', { query })))
        await expect.poll(() => hasHistorySearchBacklog(database)).toBe(false)
      }
      finally {
        dispose()
        database.close()
      }
    }

    await reopen((_, search) => {
      expect(search('original').items).toMatchObject([{ messageId: 'old' }])
    })
    expect(readFileSync(join(directory, 'messages.sqlite3')).includes('unrelated conversation')).toBe(false)
    await reopen((database, search) => {
      expect(search('original').items).toMatchObject([{ messageId: 'old' }])
      expect(database.prepare(`SELECT 1 FROM history_search_documents WHERE source = 'untouched'`).get()).toBeUndefined()
      expect(search('unrelated').items).toMatchObject([{ messageId: 'untouched' }])
    })
    f.database.exec(`UPDATE runs SET execution_kind = 'npc_child' WHERE id = 'root'`)
    f.database.prepare('UPDATE messages SET content_json = ? WHERE id = ?').run(JSON.stringify('changed wording'), 'change')
    await reopen((database, search) => {
      expect(search('original').total).toBe(0)
      expect(search('previous').total).toBe(0)
      expect(search('changed').items).toMatchObject([{ messageId: 'change' }])
      expect(database.prepare(`SELECT 1 FROM history_search_documents WHERE source = 'untouched'`).get()).toBeUndefined()
    })
    await reopen((database, search) => {
      expect(search('changed').items).toMatchObject([{ messageId: 'change' }])
      database.exec(`DELETE FROM messages WHERE id = 'change'`)
      expect(search('changed').total).toBe(0)
    })
    f.database.exec(`UPDATE storage_profile SET data_generation = 'restored' WHERE id = 1`)
    await reopen((database, search) => {
      expect(search('changed').total).toBe(0)
      expect(hasHistorySearchBacklog(database)).toBe(true)
    })
    expect(failures).toEqual([])
    writeFileSync(join(directory, 'messages.sqlite3'), 'damaged cache')
    await reopen((_, search) => {
      expect(search('unrelated').items).toMatchObject([{ messageId: 'untouched' }])
    })
    expect(failures).toEqual(['cache'])
  })

  it('prefers the original user request to incidental newer replies while keeping exact titles first', () => {
    const f = fixture()
    f.database.prepare('UPDATE messages SET content_json = ? WHERE id = ?').run(JSON.stringify({ userContent: createBuddyUserContent('查找 Magpie'), resourceSnapshots: [] }), 'input-root')
    f.message('reply', 'Magpie 的说明')
    seedSqliteRun(f.database, 'other', { conversationId: 'incidental' })
    f.database.prepare('UPDATE messages SET role = ?, content_json = ?, created_at = ? WHERE id = ?').run('assistant', JSON.stringify({ text: 'Magpie' }), now, 'input-other')
    seedSqliteRun(f.database, 'title', { conversationId: 'title' })
    f.database.prepare('UPDATE conversations SET title = ? WHERE id = ?').run('Magpie', 'title')
    expect(f.history('Magpie').items).toMatchObject([
      { kind: 'task', conversationId: 'title' },
      { kind: 'message', messageId: 'input-root', matchCount: 2, snippet: '查找 Magpie' },
      { kind: 'message', messageId: 'input-other' },
    ])
  })

  it('uses branch lineage cutoffs and returns the viewed branch for inherited message anchors', () => {
    const f = fixture()
    f.message('first', 'shared needle')
    f.message('later', 'unrelated needle')
    f.conversations.createBranch({ id: 'fork', conversationId: 'task', parentBranchId: 'branch-task', forkedFromMessageId: 'first', createdAt: now, activate: false })
    f.message('fork-hit', 'fork needle', 'fork')
    const scope = { conversationId: 'task', branchId: 'fork', limit: 1 }
    const first = f.history('needle', scope)
    expect(first).toMatchObject({ total: 2, items: [{ messageId: 'fork-hit', branchId: 'fork', matchCount: 1 }] })
    const next = f.history('needle', { ...scope, cursor: first.nextCursor })
    expect(next).toMatchObject({ nextCursor: null, items: [{ messageId: 'first', branchId: 'fork' }] })
    expect(() => f.history('needle', { ...scope, cursor: first.nextCursor, branchId: 'branch-task' })).toThrow('CURSOR_EXPIRED')
    expect(f.history('needle', { conversationId: 'task' }).total).toBe(3)
    expect(f.conversations.findById('task')?.activeBranchId).toBe('branch-task')
  })

  it('addresses individual non-overlapping matches in reading order across a branch without materializing a row per occurrence', async () => {
    const f = fixture()
    f.message('first', 'A+a a+A')
    f.message('later', 'hidden a+a')
    f.conversations.createBranch({ id: 'fork', conversationId: 'task', parentBranchId: 'branch-task', forkedFromMessageId: 'first', createdAt: now, activate: false })
    f.message('fork-hit', 'a+a'.repeat(100_000), 'fork')
    const scope = { conversationId: 'task', branchId: 'fork' }
    const find = (matchIndex: number) => f.history('a+a', { ...scope, matchIndex })
    await expect.poll(() => find(1).indexing).toBe(false)
    expect(find(1)).toMatchObject({ total: 100_002, match: { start: 0, index: 1 }, items: [{ messageId: 'first', branchId: 'fork', matchCount: 2 }], nextCursor: null })
    expect(find(2)).toMatchObject({ match: { start: 2, index: 2 }, items: [{ messageId: 'fork-hit', matchCount: 100_000 }] })
    expect(find(100_001).match).toEqual({ start: 2, index: 100_001 })
    expect(f.database.prepare('SELECT COUNT(*) AS rows FROM history_search_results').get()?.rows).toBe(2)
    expect(f.history('a+a', scope).total).toBe(2)
    expect(find(0).match?.start).toBe(0)
    f.message('new', 'a+a', 'fork')
    expect(find(100_002)).toMatchObject({ total: 100_003, match: { start: 100_002, index: 100_002 }, items: [{ messageId: 'new' }] })
    expect(() => f.history('a+a', { matchIndex: 1 })).toThrow()
    expect(() => f.history('a+a', { ...scope, cursor: 'invalid', matchIndex: 0 })).toThrow()
  })

  it('starts at the nearest visible message and uses the last occurrence when approaching from below', () => {
    const f = fixture()
    for (const [id, text] of [['a', 'target target'], ['b', 'before'], ['c', 'between'], ['d', 'after'], ['e', 'target']] as const)
      f.message(id, text)
    const scope = { conversationId: 'task', branchId: 'branch-task' }
    const near = (nearMessageId: string) => f.history('target', { ...scope, nearMessageId })
    expect(near('b')).toMatchObject({ total: 3, match: { start: 0, index: 1 }, items: [{ messageId: 'a' }] })
    expect(near('c').match?.index).toBe(2)
    expect(near('d').match?.index).toBe(2)
    expect(near('a').match?.index).toBe(0)
    expect(() => f.history('target', { ...scope, nearMessageId: 'c', matchIndex: 1 })).toThrow()
  })

  it('backfills beyond empty candidate batches and returns long public messages without indexing raw JSON', async () => {
    const f = fixture()
    f.message('early', { text: `${'old '.repeat(70_000)}尾部关键词`, modelId: 'not-indexed' })
    for (let i = 0; i < 300; i++)
      f.message(`unrelated-${i}`, 'other text')
    const first = f.history('尾部', { limit: 1 })
    expect(first).toMatchObject({ indexing: true, nextCursor: null })
    await expect.poll(() => f.history('尾部', { limit: 1 })).toMatchObject({
      indexing: false,
      total: 1,
      items: [{ messageId: 'early', snippet: expect.stringContaining('尾部关键词') }],
      nextCursor: null,
    })
    expect(f.history('not-indexed').items).toEqual([])
    expect(f.database.prepare('SELECT name FROM main.sqlite_master WHERE name LIKE \'history_search_%\'').all()).toEqual([])
  })

  it('keeps private text out of indexed results after edits, revocation, rollback and deletion', () => {
    const f = fixture()
    f.message('visible', 'token=credential-needle /home/private/path-needle visible-word', 'branch-task', 'root')
    f.message('hidden', { kind: 'reasoning', text: 'private-needle' })
    expect(f.history('needle').items).toEqual([])
    expect(f.history('visible-word').items).toMatchObject([{ snippet: 'token=[redacted] [path] visible-word' }])
    f.database.exec('BEGIN; DELETE FROM messages WHERE id = \'visible\'; ROLLBACK')
    expect(f.history('visible-word').total).toBe(1)
    f.database.exec('UPDATE runs SET execution_kind = \'npc_child\' WHERE id = \'root\'')
    expect(f.history('visible-word').total).toBe(0)
    f.database.exec('UPDATE runs SET execution_kind = \'root\' WHERE id = \'root\'')
    expect(f.history('visible-word').total).toBe(1)
    f.database.exec('DELETE FROM messages WHERE id = \'visible\'')
    expect(f.history('visible-word').total).toBe(0)
    f.message('new', 'newest-visible')
    expect(f.history('newest-visible').items).toMatchObject([{ messageId: 'new' }])
    f.database.prepare('UPDATE conversations SET deleted_at = ?').run(now)
    expect(f.history('newest-visible').total).toBe(0)
  })

  it('finds old full public text and opens its exact branch/message without activating it', () => {
    const f = fixture()
    f.message('early', { text: `${'old text '.repeat(100)}buried-needle` })
    f.message('later', 'latest preview')
    f.conversations.createBranch({ id: 'fork', conversationId: 'task', parentBranchId: 'branch-task', forkedFromMessageId: 'early', createdAt: now, activate: false })
    f.message('fork-hit', 'buried-needle in fork', 'fork')
    const hits = f.search('buried-needle')
    expect(hits).toMatchObject({ partial: false, nextCursor: null, skippedOversized: 0 })
    expect(hits.items).toMatchObject([{ kind: 'message', messageId: 'early', branchId: 'branch-task', snippet: expect.stringContaining('buried-needle') }, { kind: 'message', messageId: 'fork-hit', branchId: 'fork' }])
    const window = productMessageWindowSchema.parse(f.read('conversations.getMessageWindow', { conversationId: 'task', branchId: 'branch-task', messageId: 'early', limit: 2 }))
    expect(window.items.map(item => item.id)).toEqual(['input-root', 'early'])
    expect(window).toMatchObject({ anchorMessageId: 'early', hasLater: true })
    expect(f.conversations.findById('task')?.activeBranchId).toBe('branch-task')
    expect(() => f.read('conversations.getMessageWindow', { conversationId: 'task', branchId: 'fork', messageId: 'later' })).toThrow('OBJECT_DELETED')
    const fork = productMessageWindowSchema.parse(f.read('conversations.getMessageWindow', { conversationId: 'task', branchId: 'fork', messageId: 'fork-hit', limit: 2 }))
    expect(fork.items.map(item => item.id)).toEqual(['early', 'fork-hit'])
    expect(fork.nextCursor).not.toBeNull()
    const older = f.read('conversations.listMessages', { conversationId: 'task', branchId: 'fork', cursor: fork.nextCursor }) as { items: { id: string }[] }
    expect(older.items.map(item => item.id)).toEqual(['input-root'])
  })

  it('never discovers private child, reasoning, credential, local path or deleted content', () => {
    const f = fixture()
    seedSqliteRun(f.database, 'private', { conversationId: 'task' })
    f.database.prepare('UPDATE runs SET execution_kind = \'npc_child\' WHERE id = \'private\'').run()
    f.database.prepare('INSERT INTO messages (id,conversation_id,branch_id,run_id,role,content_json,created_at) VALUES (\'private-message\',\'task\',\'branch-task\',\'private\',\'assistant\',?,?)').run(JSON.stringify({ text: 'private-needle' }), now)
    f.message('reasoning', { text: 'reasoning-needle', kind: 'reasoning' })
    f.message('credentials', 'token=credential-needle /home/private/path-needle visible-word')
    f.message('rich-user', { userContent: createBuddyUserContent('rich-public-needle'), resourceSnapshots: [] })
    f.database.prepare('UPDATE messages SET role = \'user\' WHERE id = \'rich-user\'').run()
    for (const query of ['private-needle', 'reasoning-needle', 'credential-needle', 'path-needle']) expect(f.search(query).items).toEqual([])
    expect(f.search('rich-public-needle').items).toMatchObject([{ messageId: 'rich-user' }])
    expect(f.history('rich-public-needle').items).toMatchObject([{ messageId: 'rich-user', role: 'user' }])
    expect(f.history('private-needle').items).toEqual([])
    expect(f.search('visible-word').items).toMatchObject([{ snippet: 'token=[redacted] [path] visible-word' }])
    expect(() => f.read('conversations.getMessageWindow', { conversationId: 'task', branchId: 'branch-task', messageId: 'private-message' })).toThrow('OBJECT_DELETED')
    f.database.prepare('UPDATE conversations SET deleted_at = ? WHERE id = \'task\'').run(now)
    expect(f.search('visible-word').items).toEqual([])
    expect(() => f.read('conversations.getMessageWindow', { conversationId: 'task', branchId: 'branch-task', messageId: 'credentials' })).toThrow('OBJECT_DELETED')
  })

  it('makes candidate pagination and oversized omissions explicit and binds cursors to scope', () => {
    const f = fixture()
    f.message('oversized', 'omitted-needle'.repeat(30_000))
    f.message('small', 'final-needle')
    const first = f.search('final-needle', { limit: 1 })
    expect(first).toMatchObject({ items: [], partial: true, skippedOversized: 0 })
    expect(first.nextCursor).not.toBeNull()
    expect(() => f.search('different', { limit: 1, cursor: first.nextCursor })).toThrow('CURSOR_EXPIRED')
    expect(() => f.search('final-needle', { scope: 'archived', cursor: first.nextCursor })).toThrow('CURSOR_EXPIRED')
    let page = first
    const items = [...page.items]
    let skipped = 0
    for (let count = 0; page.nextCursor && count < 10; count++) {
      page = f.search('final-needle', { limit: 1, cursor: page.nextCursor })
      items.push(...page.items)
      skipped += page.skippedOversized
    }
    expect(items).toMatchObject([{ messageId: 'small' }])
    expect(skipped).toBe(1)
    expect(page.nextCursor).toBeNull()
    f.message('changed', 'change')
    expect(() => f.search('final-needle', { cursor: first.nextCursor })).toThrow('CURSOR_EXPIRED')
  })

  it('enforces archived search permission through the real wire handler', async () => {
    const f = fixture()
    f.message('archived', 'archive-needle')
    f.database.prepare('UPDATE conversations SET archived_at = ? WHERE id = \'task\'').run(now)
    for (const role of ['reader', 'owner'] as const) {
      const frames: Array<{ result?: unknown, error?: { code: string } }> = []
      const connection = new ProductConnection({ context: { serviceId: 'service', profileId: 'profile', dataGeneration: 'generation', serviceInstanceId: 'instance', connectionId: role, clientSessionId: 'session', deviceId: 'device', ownerPrincipalId: 'owner', credentialId: 'credential', grantGeneration: '1', role }, assertCurrent: () => {}, phase: () => 'ready', handlers: f.queries.handlers(), send: (frame) => {
        frames.push(JSON.parse(frame))
        return true
      }, close: () => {} })
      await connection.receive(JSON.stringify({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocol: { major: 1, minMinor: 1, maxMinor: 1 }, client: { kind: 'mobile', version: '1' }, supportedContentKinds: [], supportedReviewKinds: [] } }))
      for (const method of ['conversations.search', 'conversations.searchHistory']) {
        await connection.receive(JSON.stringify({ jsonrpc: '2.0', id: method, method, params: { query: 'archive-needle', scope: 'archived' } }))
        if (role === 'reader')
          expect(frames.at(-1)?.error?.code).toBe('NOT_AUTHORIZED')
        else
          expect(frames.at(-1)?.result).toMatchObject({ items: [{ messageId: 'archived' }] })
      }
      connection.close()
    }
    expect(f.search('archive-needle').items).toEqual([])
    expect(f.read('conversations.get', { conversationId: 'task' })).toMatchObject({ activeBranchId: 'branch-task' })
  })

  it('returns current actor identities and member CAS revisions without execution settings or NPCs', () => {
    const f = fixture()
    const buddies = createBuddyRepository(f.database)
    const first = buddies.create({ kind: 'actor', name: 'Same name', description: 'public description' })
    const second = buddies.create({ kind: 'actor', name: 'Same name' })
    buddies.create({ kind: 'npc', name: 'Private worker' })
    f.conversations.addMember({ id: 'task', buddyId: first.id, updatedAt: now })
    f.conversations.addMember({ id: 'task', buddyId: second.id, updatedAt: now })
    f.conversations.setBuddy({ id: 'task', buddyId: first.id, updatedAt: now })
    const before = f.database.prepare('SELECT buddy_id FROM runs WHERE id = \'root\'').get()
    buddies.update({ buddyId: second.id, expectedRevision: second.revision, enabled: false })
    const catalog = productBuddyPageSchema.parse(f.read('buddies.list', {}))
    expect(catalog.items.filter(item => item.name === 'Same name').map(item => item.id)).toEqual([first.id, second.id])
    expect(JSON.stringify(catalog)).not.toMatch(/Private worker|settings|instructions|avatar|provider/)
    const page = productMemberPageSchema.parse(f.read('conversations.listMembers', { conversationId: 'task' }))
    expect(page).toMatchObject({ buddyId: first.id, revision: String(new ConversationCommandRepository(f.database).conversationRevision('task')) })
    expect(page.items.find(item => item.actorId === second.id)?.profile).toMatchObject({ enabled: false, deleted: false })
    f.conversations.removeMember({ id: 'task', buddyId: second.id, updatedAt: now })
    const updated = productMemberPageSchema.parse(f.read('conversations.listMembers', { conversationId: 'task' }))
    expect(updated.items.some(item => item.actorId === second.id)).toBe(false)
    expect(updated.revision).not.toBe(page.revision)
    expect(f.database.prepare('SELECT buddy_id FROM runs WHERE id = \'root\'').get()).toEqual(before)
  })

  it('continues live public message and run updates after the bounded snapshot completes', () => {
    const f = fixture(true)
    const errors: unknown[] = []
    const writer = new SqliteRunEventWriter(f.database, error => errors.push(error))
    const idle = { onDidCommit: () => ({ dispose() {} }) }
    const sync = createProductSynchronization({ database: f.database, queries: f.queries, drafts: idle, metadata: idle, lifecycle: idle, events: writer })
    const frames: Array<{ method: string, params: { changes: unknown[] } }> = []
    const disconnect = sync.publisher.connect('window', { send: (frame) => {
      frames.push(JSON.parse(frame))
      return true
    }, close() {} })
    try {
      sync.authorizeTopic('conversationWindow:task:branch-task')
      let response = sync.publisher.subscribe('window', { subscriptionId: 'live', topic: 'conversationWindow:task:branch-task' })
      response.activate()
      while (response.snapshot.mode === 'snapshot' && response.snapshot.nextCursor) {
        response = sync.publisher.snapshotPage('window', { subscriptionId: 'live', cursor: response.snapshot.nextCursor })
        response.activate()
      }
      sync.publisher.ack('window', { subscriptionId: 'live', ...response.snapshot.cursor })
      writer.append({ runId: 'root', type: 'message.started', payload: { messageId: 'live-reply', role: 'assistant' } })
      writer.append({ runId: 'root', type: 'message.completed', payload: { messageId: 'live-reply', role: 'assistant', content: { text: 'new public reply' }, stopReason: 'completed' } })
      writer.append({ runId: 'root', type: 'run.completed', payload: {} })
      const changes = frames.filter(frame => frame.method === 'sync.delta').flatMap(frame => frame.params.changes).map(change => PRODUCT_TOPIC_SCHEMAS.conversationWindow.change.parse(change))
      expect(changes).toContainEqual(expect.objectContaining({ kind: 'upsert', item: expect.objectContaining({ entity: 'message', value: expect.objectContaining({ id: 'live-reply', body: expect.objectContaining({ text: 'new public reply' }) }) }) }))
      expect(changes).toContainEqual(expect.objectContaining({ kind: 'upsert', item: expect.objectContaining({ entity: 'run', value: expect.objectContaining({ id: 'root', status: 'completed' }) }) }))
      expect(errors).toEqual([])
    }
    finally {
      disconnect()
      sync.dispose()
      writer.dispose()
    }
  })

  it('keeps a running conversation readable without sending collapsed tool payloads on open or resume', () => {
    const f = fixture(true)
    const errors: unknown[] = []
    const writer = new SqliteRunEventWriter(f.database, error => errors.push(error))
    const idle = { onDidCommit: () => ({ dispose() {} }) }
    const sync = createProductSynchronization({ database: f.database, queries: f.queries, drafts: idle, metadata: idle, lifecycle: idle, events: writer })
    const topic = 'conversationTurns:task:branch-task'
    const scope = { conversationId: 'task', branchId: 'branch-task' }
    const log = `UNOPENED_LOG:${'x'.repeat(12_000)}`
    const frames: string[] = []
    const transport = { send: (frame: string) => {
      frames.push(frame)
      return true
    }, close() {} }
    const call = (index: number) => {
      const toolCallId = `call-${index}`
      const content = { toolCallId, toolName: 'bash', isError: index === 73 }
      writer.appendBatch([
        { runId: 'root', type: 'tool.started', payload: { toolCallId, toolName: 'bash', args: { command: `UNOPENED_COMMAND:${index}` } } },
        { runId: 'root', type: 'tool.completed', payload: { ...content, result: { content: [{ type: 'text', text: log }] } } },
        { runId: 'root', type: 'message.tool_result', payload: { role: 'tool', messageId: `result-${index}`, content } },
      ])
    }
    function openSnapshot() {
      const reader = f.queries.openSnapshot(topic)
      try {
        const page = reader.read(null)
        expect(page.nextCursor).toBeNull()
        return page.items.map(item => PRODUCT_TOPIC_SCHEMAS.conversationTurns.item.parse(item))
      }
      finally { reader.close() }
    }
    let disconnect: (() => void) | undefined
    try {
      call(1)
      call(2)
      const short = openSnapshot()
      for (let index = 3; index <= 200; index++) call(index)
      const large = openSnapshot()
      expect(large.filter(item => item.entity === 'activityGroup').map(item => item.value)).toMatchObject([{ toolCount: 200, failedCount: 1 }])
      expect(large.filter(item => item.entity === 'message').map(item => item.value.id)).toEqual(['input-root'])
      expect(JSON.stringify(large)).not.toMatch(/UNOPENED_|call-73|result-73/)
      expect(Buffer.byteLength(JSON.stringify(large))).toBeLessThan(Buffer.byteLength(JSON.stringify(short)) + 256)
      const group = large.find(item => item.entity === 'activityGroup')!
      const steps = productActivityStepsPageSchema.parse(f.read('conversations.listActivitySteps', { ...scope, groupId: group.value.id, runId: 'root', limit: 100 }))
      expect(steps.items).toContainEqual(expect.objectContaining({ status: 'failed', messageId: 'result-73' }))
      expect(JSON.stringify(steps)).not.toMatch(/UNOPENED_/)

      sync.authorizeTopic(topic)
      disconnect = sync.publisher.connect('phone', transport)
      const start = sync.publisher.subscribe('phone', { subscriptionId: 'before', topic })
      start.activate()
      disconnect()
      writer.append({ runId: 'root', type: 'message.completed', payload: { role: 'assistant', messageId: 'explanation', stopReason: 'completed', content: { text: 'Step 73 failed; retrying packaging.' } } })
      call(201)
      createArtifactRepository(f.database).save({ id: 'apk', conversationId: 'task', currentPath: '/fixture/build.apk', directoryRoot: '/fixture', directoryGrantId: 'task', relativePath: 'build.apk', kind: 'file', name: 'build.apk', mimeType: 'application/vnd.android.package-archive', sizeBytes: 120, sourceArtifactId: null, createdAt: now, updatedAt: now })
      writer.append({ runId: 'root', type: 'output.produced', payload: { artifactIds: ['apk'], sourceToolCallId: 'call-201', sourceToolName: 'lexora_output_present' } })
      writer.append({ runId: 'root', type: 'message.completed', payload: { role: 'assistant', messageId: 'done', stopReason: 'completed', content: { text: 'The build has recovered.' } } })
      writer.append({ runId: 'root', type: 'run.completed', payload: {} })
      disconnect = sync.publisher.connect('phone', transport)
      const resume = sync.publisher.subscribe('phone', { subscriptionId: 'after', topic, base: start.snapshot.cursor })
      resume.activate()
      expect(resume.snapshot.mode).toBe('resume')
      expect(frames.join('\n')).toContain('The build has recovered.')
      expect(frames.join('\n')).toContain('output.produced')
      expect(frames.join('\n')).not.toMatch(/UNOPENED_|result-73|call-73/)
      const after = openSnapshot()
      expect(after.filter(item => item.entity === 'message').map(item => item.value.id)).toEqual(['input-root', 'explanation', 'done'])
      expect(after.filter(item => item.entity === 'activityGroup').map(item => item.value)).toMatchObject([{ afterMessageId: 'input-root', failedCount: 1, toolCount: 200 }, { afterMessageId: 'explanation', failedCount: 0, toolCount: 1 }])
      expect(f.read('runs.listOutputs', { runId: 'root', branchId: scope.branchId })).toMatchObject({ items: [{ resourceId: 'artifact:apk', name: 'build.apk' }] })
      expect(errors).toEqual([])
    }
    finally {
      disconnect?.()
      sync.dispose()
      writer.dispose()
    }
  })

  it('bounds the new live snapshot to recent history while retaining the old complete topic', () => {
    const f = fixture(true)
    for (let index = 0; index < 130; index++) f.message(`message-${String(index).padStart(3, '0')}`, `body ${index}`)
    const collect = (name: string) => {
      const reader = f.queries.openSnapshot(name)
      const items: unknown[] = []
      let cursor: string | null = null
      try {
        do {
          const page = reader.read(cursor)
          items.push(...page.items)
          cursor = page.nextCursor
        } while (cursor)
      }
      finally { reader.close() }
      return items
    }
    const recent = collect('conversationWindow:task:branch-task').map(item => PRODUCT_TOPIC_SCHEMAS.conversationWindow.item.parse(item))
    const messages = recent.filter(item => item.entity === 'message')
    expect(messages).toHaveLength(50)
    expect(messages[0]).toMatchObject({ value: { id: 'message-080' } })
    const metadata = recent.find(item => item.entity === 'historyWindow')
    expect(metadata).toMatchObject({ value: { hasMore: true, nextCursor: expect.any(String) } })
    if (metadata?.entity !== 'historyWindow')
      throw new Error('Missing history window')
    const older = f.read('conversations.listMessages', { conversationId: 'task', branchId: 'branch-task', cursor: metadata.value.nextCursor }) as { items: unknown[] }
    expect(older.items).toHaveLength(81)
    const old = collect('conversation:task:branch-task').map(item => PRODUCT_TOPIC_SCHEMAS.conversation.item.parse(item))
    expect(old.filter(item => item.entity === 'message')).toHaveLength(131)
  })
})
