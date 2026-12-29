import type { ExecutionMailboxMessage, ExecutionMailboxReceipt } from '../../../../shared/executions/executionApi'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { executionMailboxMessageSchema } from '../../../../shared/executions/executionApi'
import { createRunEventLog } from '../../events/createRunEventLog'
import { createMailboxRepository, hashExecutionMailboxMessage } from '../mailboxRepository'
import { createExecutionStorageFixture, executionNow } from './executionFixture'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse())
    await stop()
})

async function fixture() {
  const f = createExecutionStorageFixture()
  const directory = await mkdtemp(join(tmpdir(), 'lexora-mailbox-'))
  f.executions.admitChild(f.child('child'))
  const options = { database: f.database, conversationsDirectory: directory }
  const logs = [createRunEventLog(options)]
  cleanup.push(async () => {
    for (const log of logs)
      await log.close()
    f.database.close()
    await rm(directory, { recursive: true, force: true })
  })
  return { ...f, log: logs[0]!, mailbox: createMailboxRepository(f.database), reopen() {
    const log = createRunEventLog(options)
    logs.push(log)
    return log
  } }
}

function receipt(message: ExecutionMailboxMessage): ExecutionMailboxReceipt {
  return { sourceRunId: message.sourceRunId, messageId: message.messageId, payloadHash: message.payloadHash, contextEntryId: `entry-${message.messageId}` }
}

async function send(f: Awaited<ReturnType<typeof fixture>>, messageId = 'result-child') {
  const event = await f.log.append({ runId: 'child', type: 'execution.mailbox.sent', createdAt: executionNow, payload: { kind: 'result', messageId, targetRunId: 'root', targetGeneration: 0, text: 'Research result' } })
  return executionMailboxMessageSchema.parse(event.payload)
}

async function supplement(f: Awaited<ReturnType<typeof fixture>>, messageId: string, options: { targetRunId?: string, targetGeneration?: number, text?: string } = {}) {
  const event = await f.log.append({ runId: 'child', type: 'execution.mailbox.sent', createdAt: executionNow, payload: { kind: 'supplement', messageId, targetRunId: 'root', targetGeneration: 0, text: messageId, ...options } })
  return executionMailboxMessageSchema.parse(event.payload)
}

describe('durable execution mailbox projection', () => {
  it('preserves legacy hashes and the progress purpose across durable replay', async () => {
    const legacy = { messageId: 'legacy-progress', sourceRunId: 'child', sourceSequence: 1, targetRunId: 'root', targetGeneration: 0, kind: 'supplement' as const, text: 'Progress' }
    expect(hashExecutionMailboxMessage(legacy)).toBe('db90786754e201eb8e54e20117d71d2ea2a28989310ef5ccd149ababc4bc8055')
    const f = await fixture()
    const event = await f.log.append({ runId: 'child', type: 'execution.mailbox.sent', payload: { kind: 'supplement', purpose: 'progress', messageId: 'progress', targetRunId: 'root', targetGeneration: 0, text: 'Still working' } })
    const message = executionMailboxMessageSchema.parse(event.payload)
    expect(message).toMatchObject({ purpose: 'progress' })
    expect(message.payloadHash).not.toBe(hashExecutionMailboxMessage(executionMailboxMessageSchema.parse({ ...message, purpose: undefined })))
    await f.log.replay('child')
    expect(f.mailbox.listUnconsumed('root')).toEqual([message])
  })

  it('allocates the real source sequence inside serialized batches and keeps child messages out of ordinary answers', async () => {
    const f = await fixture()
    await f.log.append({ runId: 'child', type: 'audit.recorded', payload: {} })
    const events = await f.log.appendBatch([
      { runId: 'child', type: 'message.completed', payload: { role: 'assistant', messageId: 'private-answer', content: { text: 'Private result' }, stopReason: 'completed' } },
      { runId: 'child', type: 'execution.mailbox.sent', payload: { kind: 'result', messageId: 'result-child', targetRunId: 'root', targetGeneration: 0, text: 'Research result' } },
      { runId: 'child', type: 'run.completed', payload: {} },
    ])
    const message = executionMailboxMessageSchema.parse(events[1]!.payload)
    expect(message).toMatchObject({ sourceRunId: 'child', sourceSequence: 3 })
    expect(message.payloadHash).toBe(hashExecutionMailboxMessage(message))
    expect(f.mailbox.listPending('root')).toEqual([message])
    expect(f.database.prepare('SELECT 1 FROM messages WHERE id = ?').get('private-answer')).toBeUndefined()
    expect(f.executions.find('child')?.phase).toBe('closed')
    f.executions.recordCleanup('child', 'clean', null)
    expect(() => f.executions.beginClosing(f.fence('root'), 'success')).toThrow(expect.objectContaining({ code: 'pending' }))
    await f.log.appendBatch([
      { runId: 'root', type: 'execution.mailbox.accepted', payload: receipt(message) },
      { runId: 'root', type: 'execution.mailbox.consumed', payload: receipt(message) },
    ])
    expect(f.executions.beginClosing(f.fence('root'), 'success').phase).toBe('closing')
  })

  it.each(['parent-first', 'child-first', 'child-only'] as const)('preserves acknowledged results after %s replay', async (order) => {
    const f = await fixture()
    const message = await send(f)
    await f.log.append({ runId: 'root', type: 'execution.mailbox.accepted', payload: receipt(message) })
    expect(f.mailbox.listPending('root')).toEqual([])
    expect(f.mailbox.listUnconsumed('root')).toEqual([message])
    const replayOrder = order === 'parent-first' ? ['root', 'child'] : order === 'child-first' ? ['child', 'root'] : ['child']
    for (const runId of replayOrder)
      await f.log.replay(runId)
    expect(f.mailbox.find(message.messageId)).toMatchObject({ state: 'accepted', receipt: receipt(message) })
    expect(f.mailbox.listPending('root')).toEqual([])
    await f.log.append({ runId: 'root', type: 'execution.mailbox.consumed', payload: receipt(message) })
    for (const runId of replayOrder)
      await f.log.replay(runId)
    expect(f.mailbox.find(message.messageId)?.state).toBe('consumed')
    expect(f.mailbox.listUnconsumed('root')).toEqual([])
  })

  it('orders a mixed inbox while keeping receipts, target generations and private questions separate', async () => {
    const f = await fixture()
    f.executions.admitChild(f.child('sibling'))
    const sibling = await f.log.append({ runId: 'sibling', type: 'execution.mailbox.sent', createdAt: executionNow, payload: { kind: 'result', messageId: 'result-sibling', targetRunId: 'root', targetGeneration: 0, text: 'Sibling result' } })
    const accepted = await supplement(f, 'accepted')
    const consumed = await supplement(f, 'consumed')
    const rejected = await supplement(f, 'rejected')
    const expired = await supplement(f, 'expired', { targetGeneration: 1 })
    const cancelled = await supplement(f, 'cancelled', { targetRunId: 'child' })
    const pending = await supplement(f, 'pending')
    await f.log.appendBatch([
      { runId: 'root', type: 'execution.mailbox.accepted', payload: receipt(accepted) },
      { runId: 'root', type: 'execution.mailbox.accepted', payload: receipt(consumed) },
      { runId: 'root', type: 'execution.mailbox.consumed', payload: receipt(consumed) },
      { runId: 'root', type: 'execution.mailbox.rejected', payload: { messageId: rejected.messageId, sourceRunId: 'child', payloadHash: rejected.payloadHash, reason: 'cancelled' } },
      { runId: 'root', type: 'execution.mailbox.sent', payload: { messageId: 'private', kind: 'question', audience: 'user', questionId: 'private', targetRunId: 'root', targetGeneration: 0, text: 'Choose a file' } },
    ])
    f.executions.requestCancel('child', executionNow)
    expect(f.mailbox.listPending('root')).toEqual([pending, sibling.payload])
    expect(f.mailbox.listUnconsumed('root')).toEqual([accepted, pending, sibling.payload])
    expect(f.mailbox.listInputPage(['child', 'root'], { offset: 0, limit: 6 })).toEqual({
      records: [
        { message: accepted, state: 'accepted', receipt: receipt(accepted), createdAt: executionNow },
        { message: consumed, state: 'consumed', receipt: receipt(consumed), createdAt: executionNow },
        { message: rejected, state: 'undelivered', receipt: null, createdAt: executionNow },
        { message: expired, state: 'undelivered', receipt: null, createdAt: executionNow },
        { message: cancelled, state: 'undelivered', receipt: null, createdAt: executionNow },
        { message: pending, state: 'pending', receipt: null, createdAt: executionNow },
      ],
      hasMore: false,
    })
    f.executions.requestCancel('root', executionNow)
    expect(f.mailbox.listInputPage(['root'], { offset: 0, limit: 2 })).toMatchObject({
      records: [{ state: 'undelivered', receipt: receipt(accepted) }, { state: 'consumed', receipt: receipt(consumed) }],
      hasMore: true,
    })
  })

  it('pages by UTF-8 bytes and advances past a single oversized input', async () => {
    const f = await fixture()
    await supplement(f, 'first')
    await supplement(f, 'large', { text: '界'.repeat(350_000) })
    await supplement(f, 'last')
    const page = (offset: number) => {
      const { records, hasMore } = f.mailbox.listInputPage(['root'], { offset, limit: 3 })
      return { ids: records.map(record => record.message.messageId), hasMore }
    }
    expect(page(0)).toEqual({ ids: ['first'], hasMore: true })
    expect(page(1)).toEqual({ ids: ['large'], hasMore: true })
    expect(page(2)).toEqual({ ids: ['last'], hasMore: false })
  })

  it('reports a damaged source even when its receipts exclude it from delivery', async () => {
    const f = await fixture()
    const message = await supplement(f, 'damaged')
    await f.log.appendBatch([
      { runId: 'root', type: 'execution.mailbox.accepted', payload: receipt(message) },
      { runId: 'root', type: 'execution.mailbox.consumed', payload: receipt(message) },
    ])
    f.database.prepare(`UPDATE execution_mailbox_sources SET payload_json = json_remove(payload_json, '$.text') WHERE id = ?`).run(message.messageId)
    expect(() => f.mailbox.listPending('root')).toThrow()
    expect(() => f.mailbox.listUnconsumed('root')).toThrow()
    expect(() => f.mailbox.listInputPage(['root'], { offset: 0, limit: 1 })).toThrow()
  })

  it('repairs a durable source whose SQL projection failed without losing the required delivery obligation', async () => {
    const f = await fixture()
    f.database.exec('CREATE TRIGGER reject_mailbox BEFORE INSERT ON execution_mailbox_sources BEGIN SELECT RAISE(ABORT, \'projection failed\'); END')
    await expect(f.log.appendBatch([
      { runId: 'child', type: 'execution.mailbox.sent', payload: { kind: 'result', messageId: 'result-child', targetRunId: 'root', targetGeneration: 0, text: 'Persisted result' } },
      { runId: 'child', type: 'run.completed', payload: {} },
    ])).rejects.toMatchObject({ code: 'EVENT_PROJECTION_FAILED', commitState: 'committed' })
    expect(f.mailbox.find('result-child')).toBeNull()
    expect(f.executions.find('child')?.resultMailboxId).toBe('result-child')
    expect(() => f.executions.beginClosing(f.fence('root'), 'success')).toThrow(expect.objectContaining({ code: 'pending' }))
    f.database.exec('DROP TRIGGER reject_mailbox')
    const recovered = f.reopen()
    await recovered.replay('child')
    expect(f.mailbox.find('result-child')).toMatchObject({ state: 'pending', message: { text: 'Persisted result' } })
    expect(f.executions.find('child')?.phase).toBe('closed')
  })

  it('allows target-first reconstruction when source projection is absent and never resets a receipt from source rebuild', async () => {
    const f = await fixture()
    const message = await send(f)
    await f.log.append({ runId: 'root', type: 'execution.mailbox.accepted', payload: receipt(message) })
    f.database.exec('DELETE FROM execution_mailbox_sources; DELETE FROM execution_mailbox_receipts')
    await f.log.replay('root')
    expect(f.database.prepare('SELECT context_entry_id FROM execution_mailbox_receipts WHERE mailbox_id = ?').get(message.messageId)?.context_entry_id).toBe(receipt(message).contextEntryId)
    await f.log.replay('child')
    expect(f.mailbox.find(message.messageId)?.state).toBe('accepted')
  })

  it('rejects source identity/hash and context-marker conflicts instead of silently overwriting facts', async () => {
    const f = await fixture()
    const message = await send(f)
    await f.log.append({ runId: 'root', type: 'execution.mailbox.accepted', payload: receipt(message) })
    await expect(f.log.append({ runId: 'root', type: 'execution.mailbox.accepted', payload: { ...receipt(message), contextEntryId: 'other-entry' } })).rejects.toThrow('marker conflicts')
    await expect(f.log.append({ runId: 'root', type: 'execution.mailbox.consumed', payload: { ...receipt(message), payloadHash: '0'.repeat(64) } })).rejects.toThrow('identity conflicts')
    await expect(f.log.append({ runId: 'child', type: 'execution.mailbox.sent', payload: { kind: 'result', messageId: message.messageId, targetRunId: 'root', targetGeneration: 0, text: 'Different result' } })).rejects.toThrow('identity conflicts')
    expect(f.mailbox.find(message.messageId)?.state).toBe('accepted')
  })

  it.each(['pending', 'accepted'] as const)('settles %s expired targets as undelivered without reviving them on replay', async (state) => {
    const f = await fixture()
    const message = await send(f)
    if (state === 'accepted')
      await f.log.append({ runId: 'root', type: 'execution.mailbox.accepted', payload: receipt(message) })
    f.executions.requestCancel('root', executionNow)
    expect(f.mailbox.listPending('root')).toEqual([])
    expect(f.mailbox.find(message.messageId)?.state).toBe('undelivered')
    await expect(f.log.append({ runId: 'root', type: 'execution.mailbox.accepted', payload: receipt(message) })).rejects.toThrow('cannot accept')
    if (state === 'pending')
      await f.log.append({ runId: 'root', type: 'execution.mailbox.rejected', payload: { sourceRunId: message.sourceRunId, messageId: message.messageId, payloadHash: message.payloadHash, reason: 'cancelled' } })
    await f.log.replay('child')
    expect(f.mailbox.find(message.messageId)?.state).toBe('undelivered')
    expect(f.executions.find('root')?.run.status).toBe('running')
    expect(f.executions.find('root')?.cancelRequestedAt).toBe(executionNow)
  })
})
