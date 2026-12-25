import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createExecutionStorageFixture } from '../../../../storage/__tests__/executionFixture'
import { createConversationTreeRepository } from '../../../../storage/conversationTreeRepository'
import { openBuddySqliteDatabase } from '../../../../storage/database'
import { PUBLIC_CURSOR_TYPE } from '../BuddyPublicContext'
import { BuddyTreeStore } from '../BuddyTreeStore'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

async function fixture() {
  const db = openBuddySqliteDatabase({ databasePath: ':memory:' })
  cleanups.push(() => db.close())
  const { threads, runs } = createExecutionStorageFixture(':memory:', db)
  const run = runs.findById('root')!
  const { conversationId, threadId, branchId } = run
  const tree = new BuddyTreeStore({ conversationsDirectory: tmpdir(), threads })
  cleanups.push(() => tree.dispose())
  const read = () => tree.open(conversationId, tmpdir(), threadId)
  const journal = await read()
  const repository = createConversationTreeRepository(db)
  const cursor = () => repository.findPublicCursor(threadId, branchId)
  const entry = {
    type: 'custom' as const,
    customType: PUBLIC_CURSOR_TYPE,
    data: { conversationId, threadId, branchId, version: 1, publicSequence: 2 },
  }
  return { db, tree, journal, run, read, cursor, entry }
}

describe('turn durability in SQLite', () => {
  it('publishes the cursor, projection and before checkpoint together and reuses an unchanged cursor', async () => {
    const { db, tree, journal, run, read, cursor, entry } = await fixture()
    const observed = vi.fn(() => [db.isTransaction, cursor(), journal.findCheckpoint(run.id, 'before')])
    tree.onDidCommit(observed)
    const sql = vi.spyOn(db, 'exec')
    const id = journal.appendTurnStart(run, 2)
    expect(sql.mock.calls).toEqual([['BEGIN IMMEDIATE'], ['COMMIT']])
    const cursorId = journal.manager.getEntry(id)!.parentId!
    const projection = { sequence: 2, contextEntryId: cursorId }
    expect(observed).toHaveReturnedWith([false, projection, id])
    expect(journal.manager.getEntry(cursorId)).toMatchObject(entry)
    const reopened = await read()
    expect(reopened.findCheckpoint(run.id, 'before')).toBe(id)
    expect(reopened.appendTurnStart(run, 2)).toBe(id)
    db.exec('DELETE FROM actor_public_cursors')
    const next = reopened.appendTurnStart({ ...run, id: 'next' }, 2)
    expect(cursor()).toEqual(projection)
    expect(reopened.manager.getEntry(next)?.parentId).toBe(id)
    expect(reopened.manager.getEntries()).toHaveLength(4)
  })

  it.each([
    ['session_entries', 'json_extract(NEW.entry_json, \'$.customType\') = \'lexora.conversation.checkpoint.v1\'', 'IGNORE'],
    ['actor_public_cursors', '1', 'ABORT, \'cursor rejected\''],
    ['actor_public_cursors', '1', 'IGNORE'],
  ])('rolls back the entire start when a trigger on %s rejects the projection or a staged record (%s, %s)', async (table, condition, failure) => {
    const { db, journal, tree, run, read, cursor } = await fixture()
    const notices = vi.fn()
    tree.onDidCommit(notices)
    const original = journal.manager.getEntries()
    db.exec(`CREATE TEMP TRIGGER reject_turn BEFORE INSERT ON ${table}
      WHEN ${condition} BEGIN SELECT RAISE(${failure}); END`)
    expect(() => journal.appendTurnStart(run, 2)).toThrow()
    expect(notices).not.toHaveBeenCalled()
    expect(journal.findCheckpoint(run.id, 'before')).toBeUndefined()
    expect(journal.manager.getEntries()).toEqual(original)
    expect(journal.manager.getLeafId()).toBe(journal.rootId)
    expect(cursor()).toBeNull()
    db.exec('DROP TRIGGER reject_turn')
    const reopened = await read()
    expect(reopened.manager.getEntries()).toEqual(original)
    reopened.appendTurnStart(run, 2)
    expect((await read()).manager.getEntries()).toHaveLength(3)
  })

  it('rejects a cursor belonging to a different thread without projecting or checkpointing it', async () => {
    const { journal, run, cursor, entry } = await fixture()
    const id = journal.manager.appendCustomEntry(entry.customType, { ...entry.data, threadId: 'other' })
    expect(() => journal.appendTurnStart(run, 2)).toThrow()
    expect(journal.manager.getLeafId()).toBe(id)
    expect(journal.findCheckpoint(run.id, 'before')).toBeUndefined()
    expect(cursor()).toBeNull()
  })

  it('does not reuse an unrelated entry or a cursor on another branch', async () => {
    const { journal, run, cursor, entry } = await fixture()
    const other = journal.manager.appendCustomEntry(entry.customType, entry.data)
    journal.manager.branch(journal.rootId)
    const unrelated = journal.manager.appendCustomEntry('unrelated', entry.data)
    const id = journal.appendTurnStart(run, 2)
    const selected = journal.manager.getEntry(id)!.parentId!
    expect(selected).not.toBe(other)
    expect(journal.manager.getEntry(selected)).toMatchObject({ ...entry, parentId: unrelated })
    expect(cursor()).toEqual({ sequence: 2, contextEntryId: selected })
  })

  it('rejects a skipped single append without advancing the selection or sequence', async () => {
    const { db, journal, read } = await fixture()
    db.exec('CREATE TEMP TRIGGER reject_one BEFORE INSERT ON session_entries BEGIN SELECT RAISE(IGNORE); END')
    expect(() => journal.manager.appendCustomEntry('test')).toThrow()
    expect(journal.manager.getLeafId()).toBe(journal.rootId)
    expect((await read()).manager.getEntries()).toHaveLength(1)
  })
})
