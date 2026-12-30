import type { DatabaseSync } from 'node:sqlite'
import type { AutomationModelTarget } from '../../../../shared/automation'
import type { DeliveryChangeKind, DeliveryRecord, ListDeliveries, SaveDeliveryRule } from '../../../../shared/delivery/deliveryApi'
import type { MessageChannelPort } from '../../../../shared/messageChannels/messageChannelApi'
import type { RunSqlReconciliation } from '../../runs/RunLifecycleService'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Temporal } from '../../../../shared/automation/temporal'
import { Emitter } from '../../../../shared/events/Emitter'
import { ServiceHost } from '../../../../shared/lifecycle/ServiceHost'
import { AutomationService } from '../../automations/AutomationService'
import { AutomationTurnService } from '../../automations/AutomationTurnService'
import { SqliteRunEventWriter } from '../../events/SqliteRunEventWriter'
import { createAutomationRepositories } from '../../storage/automationRepository'
import { createAutomationTurnRepository } from '../../storage/automationTurnRepository'
import { openBuddyDatabase, openBuddySqliteDatabase } from '../../storage/database'
import { createDeliveryRepository } from '../../storage/deliveryRepository'
import { withTransaction } from '../../storage/transaction'
import { startDeliveryService } from '../startDeliveryService'

const now = '2026-08-24T00:00:00.000Z'
const pinned = { mode: 'pinned', providerId: 'fixture', modelId: 'fixture', reasoning: null } as const
const target = { targetId: 'one', bindingId: 'first' }
const other = { targetId: 'two', bindingId: 'second' }
const base = { enabled: true, content: 'status', expectedRevision: null, targets: [target] } as const
function globalRule(trigger: DeliveryRecord['trigger'] = 'completed'): SaveDeliveryRule {
  return { ...base, targets: [target], scope: 'global', trigger }
}
const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse())
    await dispose()
})

function root(db: DatabaseSync, id: string) {
  db.prepare('INSERT INTO conversations(id, active_branch_id, created_at, updated_at) VALUES (?, ?, ?, ?)').run(`task-${id}`, `branch-${id}`, now, now)
  db.prepare('INSERT INTO conversation_branches(id, conversation_id, created_at) VALUES (?, ?, ?)').run(`branch-${id}`, `task-${id}`, now)
  db.prepare(`INSERT INTO messages (id, conversation_id, branch_id, role, content_json, created_at) VALUES (?, ?, ?, 'user', ?, ?)`)
    .run(`input-${id}`, `task-${id}`, `branch-${id}`, '{"text":"Private input"}', now)
  db.prepare(`INSERT INTO runs(id, conversation_id, branch_id, triggering_message_id, provider, model, purpose, status, started_at)
    VALUES (?, ?, ?, ?, 'fixture', 'fixture', 'chat', 'running', ?)`).run(id, `task-${id}`, `branch-${id}`, `input-${id}`, now)
}

async function fixture({ databasePath = ':memory:', paused = false, legacy = false } = {}) {
  const db = (legacy ? openBuddyDatabase : openBuddySqliteDatabase)({ databasePath })
  const host = new ServiceHost()
  const writer = legacy ? undefined : new SqliteRunEventWriter(db)
  const reconcile = new Emitter<RunSqlReconciliation>(() => {})
  const channels = new Emitter<void>(() => {})
  const changes: DeliveryChangeKind[] = []
  const automations = new AutomationService({ clock: { now: () => Temporal.Instant.from(now) }, repositories: createAutomationRepositories(db) })
  const turns = new AutomationTurnService(createAutomationTurnRepository(db))
  const send = vi.fn<MessageChannelPort['send']>().mockResolvedValue({ status: 'accepted' })
  const resolve = vi.fn<MessageChannelPort['resolveTargets']>(async ({ targets }) => targets.map(ref => ({ ...ref, connectionId: 'local', name: 'receiver' })))
  async function close() {
    await host.stop()
    writer?.dispose()
    turns.dispose()
    automations.dispose()
    reconcile.dispose()
    channels.dispose()
    if (db.isOpen)
      db.close()
  }
  cleanup.push(close)
  const service = await startDeliveryService(host, {
    database: db,
    messageChannels: { resolveTargets: resolve, send, subscribeChanged: listener => channels.event(listener).dispose },
    automationService: automations,
    automationTurns: turns,
    eventLog: { onDidCommit: writer?.onDidCommit ?? (() => ({ dispose() {} })) },
    runLifecycleService: { onDidReconcile: reconcile.event },
    notifyChanged: kind => changes.push(kind),
    record: () => {},
  })
  if (!paused)
    service.resume()
  const append = (runId: string, type: string, payload: unknown = {}) => writer!.append({ runId, type, payload, createdAt: now })
  const request = (runId: string, id: string) => append(runId, 'approval.requested', {
    id,
    runId,
    toolCallId: `command-${id}`,
    kind: 'shell',
    status: 'pending',
    summary: 'Private approval',
    payload: { card: 'shell', toolName: 'bash', command: 'private command', allowForTurn: false },
    createdAt: now,
    resolvedAt: null,
  })
  const list = async (input: ListDeliveries = {}) => (await service.listDeliveries(input)).items
  async function settled(count: number) {
    await vi.waitFor(async () => {
      const rows = await list()
      expect(rows).toHaveLength(count)
      expect(rows.every(item => item.status !== 'queued' && item.status !== 'sending')).toBe(true)
    }, { interval: 5 })
    return list()
  }
  const addAutomation = (id: string, model: AutomationModelTarget = { mode: 'default' }) => automations.create({
    requestId: `create-${id}`,
    draft: {
      name: id,
      prompt: 'Private prompt',
      spaceId: null,
      executionProfile: 'workspace_write',
      model,
      timing: { activeFrom: null, activeUntil: null, schedule: { cadence: 'daily', kind: 'calendar', localTime: '09:30' }, timezone: 'Asia/Shanghai' },
    },
  })
  function lease(id: string) {
    expect(automations.leaseQueued({ now, leaseExpiresAt: '2026-08-24T00:01:00.000Z', limit: 1, owner: 'scheduler' })[0]?.id).toBe(id)
  }
  function bind(occurrenceId: string, runId: string) {
    lease(occurrenceId)
    const result = turns.bind({
      occurrenceId,
      runId,
      branchId: `branch-${runId}`,
      conversationId: `task-${runId}`,
      messageId: `input-${runId}`,
      model: 'fixture',
      provider: 'fixture',
      leaseOwner: 'scheduler',
      boundAt: now,
      reasoning: null,
      executionContext: null,
      contextWindow: null,
      maxTokens: null,
      spaceId: null,
    })
    expect(result.kind).toBe('bound')
    append(runId, 'run.started')
  }
  return { db, service, send, resolve, close, channels, changes, reconcile, append, request, list, settled, automations, addAutomation, lease, bind }
}

describe('core message delivery', () => {
  it('leaves v42 and unused profiles idle, and never replays old completions on first authorization', async () => {
    const legacy = await fixture({ legacy: true })
    expect(await legacy.list()).toEqual([])
    await expect(async () => legacy.service.saveRule(globalRule())).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE' })
    const f = await fixture()
    const observers = () => f.db.prepare(`SELECT name FROM sqlite_temp_schema WHERE name LIKE 'delivery_%'`).all()
    root(f.db, 'old')
    f.append('old', 'run.completed')
    await setImmediate()
    expect(observers()).toHaveLength(0)
    expect(f.resolve).not.toHaveBeenCalled()
    const saved = await f.service.saveRule(globalRule())
    expect(await f.list()).toEqual([])
    expect(f.send).not.toHaveBeenCalled()
    await f.service.removeRule({ ruleId: saved.ruleId, expectedRevision: 1 })
    expect(observers()).toHaveLength(0)
  })

  it('rolls back with the root fact; chooses the explicit scope once per target and pages by stable key', async () => {
    const f = await fixture()
    root(f.db, 'chat')
    await f.service.saveRule({ ...globalRule(), targets: [target, other] })
    const run = { ...base, scope: 'run', runId: 'chat', trigger: 'completed', targets: [target] } as const
    await f.service.saveRule({ ...run, targets: [target] })
    expect(() => withTransaction(f.db, () => {
      f.append('chat', 'run.completed')
      throw new Error('rollback')
    })).toThrow('rollback')
    expect(await f.list()).toEqual([])
    f.append('chat', 'run.completed')
    f.reconcile.fire({ runId: 'chat', conversationId: 'task-chat', branchId: 'branch-chat', status: 'completed', completedAt: now, errorCode: null })
    const rows = await f.settled(2)
    expect(rows.find(row => row.target.targetId === target.targetId)?.scope).toBe('run')
    expect(rows.find(row => row.target.targetId === other.targetId)?.scope).toBe('global')
    expect(f.send).toHaveBeenCalledTimes(2)
    const first = await f.service.listDeliveries({ runId: 'chat', limit: 1 })
    expect(await f.list({ runId: 'chat', limit: 1, cursor: first.nextCursor! })).toEqual(rows.slice(1))
    expect(f.send.mock.calls.map(([message]) => message.text)).toEqual(['任务已完成。', '任务已完成。'])
  })

  it('never routes child or maintenance completions through the ordinary root rule', async () => {
    const f = await fixture()
    root(f.db, 'parent')
    await f.service.saveRule(globalRule())
    f.db.prepare(`INSERT INTO runs(id, conversation_id, branch_id, triggering_message_id, provider, model, purpose, status, started_at, execution_kind, root_run_id, parent_run_id)
      VALUES ('child', 'task-parent', 'branch-parent', 'input-parent', 'fixture', 'fixture', 'chat', 'running', ?, 'npc_child', 'parent', 'parent'),
        ('maintenance', 'task-parent', 'branch-parent', 'input-parent', 'fixture', 'fixture', 'conversation.compaction', 'running', ?, 'maintenance', NULL, NULL)`).run(now, now)
    await expect(f.service.saveRule({ ...base, scope: 'run', runId: 'child', trigger: 'completed', targets: [target] })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    f.append('child', 'run.completed')
    f.append('maintenance', 'run.completed')
    f.append('parent', 'run.completed')
    expect(await f.settled(1)).toMatchObject([{ runId: 'parent', status: 'accepted' }])
  })

  it('sends only the public final response; no private input, implicit truncation or fallback when an answer is missing', async () => {
    const f = await fixture()
    for (const runId of ['answer', 'preview', 'oversized', 'empty']) {
      root(f.db, runId)
      const content = runId === 'preview' ? 'preview' : 'result'
      await f.service.saveRule({ ...base, targets: [target], scope: 'run', runId, trigger: 'completed', content })
      f.append(runId, 'run.started')
      if (runId !== 'empty') {
        const text = runId === 'answer' ? 'Public reply' : '文'.repeat(4097)
        f.append(runId, 'message.completed', { messageId: `answer-${runId}`, role: 'assistant', content: { text }, stopReason: 'completed' })
      }
      f.append(runId, 'run.completed')
    }
    const rows = await f.settled(4)
    expect(rows.find(r => r.runId === 'oversized')).toMatchObject({ code: 'RESULT_TOO_LONG', status: 'failed' })
    expect(rows.find(r => r.runId === 'empty')).toMatchObject({ code: 'RESULT_UNAVAILABLE', status: 'failed' })
    expect(f.send.mock.calls.map(([m]) => m.text).sort()).toEqual(['Public reply', `【回复预览】\n${'文'.repeat(240)}…`].sort())
    expect(JSON.stringify(rows)).not.toContain('Public reply')
  })

  it('consumes one-shot grants on terminal states, while retaining authority for an explicit retry', async () => {
    const f = await fixture()
    for (const runId of ['once', 'cancelled']) {
      root(f.db, runId)
      await f.service.saveRule({ ...base, targets: [target], scope: 'run', runId, trigger: 'completed' })
    }
    f.send.mockResolvedValueOnce({ status: 'failed' })
    f.append('cancelled', 'run.cancelled')
    f.append('once', 'run.completed')
    const [job] = await f.settled(1)
    expect(job).toMatchObject({ status: 'failed', retryable: true })
    expect(await f.service.listRules({})).toEqual([])
    expect(f.db.prepare(`SELECT name FROM sqlite_temp_schema WHERE name LIKE 'delivery_%'`).all()).toHaveLength(0)
    await f.service.retry({ deliveryId: job!.deliveryId, expectedAttempt: 1 })
    expect((await f.settled(1))[0]).toMatchObject({ status: 'accepted', attempt: 2, retryable: false })
  })

  it('drains 16 targets in groups of at most four, notifying rule consumption separately from receipts', async () => {
    const f = await fixture()
    root(f.db, 'fanout')
    const targets = Array.from({ length: 16 }, (_, i) => ({ targetId: `recipient-${i}`, bindingId: `binding-${i}` }))
    let active = 0
    let peak = 0
    f.send.mockImplementation(async () => {
      const overloaded = ++active > 4
      peak = Math.max(peak, active)
      await setImmediate()
      active--
      return { status: overloaded ? 'blocked' : 'accepted' }
    })
    await f.service.saveRule({ ...base, targets, scope: 'run', runId: 'fanout', trigger: 'completed' })
    expect(f.changes).toEqual(['rules'])
    f.append('fanout', 'run.completed')
    expect(f.changes).toEqual(['rules', 'rules'])
    const rows = await f.settled(16)
    expect(peak).toBe(4)
    expect(rows.every(row => row.status === 'accepted' && row.attempt === 1)).toBe(true)
    expect(new Set(f.send.mock.calls.map(([item]) => item.target.targetId))).toEqual(new Set(targets.map(ref => ref.targetId)))
    await vi.waitFor(() => expect(f.changes).toEqual(['rules', 'rules', 'records']), { interval: 5 })
  })

  it('projects retry eligibility against current approval and rule revision without changing historical receipts', async () => {
    const f = await fixture()
    const rule = await f.service.saveRule(globalRule('approval'))
    root(f.db, 'chat')
    f.send.mockResolvedValue({ status: 'unknown' })
    f.request('chat', 'a')
    f.request('chat', 'b')
    expect((await f.settled(2)).every(item => item.retryable)).toBe(true)
    const offset = f.changes.length
    f.append('chat', 'approval.resolved', { id: 'a', status: 'approved', resolvedAt: now })
    expect(f.changes.slice(offset)).toEqual(['records'])
    expect((await f.list()).filter(item => item.retryable)).toHaveLength(1)
    await f.service.saveRule({ ...globalRule('approval'), ruleId: rule.ruleId, expectedRevision: 1 })
    expect(f.changes.slice(-2)).toEqual(['rules', 'records'])
    expect((await f.list()).every(item => item.status === 'unknown' && !item.retryable)).toBe(true)
    const [stale] = await f.list({ limit: 1 })
    await expect(async () => f.service.retry({ deliveryId: stale!.deliveryId, expectedAttempt: 1, confirmDuplicateRisk: true })).rejects.toMatchObject({ code: 'AUTOMATION_CONFLICT' })
  })

  it('invalidates retry history with automation deletion, including when the rule itself disappears', async () => {
    const f = await fixture()
    const a = f.addAutomation('delete')
    await f.service.saveRule({ ...base, targets: [target], scope: 'automation', trigger: 'completed', automationId: a.id, automationRevision: a.revision, includeManual: true })
    f.send.mockResolvedValue({ status: 'unknown' })
    const input = { automationId: a.id, expectedRevision: a.revision }
    const occurrence = f.automations.runNow({ ...input, requestId: 'manual' }).occurrence
    f.bind(occurrence.id, 'manual')
    f.append('manual', 'run.completed')
    expect(await f.settled(1)).toMatchObject([{ status: 'unknown', retryable: true }])
    const offset = f.changes.length
    f.automations.delete({ ...input, requestId: 'delete' })
    expect(f.changes.slice(offset)).toEqual(['rules', 'records'])
    expect(await f.service.listRules({})).toEqual([])
    expect(await f.list()).toMatchObject([{ status: 'unknown', retryable: false }])
  })

  it('keeps unresolved jobs queued across a host outage without starving other targets or retrying unknown submissions', async () => {
    const f = await fixture()
    root(f.db, 'chat')
    await f.service.saveRule({ ...globalRule(), targets: [target, other] })
    let online = false
    f.resolve.mockImplementation(async ({ targets: [ref] }) => {
      if (!online && ref!.targetId === target.targetId)
        throw new Error('not connected')
      return [{ ...ref!, connectionId: 'local', name: 'receiver' }]
    })
    f.send.mockRejectedValueOnce(new Error('post-submit transport error'))
    f.append('chat', 'run.completed')
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(1), { interval: 5 })
    expect((await f.list()).find(row => row.target.targetId === target.targetId)).toMatchObject({ status: 'queued', attempt: 0 })
    online = true
    f.channels.fire()
    expect((await f.settled(2)).map(item => item.status).sort()).toEqual(['accepted', 'unknown'])
    expect(f.send.mock.calls.map(([item]) => item.target)).toEqual([other, target])
  })

  it('rechecks the exact binding and CAS after async resolution; revocation cannot redirect or unpause old jobs', async () => {
    const f = await fixture()
    root(f.db, 'chat')
    const saved = await f.service.saveRule(globalRule())
    await expect(f.service.saveRule(globalRule())).rejects.toMatchObject({ code: 'AUTOMATION_CONFLICT' })
    const gate = Promise.withResolvers<Awaited<ReturnType<MessageChannelPort['resolveTargets']>>>()
    f.resolve.mockImplementationOnce(() => gate.promise)
    f.append('chat', 'run.completed')
    await setImmediate()
    const edit = { ...globalRule(), targets: [other], ruleId: saved.ruleId, expectedRevision: saved.revision }
    await f.service.saveRule(edit)
    await expect(f.service.saveRule(edit)).rejects.toMatchObject({ code: 'AUTOMATION_CONFLICT' })
    gate.resolve([{ ...target, connectionId: 'local', name: 'receiver' }])
    root(f.db, 'next')
    f.resolve.mockResolvedValueOnce([{ ...other, bindingId: 'replacement', connectionId: 'local', name: 'receiver' }])
    f.append('next', 'run.completed')
    await f.settled(2)
    expect((await f.list({ runId: 'chat' }))[0]).toMatchObject({ status: 'cancelled', target })
    const blocked = (await f.list({ runId: 'next' }))[0]!
    expect(blocked).toMatchObject({ status: 'blocked', target: other })
    await expect(async () => f.service.retry({ deliveryId: blocked.deliveryId, expectedAttempt: 1 })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    expect(f.send).not.toHaveBeenCalled()
  })

  it('freezes scheduled occurrences, excludes manual by default and classifies timeout instead of an ordinary cancellation', async () => {
    const f = await fixture()
    const a = f.addAutomation('daily')
    const policy = { ...base, targets: [target], scope: 'automation' as const, automationId: a.id, automationRevision: 1 }
    await f.service.saveRule({ ...policy, trigger: 'completed' })
    await f.service.saveRule({ ...policy, trigger: 'failed', includeManual: true })
    await f.service.saveRule(globalRule())
    const scheduled = f.automations.claimScheduled({ automationId: a.id, coalescedMissedCount: 0, expectedRevision: 1, scheduledFor: a.nextRunAt! })!
    f.bind(scheduled.id, 'scheduled')
    f.append('scheduled', 'run.completed')
    const manual = (id: string) => f.automations.runNow({ requestId: id, automationId: a.id, expectedRevision: 1 }).occurrence
    f.bind(manual('manual1').id, 'manual1')
    f.append('manual1', 'run.completed')
    const timeout = manual('manual2')
    f.bind(timeout.id, 'manual2')
    f.append('manual2', 'run.cancelled', { errorCode: 'AUTOMATION_RUN_TIMEOUT' })
    f.bind(manual('manual3').id, 'manual3')
    f.append('manual3', 'run.cancelled', { errorCode: 'RUN_CANCELLED' })
    await f.settled(2)
    expect(await f.list({ occurrenceId: scheduled.id })).toMatchObject([{ status: 'accepted', scope: 'automation', runId: 'scheduled' }])
    expect(await f.list({ occurrenceId: timeout.id })).toMatchObject([{ trigger: 'failed', status: 'accepted', runId: 'manual2' }])
    expect(f.send.mock.calls.map(([m]) => m.text)).toContain('自动化任务已超时。')
  })

  it('reports an expired approval only after the automation run actually terminates', async () => {
    const f = await fixture()
    const a = f.addAutomation('timeout')
    await f.service.saveRule({ ...base, targets: [target], scope: 'automation', trigger: 'failed', automationId: a.id, automationRevision: 1 })
    const scheduled = f.automations.claimScheduled({ automationId: a.id, coalescedMissedCount: 0, expectedRevision: 1, scheduledFor: a.nextRunAt! })!
    f.bind(scheduled.id, 'expired')
    f.request('expired', 'approval-expired')
    f.append('expired', 'approval.resolved', { id: 'approval-expired', status: 'cancelled', cancellationReason: 'expired', resolvedAt: now })
    await setImmediate()
    expect(await f.list()).toEqual([])
    expect(f.send).not.toHaveBeenCalled()
    f.append('expired', 'run.cancelled', { errorCode: 'AUTOMATION_APPROVAL_EXPIRED' })
    expect(await f.settled(1)).toMatchObject([{ occurrenceId: scheduled.id, trigger: 'failed', status: 'accepted' }])
    expect(f.send.mock.calls[0]![0].text).toBe('自动化任务审批已超时。')
  })

  it.each(['paused', 'blocked'])('requires current consent and includeManual for a %s automation without resuming it', async (state) => {
    const f = await fixture()
    const a = f.addAutomation(state, pinned)
    const policy = { ...base, targets: [target], scope: 'automation' as const, trigger: 'completed' as const, automationId: a.id, automationRevision: a.revision, content: 'result' as const }
    const saved = await f.service.saveRule({ ...policy, includeManual: true })
    const current = state === 'paused'
      ? f.automations.pause({ requestId: 'pause', automationId: a.id, expectedRevision: a.revision })
      : f.automations.blockPinnedModel(pinned.providerId, pinned.modelId)[0]!
    const run = (id: string) => {
      const o = f.automations.runNow({ requestId: id, automationId: a.id, expectedRevision: current.revision }).occurrence
      f.bind(o.id, id)
      f.append(id, 'message.completed', { messageId: `answer-${id}`, role: 'assistant', content: { text: `Result: ${id}` }, stopReason: 'completed' })
      f.append(id, 'run.completed')
    }
    run('before-review')
    const update = { ...policy, ruleId: saved.ruleId, automationRevision: current.revision }
    const reviewed = await f.service.saveRule({ ...update, expectedRevision: saved.revision })
    run('without-manual')
    const disabled = await f.service.saveRule({ ...update, expectedRevision: reviewed.revision, includeManual: true, enabled: false })
    run('disabled')
    await f.service.saveRule({ ...update, expectedRevision: disabled.revision, includeManual: true })
    run('with-manual')
    expect(await f.settled(1)).toMatchObject([{ runId: 'with-manual', status: 'accepted' }])
    expect(f.send.mock.calls.map(([message]) => message.text)).toEqual(['Result: with-manual'])
    expect(f.automations.get(a.id)).toMatchObject({ status: state, revision: current.revision, nextRunAt: null })
  })

  it('never sends a scheduled result or an unbound manual skip through a blocked definition', async () => {
    const f = await fixture()
    const a = f.addAutomation('blocked', pinned)
    const policy = { ...base, targets: [target], scope: 'automation' as const, automationId: a.id, includeManual: true }
    await f.service.saveRule({ ...policy, trigger: 'completed', automationRevision: a.revision })
    const claim = { automationId: a.id, scheduledFor: a.nextRunAt!, coalescedMissedCount: 0 }
    const scheduled = f.automations.claimScheduled({ ...claim, expectedRevision: a.revision })!
    f.bind(scheduled.id, 'scheduled')
    f.append('scheduled', 'run.completed')
    const blocked = f.automations.blockPinnedModel(pinned.providerId, pinned.modelId)[0]!
    expect(await f.settled(1)).toMatchObject([{ runId: 'scheduled', status: 'cancelled' }])
    expect(f.automations.claimScheduled({ ...claim, expectedRevision: blocked.revision })).toBeNull()
    await f.service.saveRule({ ...policy, trigger: 'failed', automationRevision: blocked.revision })
    const manual = f.automations.runNow({ requestId: 'skipped', automationId: a.id, expectedRevision: blocked.revision }).occurrence
    f.lease(manual.id)
    f.automations.finishQueued({ id: manual.id, leaseOwner: 'scheduler', status: 'skipped', errorCode: 'AUTOMATION_ACTOR_UNAVAILABLE' })
    expect((await f.settled(2)).find(row => row.occurrenceId === manual.id)).toMatchObject({ status: 'cancelled', attempt: 0 })
    expect(f.send).not.toHaveBeenCalled()
  })

  it('never applies a new rule to an existing occurrence or sends a stale definition after a change in preflight', async () => {
    const f = await fixture()
    const a = f.addAutomation('edit')
    const policy = { ...base, targets: [target], scope: 'automation' as const, trigger: 'completed' as const, includeManual: true, automationId: a.id, automationRevision: 1 }
    const rule = await f.service.saveRule(policy)
    const manual = (id: string) => f.automations.runNow({ requestId: id, automationId: a.id, expectedRevision: 1 }).occurrence
    const old = manual('old-run')
    await f.service.saveRule({ ...policy, ruleId: rule.ruleId, expectedRevision: 1, targets: [other] })
    f.bind(old.id, 'old')
    f.append('old', 'run.completed')
    expect(await f.list({ occurrenceId: old.id })).toEqual([])
    const fresh = manual('new-run')
    f.bind(fresh.id, 'new')
    const gate = Promise.withResolvers<Awaited<ReturnType<MessageChannelPort['resolveTargets']>>>()
    f.resolve.mockImplementationOnce(() => gate.promise)
    f.append('new', 'run.completed')
    await setImmediate()
    const signal = f.resolve.mock.calls.at(-1)![1]!
    f.automations.pause({ requestId: 'pause', automationId: a.id, expectedRevision: 1 })
    gate.resolve([{ ...other, connectionId: 'local', name: 'target' }])
    expect(signal.aborted).toBe(true)
    expect(await f.settled(1)).toMatchObject([{ occurrenceId: fresh.id, target: other, status: 'cancelled' }])
    expect(f.send).not.toHaveBeenCalled()
    await expect(f.service.saveRule({ ...policy, ruleId: rule.ruleId, expectedRevision: 2 })).rejects.toMatchObject({ code: 'AUTOMATION_CONFLICT' })
  })

  it('records a directly skipped scheduled occurrence without a run; manual replay does not create another job', async () => {
    const f = await fixture()
    const a = f.addAutomation('direct')
    await f.service.saveRule({ ...base, targets: [target], trigger: 'failed', scope: 'automation', automationId: a.id, automationRevision: 1, includeManual: true })
    const request = { automationId: a.id, expectedRevision: 1, requestId: 'manual' }
    const manual = f.automations.runNow(request)
    expect(f.automations.runNow(request).occurrence.id).toBe(manual.occurrence.id)
    f.bind(manual.occurrence.id, 'original')
    const skipped = f.automations.claimScheduled({ automationId: a.id, coalescedMissedCount: 0, expectedRevision: 1, scheduledFor: a.nextRunAt! })!
    expect(skipped.status).toBe('skipped')
    f.append('original', 'run.failed', { errorCode: 'RUNTIME_RESTARTED' })
    expect((await f.settled(2)).every(item => item.status === 'accepted')).toBe(true)
    expect(await f.list({ occurrenceId: skipped.id })).toMatchObject([{ trigger: 'failed', scope: 'automation' }])
    expect(await f.list({ occurrenceId: manual.occurrence.id })).toMatchObject([{ runId: 'original', trigger: 'failed' }])
  })

  it('captures skipped and standalone blocked once, without leaking a manual failure through the definition change', async () => {
    const f = await fixture()
    for (const id of ['scheduled', 'manual', 'standalone']) {
      const a = f.addAutomation(id)
      await f.service.saveRule({ ...base, targets: [target], trigger: 'failed', scope: 'automation', automationId: a.id, automationRevision: a.revision })
      const block = { automationId: a.id, expectedRevision: 1, reason: 'AUTOMATION_SPACE_UNAVAILABLE' as const }
      if (id === 'standalone') {
        f.automations.block(block)
        continue
      }
      const occurrence = id === 'scheduled'
        ? f.automations.claimScheduled({ automationId: a.id, coalescedMissedCount: 0, expectedRevision: 1, scheduledFor: a.nextRunAt! })!
        : f.automations.runNow({ requestId: id, automationId: a.id, expectedRevision: 1 }).occurrence
      f.lease(occurrence.id)
      f.automations.finishQueuedAndBlock({ ...block, id: occurrence.id, leaseOwner: 'scheduler' })
      expect(await f.list({ occurrenceId: occurrence.id })).toHaveLength(id === 'scheduled' ? 1 : 0)
    }
    expect((await f.settled(2)).every(record => record.status === 'accepted' && !record.runId)).toBe(true)
    expect(f.send.mock.calls.map(([m]) => m.text).sort()).toEqual(['自动化任务已跳过。', '自动化任务已阻止。'].sort())
  })

  it('delivers only live approval status including the automation occurrence, never tool details or resolved requests', async () => {
    const f = await fixture()
    await f.service.saveRule(globalRule('approval'))
    const a = f.addAutomation('review')
    const occurrence = f.automations.runNow({ requestId: 'manual', automationId: a.id, expectedRevision: 1 }).occurrence
    f.bind(occurrence.id, 'run')
    f.request('run', 'first')
    f.append('run', 'approval.resolved', { id: 'first', status: 'approved', resolvedAt: now })
    f.request('run', 'second')
    await f.settled(2)
    const records = await f.list({ occurrenceId: occurrence.id })
    expect(records.map(item => item.status).sort()).toEqual(['accepted', 'cancelled'])
    expect(f.send).toHaveBeenCalledTimes(1)
    expect(f.send.mock.calls[0]![0]).toMatchObject({ title: '', text: '有一项操作等待审批。' })
  })

  it('aborts an approval during target resolution and never reissues it after reconnection', async () => {
    const f = await fixture()
    await f.service.saveRule(globalRule('approval'))
    root(f.db, 'chat')
    const gate = Promise.withResolvers<Awaited<ReturnType<MessageChannelPort['resolveTargets']>>>()
    f.resolve.mockImplementationOnce(() => gate.promise)
    f.request('chat', 'approval')
    await setImmediate()
    const signal = f.resolve.mock.calls.at(-1)![1]!
    f.append('chat', 'approval.resolved', { id: 'approval', status: 'denied', resolvedAt: now })
    gate.resolve([{ ...target, connectionId: 'local', name: 'receiver' }])
    f.channels.fire()
    expect(signal.aborted).toBe(true)
    expect(await f.settled(1)).toMatchObject([{ status: 'cancelled' }])
    expect(f.send).not.toHaveBeenCalled()
  })

  it('cancels subsequent batches too when a task is quickly archived and restored', async () => {
    const f = await fixture({ paused: true })
    const archive = new Emitter<string>(() => {})
    const unused = { onDidCommit: () => ({ dispose() {} }) }
    f.service.resume({ lifecycle: unused, archive: { onDidChange: archive.event }, metadata: unused, turns: unused })
    root(f.db, 'restore')
    const targets = Array.from({ length: 6 }, (_, i) => ({ targetId: `recipient-${i}`, bindingId: `binding-${i}` }))
    const release = Promise.withResolvers<void>()
    f.send.mockImplementation(async (_, signal) => {
      await release.promise
      signal?.throwIfAborted()
      return { status: 'accepted' }
    })
    await f.service.saveRule({ ...base, targets, scope: 'run', runId: 'restore', trigger: 'completed' })
    f.append('restore', 'run.completed')
    try {
      await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(4), { interval: 5 })
      const update = f.db.prepare(`UPDATE conversations SET archived_at = ? WHERE id = 'task-restore'`)
      update.run(now)
      archive.fire('task-restore')
      update.run(null)
      archive.fire('task-restore')
    }
    finally { release.resolve() }
    const rows = await f.settled(6)
    expect(rows.filter(item => item.status === 'cancelled' && item.attempt === 0)).toHaveLength(2)
    expect(rows.filter(item => item.status === 'unknown' && item.attempt === 1)).toHaveLength(4)
    expect(f.send).toHaveBeenCalledTimes(4)
  })

  it.each(['rule', 'definition', 'approval', 'automation-approval'])('aborts a claimed message on %s revocation without overwriting an unknown submission', async (change) => {
    const f = await fixture()
    const release = Promise.withResolvers<void>()
    f.send.mockImplementationOnce(async (_, signal) => {
      await release.promise
      signal?.throwIfAborted()
      return { status: 'accepted' }
    })
    let revoke: () => unknown
    if (change === 'definition' || change === 'automation-approval') {
      const a = f.addAutomation('definition')
      await f.service.saveRule(change === 'definition'
        ? { ...base, targets: [target], scope: 'automation', trigger: 'completed', automationId: a.id, automationRevision: 1, includeManual: true }
        : globalRule('approval'))
      const occurrence = f.automations.runNow({ requestId: 'manual', automationId: a.id, expectedRevision: 1 }).occurrence
      f.bind(occurrence.id, 'manual')
      if (change === 'definition')
        f.append('manual', 'run.completed')
      else
        f.request('manual', 'approval')
      revoke = () => f.automations.pause({ requestId: 'pause', automationId: a.id, expectedRevision: a.revision })
    }
    else if (change === 'approval') {
      root(f.db, 'chat')
      await f.service.saveRule(globalRule('approval'))
      f.request('chat', 'approval')
      revoke = () => f.append('chat', 'approval.resolved', { id: 'approval', status: 'approved', resolvedAt: now })
    }
    else {
      root(f.db, 'chat')
      const rule = await f.service.saveRule({ ...base, targets: [target], scope: 'run', runId: 'chat', trigger: 'completed' })
      f.append('chat', 'run.completed')
      revoke = () => f.service.removeRule({ ruleId: rule.ruleId, expectedRevision: rule.revision })
    }
    try {
      await vi.waitFor(() => expect(f.send).toHaveBeenCalledOnce(), { interval: 5 })
      await revoke()
      expect(f.send.mock.calls[0]![1]!.aborted).toBe(true)
    }
    finally { release.resolve() }
    expect(await f.settled(1)).toMatchObject([{ status: 'unknown', retryable: false }])
  })

  it('recovers only durable queued work after restart, never replays uncertain sends without explicit acknowledgement', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lexora-delivery-'))
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
    const databasePath = join(directory, 'test.sqlite3')
    const first = await fixture({ databasePath, paused: true })
    await first.service.saveRule(globalRule('failed'))
    for (const id of ['a', 'b']) {
      root(first.db, id)
      first.append(id, 'run.failed', { errorCode: 'RUNTIME_RESTARTED', errorMessage: 'private detail' })
    }
    const repo = createDeliveryRepository(first.db)
    const staged = repo.claim(repo.queued()[0]!)!.item
    expect(first.send).not.toHaveBeenCalled()
    await first.close()
    const f = await fixture({ databasePath })
    const rows = await f.settled(2)
    expect(rows.find(item => item.deliveryId === staged.deliveryId)?.status).toBe('unknown')
    expect(f.send).toHaveBeenCalledTimes(1)
    const retry = { deliveryId: staged.deliveryId, expectedAttempt: 1 }
    await expect(async () => f.service.retry(retry)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    f.send.mockResolvedValueOnce({ status: 'failed', code: 'CHANNEL_FAILED' })
    await f.service.retry({ ...retry, confirmDuplicateRisk: true })
    await f.settled(2)
    await expect(async () => f.service.retry({ ...retry, confirmDuplicateRisk: true })).rejects.toMatchObject({ code: 'AUTOMATION_CONFLICT' })
    await f.service.retry({ ...retry, expectedAttempt: 2 })
    expect((await f.settled(2)).every(item => item.status === 'accepted')).toBe(true)
    expect(f.send.mock.calls.at(-1)![0]).toMatchObject({ target, createdAt: staged.createdAt, attempt: 3, text: '任务执行失败。' })
  })

  it('stops queued work on deletion and generation replacement, even if no event was observed', async () => {
    const f = await fixture({ paused: true })
    await f.service.saveRule(globalRule())
    root(f.db, 'deleted')
    f.append('deleted', 'run.completed')
    f.db.prepare('UPDATE conversations SET deleted_at = ? WHERE id = ?').run(now, 'task-deleted')
    f.service.resume()
    expect((await f.settled(1))[0]?.status).toBe('cancelled')
    root(f.db, 'prior')
    f.append('prior', 'run.completed')
    f.db.exec(`UPDATE storage_profile SET data_generation = 'different' WHERE id = 1`)
    await setImmediate()
    expect(await f.list()).toEqual([])
    expect(await f.service.listRules({})).toEqual([])
    expect(f.send).not.toHaveBeenCalled()
  })
})
