import type { DatabaseSync } from 'node:sqlite'
import { withTransaction } from '../storage/database'

export interface MutationEvidence {
  invocationId: string
  kind: 'constructive' | 'quiesced' | 'observed' | 'waived'
  outcome: 'active' | 'unknown' | 'requested' | 'applied'
  reason: string
  actor: 'system' | 'user'
  processId?: string
}

export interface StoredMutationEvidence extends MutationEvidence {
  sequence: number
  createdAt: string
}

export interface MutationEvidenceRepository {
  append: (evidence: MutationEvidence & { kind: Exclude<MutationEvidence['kind'], 'waived'>, actor: 'system' }) => void
  latest: (invocationId: string) => StoredMutationEvidence | null
  decision: (invocationId: string) => StoredMutationEvidence | null
  applyResolution: (invocationId: string, kind: 'quiesced' | 'waived') => void
}

interface EvidenceRow {
  sequence: number
  invocation_id: string
  kind: MutationEvidence['kind']
  outcome: MutationEvidence['outcome']
  reason: string
  actor: MutationEvidence['actor']
  process_id: string | null
  created_at: string
}

export function createMutationEvidenceRepository(database: DatabaseSync): MutationEvidenceRepository {
  const insert = database.prepare(`
    INSERT INTO run_mutation_evidence (invocation_id, kind, outcome, reason, actor, process_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)
  const latest = database.prepare(`
    SELECT * FROM run_mutation_evidence WHERE invocation_id = ? AND related_run_id IS NULL AND process_id IS NULL
    ORDER BY sequence DESC LIMIT 1
  `)
  const decision = database.prepare(`
    SELECT * FROM run_mutation_evidence WHERE invocation_id = ? AND outcome IN ('requested', 'applied') AND process_id IS NULL AND related_run_id IS NULL
    ORDER BY sequence DESC LIMIT 1
  `)
  const settle = database.prepare('UPDATE run_mutation_leases SET status = \'released\', reason = ?, updated_at = ? WHERE invocation_id = ?')
  const append = (evidence: MutationEvidence) => {
    insert.run(evidence.invocationId, evidence.kind, evidence.outcome, evidence.reason, evidence.actor, evidence.processId ?? null, new Date().toISOString())
  }
  return {
    append,
    latest: invocationId => toEvidence(latest.get(invocationId) as EvidenceRow | undefined),
    decision: invocationId => toEvidence(decision.get(invocationId) as EvidenceRow | undefined),
    applyResolution(invocationId, kind) {
      withTransaction(database, () => {
        if (kind === 'waived') {
          const prior = decision.get(invocationId)
          if (prior?.kind !== 'waived' || prior.outcome !== 'requested')
            throw new Error('MUTATION_WAIVER_NOT_REQUESTED')
        }
        append({ invocationId, kind, outcome: 'applied', actor: kind === 'waived' ? 'user' : 'system', reason: kind === 'waived' ? 'USER_ACCEPTED_RISK' : 'PROCESS_RELEASE_CONFIRMED' })
        if (Number(settle.run(kind === 'waived' ? 'USER_ACCEPTED_RISK' : null, new Date().toISOString(), invocationId).changes) !== 1)
          throw new Error('MUTATION_LEASE_NOT_FOUND')
      })
    },
  }
}

function toEvidence(row: EvidenceRow | undefined): StoredMutationEvidence | null {
  return row
    ? {
        sequence: row.sequence,
        invocationId: row.invocation_id,
        kind: row.kind,
        outcome: row.outcome,
        reason: row.reason,
        actor: row.actor,
        processId: row.process_id ?? undefined,
        createdAt: row.created_at,
      }
    : null
}
