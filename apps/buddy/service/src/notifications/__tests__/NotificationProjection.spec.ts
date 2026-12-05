import type { AutomationCommit } from '../../automations/AutomationEvents'
import type { TaskMarkCommit } from '../../conversations/TaskMarkService'
import type { BuddyRunEvent } from '../../events/BuddyRunEvent'
import type { ProviderCommit } from '../../providers/ProviderState'
import type { RunSqlReconciliation } from '../../runs/RunLifecycleService'
import type { RunRecord } from '../../storage/runRecord'
import { describe, expect, it } from 'vitest'
import { Emitter } from '../../../../shared/events/Emitter'
import { openBuddyDatabase } from '../../storage/database'
import { createNotificationAttentionRepository } from '../../storage/notificationAttentionRepository'
import { AttentionNotificationService } from '../AttentionNotificationService'
import { NotificationProjection } from '../NotificationProjection'

function sources() {
  const providers = new Emitter<ProviderCommit>(() => {})
  const automations = new Emitter<AutomationCommit>(() => {})
  const runs = new Emitter<BuddyRunEvent>(() => {})
  const lifecycle = new Emitter<RunSqlReconciliation>(() => {})
  const taskMarks = new Emitter<TaskMarkCommit>(() => {})
  return { providers, automations, runs, lifecycle, taskMarks, options: { runRecords: { findById: () => ({ executionKind: 'root' } as RunRecord) }, providers: { onDidCommit: providers.event }, automations: { onDidCommit: automations.event }, runs: { onDidCommit: runs.event, state: 'open' as const }, lifecycle: { onDidReconcile: lifecycle.event }, taskMarks: { onDidCommit: taskMarks.event } } }
}

describe('notification projection', () => {
  it('reconciles terminal sources without an RPC and stops receiving after drain', async () => {
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    const sources_ = sources()
    const runs = [{ automationId: 'automation', automationName: 'Fixture', completedAt: '2026-09-28T00:00:00.000Z', conversationId: 'conversation', errorCode: null, runId: 'run', status: 'completed' as const }]
    const service = new AttentionNotificationService({ attention: createNotificationAttentionRepository(database), listModels: () => [], listAutomationRuns: () => runs, now: () => '2026-09-28T00:00:01.000Z' })
    const projection = new NotificationProjection({ ...sources_.options, service, record: () => {} })
    try {
      await projection.whenIdle()
      expect(service.snapshot.unseenCount).toBe(1)
      runs[0]!.automationName = 'Updated'
      sources_.automations.fire({ operationId: 'operation', revision: 1, facts: [{ kind: 'occurrence.finished', automationId: 'automation', occurrenceId: 'occurrence', status: 'skipped', errorCode: null }] })
      await projection.dispose()
      expect(service.snapshot.items[0]?.payload).toMatchObject({ automationName: 'Updated' })
      expect(projection.snapshot.status).toBe('stopped')
      runs[0]!.automationName = 'After disposal'
      sources_.lifecycle.fire({ runId: 'run', conversationId: 'conversation', branchId: 'branch', status: 'failed', errorCode: 'EVENT_LOG_FAILED', completedAt: '2026-09-28T00:00:02.000Z' })
      await Promise.resolve()
      expect(service.snapshot.items[0]?.payload).toMatchObject({ automationName: 'Updated' })
    }
    finally {
      await projection.dispose()
      service.dispose()
      database.close()
    }
  })

  it('drains a fact arriving between a completed reconciliation and its promise cleanup', async () => {
    const source = sources()
    let current = 'initial'
    const applied: string[] = []
    const projection = new NotificationProjection({ ...source.options, service: { reconcile: () => {
      applied.push(current)
      if (current === 'initial') {
        queueMicrotask(() => {
          current = 'late commit'
          source.lifecycle.fire({ runId: 'run', conversationId: 'conversation', branchId: 'branch', status: 'failed', errorCode: 'EVENT_LOG_FAILED', completedAt: '2026-09-28T00:00:02.000Z' })
        })
      }
    } }, record: () => {} })
    await projection.whenIdle()
    expect(applied).toEqual(['initial', 'late commit'])
    expect(projection.snapshot.status).toBe('ready')
    await projection.dispose()
  })

  it('bounds failed reconciliation and allows explicit recovery with no false current state', async () => {
    const source = sources()
    let unavailable = true
    const projection = new NotificationProjection({ ...source.options, service: { reconcile: () => {
      if (unavailable)
        throw new Error('storage unavailable')
    } }, record: () => {} })
    await projection.whenIdle()
    expect(projection.snapshot.status).toBe('degraded')
    unavailable = false
    projection.reconcile()
    await projection.whenIdle()
    expect(projection.snapshot.status).toBe('ready')
    await projection.dispose()
  })

  it('marks only the read automation run seen when task marks clear unread and ignores manual unread', async () => {
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    const sources_ = sources()
    const runs = [
      { automationId: 'automation', automationName: 'Fixture', completedAt: '2026-09-28T00:00:00.000Z', conversationId: 'conversation', errorCode: null, runId: 'run-1', status: 'completed' as const },
      { automationId: 'automation', automationName: 'Fixture', completedAt: '2026-09-28T00:01:00.000Z', conversationId: 'conversation', errorCode: 'AUTOMATION_RUN_TIMEOUT', runId: 'run-2', status: 'failed' as const },
    ]
    const service = new AttentionNotificationService({
      attention: createNotificationAttentionRepository(database),
      listModels: () => [],
      listAutomationRuns: () => runs,
      now: () => '2026-09-28T00:02:00.000Z',
    })
    const projection = new NotificationProjection({ ...sources_.options, service, record: () => {} })
    try {
      await projection.whenIdle()
      expect(service.snapshot.unseenCount).toBe(2)

      // Marking run-2 read clears only run-2 in the notification center.
      sources_.taskMarks.fire({
        commitId: 'commit-1',
        kind: 'attention',
        conversationId: 'conversation',
        assignmentChanged: false,
        readChanged: true,
        state: { conversationId: 'conversation', markId: null, resultRunId: 'run-2', readRevision: 1, unread: false },
      })
      await projection.whenIdle()
      expect(service.snapshot.unseenCount).toBe(1)
      expect(service.snapshot.items).toEqual([
        expect.objectContaining({ id: 'local:automation-run:run-1', attention: 'unseen' }),
        expect.objectContaining({ id: 'local:automation-run:run-2', attention: 'seen' }),
      ])

      // Manually marking the conversation unread again does not re-light the notification bell.
      sources_.taskMarks.fire({
        commitId: 'commit-2',
        kind: 'attention',
        conversationId: 'conversation',
        assignmentChanged: false,
        readChanged: true,
        state: { conversationId: 'conversation', markId: null, resultRunId: 'run-2', readRevision: 2, unread: true },
      })
      await projection.whenIdle()
      expect(service.snapshot.unseenCount).toBe(1)
      expect(service.snapshot.items.find(item => item.id === 'local:automation-run:run-2')?.attention).toBe('seen')
    }
    finally {
      await projection.dispose()
      service.dispose()
      database.close()
    }
  })
})
