import type { DatabaseSync } from 'node:sqlite'
import type { CreateRunInput } from '../../storage/runRepository'
import type { NotificationCommit } from '../AttentionNotificationService'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TaskMarkService } from '../../conversations/TaskMarkService'
import { createAutomationRunNotifications } from '../../storage/automationRunNotification'
import { openBuddyDatabase } from '../../storage/database'
import { createNotificationAttentionRepository } from '../../storage/notificationAttentionRepository'
import { createRunRepository } from '../../storage/runRepository'
import { createTaskMarkRepository } from '../../storage/taskMarkRepository'
import { withTransaction } from '../../storage/transaction'
import { AttentionNotificationService } from '../AttentionNotificationService'
import { seedAutomationRun as automated } from './automationResultFixture'

const databases = new Set<DatabaseSync>()
const directories: string[] = []
afterEach(() => {
  for (const database of databases) database.close()
  databases.clear()
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})

function open(databasePath = ':memory:') {
  const database = openBuddyDatabase({ databasePath })
  databases.add(database)
  const attention = createNotificationAttentionRepository(database)
  const history = vi.fn(() => {
    throw new Error('Must not reconcile other sources on read')
  })
  const notifications = new AttentionNotificationService({ attention, listModels: history, automationRuns: { page: history, find: history } })
  const repository = createTaskMarkRepository(database, change => notifications.publishRunSeen(change))
  const marks = new TaskMarkService(repository)
  const events: NotificationCommit[] = []
  const taskEvents: string[] = []
  notifications.onDidCommit(event => events.push(event))
  marks.onDidCommit(event => taskEvents.push(event.kind))
  return { database, attention, history, notifications, repository, marks, events, taskEvents }
}

function followUp(database: DatabaseSync, conversationId: string, id: string, extra: Partial<CreateRunInput> = {}) {
  const time = new Date().toISOString()
  createRunRepository(database).create({ id, conversationId, branchId: `branch-${conversationId}`, triggeringMessageId: `message-${conversationId}`, purpose: 'chat', provider: 'provider', model: 'model', status: 'completed', startedAt: time, completedAt: time, piSessionFile: null, approvalPolicy: 'policy', executionProfile: 'workspace_write', ...extra })
}

describe('exact run-result acknowledgment in SQLite', () => {
  it('materializes only the historical run and leaves the newer result and manual unread untouched', () => {
    const f = open()
    const historical = automated(f.database, 'first')
    automated(f.database, 'other')
    followUp(f.database, 'first', 'later')
    const latest = f.repository.getState('first')
    const manual = f.marks.setRead({ ...latest, read: false })
    f.taskEvents.length = 0
    expect(f.marks.acknowledgeRunResult(historical)).toEqual(manual)
    expect(f.marks.acknowledgeRunResult(historical)).toEqual(manual)
    expect(f.taskEvents).toEqual([])
    expect(f.events).toMatchObject([{ changes: [{ id: 'local:automation-run:run-first', kind: 'added' }], reason: 'seen', unseenCount: 0 }])
    expect(f.notifications.snapshot.items).toMatchObject([{ kind: 'automation.run.failed', attention: 'seen', action: { conversationId: 'first', runId: 'run-first' }, payload: { automationName: 'first', errorCode: 'AUTOMATION_RUN_TIMEOUT' } }])
    expect(() => f.marks.acknowledgeRunResult({ conversationId: 'first', resultRunId: 'later', readRevision: latest.readRevision })).toThrow()
    expect(f.repository.getState('first')).toEqual(manual)
    expect(f.marks.acknowledgeRunResult({ conversationId: 'first', resultRunId: 'later', readRevision: manual.readRevision })).toMatchObject({ unread: false })
    expect(f.attention.list()).toHaveLength(1) // A regular follow-up in an automation conversation is not an automation result.
    expect(f.events).toHaveLength(1)
    expect(f.history).not.toHaveBeenCalled()
  })

  it('rolls back both writes and both publications on receipt failure or outer transaction failure; retry is idempotent', () => {
    const f = open()
    const input = automated(f.database, 'task')
    const before = f.repository.getState('task')
    f.database.exec(`CREATE TRIGGER fail_receipt BEFORE UPDATE OF seen_revision ON notification_attention_states
      BEGIN SELECT RAISE(ABORT, 'receipt failed'); END`)
    expect(() => f.marks.acknowledgeRunResult(input)).toThrow('receipt failed')
    f.database.exec('DROP TRIGGER fail_receipt')
    expect(() => withTransaction(f.database, () => {
      f.marks.acknowledgeRunResult(input)
      expect(f.events).toEqual([])
      expect(f.taskEvents).toEqual([])
      throw new Error('command receipt failed')
    })).toThrow('command receipt failed')
    expect(f.repository.getState('task')).toEqual(before)
    expect(f.attention.list()).toEqual([])
    expect(f.notifications.snapshot.revision).toBe(0)
    expect(f.taskEvents).toEqual([])
    const read = f.marks.acknowledgeRunResult(input)
    expect(read).toMatchObject({ unread: false, readRevision: 1 })
    expect(f.notifications.snapshot.items[0]?.attention).toBe('seen')
    expect(f.marks.acknowledgeRunResult(input)).toEqual(read)
    expect(f.marks.acknowledgeRunResult({ ...input, readRevision: 1 })).toEqual(read)
    expect(f.taskEvents).toEqual(['attention'])
    expect(f.events).toHaveLength(1)
  })

  it('persists both sides on reopen, and later projection cannot turn the already-viewed result unseen', () => {
    const directory = mkdtempSync(join(tmpdir(), 'buddy-run-result-'))
    directories.push(directory)
    const path = join(directory, 'buddy.sqlite3')
    const f = open(path)
    const input = automated(f.database, 'task')
    const read = f.marks.acknowledgeRunResult(input)
    f.database.close()
    databases.delete(f.database)
    const reopened = open(path)
    expect(reopened.repository.getState('task')).toEqual(read)
    const row = reopened.attention.findById('local:automation-run:run-task')!
    expect(row.seenRevision).toBe(row.revision)
    const projection = new AttentionNotificationService({ attention: reopened.attention, listModels: () => [], automationRuns: createAutomationRunNotifications(reopened.database) })
    projection.reconcileAutomationHistory(null)
    expect(projection.list()).toMatchObject({ unseenCount: 0, items: [{ attention: 'seen', revision: row.revision }] })
    expect(projection.snapshot.revision).toBe(0)
    expect(reopened.marks.acknowledgeRunResult(input)).toEqual(read)
    expect(reopened.events).toEqual([])
  })

  it('restores an already-seen result revision without requiring a duplicate receipt update', () => {
    const f = open()
    const input = automated(f.database, 'task')
    f.marks.acknowledgeRunResult(input)
    const id = 'local:automation-run:run-task'
    const original = f.attention.findById(id)!
    f.database.prepare('UPDATE notification_attention_states SET revision = ? WHERE notification_id = ?').run('stale-projection', id)
    expect(f.marks.acknowledgeRunResult(input).unread).toBe(false)
    expect(f.attention.findById(id)).toMatchObject({ revision: original.revision, seenRevision: original.revision })
    expect(f.events.at(-1)).toMatchObject({ reason: 'seen', changes: [{ id, kind: 'changed' }], unseenCount: 0 })
  })

  it.each(['setRead', 'clear'] as const)('%s acknowledges the matching projected notification, but manual unread does not resurrect it', (method) => {
    const f = open()
    const input = automated(f.database, 'task')
    const timestamp = createRunRepository(f.database).findById('run-task')!.completedAt!
    const id = 'local:automation-run:run-task'
    f.attention.observe({ notificationId: id, origin: 'local-runtime', kind: 'automation.run.failed', revision: timestamp, occurredAt: timestamp, observedAt: timestamp, resolvedAt: timestamp, payload: { conversationId: 'task', runId: 'run-task', automationId: 'automation', automationName: 'task', errorCode: 'AUTOMATION_RUN_TIMEOUT' } })
    f.attention.observe({ notificationId: 'local:model-source-parameters-updated', origin: 'local-runtime', kind: 'model.source-parameters-updated', revision: 'unrelated', occurredAt: timestamp, observedAt: timestamp, resolvedAt: null, payload: { modelCount: 1 } })
    const read = method === 'clear' ? f.marks.clear(input) : f.marks.setRead({ ...input, read: true })
    expect(read.unread).toBe(false)
    expect(f.events).toMatchObject([{ changes: [{ id, kind: 'changed' }], unseenCount: 1 }])
    const manual = f.marks.setRead({ ...read, read: false })
    expect(() => f.marks.acknowledgeRunResult(input)).toThrow()
    expect(f.repository.getState('task')).toEqual(manual)
    expect(f.attention.findById(id)?.seenRevision).toBe(timestamp)
    expect(f.attention.findById('local:model-source-parameters-updated')?.seenRevision).toBeNull()
    expect(f.database.prepare('SELECT seen_run_id FROM task_attention WHERE conversation_id = ?').get('task')?.seen_run_id).toBe(input.resultRunId)
    expect(f.events).toHaveLength(1)
  })

  it('rejects wrong-conversation, missing, child, nonterminal, cancelled and compaction targets', () => {
    const f = open()
    const input = automated(f.database, 'task')
    automated(f.database, 'other')
    followUp(f.database, 'task', 'child', { executionKind: 'npc_child', rootRunId: input.resultRunId, parentRunId: input.resultRunId })
    followUp(f.database, 'task', 'compact', { purpose: 'conversation.compaction' })
    followUp(f.database, 'task', 'pending', { status: 'running', completedAt: null })
    followUp(f.database, 'task', 'cancelled', { status: 'cancelled' })
    const before = f.repository.getState('task')
    for (const resultRunId of ['run-other', 'missing', 'child', 'compact', 'pending', 'cancelled'])
      expect(() => f.marks.acknowledgeRunResult({ ...input, resultRunId })).toThrow()
    expect(f.repository.getState('task')).toEqual(before)
    expect(f.attention.list()).toEqual([])
    expect(f.events).toEqual([])
    expect(f.taskEvents).toEqual([])
  })

  it('never creates retained notifications for expired results or deleted occurrences/conversations', () => {
    const f = open()
    const expired = automated(f.database, 'expired', 8)
    const removed = automated(f.database, 'removed')
    const deleted = automated(f.database, 'deleted')
    f.database.prepare('UPDATE automation_occurrences SET deleted_at = ? WHERE conversation_id = ?').run(new Date().toISOString(), 'removed')
    f.database.prepare('UPDATE conversations SET deleted_at = ? WHERE id = ?').run(new Date().toISOString(), 'deleted')
    expect(f.marks.acknowledgeRunResult(expired).unread).toBe(false)
    expect(f.marks.acknowledgeRunResult(removed).unread).toBe(false)
    expect(() => f.marks.acknowledgeRunResult(deleted)).toThrow()
    expect(f.attention.list()).toEqual([])
    expect(f.events).toEqual([])
  })
})
