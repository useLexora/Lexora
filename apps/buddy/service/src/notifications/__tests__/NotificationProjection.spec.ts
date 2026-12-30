import type { DatabaseSync } from 'node:sqlite'
import type { AutomationCommit } from '../../automations/AutomationEvents'
import type { BuddyRunEvent } from '../../events/BuddyRunEvent'
import type { ProviderCommit } from '../../providers/ProviderState'
import type { RunSqlReconciliation } from '../../runs/RunLifecycleService'
import type { NotificationCommit } from '../AttentionNotificationService'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Emitter } from '../../../../shared/events/Emitter'
import { ServiceHost } from '../../../../shared/lifecycle/ServiceHost'
import { SqliteRunEventLog } from '../../events/SqliteRunEventLog'
import { seedSqliteRun } from '../../storage/__tests__/sqliteRunFixture'
import { createAutomationRunNotifications } from '../../storage/automationRunNotification'
import { openBuddyDatabase, openBuddyMigrationCandidate } from '../../storage/database'
import { createNotificationAttentionRepository } from '../../storage/notificationAttentionRepository'
import { createProviderRepository } from '../../storage/providerRepository'
import { createRunRepository } from '../../storage/runRepository'
import { AttentionNotificationService } from '../AttentionNotificationService'
import { NotificationProjection } from '../NotificationProjection'
import { startAttentionServices } from '../startAttentionServices'
import { seedAutomationRun, seedQueuedAutomationRun } from './automationResultFixture'

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse())
    await cleanup()
})

function open(legacy = false) {
  const database = (legacy ? openBuddyDatabase : openBuddyMigrationCandidate)({ databasePath: ':memory:' })
  cleanups.push(() => database.close())
  return database
}

function sources() {
  const providers = new Emitter<ProviderCommit>(() => {})
  const automations = new Emitter<AutomationCommit>(() => {})
  const runs = new Emitter<BuddyRunEvent>(() => {})
  const lifecycle = new Emitter<RunSqlReconciliation>(() => {})
  const options = {
    providers: { onDidCommit: providers.event },
    automations: { onDidCommit: automations.event },
    runs: { onDidCommit: runs.event, state: 'open' as const },
    lifecycle: { onDidReconcile: lifecycle.event },
  }
  return { providers, automations, runs, lifecycle, options }
}

function start(database: DatabaseSync, listModels = vi.fn(() => [])) {
  const source = sources()
  const automationRuns = createAutomationRunNotifications(database)
  const history = vi.spyOn(automationRuns, 'page')
  const find = vi.spyOn(automationRuns, 'find')
  const service = new AttentionNotificationService({ attention: createNotificationAttentionRepository(database), listModels, automationRuns })
  const events: NotificationCommit[] = []
  service.onDidCommit(event => events.push(event))
  const projection = new NotificationProjection({ ...source.options, service, record: () => {} })
  cleanups.push(() => service.dispose(), () => projection.dispose())
  return { ...source, projection, service, events, listModels, history, find }
}

function terminal(runId: string): BuddyRunEvent {
  return { runId, sequence: 1, type: 'run.failed', createdAt: new Date().toISOString(), payload: {} }
}

function compensation(runId: string): RunSqlReconciliation {
  return { runId, conversationId: 'task', branchId: 'branch-task', status: 'failed', errorCode: 'EVENT_LOG_FAILED', completedAt: new Date().toISOString() }
}

describe('notification projection', () => {
  it('restores an earlier result and projects real committed run events through the service host without a list request', async () => {
    const database = open()
    database.exec(`UPDATE storage_profile SET authority = 'sqlite', migration_state = 'ready'`)
    const eventLog = new SqliteRunEventLog({ database })
    const host = new ServiceHost()
    cleanups.push(() => eventLog.close(), () => host.stop())
    const { options } = sources()
    seedAutomationRun(database, 'restored')
    seedQueuedAutomationRun(database, 'live')
    const changes: unknown[] = []
    const { notificationService } = await startAttentionServices(host, {
      database,
      eventLog,
      runs: createRunRepository(database),
      providersRepository: createProviderRepository(database),
      providerService: options.providers,
      automationService: options.automations,
      runLifecycleService: options.lifecycle,
      notify: (method, params) => changes.push({ method, params }),
      record: () => {},
    })
    expect(notificationService.snapshot.items).toMatchObject([{ id: 'local:automation-run:run-restored' }])
    await eventLog.append({ runId: 'run-live', type: 'run.completed', payload: {} })
    expect(notificationService.snapshot.items).toContainEqual(expect.objectContaining({ id: 'local:automation-run:run-live', kind: 'automation.run.completed' }))
    expect(changes).toEqual([{ method: 'notifications.changed', params: { revision: 1 } }, { method: 'notifications.changed', params: { revision: 2 } }])
  })

  it('coalesces exact terminal identities, ignores ordinary roots and skipped occurrences, and drains pending deletions on close', async () => {
    const database = open()
    const f = start(database)
    await f.projection.whenIdle()
    seedAutomationRun(database, 'first')
    seedAutomationRun(database, 'second')
    seedSqliteRun(database, 'ordinary', { conversationId: 'first' })
    createRunRepository(database).reconcileTerminal('ordinary', 'failed', new Date().toISOString(), 'FAILURE')
    f.automations.fire({ operationId: 'operation', revision: 1, facts: [{ kind: 'occurrence.finished', automationId: 'automation', occurrenceId: 'occurrence', status: 'skipped', errorCode: null }] })
    f.runs.fire(terminal('ordinary'))
    await f.projection.whenIdle()
    expect(f.service.list().items).toEqual([])
    f.runs.fire(terminal('run-first'))
    f.lifecycle.fire(compensation('run-first'))
    await f.projection.whenIdle()
    expect(f.service.snapshot.items).toMatchObject([{ id: 'local:automation-run:run-first' }])
    expect(f.find.mock.calls).toEqual([[['ordinary']], [['run-first']]])
    f.lifecycle.fire(compensation('run-second'))
    await f.projection.whenIdle()
    expect(f.service.snapshot.unseenCount).toBe(2)
    expect(f.listModels).toHaveBeenCalledTimes(1)
    expect(f.history).toHaveBeenCalledTimes(1)
    database.prepare('UPDATE automation_occurrences SET deleted_at = ? WHERE run_id = ?').run(new Date().toISOString(), 'run-first')
    f.automations.fire({ operationId: 'operation', revision: 2, facts: [{ kind: 'occurrence.deleted', automationId: 'automation', occurrenceId: 'first', conversationId: 'first', runId: 'run-first' }] })
    f.runs.fire(terminal('run-first'))
    await f.projection.dispose()
    expect(f.projection.snapshot.status).toBe('stopped')
    expect(f.events.at(-1)).toMatchObject({ changes: [{ id: 'local:automation-run:run-first', kind: 'removed' }], unseenCount: 1 })
    f.lifecycle.fire(compensation('run-first'))
    await Promise.resolve()
    expect(f.find).toHaveBeenCalledTimes(3)
    expect(f.service.snapshot.items).toMatchObject([{ id: 'local:automation-run:run-second' }])
  })

  it.each(['indexed', 'legacy', 'backfill'])('recovers beyond a page by completion time, including archived tasks, with %s history', async (mode) => {
    const database = open(mode === 'legacy')
    seedAutomationRun(database, 'late', 12)
    seedAutomationRun(database, 'expired', 9)
    seedAutomationRun(database, 'removed')
    seedAutomationRun(database, 'deleted')
    const recent = new Date(Date.now() - 86_400_000).toISOString()
    database.prepare('UPDATE runs SET completed_at = ? WHERE id = ?').run(recent, 'run-late')
    database.prepare('UPDATE conversations SET archived_at = ? WHERE id = ?').run(recent, 'late')
    database.prepare('UPDATE conversations SET deleted_at = ? WHERE id = ?').run(recent, 'deleted')
    database.prepare('UPDATE automation_occurrences SET deleted_at = ? WHERE run_id = ?').run(recent, 'run-removed')
    for (let i = 0; i < 101; i++) seedAutomationRun(database, `task-${i}`)
    if (mode === 'backfill')
      database.exec(`UPDATE task_history_order SET activity_at = NULL WHERE conversation_id = 'late'`)
    const f = start(database)
    await f.projection.whenIdle()
    expect(f.projection.snapshot.status).toBe('ready')
    const ids = f.service.snapshot.items.map(item => item.id)
    expect(ids).toHaveLength(102)
    expect(ids).toContain('local:automation-run:run-late')
    expect(ids).not.toContain('local:automation-run:run-expired')
    expect(ids).not.toContain('local:automation-run:run-removed')
    expect(ids).not.toContain('local:automation-run:run-deleted')
    expect(f.events).toHaveLength(2)
    expect(f.events[0]!.unseenCount).toBe(f.events[0]!.changes.length)
    expect(f.events[1]!.unseenCount).toBe(ids.length)
    expect(f.history.mock.calls[1]?.[1]?.source).toBe(mode === 'indexed' ? 'activity' : 'bound')
    const writes = database.prepare('SELECT total_changes() AS n').get()!.n
    f.projection.reconcile()
    await f.projection.whenIdle()
    expect(database.prepare('SELECT total_changes() AS n').get()!.n).toBe(writes)
    expect(f.events).toHaveLength(2)
  })

  it('preserves a receipt between recovery pages in both the payload and the next published count', async () => {
    const database = open()
    seedAutomationRun(database, 'first')
    seedAutomationRun(database, 'second')
    const f = start(database)
    const runs = createAutomationRunNotifications(database)
    f.history.mockImplementation((_cutoff, cursor) => cursor
      ? { runs: runs.find(['run-second']), next: null }
      : { runs: runs.find(['run-first']), next: { source: 'bound', scheduledFor: '2026-08-20T00:00:00.000Z', occurrenceId: 'first' } })
    f.service.onDidCommit((event) => {
      if (event.revision === 1) {
        const first = f.service.snapshot.items[0]!
        queueMicrotask(() => f.service.markSeen(first.id, first.revision))
      }
    })
    await f.projection.whenIdle()
    expect(f.events.map(event => event.unseenCount)).toEqual([1, 0, 1])
    expect(f.service.list()).toMatchObject({ unseenCount: 1, items: [{ attention: 'unseen', id: 'local:automation-run:run-second' }, { attention: 'seen', id: 'local:automation-run:run-first' }] })
  })

  it('drains a fact arriving between reconciliation and promise cleanup', async () => {
    const database = open()
    const f = start(database)
    f.history.mockImplementationOnce(() => {
      queueMicrotask(() => {
        seedAutomationRun(database, 'task')
        f.lifecycle.fire(compensation('run-task'))
      })
      return { runs: [], next: null }
    })
    await f.projection.whenIdle()
    expect(f.service.snapshot.items).toMatchObject([{ id: 'local:automation-run:run-task' }])
    expect(f.projection.snapshot.status).toBe('ready')
  })

  it('bounds model retries without starving history and recovers only the pending source on a model commit', async () => {
    const database = open()
    seedAutomationRun(database, 'task')
    let unavailable = true
    const f = start(database, vi.fn(() => {
      if (unavailable)
        throw new Error('models unavailable')
      return []
    }))
    await f.projection.whenIdle()
    expect(f.projection.snapshot.status).toBe('degraded')
    expect(f.listModels).toHaveBeenCalledTimes(3)
    expect(f.service.list().items).toHaveLength(1)
    f.runs.fire(terminal('ordinary'))
    await f.projection.whenIdle()
    expect(f.listModels).toHaveBeenCalledTimes(3)
    expect(f.projection.snapshot.status).toBe('degraded')
    unavailable = false
    f.providers.fire({ commitId: 'restored', revision: 1, catalogRevision: 1, reason: 'configuration', providers: [], models: [{ providerId: 'p', modelId: 'm', facets: ['execution'], current: null }], defaultModelChanged: false, defaultModel: null })
    await f.projection.whenIdle()
    expect(f.listModels).toHaveBeenCalledTimes(4)
    expect(f.history).toHaveBeenCalledTimes(1)
    expect(f.projection.snapshot.status).toBe('ready')
  })

  it('recovers a failed terminal projection without advertising a false ready state', async () => {
    const database = open()
    const f = start(database)
    await f.projection.whenIdle()
    seedAutomationRun(database, 'task')
    database.exec(`CREATE TRIGGER failed BEFORE INSERT ON notification_attention_states BEGIN SELECT RAISE(ABORT, 'unavailable'); END`)
    f.runs.fire(terminal('run-task'))
    await f.projection.whenIdle()
    expect(f.projection.snapshot.status).toBe('degraded')
    expect(f.service.list().items).toEqual([])
    expect(f.find).toHaveBeenCalledTimes(3)
    database.exec('DROP TRIGGER failed')
    f.projection.reconcile()
    await f.projection.whenIdle()
    expect(f.projection.snapshot.status).toBe('ready')
    expect(f.service.snapshot.items).toMatchObject([{ id: 'local:automation-run:run-task' }])
  })
})
