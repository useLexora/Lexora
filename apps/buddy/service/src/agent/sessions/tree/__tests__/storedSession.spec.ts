import type { AgentSession } from '@earendil-works/pi-coding-agent'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createExecutionStorageFixture } from '../../../../storage/__tests__/executionFixture'
import { openBuddySqliteDatabase } from '../../../../storage/database'
import { hashExecutionMailboxMessage } from '../../../../storage/mailboxRepository'
import { PiSessionMailbox } from '../../PiSessionMailbox'
import { inspectCommittedPiCompaction } from '../../recovery/inspectCommittedPiCompaction'
import { BuddyTreeStore } from '../BuddyTreeStore'

const cleanups: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function fixture() {
  const cwd = tmpdir()
  const database = openBuddySqliteDatabase({ databasePath: ':memory:' })
  cleanups.push(() => database.close())
  const { threads, runs } = createExecutionStorageFixture(':memory:', database)
  const run = runs.findById('root')!
  const { conversationId, threadId } = run
  const store = new BuddyTreeStore({ conversationsDirectory: cwd, threads })
  cleanups.push(() => store.dispose())
  const open = () => store.open(conversationId, cwd, threadId)
  const read = () => store.read(conversationId, cwd, threadId)
  return { database, threads, run, store, open, read, cwd }
}

describe('native SQLite session trees', () => {
  it('commits a batch from the selected parent and refreshes the projection once', async () => {
    const { open, database } = fixture()
    const { manager, rootId } = await open()
    manager.appendMessage({ role: 'user', content: 'sibling', timestamp: 1 })
    manager.branch(rootId)
    expect(manager.buildSessionContext().messages).toEqual([])
    const sql = vi.spyOn(database, 'exec')
    expect(manager.appendBatch([])).toEqual([])
    expect(sql).not.toHaveBeenCalled()
    const message = { role: 'user' as const, content: 'selected', timestamp: 2 }
    const entries = manager.appendBatch([
      { type: 'model_change', provider: 'provider', modelId: 'model' },
      { type: 'thinking_level_change', thinkingLevel: 'medium' },
      { type: 'message', message },
    ])
    expect(sql.mock.calls).toEqual([['BEGIN IMMEDIATE'], ['COMMIT']])
    expect(entries.map(entry => entry.parentId)).toEqual([rootId, entries[0]!.id, entries[1]!.id])
    expect(manager.getLeafEntry()).toBe(entries[2])
    expect(manager.getBranch().slice(1)).toEqual(entries)
    message.content = 'caller edit'
    expect(manager.buildSessionContext().messages).toEqual([{ ...message, content: 'selected' }])
    expect(Object.isFrozen(manager.buildSessionContext().messages[0])).toBe(true)
    expect((await open()).manager.getEntries()).toEqual(manager.getEntries())
  })

  it('publishes a recovered branch and its checkpoint together before notifying observers', async () => {
    const { open, run, database, threads, store } = fixture()
    const journal = await open()
    const { manager, rootId } = journal
    const previous = manager.appendCustomEntry('previous')
    const messages = [
      { role: 'user' as const, content: 'one', timestamp: 1 },
      { role: 'user' as const, content: 'two', timestamp: 2 },
    ]
    const recovery = { missingAttachmentCount: 1, recoveredImageCount: 0 }
    const observed = vi.fn(() => ({
      active: database.isTransaction,
      checkpoint: journal.findCheckpoint(run.id, 'after'),
      records: JSON.parse(threads.sessionTrees!.read(run.conversationId, run.threadId, manager.getSessionFile()!)!),
    }))
    store.onDidCommit(observed)
    const sql = vi.spyOn(database, 'exec')
    const id = journal.appendRecoveredMessages(run, 'after', messages, recovery)
    expect(journal.appendRecoveredMessages(run, 'after', messages, recovery)).toBe(id)
    expect(sql.mock.calls).toEqual([['BEGIN IMMEDIATE'], ['COMMIT']])
    expect(observed).toHaveBeenCalledTimes(1)
    expect(observed).toHaveReturnedWith({ active: false, checkpoint: id, records: [manager.getHeader(), ...manager.getEntries()] })
    expect(observed).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'checkpoint.committed',
      checkpointId: id,
      recovery: { ...recovery, source: 'product_history' },
    }))
    expect(manager.getLeafId()).toBe(previous)
    const restored = await open()
    expect(restored.findCheckpoint(run.id, 'after')).toBe(id)
    expect(restored.manager.getBranch()).toMatchObject([{ id: rootId }, { message: messages[0] }, { message: messages[1] }, { id }])
  })

  it('rolls back every recovery message when SQLite rejects just the final checkpoint', async () => {
    const { open, run, database, store } = fixture()
    const journal = await open()
    const { manager } = journal
    const previous = manager.appendCustomEntry('previous')
    const entries = manager.getEntries()
    const committed = vi.fn()
    const failed = vi.fn()
    store.onDidCommit(committed)
    store.onDidFail(failed)
    database.exec(`
      CREATE TEMP TRIGGER reject_checkpoint BEFORE INSERT ON session_entries
      WHEN json_extract(NEW.entry_json, '$.customType') = 'lexora.conversation.checkpoint.v1'
      BEGIN SELECT RAISE(ABORT, 'checkpoint rejected'); END
    `)
    const sql = vi.spyOn(database, 'exec')
    expect(() => journal.appendRecoveredMessages(run, 'after', [
      { role: 'user', content: 'first', timestamp: 1 },
      { role: 'user', content: 'second', timestamp: 2 },
    ], { missingAttachmentCount: 0, recoveredImageCount: 0 })).toThrow(expect.objectContaining({ code: 'SESSION_STORAGE_UNAVAILABLE' }))
    expect(sql.mock.calls).toEqual([['BEGIN IMMEDIATE'], ['ROLLBACK']])
    expect(committed).not.toHaveBeenCalled()
    expect(failed).toHaveBeenCalledTimes(1)
    expect(journal.findCheckpoint(run.id, 'after')).toBeUndefined()
    expect(manager.getLeafId()).toBe(previous)
    expect(manager.getEntries()).toEqual(entries)
    expect(manager.getEntryCount()).toBe(entries.length)
    expect((await open()).manager.getEntries()).toEqual(entries)
  })

  it('validates all pending mailbox messages before committing a single ordered group', async () => {
    const { open, run, database } = fixture()
    const journal = await open()
    const { manager } = journal
    const checkpoint = journal.appendCheckpoint(run, 'before')
    manager.branch(checkpoint)
    const current = { runId: run.id, signal: new AbortController().signal, flushProjectedEvents: async () => {}, onToolExecutionAuthorized: async () => {} }
    const mailbox = new PiSessionMailbox({ sessionManager: manager } as unknown as AgentSession, { current }, () => 1)
    const messages = [1, 2].map((sourceSequence) => {
      const message = { kind: 'result' as const, targetRunId: run.id, targetGeneration: 1, sourceRunId: 'child', messageId: `mail-${sourceSequence}`, sourceSequence, text: 'result' }
      return { ...message, payloadHash: hashExecutionMailboxMessage(message) }
    })
    const sql = vi.spyOn(database, 'exec')
    await expect(mailbox.appendPending([messages[0]!, { ...messages[1]!, targetGeneration: 2 }], current)).rejects.toMatchObject({ code: 'CONVERSATION_BINDING_MISMATCH' })
    expect(manager.getLeafId()).toBe(checkpoint)
    expect(sql).not.toHaveBeenCalled()
    await mailbox.appendPending(messages, current)
    expect(sql.mock.calls).toEqual([['BEGIN IMMEDIATE'], ['COMMIT']])
    const receipts = await mailbox.readReceipts(messages, current)
    expect(receipts.map(receipt => receipt.messageId)).toEqual(['mail-1', 'mail-2'])
    expect(receipts.map(receipt => receipt.contextEntryId)).toEqual(manager.getBranch().slice(-2).map(entry => entry.id))
  })

  it('publishes the binding only after commit, restores branch summaries, and isolates previews', async () => {
    const { open, read, store, threads, run } = fixture()
    const observed = vi.fn(() => threads.findBinding(run.threadId))
    store.onDidCommit(observed)
    const { manager, rootId } = await open()
    const locator = manager.getSessionFile()
    expect(manager.isPersisted()).toBe(true)
    expect(manager.getSessionDir()).toBe('')
    expect(observed).toHaveBeenCalledTimes(1)
    expect(observed).toHaveReturnedWith({ threadId: run.threadId, rootEntryId: rootId, sessionFile: locator })
    const target = manager.appendMessage({ role: 'user', content: 'Selected 分支', timestamp: 1 })
    manager.appendMessage({ role: 'user', content: 'Sibling', timestamp: 2 })
    const summary = manager.branchWithSummary(target, 'Branch summary')
    manager.sync()
    const preview = (await read())!.manager
    expect(preview.getSessionFile()).toBeUndefined()
    expect(preview.getLeafId()).toBe(summary)
    expect(preview.buildSessionContext()).toEqual(manager.buildSessionContext())
    expect(JSON.stringify(preview.buildSessionContext())).not.toContain('Sibling')
    preview.appendCustomEntry('preview-only')
    const resumed = (await open()).manager
    expect(resumed.getEntries()).toEqual(manager.getEntries())
    expect(resumed.getSessionFile()).toBe(locator)
    expect(() => resumed.newSession()).toThrow('Cannot replace')
  })

  it('rejects stale append, checkpoint and import operations without publishing phantom entries', async () => {
    const { open, run } = fixture()
    const original = await open()
    const stale = await open()
    const { manager } = stale
    const before = manager.getEntries()
    original.manager.appendCustomEntry('committed')
    expect(() => manager.appendMessage({ role: 'user', content: 'uncommitted', timestamp: 2 })).toThrow(expect.objectContaining({ code: 'SESSION_STORAGE_UNAVAILABLE' }))
    expect(() => manager.importEntries(original.manager.getEntries().slice(-1))).toThrow(expect.objectContaining({ code: 'SESSION_STORAGE_UNAVAILABLE' }))
    expect(() => stale.appendCheckpoint(run, 'before')).toThrow(expect.objectContaining({ code: 'SESSION_STORAGE_UNAVAILABLE' }))
    expect(manager.getLeafId()).toBe(stale.rootId)
    expect(manager.getEntryCount()).toBe(before.length)
    expect(manager.getEntries()).toEqual(before)
    expect((await open()).manager.getEntries()).toEqual(original.manager.getEntries())
  })

  it('resolves history by SQL identity and rejects detached writers and foreign roots', async () => {
    const { store, threads, open, run, cwd, database } = fixture()
    const { manager } = await open()
    const locator = manager.getSessionFile()!
    const legacy = await store.readLegacy(run.conversationId, cwd, locator, run.threadId)
    expect(legacy?.manager.getEntries()).toEqual(manager.getEntries())
    await expect(store.readLegacy(run.conversationId, cwd, locator, 'other')).rejects.toMatchObject({ code: 'CONVERSATION_BINDING_MISMATCH' })
    await expect(store.readLegacy(run.conversationId, cwd, '/old/session.jsonl', run.threadId)).rejects.toMatchObject({ code: 'CONVERSATION_BINDING_MISMATCH' })
    database.prepare('UPDATE execution_thread_bindings SET root_entry_id = ? WHERE thread_id = ?').run('foreign', run.threadId)
    await expect(open()).rejects.toMatchObject({ code: 'CONVERSATION_BINDING_MISMATCH' })
    expect(() => manager.appendCustomEntry('stale-root')).toThrow(expect.objectContaining({ code: 'SESSION_STORAGE_UNAVAILABLE' }))
    database.prepare('DELETE FROM execution_thread_bindings WHERE thread_id = ?').run(run.threadId)
    expect(threads.findBinding(run.threadId)).toBeNull()
    expect(() => manager.appendCustomEntry('detached')).toThrow(expect.objectContaining({ code: 'SESSION_STORAGE_UNAVAILABLE' }))
  })

  it('keeps two active threads isolated and rejects a substituted binding without resetting either tree', async () => {
    const { store, threads, open, read, run, cwd, database } = fixture()
    const actor = threads.createIsolated(run.conversationId, run.buddyId, 'actor', run.startedAt)
    const primary = await open()
    const secondary = await store.open(run.conversationId, cwd, actor.id)
    primary.manager.appendMessage({ role: 'user', content: 'PRIVATE_A', timestamp: 1 })
    secondary.manager.appendMessage({ role: 'user', content: 'PRIVATE_B', timestamp: 2 })
    expect((await read())?.manager.buildSessionContext().messages).toMatchObject([{ content: 'PRIVATE_A' }])
    expect((await store.read(run.conversationId, cwd, actor.id))?.manager.buildSessionContext().messages).toMatchObject([{ content: 'PRIVATE_B' }])
    const foreign = secondary.manager.getSessionFile()!
    await expect(store.readLegacy(run.conversationId, cwd, foreign, run.threadId)).rejects.toMatchObject({ code: 'CONVERSATION_BINDING_MISMATCH' })
    database.prepare('DELETE FROM execution_thread_bindings WHERE thread_id = ?').run(actor.id)
    database.prepare('UPDATE execution_thread_bindings SET session_file = ?, root_entry_id = ? WHERE thread_id = ?').run(foreign, secondary.rootId, run.threadId)
    await expect(open()).rejects.toMatchObject({ code: 'CONVERSATION_BINDING_MISMATCH' })
    await expect(read()).rejects.toMatchObject({ code: 'CONVERSATION_BINDING_MISMATCH' })
    expect(database.prepare('SELECT count(*) AS n FROM session_trees').get()?.n).toBe(2)
    expect(database.prepare('SELECT count(*) AS n FROM session_entries').get()?.n).toBe(4)
  })

  it('finds the durable compaction for the requested run even when another branch is active', async () => {
    const { threads, run, open, cwd } = fixture()
    const journal = await open()
    const { manager, rootId } = journal
    manager.branch(journal.appendCheckpoint(run, 'before'))
    const firstKeptEntryId = manager.appendMessage({ role: 'user', content: 'kept', timestamp: 1 })
    const compactionEntryId = manager.appendCompaction('summary', firstKeptEntryId, 500)
    journal.appendCheckpoint(run, 'after')
    manager.branch(rootId)
    manager.appendCustomEntry('other')
    const options = {
      sessionTrees: threads.sessionTrees,
      conversationsDirectory: cwd,
      conversationId: run.conversationId,
      threadId: run.threadId,
      branchId: run.branchId,
      runId: run.id,
      piSessionFile: manager.getSessionFile()!,
      startedAt: new Date(0).toISOString(),
    }
    await expect(inspectCommittedPiCompaction(options)).resolves.toMatchObject({ compactionEntryId, firstKeptEntryId, tokensBefore: 500 })
    await expect(inspectCommittedPiCompaction({ ...options, runId: 'other' })).resolves.toBeNull()
  })
})
