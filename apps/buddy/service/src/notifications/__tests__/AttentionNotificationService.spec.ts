import type { DatabaseSync } from 'node:sqlite'
import type { AutomationRunNotifications, AutomationRunNotificationSource } from '../../storage/automationRunNotification'
import type { NotificationCommit } from '../AttentionNotificationService'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAutomationRunNotifications } from '../../storage/automationRunNotification'
import { openBuddyDatabase } from '../../storage/database'
import { createNotificationAttentionRepository } from '../../storage/notificationAttentionRepository'
import { createProviderRepository } from '../../storage/providerRepository'
import { withTransaction } from '../../storage/transaction'
import { AttentionNotificationService } from '../AttentionNotificationService'
import { seedAutomationRun } from './automationResultFixture'

const databases: DatabaseSync[] = []

afterEach(() => {
  for (const database of databases.splice(0))
    database.close()
})

function source(read: () => AutomationRunNotificationSource[]): AutomationRunNotifications {
  return {
    find: ids => read().filter(run => ids.includes(run.runId)),
    page: () => ({ runs: read(), next: null }),
  }
}

describe('attentionNotificationService', () => {
  it('emits effective content and lifecycle changes even at the same source revision, suppressing query and seen no-ops', () => {
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    databases.push(database)
    let models = [modelState()]
    const service = new AttentionNotificationService({ attention: createNotificationAttentionRepository(database), automationRuns: createAutomationRunNotifications(database), listModels: () => models, now: () => '2026-08-20T01:00:00.000Z' })
    const events: NotificationCommit[] = []
    service.onDidCommit(event => events.push(event))
    service.reconcileModels()
    const first = service.list().items[0]!
    service.reconcileModels()
    service.list()
    expect(events).toHaveLength(1)
    models = [...models, { ...modelState(), modelId: 'another-model' }]
    service.reconcileModels()
    expect(service.list().items[0]).toMatchObject({ revision: first.revision, payload: { modelCount: 2 } })
    expect(events.at(-1)?.changes).toEqual([{ id: first.id, kind: 'changed' }])
    service.markSeen(first.id, 'older-revision')
    expect(events).toHaveLength(2)
    service.markSeen(first.id, first.revision)
    service.markSeen(first.id, first.revision)
    expect(events).toHaveLength(3)
    models = []
    service.reconcileModels()
    expect(service.list().items[0]).toMatchObject({ lifecycle: 'resolved', attention: 'seen', revision: first.revision })
    expect(events).toHaveLength(4)
    expect(Object.isFrozen(events[0]?.changes)).toBe(true)
    service.dispose()
  })

  it('keeps partial reconciliation facts when another source fails', () => {
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    databases.push(database)
    const attention = createNotificationAttentionRepository(database)
    const service = new AttentionNotificationService({ attention, automationRuns: source(() => {
      throw new Error('history unavailable')
    }), listModels: () => [modelState()], now: () => '2026-08-20T01:00:00.000Z' })
    const events: NotificationCommit[] = []
    service.onDidCommit(event => events.push(event))
    service.reconcileModels()
    expect(() => service.reconcileAutomationHistory(null)).toThrow('history unavailable')
    expect(service.list().items).toHaveLength(1)
    expect(events[0]?.changes[0]?.kind).toBe('added')
    expect(() => service.reconcileAutomationHistory(null)).toThrow('history unavailable')
    expect(events).toHaveLength(1)
    service.dispose()
  })

  it('prunes expired history without resurrecting it on repeated reads or after source deletion', () => {
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    databases.push(database)
    let now = '2026-08-20T01:00:00.000Z'
    let runs = [{ automationId: 'automation-1', automationName: 'Fixture', completedAt: '2026-08-20T00:00:00.000Z', conversationId: 'conversation-1', errorCode: null, runId: 'run-1', status: 'completed' as const }]
    const service = new AttentionNotificationService({ attention: createNotificationAttentionRepository(database), automationRuns: source(() => runs), listModels: () => [], now: () => now })
    const events: NotificationCommit[] = []
    service.onDidCommit(event => events.push(event))
    service.reconcileAutomationHistory(null)
    now = '2026-08-27T00:00:00.000Z'
    expect(service.list().items).toHaveLength(1)
    now = '2026-08-27T00:00:00.001Z'
    expect(service.list().items).toEqual([])
    service.reconcileAutomationHistory(null)
    service.list()
    expect(events.flatMap(event => event.changes.map(change => change.kind))).toEqual(['added', 'removed'])
    runs = [{ ...runs[0]!, completedAt: now, runId: 'run-2' }]
    service.reconcileAutomationRuns(['run-2'])
    runs = []
    expect(service.removeAutomationRun('run-2')).toBe(true)
    expect(service.list().items).toEqual([])
    expect(service.removeAutomationRun('run-2')).toBe(false)
    expect(events).toHaveLength(4)
    service.dispose()
  })

  it('counts only unseen revisions and never resolves work when marking notifications seen', () => {
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    databases.push(database)
    const providers = createProviderRepository(database)
    const now = { value: '2026-08-20T00:00:00.000Z' }
    providers.models.upsert(modelState())
    const service = new AttentionNotificationService({
      attention: createNotificationAttentionRepository(database),
      automationRuns: createAutomationRunNotifications(database),
      listModels: () => providers.models.list(),
      now: () => now.value,
    })

    service.reconcileModels()
    const initial = service.list()
    expect(initial).toMatchObject({ unseenCount: 1 })
    expect(initial.items).toEqual([
      expect.objectContaining({
        attention: 'unseen',
        kind: 'model.source-parameters-updated',
        lifecycle: 'active',
        payload: { modelCount: 1 },
      }),
    ])

    service.markAllSeen()
    expect(service.list()).toMatchObject({ unseenCount: 0 })
    expect(providers.models.find('anthropic', 'claude')).toMatchObject({
      acknowledgedSourceRevision: 'source-v1',
      overrideContextWindow: 200_000,
      sourceRevision: 'source-v2',
    })

    providers.models.upsert({
      ...providers.models.find('anthropic', 'claude')!,
      sourceContextWindow: 300_000,
      sourceRevision: 'source-v3',
      updatedAt: '2026-08-20T00:01:00.000Z',
    })
    service.reconcileModels()
    expect(service.list()).toMatchObject({ unseenCount: 1 })
  })

  it('reads only projected rows, leaving unchanged observations and repeated acknowledgments untouched', () => {
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    databases.push(database)
    const { resultRunId } = seedAutomationRun(database, 'task')
    const attention = createNotificationAttentionRepository(database)
    const list = vi.spyOn(attention, 'list')
    const automationRuns = createAutomationRunNotifications(database)
    const history = vi.spyOn(automationRuns, 'page')
    const find = vi.spyOn(automationRuns, 'find')
    const listModels = vi.fn(() => [modelState()])
    let now = new Date().toISOString()
    const service = new AttentionNotificationService({ attention, automationRuns, listModels, now: () => now })
    const writes = () => database.prepare('SELECT total_changes() AS n').get()!.n
    service.reconcileModels()
    service.reconcileAutomationRuns([resultRunId])
    const projected = writes()
    now = new Date(Date.parse(now) + 1000).toISOString()
    service.reconcileModels()
    service.reconcileAutomationRuns([resultRunId])
    expect(writes()).toBe(projected)
    expect(list).not.toHaveBeenCalled()
    const run = service.list().items.find(item => item.action.type === 'open-conversation')!
    expect(service.markSeen(run.id, 'superseded').unseenCount).toBe(2)
    expect(writes()).toBe(projected)
    expect(service.markSeen(run.id, run.revision).unseenCount).toBe(1)
    const seen = writes()
    service.markSeen(run.id, run.revision)
    expect(writes()).toBe(seen)
    expect(service.markAllSeen().unseenCount).toBe(0)
    const allSeen = writes()
    service.markAllSeen()
    expect(writes()).toBe(allSeen)
    expect(list).toHaveBeenCalledTimes(6)
    expect(history).not.toHaveBeenCalled()
    expect(find).toHaveBeenCalledTimes(2)
    expect(listModels).toHaveBeenCalledTimes(2)
  })

  it('publishes only committed changes and rolls back a failed page without leaking a partial notification', () => {
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    databases.push(database)
    seedAutomationRun(database, 'a')
    seedAutomationRun(database, 'b')
    const service = new AttentionNotificationService({ attention: createNotificationAttentionRepository(database), automationRuns: createAutomationRunNotifications(database), listModels: () => [] })
    const events: NotificationCommit[] = []
    service.onDidCommit(event => events.push(event))
    database.exec(`CREATE TRIGGER fail_projection BEFORE INSERT ON notification_attention_states
      WHEN EXISTS (SELECT 1 FROM notification_attention_states) BEGIN SELECT RAISE(ABORT, 'projection failed'); END`)
    expect(() => service.reconcileAutomationHistory(null)).toThrow('projection failed')
    expect(service.snapshot).toMatchObject({ items: [], revision: 0 })
    database.exec('DROP TRIGGER fail_projection')
    service.reconcileAutomationHistory(null)
    expect(events).toMatchObject([{ revision: 1, unseenCount: 2 }])
    expect(() => withTransaction(database, () => {
      service.markAllSeen()
      service.removeAutomationRun('run-a')
      expect(events).toHaveLength(1)
      throw new Error('outer failure')
    })).toThrow('outer failure')
    expect(service.snapshot).toMatchObject({ revision: 1, unseenCount: 2 })
    expect(events).toHaveLength(1)
    withTransaction(database, () => {
      service.markAllSeen()
      expect(events).toHaveLength(1)
    })
    expect(events[1]).toMatchObject({ revision: 2, reason: 'seen', unseenCount: 0 })
    expect(events[1]!.changes).toHaveLength(2)
    service.dispose()
    expect(() => service.list()).toThrow('NOTIFICATIONS_DISPOSED')
  })

  it('includes terminal automation runs without adding ordinary conversation activity', () => {
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    databases.push(database)
    const now = '2026-08-20T00:00:00.000Z'
    const attention = createNotificationAttentionRepository(database)
    attention.observe({
      kind: 'approval.requested',
      notificationId: 'local:approval:approval-1',
      observedAt: now,
      occurredAt: now,
      origin: 'local-runtime',
      payload: {
        approvalId: 'approval-1',
        conversationId: 'conversation-1',
        runId: 'run-1',
        summary: 'Run a shell command',
      },
      resolvedAt: null,
      revision: now,
    })
    attention.observe({
      kind: 'run.completed',
      notificationId: 'local:run:run-1',
      observedAt: now,
      occurredAt: now,
      origin: 'local-runtime',
      payload: { conversationId: 'conversation-1', errorCode: null, runId: 'run-1' },
      resolvedAt: now,
      revision: now,
    })
    const service = new AttentionNotificationService({
      attention,
      automationRuns: source(() => [
        {
          automationId: 'automation-1',
          automationName: '每日整理文档',
          completedAt: '2026-08-20T00:02:00.000Z',
          conversationId: 'conversation-automation-1',
          errorCode: null,
          runId: 'run-automation-1',
          status: 'completed',
        },
        {
          automationId: 'automation-2',
          automationName: '检查构建结果',
          completedAt: '2026-08-20T00:01:00.000Z',
          conversationId: 'conversation-automation-2',
          errorCode: 'AUTOMATION_RUN_TIMEOUT',
          runId: 'run-automation-2',
          status: 'failed',
        },
      ]),
      listModels: () => [],
      now: () => '2026-08-20T00:03:00.000Z',
    })
    service.reconcileAutomationHistory(null)

    expect(service.list()).toEqual({
      items: [
        {
          action: {
            conversationId: 'conversation-automation-1',
            runId: 'run-automation-1',
            type: 'open-conversation',
          },
          attention: 'unseen',
          audience: 'device',
          id: 'local:automation-run:run-automation-1',
          kind: 'automation.run.completed',
          lifecycle: 'resolved',
          occurredAt: '2026-08-20T00:02:00.000Z',
          origin: 'local-runtime',
          payload: {
            automationId: 'automation-1',
            automationName: '每日整理文档',
            errorCode: null,
          },
          resolvedAt: '2026-08-20T00:02:00.000Z',
          revision: '2026-08-20T00:02:00.000Z',
        },
        {
          action: {
            conversationId: 'conversation-automation-2',
            runId: 'run-automation-2',
            type: 'open-conversation',
          },
          attention: 'unseen',
          audience: 'device',
          id: 'local:automation-run:run-automation-2',
          kind: 'automation.run.failed',
          lifecycle: 'resolved',
          occurredAt: '2026-08-20T00:01:00.000Z',
          origin: 'local-runtime',
          payload: {
            automationId: 'automation-2',
            automationName: '检查构建结果',
            errorCode: 'AUTOMATION_RUN_TIMEOUT',
          },
          resolvedAt: '2026-08-20T00:01:00.000Z',
          revision: '2026-08-20T00:01:00.000Z',
        },
      ],
      unseenCount: 2,
    })
  })
})

function modelState() {
  return {
    acknowledgedSourceRevision: 'source-v1',
    api: 'anthropic-messages',
    available: true,
    catalogProviderId: 'anthropic',
    compat: null,
    cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0 },
    createdAt: '2026-08-20T00:00:00.000Z',
    displayName: 'Claude',
    enabled: true,
    input: ['text'] as Array<'text' | 'image'>,
    lastSeenAt: '2026-08-20T00:00:00.000Z',
    modelId: 'claude',
    overrideContextWindow: 200_000,
    overrideMaxTokens: 32_000,
    providerId: 'anthropic',
    reasoning: false,
    samplingParams: null,
    source: 'builtin' as const,
    sourceContextWindow: 256_000,
    sourceMaxTokens: 64_000,
    sourceRevision: 'source-v2',
    sourceFingerprint: 'fingerprint-v2',
    catalogModelId: null,
    catalogSelection: null,
    capabilityOverrides: null,
    thinkingLevelMap: null,
    updatedAt: '2026-08-20T00:00:00.000Z',
  }
}
