import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { openMigrationFixtureDatabase } from '../../storage/__tests__/migrationFixture'
import { createConversationRepository } from '../../storage/conversationRepository'
import { openBuddyDatabase, openBuddyMigrationCandidate } from '../../storage/database'
import { createRunRepository } from '../../storage/runRepository'
import { BUDDY_SCHEMA_MIGRATIONS } from '../../storage/schema'
import { createInterruptedToolEvidenceReader } from '../interruptedToolEvidence'
import { createMutationRepository } from '../mutationRepository'

const now = '2026-06-10T00:00:00.000Z'
const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach(cleanup => cleanup()))

function fixture() {
  const database = openBuddyDatabase({ databasePath: ':memory:' })
  cleanups.push(() => database.close())
  const conversations = createConversationRepository(database)
  const config = { approvalPolicy: 'policy', executionProfile: 'workspace_write' } as const
  conversations.create({ id: 'conversation', branchId: 'branch', spaceId: null, title: 'Task', createdAt: now, ...config })
  conversations.createMessage({ id: 'message', conversationId: 'conversation', branchId: 'branch', role: 'user', runId: null, createdAt: now, content: { text: 'Task' } })
  const runs = createRunRepository(database)
  for (const id of ['run', 'other'])
    runs.create({ id, conversationId: 'conversation', branchId: 'branch', triggeringMessageId: 'message', provider: 'fixture', model: 'fixture', purpose: 'chat', status: 'cancelled', startedAt: now, completedAt: now, piSessionFile: null, ...config })
  const repo = createMutationRepository(database)
  const insert = database.prepare('INSERT INTO run_events(run_id,sequence,event_type,payload_json,created_at) VALUES (?,?,?,?,?)')
  let seq = 0
  const event = (type: string, toolCallId: string, toolName: string, extra: Record<string, unknown> = {}, runId = 'run') => insert.run(runId, ++seq, type, JSON.stringify({ toolCallId, toolName, ...extra }), now)
  const lease = (id: string | null, name = 'bash', runId = 'run') => {
    const invocationId = randomUUID()
    repo.createLease({ runId, invocationId, segmentId: 'segment', claims: [{ kind: 'host' }], lifetime: 'external' }, id ? { toolCallId: id, toolName: name } : undefined)
    return invocationId
  }
  const dispatch = (invocationId: string) => {
    const identity = { kind: 'sandbox-dispatch', platform: 'win32', version: 3, requestId: randomUUID(), executionId: randomUUID(), dispatchId: randomUUID() }
    const processId = JSON.stringify(identity)
    repo.recordProcess(invocationId, processId, 'pending', { ...identity, launchState: 'prepared' })
    const reject = () => repo.recordProcess(invocationId, processId, 'released', { ...identity, launchState: 'settled', notStarted: { requestId: identity.requestId, code: 'SANDBOX_DIRECTORY_CHANGED' } })
    return { identity, processId, reject }
  }
  return { database, repo, lease, event, dispatch, read: createInterruptedToolEvidenceReader(database) }
}

it('retains released and event-only calls, scopes identities to the original run and only exposes whitelisted clues', () => {
  const { read, repo, lease, event } = fixture()
  event('tool.started', 'shell', 'bash', { presentation: { card: 'terminal', command: 'secret command', path: 'fabricated' } })
  const id = lease('shell')
  repo.recordProcess(id, 'private-native-identity', 'released')
  repo.settle(id, 'released', null)
  event('tool.phase', 'shell', 'bash', { timing: { phase: 'preparing', executionBasis: 'backend' } })
  event('tool.started', 'file', 'write', { presentation: { card: 'diff', path: 'output/note.txt', diff: 'private content' } })
  event('tool.phase', 'in-sandbox', 'lexora_shell', { timing: { phase: 'executing', executionBasis: 'backend' } })
  event('tool.phase', 'native', 'lexora_host_shell', { timing: { phase: 'executing', executionBasis: 'dispatch' } })
  event('tool.denied', 'denied', 'edit', { denialCode: 'APPROVAL_DENIED' })
  event('tool.completed', 'file', 'write', {}, 'other')
  lease(null, 'bash', 'other')
  const evidence = read('run')
  expect(evidence).toMatchObject({ hasUnattributed: false, truncated: false })
  expect(evidence.calls).toEqual([
    { toolCallId: 'denied', toolName: 'edit', paths: [], execution: 'not-started', process: 'none-recorded' },
    { toolCallId: 'native', toolName: 'lexora_host_shell', paths: [], execution: 'dispatch-observed', process: 'none-recorded' },
    { toolCallId: 'in-sandbox', toolName: 'lexora_shell', paths: [], execution: 'backend-started', process: 'none-recorded' },
    { toolCallId: 'file', toolName: 'write', paths: ['output/note.txt'], execution: 'unknown', process: 'none-recorded' },
    { toolCallId: 'shell', toolName: 'bash', paths: [], execution: 'unknown', process: 'release-confirmed' },
  ])
  expect(read('other')).toEqual({ hasUnattributed: true, calls: [], recorded: [], truncated: false })
})

it('matches receipts to occurrences, not to a globally reused ID, and never borrows a previous native process or path', () => {
  const { read, event, lease, repo } = fixture()
  event('tool.preparing', 'id', 'write', { presentation: { card: 'diff', path: 'first.txt' } })
  const first = lease('id', 'write')
  repo.recordProcess(first, 'unrelated-first', 'unknown')
  event('tool.completed', 'id', 'write', { isError: true })
  expect(read('run')).toMatchObject({ calls: [], recorded: [{ toolCallId: 'id', toolName: 'write', isError: true, paths: ['first.txt'], receiptSequence: 2 }] })
  event('tool.started', 'id', 'write', { presentation: { card: 'diff', path: 'second.txt' } })
  lease('id', 'write')
  event('tool.completed', 'id', 'edit')
  expect(read('run')).toEqual({ truncated: true, hasUnattributed: false, recorded: [], calls: [{ toolName: 'write', toolCallId: 'id', execution: 'unknown', paths: ['second.txt'], process: 'none-recorded' }] })
})

it('exposes bounded literal boolean receipts, not inferred results, raw commands or output', () => {
  const { event, read } = fixture()
  event('tool.completed', 'bad-type', 'bash', { isError: 0 })
  for (let i = 0; i < 9; i++)
    event('tool.completed', `receipt-${i}`, 'write', { isError: i === 7, presentation: { card: 'diff', path: `file-${i}`, diff: 'private diff' }, output: 'private content' })
  event('tool.completed', 'shell', 'bash', { isError: false, presentation: { card: 'terminal', command: 'secret', path: 'fabricated' } })
  const summary = read('run')
  expect(summary.calls).toEqual([])
  expect(summary.truncated).toBe(true)
  expect(summary.recorded).toHaveLength(8)
  expect(summary.recorded.slice(0, 3)).toEqual([
    { toolCallId: 'shell', toolName: 'bash', isError: false, receiptSequence: 11, paths: [] },
    { toolCallId: 'receipt-8', toolName: 'write', isError: false, receiptSequence: 10, paths: ['file-8'] },
    { toolCallId: 'receipt-7', toolName: 'write', isError: true, receiptSequence: 9, paths: ['file-7'] },
  ])
  event('tool.completed', 'invalid', 'read', { isError: 'false' })
  expect(read('run').recorded).toEqual(summary.recorded)
})

it('does not attribute one receipt to two overlapping occurrences of a recycled ID', () => {
  const { event, read } = fixture()
  for (const path of ['first', 'second'])
    event('tool.preparing', 'same', 'edit', { presentation: { card: 'diff', path } })
  event('tool.completed', 'same', 'edit')
  expect(read('run')).toEqual({ truncated: true, hasUnattributed: false, recorded: [], calls: [{ toolCallId: 'same', toolName: 'edit', execution: 'unknown', paths: [], process: 'none-recorded' }] })
  event('tool.completed', 'same', 'edit')
  expect(read('run').calls).toEqual([])
})

it('uses exact legacy capture-to-lease linkage but never guesses where an unlinked old lease belongs', () => {
  const { read, repo, lease, database, event } = fixture()
  const captured = lease(null)
  database.prepare(`INSERT INTO run_change_invocations(id, run_id, segment_id, tool_call_id, tool_name, status, created_at)
    VALUES (?, 'run', 'segment', 'old', 'edit', 'partial', ?)`).run(captured, now)
  database.prepare(`INSERT INTO run_change_sets(id,run_id,conversation_id,coverage,status,file_count,created_at,updated_at)
    VALUES ('run','run','conversation','partial','capturing',0,?,?)`).run(now, now)
  database.prepare(`INSERT INTO run_file_change_captures(id,change_set_id,sequence,tool_call_id,tool_name,relative_path,canonical_path,invocation_id,before_kind,status,created_at)
    VALUES ('capture','run',1,'old','edit','notes/old.txt','/private/device/root/notes/old.txt',?,'missing','pending',?)`).run(captured, now)
  repo.recordProcess(captured, 'private', 'pending')
  lease(null)
  event('tool.started', 'another', 'edit')
  const evidence = read('run')
  expect(evidence.hasUnattributed).toBe(true)
  expect(evidence.calls).toEqual([
    { toolName: 'edit', toolCallId: 'another', execution: 'unknown', paths: [], process: 'none-recorded' },
    { toolName: 'edit', toolCallId: 'old', execution: 'unknown', paths: ['notes/old.txt'], process: 'settlement-unconfirmed' },
  ])
})

it('keeps a sealed Linux outer dispatch distinct from ordinary release, and declines whole-call proof after a second invocation', () => {
  const { read, repo, lease, event } = fixture()
  event('tool.started', 'one', 'bash')
  const id = lease('one')
  const identity = { kind: 'sandbox-dispatch', platform: 'linux', version: 3, requestId: randomUUID(), executionId: randomUUID(), dispatchId: randomUUID() }
  const processId = JSON.stringify(identity)
  repo.recordProcess(id, processId, 'pending', { ...identity, launchState: 'prepared' })
  repo.recordProcess(id, processId, 'unknown', { ...identity, launchState: 'settled' })
  expect(repo.releaseUnstartedLinuxSandboxDispatch(id, processId)).toBe(true)
  repo.settle(id, 'released', null)
  expect(read('run').calls).toMatchObject([{ execution: 'not-started', process: 'release-confirmed' }])
  lease('one')
  expect(read('run').calls).toMatchObject([{ execution: 'unknown' }])
})

it('separates a proven preparation failure from a started tool error and an unverified error receipt', () => {
  const { read, lease, event, dispatch } = fixture()
  event('tool.started', 'rejected', 'powershell')
  dispatch(lease('rejected', 'powershell')).reject()
  event('tool.completed', 'rejected', 'powershell', { isError: true })
  event('tool.phase', 'executed', 'lexora_shell', { timing: { phase: 'executing', executionBasis: 'backend' } })
  event('tool.completed', 'executed', 'lexora_shell', { isError: true })
  event('tool.completed', 'unknown', 'bash', { isError: true, notStarted: true, code: 'SANDBOX_DIRECTORY_CHANGED', output: 'private' })
  const facts = read('run')
  expect(facts.calls).toEqual([])
  expect(facts.recorded).toMatchObject([
    { toolCallId: 'unknown', execution: 'unknown', isError: true },
    { toolCallId: 'executed', execution: 'backend-started', isError: true },
    { toolCallId: 'rejected', execution: 'not-started', sandboxCode: 'SANDBOX_DIRECTORY_CHANGED', process: 'release-confirmed', isError: true },
  ])
  expect(facts.recorded[0]).not.toHaveProperty('sandboxCode')
  expect(JSON.stringify(facts)).not.toContain('private')
})

it('does not extend an earlier rejection to another dispatch or a later occurrence of the same call ID', () => {
  const { read, repo, lease, event, dispatch } = fixture()
  event('tool.started', 'shell', 'bash')
  const id = lease('shell')
  dispatch(id).reject()
  expect(read('run').calls).toMatchObject([{ execution: 'not-started' }])
  const next = dispatch(id)
  repo.recordProcess(id, next.processId, 'released', { ...next.identity, launchState: 'settled' })
  expect(read('run').calls).toMatchObject([{ execution: 'unknown', process: 'release-confirmed' }])
  event('tool.phase', 'shell', 'bash', { timing: { phase: 'executing', executionBasis: 'backend' } })
  expect(read('run').calls).toMatchObject([{ execution: 'backend-started' }])
  event('tool.completed', 'shell', 'bash', { isError: true })
  event('tool.started', 'shell', 'bash')
  expect(read('run').calls).toMatchObject([{ execution: 'unknown', process: 'none-recorded' }])
})

it.each(['unrelated process', 'mismatched dispatch', 'unanchored lease', 'execution phase'])('does not project an unbound seal over %s', (condition) => {
  const { database, read, lease, event, dispatch } = fixture()
  event('tool.started', 'shell', 'bash')
  dispatch(lease('shell')).reject()
  if (condition === 'unrelated process')
    database.prepare('UPDATE run_mutation_evidence SET process_id = ?').run('other')
  if (condition === 'mismatched dispatch')
    database.prepare('UPDATE run_mutation_executions SET dispatch_id = ?').run(randomUUID())
  if (condition === 'unanchored lease')
    database.exec('UPDATE run_mutation_leases SET tool_call_sequence = NULL, tool_call_id = NULL, tool_name = NULL')
  if (condition === 'execution phase')
    event('tool.phase', 'shell', 'bash', { timing: { phase: 'executing', executionBasis: 'dispatch' } })
  const [call] = read('run').calls
  expect(call?.execution).toBe(condition === 'execution phase' ? 'dispatch-observed' : 'unknown')
  expect(call).not.toHaveProperty('sandboxCode')
})

it.each([42, 43])('adds nullable call linkage to a v%s database without guessing old identities or rewriting their process/audit evidence', (version) => {
  const dir = mkdtempSync(join(tmpdir(), 'mutation-call-link-'))
  const databasePath = join(dir, 'buddy.sqlite3')
  const old = openMigrationFixtureDatabase(databasePath)
  try {
    for (const migration of BUDDY_SCHEMA_MIGRATIONS.filter(migration => migration.version <= version)) old.exec(migration.sql)
    old.exec(`PRAGMA user_version = ${version}`)
    old.prepare(`INSERT INTO run_mutation_leases(invocation_id,run_id,segment_id,claims_json,status,created_at,updated_at)
      VALUES ('lease','old-run','segment','[]','released',?,?)`).run(now, now)
    old.prepare(`INSERT INTO run_mutation_processes VALUES ('lease','old-process','unknown',?)`).run(now)
    old.prepare(`INSERT INTO run_mutation_evidence(invocation_id,kind,outcome,reason,actor,created_at) VALUES ('lease','waived','requested','USER_ACCEPTED_RISK','user',?)`).run(now)
    old.close()
    const openDatabase = version === 42 ? openBuddyDatabase : openBuddyMigrationCandidate
    for (let i = 0; i < 2; i++) {
      const db = openDatabase({ databasePath })
      try {
        expect(db.prepare(`SELECT tool_call_id,tool_name,tool_call_sequence,updated_at FROM run_mutation_leases`).get()).toEqual({ tool_call_id: null, tool_name: null, tool_call_sequence: null, updated_at: now })
        expect(db.prepare('SELECT process_id,settlement,updated_at FROM run_mutation_processes').get()).toEqual({ process_id: 'old-process', settlement: 'unknown', updated_at: now })
        expect(db.prepare('SELECT kind,outcome FROM run_mutation_evidence').get()).toEqual({ kind: 'waived', outcome: 'requested' })
        expect(createInterruptedToolEvidenceReader(db)('old-run')).toEqual({ hasUnattributed: true, calls: [], recorded: [], truncated: false })
      }
      finally { db.close() }
    }
  }
  finally {
    if (old.isOpen)
      old.close()
    rmSync(dir, { force: true, recursive: true })
  }
})

it('does not promote preflight denial or retained evidence into certainty across a truncated history', () => {
  const { event, read } = fixture()
  event('tool.phase', 'reused', 'write', { timing: { phase: 'executing', executionBasis: 'tool' } })
  for (let i = 0; i < 2049; i++) event('tool.completed', `${i}`, 'read')
  event('tool.denied', 'reused', 'write', { denialCode: 'APPROVAL_DENIED' })
  expect(read('run')).toMatchObject({ truncated: true, calls: [{ toolCallId: 'reused', execution: 'unknown' }] })
})
