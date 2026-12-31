import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openMigrationFixtureDatabase } from '../../storage/__tests__/migrationFixture'
import { openBuddyDatabase } from '../../storage/database'
import { BUDDY_SCHEMA_MIGRATIONS } from '../../storage/schema'
import { createInterruptedToolEvidenceReader } from '../interruptedToolEvidence'
import { MutationCoordinator } from '../MutationCoordinator'
import { createMutationEvidenceRepository } from '../mutationEvidenceRepository'
import { createMutationRepository } from '../mutationRepository'

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
const signal = new AbortController().signal

function setup(database: DatabaseSync) {
  const repository = createMutationRepository(database)
  const evidence = createMutationEvidenceRepository(database)
  const mutations = new MutationCoordinator({ repository, evidence })
  cleanups.push(() => mutations.dispose())
  return { repository, evidence, mutations }
}

async function memoryFixture() {
  const database = openBuddyDatabase({ databasePath: ':memory:' })
  cleanups.push(() => database.close())
  return { database, ...setup(database) }
}

async function hazard(mutations: MutationCoordinator, invocationId = 'old', runId = 'old-run') {
  const lease = await mutations.acquire({ invocationId, runId, lifetime: 'external', claims: [{ kind: 'host' }], signal })
  mutations.recordOwnedProcessSettlement({ invocationId, processId: JSON.stringify({ kind: 'sandbox-dispatch', requestId: invocationId }), settlement: 'unknown' })
  lease.markHazard('OWNED_PROCESS_CLEANUP_UNCONFIRMED')
  await mutations.waitForSettlements()
}

function seedRequestedWaiver(database: DatabaseSync, invocationId: string) {
  database.prepare(`INSERT INTO run_mutation_evidence (invocation_id, kind, outcome, reason, actor, created_at)
    VALUES (?, 'waived', 'requested', 'USER_ACCEPTED_RISK', 'user', ?)`).run(invocationId, '2026-10-01T00:00:00.000Z')
}

describe('durable mutation recovery decisions', () => {
  it('migrates six legacy records and keeps a waiver distinct from process release after reopening twice', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mutation-recovery-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const databasePath = join(root, 'buddy.sqlite3')
    let database = openMigrationFixtureDatabase(databasePath)
    for (const migration of BUDDY_SCHEMA_MIGRATIONS.filter(migration => migration.version <= 30))
      database.exec(migration.sql)
    const now = '2026-10-01T00:00:00.000Z'
    for (let index = 0; index < 6; index++) {
      const id = `legacy-${index}`
      database.prepare('INSERT INTO run_mutation_leases (invocation_id, run_id, segment_id, claims_json, lifetime, status, reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, id, id, JSON.stringify([{ kind: 'tree', canonicalPath: join(root, id) }]), 'external', 'hazard', 'OWNED_PROCESS_CLEANUP_UNCONFIRMED', now, now)
      const process = index === 5 ? { kind: 'sandbox-dispatch', requestId: randomUUID() } : { kind: 'native-shell', platform: 'win32', pid: index + 1, startTime: '1', nonce: randomUUID() }
      database.prepare('INSERT INTO run_mutation_processes (invocation_id, process_id, settlement, updated_at) VALUES (?, ?, ?, ?)').run(id, JSON.stringify(process), 'unknown', now)
    }
    database.exec('PRAGMA user_version = 30')
    database.close()
    database = openBuddyDatabase({ databasePath })
    let f = setup(database)
    expect(f.repository.listUnreleased()).toHaveLength(6)
    seedRequestedWaiver(database, 'legacy-0')
    await f.mutations.initialize()
    await f.mutations.waitForSettlements()
    expect(database.prepare('SELECT count(*) AS count FROM run_mutation_processes WHERE settlement = \'unknown\'').get()).toEqual({ count: 6 })
    expect(database.prepare('SELECT count(*) AS count FROM run_mutation_evidence WHERE kind = \'waived\' AND outcome = \'applied\' AND actor = \'user\'').get()).toEqual({ count: 1 })
    await f.mutations.dispose()
    database.close()
    database = openBuddyDatabase({ databasePath })
    cleanups.push(() => database.close())
    f = setup(database)
    await f.mutations.initialize()
    await f.mutations.waitForSettlements()
    expect(f.mutations.getHazards().map(item => item.invocationId).sort()).toEqual(['legacy-1', 'legacy-2', 'legacy-3', 'legacy-4', 'legacy-5'])
    expect(database.prepare('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' })
    expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    const next = await f.mutations.acquire({ invocationId: 'next', runId: 'next', lifetime: 'runtime', claims: [{ kind: 'host' }], signal })
    next.release()
  })

  it('resumes only the recorded decision after native protection release fails', async () => {
    const f = await memoryFixture()
    let fail = true
    const resources = {
      acquire: async () => {},
      reconcile: async () => {},
      release: async (_id: string, protectedState: boolean) => {
        if (!protectedState && fail)
          throw new Error('NATIVE_RELEASE_FAILED')
      },
    }
    const first = new MutationCoordinator({ repository: f.repository, evidence: f.evidence, resources })
    cleanups.push(() => first.dispose())
    await hazard(first)
    seedRequestedWaiver(f.database, 'old')
    await expect(first.resumeRecovery('old')).rejects.toThrow('NATIVE_RELEASE_FAILED')
    expect(first.getHazards()).toHaveLength(1)
    expect(f.evidence.decision('old')).toMatchObject({ kind: 'waived', outcome: 'requested' })
    await first.dispose()
    fail = false
    const restored = new MutationCoordinator({ repository: f.repository, evidence: f.evidence, resources })
    cleanups.push(() => restored.dispose())
    await restored.initialize()
    await restored.waitForSettlements()
    expect(restored.getHazards()).toEqual([])
    expect(f.evidence.decision('old')).toMatchObject({ kind: 'waived', outcome: 'applied' })
    expect(f.database.prepare('SELECT settlement FROM run_mutation_processes').get()).toEqual({ settlement: 'unknown' })
  })

  it('waits for a live owner and admits the next task without associating an old unknown effect', async () => {
    const f = await memoryFixture()
    const root = join(tmpdir(), 'mutation-overlap', 'shared')
    const old = await f.mutations.acquire({ invocationId: 'old', runId: 'old-run', lifetime: 'external', claims: [{ kind: 'tree', canonicalPath: root }], signal })
    f.mutations.recordOwnedProcessSettlement({ invocationId: 'old', processId: 'unverified-owner', settlement: 'unknown' })
    const input = { runId: 'next-run', lifetime: 'runtime' as const, claims: [{ kind: 'file' as const, canonicalPath: join(root, 'note.txt') }], signal }
    const pending = f.mutations.acquire({ ...input, invocationId: 'next' })
    const controller = new AbortController()
    const cancelled = f.mutations.acquire({ ...input, runId: 'unrelated-run', invocationId: 'cancelled', signal: controller.signal })
    const rejected = expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
    controller.abort()
    await rejected
    const unrelated = await f.mutations.acquire({ ...input, runId: 'unrelated-run', invocationId: 'unrelated', claims: [{ kind: 'file', canonicalPath: join(`${root}-other`, 'note.txt') }] })
    unrelated.release()
    expect(f.mutations.getRunState('next-run')).toMatchObject({ active: 0, pending: 1 })
    old.markHazard('OWNED_PROCESS_CLEANUP_UNCONFIRMED')
    const next = await pending
    expect(f.mutations.getRunState('next-run')).toMatchObject({ active: 1, pending: 0 })
    next.release()
    const repeated = await f.mutations.acquire({ ...input, invocationId: 'next-repeat' })
    repeated.release()
    expect(f.evidence.latest('old')).toBeNull()
    expect(f.database.prepare('SELECT * FROM run_mutation_evidence WHERE related_run_id IS NOT NULL').all()).toEqual([])
    expect(f.mutations.getOwnedProcesses('old')).toEqual([{ processId: 'unverified-owner', settlement: 'unknown' }])
  })

  it('preserves legacy overlap and blocked associations across reopen and independent writes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mutation-overlap-reopen-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const databasePath = join(root, 'buddy.sqlite3')
    let database = openBuddyDatabase({ databasePath })
    cleanups.push(() => database.close())
    let f = setup(database)
    await hazard(f.mutations)
    const insert = database.prepare(`INSERT INTO run_mutation_evidence (invocation_id, kind, outcome, reason, actor, related_run_id, created_at)
      VALUES ('old', 'observed', 'unknown', ?, 'system', ?, ?)`)
    for (const [reason, runId] of [['RESOURCE_OVERLAP', 'next-run'], ['WRITE_BLOCKED', 'unrelated-run']] as const)
      insert.run(reason, runId, '2026-10-01T00:00:00.000Z')
    const before = database.prepare('SELECT * FROM run_mutation_evidence ORDER BY sequence').all()
    expect(before.map(row => row.reason)).toEqual(['RESOURCE_OVERLAP', 'WRITE_BLOCKED'])
    await f.mutations.dispose()
    database.close()
    database = openBuddyDatabase({ databasePath })
    f = setup(database)
    const next = await f.mutations.acquire({ invocationId: 'next', runId: 'new-run', lifetime: 'runtime', claims: [{ kind: 'host' }], signal })
    next.release()
    expect(database.prepare('SELECT * FROM run_mutation_evidence ORDER BY sequence').all()).toEqual(before)
    expect(f.mutations.getInvocationSettlement('old')).toBe('unknown')
  })

  it('atomically binds launch authorization and never rolls it back to prepared', async () => {
    const f = await memoryFixture()
    const executionId = randomUUID()
    const dispatchId = randomUUID()
    const lease = await f.mutations.acquire({ invocationId: 'run', runId: 'run', lifetime: 'external', claims: [{ kind: 'host' }], signal })
    const record = { invocationId: 'run', processId: 'dispatch', settlement: 'pending' as const, executionId, dispatchId }
    f.mutations.recordOwnedProcessSettlement({ ...record, launchState: 'prepared' })
    f.mutations.recordOwnedProcessSettlement({ ...record, processId: 'identity', launchState: 'authorized' })
    expect(() => f.mutations.recordOwnedProcessSettlement({ ...record, processId: 'second-launch', launchState: 'authorized' })).toThrow('MUTATION_EXECUTION_CONFLICT')
    f.mutations.recordOwnedProcessSettlement({ ...record, launchState: 'prepared' })
    expect(f.database.prepare('SELECT launch_state FROM run_mutation_executions').get()).toEqual({ launch_state: 'authorized' })
    expect(() => f.mutations.recordOwnedProcessSettlement({ ...record, processId: 'wrong', dispatchId: randomUUID(), launchState: 'authorized' })).toThrow('MUTATION_EXECUTION_CONFLICT')
    expect(f.mutations.getOwnedProcesses('run').some(process => process.processId === 'wrong')).toBe(false)
    f.mutations.recordOwnedProcessSettlement({ ...record, processId: 'identity', settlement: 'released', launchState: 'settled' })
    expect(() => f.mutations.recordOwnedProcessSettlement({ ...record, processId: 'late-start', launchState: 'authorized' })).toThrow('MUTATION_EXECUTION_CONFLICT')
    lease.markHazard('OWNED_PROCESS_CLEANUP_UNCONFIRMED')
    await f.mutations.waitForSettlements()
  })

  it('requires the exact prepared dispatch and rejects stale seals and late launch attempts', async () => {
    const f = await memoryFixture()
    const invocationId = 'run'
    const lease = await f.mutations.acquire({ invocationId, runId: 'run', lifetime: 'external', claims: [], signal })
    const identity = { kind: 'sandbox-dispatch', platform: 'win32', version: 3, requestId: randomUUID(), executionId: randomUUID(), dispatchId: randomUUID() }
    const record = { invocationId, processId: JSON.stringify(identity), executionId: identity.executionId, dispatchId: identity.dispatchId }
    const rejection = { ...record, settlement: 'released', launchState: 'settled', notStarted: { requestId: identity.requestId, code: 'SANDBOX_UNAVAILABLE' } } as const
    expect(f.mutations.recordOwnedProcessSettlement(rejection)).toBe(false)
    f.mutations.recordOwnedProcessSettlement({ ...record, settlement: 'pending', launchState: 'prepared' })
    for (const mismatch of [{ executionId: randomUUID() }, { dispatchId: randomUUID() }, { notStarted: { ...rejection.notStarted, requestId: randomUUID() } }])
      expect(() => f.mutations.recordOwnedProcessSettlement({ ...rejection, ...mismatch })).toThrow('MUTATION_EXECUTION_CONFLICT')
    expect(f.database.prepare('SELECT launch_state FROM run_mutation_executions').get()).toEqual({ launch_state: 'prepared' })
    expect(f.mutations.recordOwnedProcessSettlement(rejection)).toBe(true)
    expect(f.mutations.recordOwnedProcessSettlement(rejection)).toBe(false)
    for (const launchState of ['prepared', 'authorized'] as const)
      expect(() => f.mutations.recordOwnedProcessSettlement({ ...record, processId: 'late', settlement: 'pending', launchState })).toThrow('MUTATION_EXECUTION_CONFLICT')
    expect(f.database.prepare('SELECT kind, outcome FROM run_mutation_evidence').all()).toEqual([{ kind: 'constructive', outcome: 'applied' }])
    await lease.release()
  })

  it.each(['prepared', 'authorized'] as const)('refuses a seal after an inner %s record even if that process did not return a result', async (launchState) => {
    const f = await memoryFixture()
    const lease = await f.mutations.acquire({ invocationId: 'run', runId: 'run', lifetime: 'external', claims: [], signal })
    const identity = { kind: 'sandbox-dispatch', platform: 'win32', version: 3, requestId: randomUUID(), executionId: randomUUID(), dispatchId: randomUUID() }
    const record = { invocationId: 'run', processId: JSON.stringify(identity), executionId: identity.executionId, dispatchId: identity.dispatchId }
    f.mutations.recordOwnedProcessSettlement({ ...record, settlement: 'pending', launchState: 'prepared' })
    f.mutations.recordOwnedProcessSettlement({ ...record, processId: JSON.stringify({ ...identity, kind: 'native-shell-dispatch' }), settlement: 'pending', launchState })
    expect(() => f.mutations.recordOwnedProcessSettlement({ ...record, settlement: 'released', launchState: 'settled', notStarted: { requestId: identity.requestId, code: 'SANDBOX_UNAVAILABLE' } })).toThrow('MUTATION_EXECUTION_CONFLICT')
    expect(f.database.prepare('SELECT kind FROM run_mutation_evidence').all()).toEqual([])
    await lease.markHazard('OWNED_PROCESS_CLEANUP_UNCONFIRMED')
  })

  it('recovers committed rejections without treating bare Windows or macOS dispatches like the sealed Linux v3 protocol', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dispatch-recovery-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const databasePath = join(root, 'buddy.sqlite3')
    let database = openBuddyDatabase({ databasePath })
    cleanups.push(() => database.close())
    const repository = createMutationRepository(database)
    for (const id of ['win32', 'darwin', 'linux', 'rejected']) {
      const identity = { kind: 'sandbox-dispatch', platform: id === 'rejected' ? 'win32' : id, version: 3, requestId: randomUUID(), executionId: randomUUID(), dispatchId: randomUUID() }
      const processId = JSON.stringify(identity)
      repository.createLease({ invocationId: id, runId: id, lifetime: 'external', claims: [], segmentId: id }, { toolCallId: id, toolName: 'lexora_shell' })
      repository.recordProcess(id, processId, 'pending', { ...identity, launchState: 'prepared' })
      if (id === 'rejected') {
        repository.recordProcess(id, processId, 'released', { ...identity, launchState: 'settled', notStarted: { requestId: identity.requestId, code: 'SANDBOX_UNAVAILABLE' } })
        // Runtime interrupted after committing the proof but before closing the lease.
        continue
      }
      repository.recordProcess(id, processId, 'unknown', { ...identity, launchState: 'settled' })
      repository.settle(id, 'hazard', 'OWNED_PROCESS_CLEANUP_UNCONFIRMED')
    }
    database.close()
    database = openBuddyDatabase({ databasePath })
    const restored = setup(database)
    await restored.mutations.initialize()
    await restored.mutations.waitForSettlements()
    expect(restored.mutations.getHazards().map(hazard => hazard.invocationId).sort()).toEqual(['darwin', 'win32'])
    const read = createInterruptedToolEvidenceReader(database)
    expect(read('rejected').calls).toMatchObject([{ execution: 'not-started', sandboxCode: 'SANDBOX_UNAVAILABLE' }])
    expect(read('linux').calls).toMatchObject([{ execution: 'not-started' }])
    for (const id of ['win32', 'darwin'])
      expect(read(id).calls).toMatchObject([{ execution: 'unknown', process: 'settlement-unconfirmed' }])
  })

  it('keeps verified recovery requested until native protection has actually settled after restart', async () => {
    const f = await memoryFixture()
    await hazard(f.mutations)
    f.database.prepare('UPDATE run_mutation_processes SET settlement = \'released\'').run()
    f.evidence.append({ invocationId: 'old', kind: 'quiesced', outcome: 'requested', actor: 'system', reason: 'PROCESS_RELEASE_CONFIRMED' })
    const restored = new MutationCoordinator({ repository: f.repository, evidence: f.evidence, resources: {
      acquire: async () => {},
      reconcile: async () => {},
      release: async () => {
        expect(f.repository.isReleased('old')).toBe(false)
        expect(f.evidence.decision('old')).toMatchObject({ outcome: 'requested' })
      },
    } })
    cleanups.push(() => restored.dispose())
    expect(restored.getHazards()).toHaveLength(1)
    await restored.initialize()
    await restored.waitForSettlements()
    expect(restored.getHazards()).toEqual([])
    expect(f.evidence.decision('old')).toMatchObject({ kind: 'quiesced', outcome: 'applied' })
  })
})
