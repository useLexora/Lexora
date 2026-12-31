import type { DatabaseSync } from 'node:sqlite'
import type { SandboxDispatchRejection, SandboxRejectionCode } from '../../../shared/permissions/shellSandbox'
import type { MutationClaim, MutationIdentity, MutationLifetime } from './MutationCoordinator'
import { z } from 'zod'
import { sandboxRejectionCodeSchema } from '../../../shared/permissions/shellSandbox'
import { OPERATING_SYSTEM } from '../../../shared/platform/identifiers'
import { withTransaction } from '../storage/database'

export const UNSTARTED_LINUX_DISPATCH = 'LINUX_V3_DISPATCH_SEALED_BEFORE_NATIVE_PREPARATION'
export const SANDBOX_REJECTION_REASON = {
  SANDBOX_UNAVAILABLE: 'SANDBOX_UNAVAILABLE_BEFORE_LAUNCH',
  SANDBOX_BUSY: 'SANDBOX_BUSY_BEFORE_LAUNCH',
  SANDBOX_DIRECTORY_CHANGED: 'SANDBOX_DIRECTORY_CHANGED_BEFORE_LAUNCH',
} satisfies Record<SandboxRejectionCode, string>

export type OwnedProcessSettlement = 'pending' | 'released' | 'unknown'

export interface MutationExecutionUpdate {
  executionId?: string
  dispatchId?: string
  launchState?: 'prepared' | 'authorized' | 'settled'
  notStarted?: SandboxDispatchRejection
}

export interface StoredMutation extends MutationIdentity {
  segmentId: string
  lifetime: MutationLifetime
  claims: readonly MutationClaim[]
  status: 'active' | 'released' | 'hazard'
  reason: string | null
  processes: readonly { processId: string, settlement: OwnedProcessSettlement }[]
}

export interface MutationToolCall {
  toolCallId: string
  toolName: string
}

export interface MutationRepository {
  createLease: (lease: MutationIdentity & { segmentId: string, claims: readonly MutationClaim[], lifetime: MutationLifetime }, toolCall?: MutationToolCall) => void
  settle: (invocationId: string, status: 'released' | 'hazard', reason: string | null) => void
  recordProcess: (invocationId: string, processId: string, settlement: OwnedProcessSettlement, execution?: MutationExecutionUpdate) => void
  listUnreleased: () => StoredMutation[]
  isReleased: (invocationId: string) => boolean
  releaseUnstartedLinuxSandboxDispatch: (invocationId: string, processId: string) => boolean
}

const claimsSchema = z.array(z.union([
  z.object({ kind: z.enum(['file', 'tree']), canonicalPath: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('host') }).strict(),
]))

const sandboxDispatchSchema = z.object({
  kind: z.literal('sandbox-dispatch'),
  platform: z.enum(OPERATING_SYSTEM),
  version: z.literal(3),
  requestId: z.uuid(),
  executionId: z.uuid(),
  dispatchId: z.uuid(),
}).strict()

export function parseSandboxDispatch(processId: string) {
  try {
    return sandboxDispatchSchema.safeParse(JSON.parse(processId)).data
  }
  catch { return undefined }
}

interface MutationRow {
  invocation_id: string
  run_id: string
  segment_id: string
  lifetime: MutationLifetime
  claims_json: string
  status: StoredMutation['status']
  reason: string | null
}

export function createMutationRepository(database: DatabaseSync): MutationRepository {
  const insert = database.prepare(`
    INSERT INTO run_mutation_leases (invocation_id, run_id, segment_id, claims_json, lifetime, status, created_at, updated_at, tool_call_id, tool_name, tool_call_sequence)
    VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, CASE WHEN ? IS NOT NULL THEN (SELECT coalesce(max(sequence), 0) FROM run_events WHERE run_id = ?) END)
  `)
  const settle = database.prepare(`
    UPDATE run_mutation_leases SET status = ?, reason = ?, updated_at = ? WHERE invocation_id = ?
  `)
  const recordProcess = database.prepare(`
    INSERT INTO run_mutation_processes (invocation_id, process_id, settlement, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (invocation_id, process_id) DO UPDATE SET settlement = excluded.settlement, updated_at = excluded.updated_at
    WHERE run_mutation_processes.settlement <> 'released'
  `)
  const executionSchema = z.object({ executionId: z.uuid(), dispatchId: z.uuid(), launchState: z.enum(['prepared', 'authorized', 'settled']) })
  const updateExecution = database.prepare(`
    INSERT INTO run_mutation_executions (execution_id, invocation_id, dispatch_id, launch_state, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (execution_id) DO UPDATE SET
      launch_state = CASE WHEN excluded.launch_state = 'prepared' THEN run_mutation_executions.launch_state ELSE excluded.launch_state END,
      updated_at = excluded.updated_at
    WHERE run_mutation_executions.invocation_id = excluded.invocation_id
      AND run_mutation_executions.dispatch_id = excluded.dispatch_id
      AND (run_mutation_executions.launch_state <> 'settled' OR excluded.launch_state = 'settled')
      AND (excluded.launch_state <> 'authorized' OR run_mutation_executions.launch_state = 'prepared')
  `)
  const listUnreleased = database.prepare('SELECT * FROM run_mutation_leases WHERE status <> \'released\' ORDER BY created_at, invocation_id')
  const findStatus = database.prepare('SELECT status FROM run_mutation_leases WHERE invocation_id = ?')
  const listProcesses = database.prepare('SELECT process_id, settlement FROM run_mutation_processes WHERE invocation_id = ? ORDER BY process_id')
  const releaseDispatch = database.prepare(`
    UPDATE run_mutation_processes SET settlement = 'released', updated_at = ?
    WHERE invocation_id = ? AND process_id = ? AND settlement = 'unknown'
      AND EXISTS (
        SELECT 1 FROM run_mutation_executions e WHERE e.invocation_id = run_mutation_processes.invocation_id
          AND e.execution_id = ? AND e.dispatch_id = ? AND e.launch_state = 'settled'
      )
      AND NOT EXISTS (
        SELECT 1 FROM run_mutation_processes p WHERE p.invocation_id = run_mutation_processes.invocation_id
          AND p.process_id <> run_mutation_processes.process_id
      )
  `)
  const preparedDispatch = database.prepare(`
    SELECT 1 FROM run_mutation_executions e
      JOIN run_mutation_processes p ON p.invocation_id = e.invocation_id
      JOIN run_mutation_leases l ON l.invocation_id = e.invocation_id
    WHERE e.invocation_id = ? AND e.execution_id = ? AND e.dispatch_id = ? AND e.launch_state = 'prepared'
      AND p.process_id = ? AND p.settlement = 'pending' AND l.status = 'active'
      AND NOT EXISTS (
        SELECT 1 FROM run_mutation_processes other WHERE other.invocation_id = e.invocation_id AND other.process_id <> p.process_id
          AND CASE WHEN json_valid(other.process_id) THEN coalesce(
            json_extract(other.process_id, '$.requestId') = ? OR json_extract(other.process_id, '$.executionId') = e.execution_id
            OR json_extract(other.process_id, '$.dispatchId') = e.dispatch_id, 1) ELSE 1 END
      )
  `)
  const recordUnstarted = database.prepare(`INSERT INTO run_mutation_evidence (invocation_id, kind, outcome, actor, reason, process_id, created_at)
    VALUES (?, 'constructive', 'applied', 'system', ?, ?, ?)`)
  return {
    releaseUnstartedLinuxSandboxDispatch(invocationId, processId) {
      const identity = parseSandboxDispatch(processId)
      if (identity?.platform !== OPERATING_SYSTEM.Linux)
        return false
      // Linux v3 must persist native preparation before starting its helper. A settled execution rejects late preparation.
      return withTransaction(database, () => {
        const now = new Date().toISOString()
        if (!releaseDispatch.run(now, invocationId, processId, identity.executionId, identity.dispatchId).changes)
          return false
        recordUnstarted.run(invocationId, UNSTARTED_LINUX_DISPATCH, processId, now)
        return true
      })
    },
    isReleased(invocationId) {
      return (findStatus.get(invocationId) as { status: string } | undefined)?.status === 'released'
    },
    createLease(lease, toolCall) {
      const now = new Date().toISOString()
      insert.run(lease.invocationId, lease.runId, lease.segmentId, JSON.stringify(claimsSchema.parse(lease.claims)), lease.lifetime, now, now, toolCall?.toolCallId ?? null, toolCall?.toolName ?? null, toolCall?.toolCallId ?? null, lease.runId)
    },
    settle(invocationId, status, reason) {
      if (Number(settle.run(status, reason, new Date().toISOString(), invocationId).changes) !== 1)
        throw new Error('MUTATION_LEASE_NOT_FOUND')
    },
    recordProcess(invocationId, processId, settlement, execution) {
      withTransaction(database, () => {
        const now = new Date().toISOString()
        if (execution?.notStarted) {
          const identity = parseSandboxDispatch(processId)
          const code = sandboxRejectionCodeSchema.parse(execution.notStarted.code)
          if (!identity || settlement !== 'released' || execution.launchState !== 'settled'
            || identity.requestId !== execution.notStarted.requestId || identity.executionId !== execution.executionId || identity.dispatchId !== execution.dispatchId
            || !preparedDispatch.get(invocationId, identity.executionId, identity.dispatchId, processId, identity.requestId)) {
            throw new Error('MUTATION_EXECUTION_CONFLICT')
          }
          recordUnstarted.run(invocationId, SANDBOX_REJECTION_REASON[code], processId, now)
        }
        if (execution?.launchState) {
          const value = executionSchema.parse(execution)
          if (Number(updateExecution.run(value.executionId, invocationId, value.dispatchId, value.launchState, now, now).changes) !== 1)
            throw new Error('MUTATION_EXECUTION_CONFLICT')
        }
        recordProcess.run(invocationId, processId, settlement, now)
      })
    },
    listUnreleased() {
      return (listUnreleased.all() as unknown as MutationRow[]).map(row => ({
        invocationId: row.invocation_id,
        runId: row.run_id,
        segmentId: row.segment_id,
        lifetime: row.lifetime,
        claims: claimsSchema.parse(JSON.parse(row.claims_json)),
        status: row.status,
        reason: row.reason,
        processes: (listProcesses.all(row.invocation_id) as { process_id: string, settlement: OwnedProcessSettlement }[]).map(process => ({ processId: process.process_id, settlement: process.settlement })),
      }))
    },
  }
}
