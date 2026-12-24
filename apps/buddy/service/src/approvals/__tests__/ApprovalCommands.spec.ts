import type { DatabaseSync } from 'node:sqlite'
import type { ApprovalRequest } from '../ApprovalService'
import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PRODUCT_METHODS, productCommandIntents } from '../../../../shared/productProtocol/methods'
import { PRODUCT_QUERY_METHODS } from '../../../../shared/productProtocol/queries'
import { productApprovalSchema } from '../../../../shared/productProtocol/views'
import { BrowserInteractionService } from '../../browser/BrowserInteractionService'
import { CommandAdmissionService, createLocalCommandPrincipal } from '../../commands/CommandAdmissionService'
import { SqliteRunEventLog } from '../../events/SqliteRunEventLog'
import { ProductQueries } from '../../productProtocol/ProductQueries'
import { seedSqliteRun } from '../../storage/__tests__/sqliteRunFixture'
import { createApprovalRepository } from '../../storage/approvalRepository'
import { openBuddyMigrationCandidate } from '../../storage/database'
import { ApprovalService } from '../ApprovalService'

const databases: DatabaseSync[] = []
const services: ApprovalService[] = []
const logs: SqliteRunEventLog[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const service of services.splice(0)) await service.dispose().catch(() => {})
  for (const log of logs.splice(0)) await log.close().catch(() => {})
  for (const database of databases.splice(0)) {
    if (database.isOpen)
      database.close()
  }
})
function fixture(options: { onExpired?: (runId: string) => Promise<void> | void } = {}) {
  const database = openBuddyMigrationCandidate({ databasePath: ':memory:' })
  databases.push(database)
  database.exec('UPDATE storage_profile SET authority = \'sqlite\', migration_state = \'ready\'')
  seedSqliteRun(database, 'run-1')
  database.exec('UPDATE runs SET status = \'running\'')
  const log = new SqliteRunEventLog({ database })
  logs.push(log)
  const admission = new CommandAdmissionService({ database, principal: createLocalCommandPrincipal(database), sourceInstanceId: 'instance-1' })
  const repository = createApprovalRepository(database)
  const service = new ApprovalService({ repository, eventLog: log, commandAdmission: { database, admission, events: log.transactionWriter }, ...options })
  services.push(service)
  const dataGeneration = String(database.prepare('SELECT data_generation FROM storage_profile').get()!.data_generation)
  const request = (overrides: Partial<ApprovalRequest> = {}) => {
    const signal = new AbortController()
    const promise = service.request({ runId: 'run-1', toolCallId: 'tool-1', toolName: 'bash', kind: 'shell', summary: 'Run a fixture command', arguments: { command: 'printf fixture', api_key: 'secret-fixture-token' }, signal: signal.signal, ...overrides })
    void promise.catch(() => {})
    return { promise, signal }
  }
  const pending = async () => {
    await vi.waitFor(() => expect(repository.listPending()).toHaveLength(1))
    await Promise.resolve()
    return repository.listPending()[0]!
  }
  const command = (record: Awaited<ReturnType<typeof pending>>, commandId = 'command-1', decision = 'approved') => ({
    dataGeneration,
    commandId,
    expectedServiceInstanceId: 'instance-1',
    intent: { approvalId: record.id, runId: record.runId, reviewVersion: record.review!.reviewVersion, decision },
  })
  return { database, log, admission, repository, service, dataGeneration, request, pending, command }
}

describe('browser interactions', () => {
  const origin = 'https://login.example.test:8443'
  const certificate = { kind: 'certificate', origin, error: 'ERR_CERT_AUTHORITY_INVALID', fingerprint: 'AB'.repeat(32) } as const
  function setup() {
    const f = fixture()
    f.database.prepare('INSERT INTO storage_actors VALUES (?, ?, ?, ?)').run('phone', 'device', 'active', new Date().toISOString())
    const service = new BrowserInteractionService(f.service, createLocalCommandPrincipal(f.database).actorId)
    const controller = new AbortController()
    const interact = service.forTool('run-1', 'tool-1', 'lexora_browser_act', controller.signal)
    const request = { kind: 'password', requestId: randomUUID(), sessionId: randomUUID(), origin, privateMode: false } as const
    const account = { id: randomUUID(), username: 'synthetic-account' }
    return { ...f, service, approvals: f.service, controller, interact, request, account }
  }

  it('requires separate certificate consent despite an existing turn-wide grant', async () => {
    const f = setup()
    const normal = f.approvals.request({ runId: 'run-1', toolCallId: 'other', toolName: 'bash', kind: 'shell', arguments: {}, summary: 'test', signal: f.controller.signal })
    await f.approvals.resolveCommand(f.command(await f.pending(), 'normal', 'approved_for_turn'))
    expect((await normal).decision).toBe('approved_for_turn')
    const wait = f.interact({ kind: 'request', interaction: certificate }, f.controller.signal)
    const pending = await f.pending()
    expect(pending.review?.allowedDecisions).toEqual(['denied', 'approved'])
    expect(pending.payload).toMatchObject({ card: 'browser-interaction', interaction: certificate })
    expect(Date.parse(pending.review!.expiresAt) - Date.parse(pending.createdAt)).toBe(300_000)
    expect((await f.approvals.resolveCommand(f.command(pending, 'skip', 'approved_for_turn'))).receipt.decision).toBe('rejected')
    await f.approvals.resolveCommand(f.command(pending, 'trust'))
    await expect(wait).resolves.toEqual({ kind: 'approved' })
  })

  it('accepts exactly one private response without storing it or the account list in the review, events or command receipts', async () => {
    const f = setup()
    const wait = f.interact({ kind: 'request', interaction: f.request, accounts: [f.account] }, f.controller.signal)
    const pending = await f.pending()
    const target = { runId: pending.runId, approvalId: pending.id, reviewVersion: pending.review!.reviewVersion }
    expect(pending.review!.allowedDecisions).toEqual(['denied'])
    expect((await f.approvals.resolveCommand(f.command(pending, 'generic'))).receipt.decision).toBe('rejected')
    const projection = new ProductQueries(f.database, 'desktop-local', 'instance-1').read('approvals.get', { approvalId: pending.id })
    const review = productApprovalSchema.parse(projection).review!
    const { sessionId, ...visible } = f.request
    expect(JSON.parse(review.document!.text).browserInteraction).toEqual(visible)
    expect(f.service.accounts(target).accounts).toEqual([f.account])
    const reply = { kind: 'password', password: ' private-fixture-value ' } as const
    expect(PRODUCT_METHODS['browser.respondPrivate']).toMatchObject({ command: false, role: 'owner' })
    expect(PRODUCT_METHODS['browser.privateAccounts']).toMatchObject({ command: false, role: 'owner' })
    expect(productCommandIntents['approvals.resolve'].safeParse({ ...target, decision: 'approved', reply }).success).toBe(false)
    expect(f.service.respond({ ...target, reviewVersion: 'f'.repeat(64), reply }, 'phone').accepted).toBe(false)
    expect(f.service.respond({ ...target, reply: { kind: 'account', id: randomUUID() } }, 'phone').accepted).toBe(false)
    expect(f.service.respond({ ...target, reply }, 'phone').accepted).toBe(true)
    expect(f.service.respond({ ...target, reply }, 'phone').accepted).toBe(false)
    await expect(f.interact({ kind: 'local', sessionId, requestId: pending.id, accept: true }, f.controller.signal)).resolves.toEqual({ kind: 'denied' })
    await expect(wait).resolves.toEqual(reply)
    expect(f.service.accounts(target).accounts).toEqual([])
    const events = await f.log.read('run-1')
    expect(events.filter(event => event.type === 'approval.resolved')).toMatchObject([{ payload: { actorId: 'phone', status: 'approved' } }])
    const receipts = f.database.prepare('SELECT command_id FROM command_receipts').all()
    expect(receipts).toEqual([{ command_id: 'generic' }])
    const persisted = JSON.stringify([events, f.repository.findById(pending.id), projection])
    expect(persisted).not.toContain(reply.password.trim())
    expect(persisted).not.toContain(f.account.username)
    expect(persisted).not.toContain(f.account.id)
  })

  it('projects only the login intent and requires a matching private reply with explicit submission consent', async () => {
    const f = setup()
    const interaction = { ...f.request, mode: 'login', submit: true, allowReuse: true } as const
    const wait = f.interact({ kind: 'request', interaction, accounts: [f.account] }, f.controller.signal)
    const pending = await f.pending()
    const target = { runId: pending.runId, approvalId: pending.id, reviewVersion: pending.review!.reviewVersion }
    const projection = new ProductQueries(f.database, 'desktop-local', 'instance-1').read('approvals.get', { approvalId: pending.id })
    const document = productApprovalSchema.parse(projection).review!.document!.text
    const { sessionId, ...visible } = interaction
    expect(JSON.parse(document).browserInteraction).toEqual(visible)
    expect(document).not.toContain(sessionId)
    const login = { kind: 'login', username: 'login-fixture', password: 'private-login-fixture' } as const
    for (const reply of [login, { kind: 'password', password: login.password }, { kind: 'account', id: f.account.id, submit: true }, { kind: 'otp', code: '004812', submit: true }] as const)
      expect(f.service.respond({ ...target, reply }, 'phone').accepted).toBe(false)
    const response = PRODUCT_METHODS['browser.respondPrivate'].input.parse({ ...target, reply: { ...login, submit: true } })
    expect(f.service.respond(response, 'phone').accepted).toBe(true)
    await expect(wait).resolves.toEqual(response.reply)
    const stored = JSON.stringify([projection, f.repository.findById(pending.id), await f.log.read('run-1'), f.database.prepare('SELECT * FROM command_receipts').all()])
    for (const value of [login.username, login.password, f.account.id, f.account.username])
      expect(stored).not.toContain(value)
  })

  it('does not turn old password or saved-account responses into OTP or implicit reuse', async () => {
    const f = setup()
    const wait = f.interact({ kind: 'request', interaction: { ...f.request, mode: 'otp' }, accounts: [f.account] }, f.controller.signal)
    const pending = await f.pending()
    const target = { runId: pending.runId, approvalId: pending.id, reviewVersion: pending.review!.reviewVersion }
    expect(f.service.accounts(target)).toEqual({ accounts: [] })
    expect(f.service.respond({ ...target, reply: { kind: 'password', password: '004812' } }, 'phone').accepted).toBe(false)
    expect(f.service.respond({ ...target, reply: { kind: 'account', id: f.account.id, reuse: true } }, 'phone').accepted).toBe(false)
    const reply = { kind: 'otp', code: '004812' } as const
    const schema = PRODUCT_METHODS['browser.respondPrivate'].input
    expect(schema.safeParse({ ...target, reply: { ...reply, reuse: true } }).success).toBe(false)
    expect(schema.safeParse({ ...target, reply: { ...reply, code: '004\n812' } }).success).toBe(false)
    expect(f.service.respond(schema.parse({ ...target, reply }), 'phone').accepted).toBe(true)
    await expect(wait).resolves.toEqual(reply)
    expect(JSON.stringify([f.repository.findById(pending.id), await f.log.read('run-1')])).not.toContain(reply.code)
  })

  it('keeps desktop input local and blocks saved accounts for certificate exceptions', async () => {
    const f = setup()
    const wait = f.interact({ kind: 'request', interaction: { ...f.request, certificate }, accounts: [f.account] }, f.controller.signal)
    const pending = await f.pending()
    const target = { runId: pending.runId, approvalId: pending.id, reviewVersion: pending.review!.reviewVersion }
    expect(f.service.accounts(target)).toEqual({ accounts: [] })
    expect(f.service.respond({ ...target, reply: { kind: 'account', id: f.account.id } }, 'phone').accepted).toBe(false)
    const local = { kind: 'local', accept: true, requestId: f.request.requestId, sessionId: f.request.sessionId } as const
    const other = f.service.forTool('run-1', 'tool-2', 'lexora_browser_act', f.controller.signal)
    await expect(other(local, f.controller.signal)).resolves.toEqual({ kind: 'denied' })
    await expect(f.interact(local, f.controller.signal)).resolves.toEqual({ kind: 'approved' })
    await expect(wait).resolves.toEqual({ kind: 'local' })
  })

  it('rejects late private input immediately when the owning operation ends', async () => {
    const f = setup()
    const wait = f.interact({ kind: 'request', interaction: f.request }, f.controller.signal)
    const pending = await f.pending()
    f.controller.abort()
    expect(f.service.respond({ runId: pending.runId, approvalId: pending.id, reviewVersion: pending.review!.reviewVersion, reply: { kind: 'password', password: 'expired' } }, 'phone').accepted).toBe(false)
    await expect(wait).rejects.toBeDefined()
    await vi.waitFor(() => expect(f.repository.listPending()).toEqual([]))
  })
})

describe('conditional approval decisions', () => {
  it('drains an accepted persistent effect during shutdown without rewriting its receipt', async () => {
    const f = fixture()
    const gate = Promise.withResolvers<void>()
    let started = false
    let persisted = false
    const waiting = f.request({ persist: async () => {
      started = true
      expect(f.database.isTransaction).toBe(false)
      await gate.promise
      persisted = true
    } })
    const pending = await f.pending()
    const command = f.command(pending, 'persistent', 'approved_persistently')
    const accepted = await f.service.resolveCommand(command)
    expect(started).toBe(true)
    let disposed = false
    const disposal = f.service.dispose().then(() => {
      disposed = true
    })
    await expect(waiting.promise).rejects.toMatchObject({ code: 'APPROVAL_CANCELLED' })
    expect(disposed).toBe(false)
    gate.resolve()
    await disposal
    expect(persisted).toBe(true)
    expect(f.repository.findById(pending.id)).toMatchObject({ status: 'approved', resolution: 'approved_persistently' })
    expect(await f.service.resolveCommand(command)).toEqual({ created: false, receipt: accepted.receipt })
    expect((await f.log.read('run-1')).filter(event => event.type === 'approval.resolved')).toHaveLength(1)
  })

  it('keeps an NPC approval review actionable with explicit scope without exposing its private execution', async () => {
    const f = fixture()
    seedSqliteRun(f.database, 'npc')
    f.database.prepare('UPDATE runs SET execution_kind = \'npc_child\', root_run_id = \'run-1\', parent_run_id = \'run-1\', status = \'running\' WHERE id = \'npc\'').run()
    const waiting = f.request({ runId: 'npc' })
    const pending = await f.pending()
    const queries = new ProductQueries(f.database, 'desktop-local', 'instance-1')
    const projected = PRODUCT_QUERY_METHODS['approvals.get'].output.parse(queries.read('approvals.get', { approvalId: pending.id }))
    expect(projected).toMatchObject({ runId: 'npc', conversationId: 'task-1', branchId: 'branch-task-1', review: { complete: true, allowedDecisions: expect.arrayContaining(['approved']) } })
    expect(queries.read('runs.get', { runId: 'npc' })).toBeNull()
    expect(queries.read('runs.getExecutionState', { runId: 'npc' })).toBeNull()
    expect(queries.read('runs.listEvents', { runId: 'npc', limit: 100, cursor: null })).toEqual({ items: [], nextCursor: null })
    expect((await f.service.resolveCommand(f.command(pending))).receipt.decision).toBe('accepted')
    expect(await waiting.promise).toEqual({ approvalId: pending.id, decision: 'approved_once' })
  })

  it('binds full safe review to an immutable lifetime and persists the original decision before releasing its waiter', async () => {
    const f = fixture()
    const waiting = f.request()
    const pending = await f.pending()
    expect(pending.review).toMatchObject({ complete: true, contentVersion: 1, allowedDecisions: expect.arrayContaining(['denied', 'approved']) })
    expect(JSON.stringify(pending.review)).not.toContain('secret-fixture-token')
    expect(JSON.stringify(pending.review)).toContain('[redacted]')
    expect(Date.parse(pending.review!.expiresAt) - Date.parse(pending.createdAt)).toBe(30 * 60 * 1000)
    const result = await f.service.resolveCommand(f.command(pending))
    expect(result.receipt).toMatchObject({ decision: 'accepted', result: { status: 'approved', resolution: 'approved' } })
    expect(await waiting.promise).toEqual({ approvalId: pending.id, decision: 'approved_once' })
    expect(f.repository.findById(pending.id)).toMatchObject({ status: 'approved', decisionActorId: 'desktop-local', resolution: 'approved' })
    expect(await f.service.resolveCommand(f.command(pending))).toEqual({ created: false, receipt: result.receipt })
    const other = await f.service.resolveCommand(f.command(pending, 'another-command', 'denied'))
    expect(other.receipt).toMatchObject({ decision: 'rejected', errorCode: 'APPROVAL_ALREADY_RESOLVED', result: { resolution: 'approved' } })
  })

  it('rolls back approval facts and projections if the receipt fails and never releases early', async () => {
    const f = fixture()
    const waiting = f.request()
    const pending = await f.pending()
    let settled = false
    void waiting.promise.then(() => {
      settled = true
    })
    f.database.exec('CREATE TRIGGER reject_receipt BEFORE INSERT ON command_receipts BEGIN SELECT RAISE(ABORT, \'receipt unavailable\'); END')
    await expect(f.service.resolveCommand(f.command(pending))).rejects.toThrow('receipt unavailable')
    expect(settled).toBe(false)
    expect(f.repository.findById(pending.id)?.status).toBe('pending')
    expect(f.database.prepare('SELECT * FROM approval_decisions').all()).toEqual([])
    expect((await f.log.read('run-1')).filter(event => event.type === 'approval.resolved')).toEqual([])
    f.database.exec('DROP TRIGGER reject_receipt')
    await f.service.resolveCommand(f.command(pending))
    expect(await waiting.promise).toMatchObject({ decision: 'approved_once' })
  })

  it('does not release its waiter or report a missing receipt after an uncertain COMMIT', async () => {
    const f = fixture()
    const waiting = f.request()
    const pending = await f.pending()
    let released = false
    void waiting.promise.then(() => {
      released = true
    }, () => {})
    const exec = f.database.exec.bind(f.database)
    const spy = vi.spyOn(f.database, 'exec').mockImplementation((sql) => {
      exec(sql)
      if (sql === 'COMMIT')
        throw new Error('commit acknowledgement lost')
    })
    await expect(f.service.resolveCommand(f.command(pending))).rejects.toMatchObject({ code: 'COMMAND_RESULT_UNKNOWN' })
    expect(released).toBe(false)
    expect(() => f.admission.lookup({ dataGeneration: f.dataGeneration, commandId: 'command-1' })).toThrowError(expect.objectContaining({ code: 'COMMAND_RESULT_UNKNOWN' }))
    spy.mockRestore()
  })

  it('expires at the fixed deadline without revival on clock rollback and drains expiry before shutdown', async () => {
    const gate = Promise.withResolvers<void>()
    const f = fixture({ onExpired: () => gate.promise })
    const waiting = f.request()
    const pending = await f.pending()
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(pending.review!.expiresAt))
    const result = await f.service.resolveCommand(f.command(pending))
    expect(result.receipt).toMatchObject({ decision: 'rejected', errorCode: 'APPROVAL_ALREADY_RESOLVED', result: { reason: 'expired' } })
    await expect(waiting.promise).rejects.toMatchObject({ code: 'AUTOMATION_APPROVAL_EXPIRED' })
    expect(f.repository.findById(pending.id)).toMatchObject({ status: 'cancelled', cancellationReason: 'expired' })
    expect(new ProductQueries(f.database, 'phone', 'instance-1').views.approvalDecision(pending.id)).toMatchObject({ status: 'cancelled', actor: null, cancellationReason: 'expired' })
    vi.mocked(Date.now).mockReturnValue(Date.parse(pending.createdAt) - 1000)
    expect(await f.service.resolveCommand(f.command(pending))).toEqual({ created: false, receipt: result.receipt })
    expect((await f.service.resolveCommand(f.command(pending, 'new-command'))).receipt).toMatchObject({ decision: 'rejected', errorCode: 'APPROVAL_ALREADY_RESOLVED' })
    let disposed = false
    const disposal = f.service.dispose().then(() => {
      disposed = true
    })
    await setImmediate()
    expect(disposed).toBe(false)
    gate.resolve()
    await disposal
    expect(disposed).toBe(true)
  })

  it('distinguishes user denial from rejected commands and refuses obsolete review identity', async () => {
    const f = fixture()
    const waiting = f.request()
    const pending = await f.pending()
    const wrong = f.command(pending, 'wrong-review')
    wrong.intent.reviewVersion = 'a'.repeat(64)
    expect((await f.service.resolveCommand(wrong)).receipt).toMatchObject({ decision: 'rejected', errorCode: 'REVIEW_CHANGED' })
    expect((await f.service.resolveCommand(f.command(pending, 'deny', 'denied'))).receipt).toMatchObject({ decision: 'accepted', result: { status: 'denied' } })
    expect(await waiting.promise).toMatchObject({ decision: 'denied' })
  })

  it('refuses pending records without a current waiter and incomplete review approval', async () => {
    const f = fixture()
    const waiting = f.request({ arguments: { command: 'x'.repeat(1024 * 1024 + 1) } })
    const pending = await f.pending()
    expect(pending.review?.complete).toBe(false)
    expect((await f.service.resolveCommand(f.command(pending))).receipt).toMatchObject({ decision: 'rejected', errorCode: 'REVIEW_CHANGED' })
    const reconstructed = new ApprovalService({ repository: f.repository, eventLog: f.log, commandAdmission: { database: f.database, admission: f.admission, events: f.log.transactionWriter } })
    services.push(reconstructed)
    expect((await reconstructed.resolveCommand(f.command(pending, 'no-waiter', 'denied'))).receipt).toMatchObject({ decision: 'rejected', errorCode: 'RESOURCE_UNAVAILABLE' })
    await f.service.resolveCommand(f.command(pending, 'deny-large', 'denied'))
    expect(await waiting.promise).toMatchObject({ decision: 'denied' })
  })

  it('restricts persistent authorization effects to the trusted local actor and applies them after commit', async () => {
    const f = fixture()
    let persisted = false
    const waiting = f.request({ persist: async () => {
      expect(f.database.isTransaction).toBe(false)
      expect(f.database.prepare('SELECT decision FROM command_receipts WHERE command_id = ?').get('local-command')?.decision).toBe('accepted')
      persisted = true
    } })
    const pending = await f.pending()
    f.database.exec('INSERT INTO storage_actors VALUES (\'remote\', \'device\', \'active\', \'2026-11-07T00:00:00.000Z\')')
    const remote = new CommandAdmissionService({ database: f.database, sourceInstanceId: 'instance-1', principal: { actorId: 'remote', assertAuthenticated() {} } })
    expect((await f.service.resolveCommand(f.command(pending, 'remote-command', 'approved_persistently'), remote)).receipt).toMatchObject({ decision: 'rejected', errorCode: 'REVIEW_CHANGED', result: { reason: 'local_authorization_required' } })
    expect(persisted).toBe(false)
    await f.service.resolveCommand(f.command(pending, 'local-command', 'approved_persistently'))
    expect(await waiting.promise).toMatchObject({ decision: 'approved_persistently' })
    expect(persisted).toBe(true)
  })
})
