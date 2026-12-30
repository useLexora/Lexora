import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { DeliveryPage, DeliveryRecord, DeliveryRule, ListDeliveries, ListDeliveryRules, RemoveDeliveryRule, RetryDelivery, SaveDeliveryRule } from '../../../shared/delivery/deliveryApi'
import type { MessageSendReceipt } from '../../../shared/messageChannels/messageChannelApi'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { deliveryRuleSchema } from '../../../shared/delivery/deliveryApi'
import { idSchema, timestampSchema } from '../../../shared/runtime/apiValidation'
import { automationDeliveryStatus } from '../delivery/captureDelivery'
import { BuddyServiceError, parse } from '../rpc/runtimeRequest'
import { assertCommittedRead, withTransaction } from './transaction'

const generation = '(SELECT data_generation FROM storage_profile WHERE id = 1)'
const cursorSchema = z.tuple([timestampSchema, idSchema])
type Row = Record<string, SQLOutputValue>

export class DeliveryError extends Error {
  readonly code: 'AUTOMATION_CONFLICT' | 'CONNECTOR_UNAVAILABLE'
  constructor(code: DeliveryError['code']) {
    super('Delivery request rejected')
    this.code = code
  }
}

function conflict(): never {
  throw new DeliveryError('AUTOMATION_CONFLICT')
}

function rule(row: Row): DeliveryRule {
  return deliveryRuleSchema.parse({
    ruleId: row.id,
    revision: row.revision,
    scope: row.scope,
    trigger: row.trigger,
    content: row.content,
    enabled: row.enabled === 1,
    targets: JSON.parse(String(row.targets_json)),
    ...(row.scope === 'run' ? { runId: row.run_id } : {}),
    ...(row.scope === 'automation' ? { automationId: row.automation_id, automationRevision: row.automation_revision, includeManual: row.include_manual === 1 } : {}),
  })
}

function record(row: Row, retryable = false): DeliveryRecord {
  return {
    deliveryId: String(row.id),
    ruleId: String(row.rule_id),
    scope: row.scope as DeliveryRecord['scope'],
    trigger: row.trigger as DeliveryRecord['trigger'],
    content: row.content as DeliveryRecord['content'],
    target: { targetId: String(row.target_id), bindingId: String(row.binding_id) },
    ...(row.conversation_id ? { conversationId: String(row.conversation_id) } : {}),
    ...(row.run_id ? { runId: String(row.run_id) } : {}),
    ...(row.automation_id ? { automationId: String(row.automation_id) } : {}),
    ...(row.occurrence_id ? { occurrenceId: String(row.occurrence_id) } : {}),
    ...(row.code ? { code: String(row.code) } : {}),
    status: row.status as DeliveryRecord['status'],
    retryable,
    attempt: Number(row.attempt),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

// Only an exact, currently authorized rule revision can send a frozen record. An
// automatic block increments the definition revision itself; it may report that
// failure, never a result, under the immediately preceding approved definition.
// A manual run can pass model/space checks and bind without resuming the schedule.
function permittedSource(scope: 'item' | 'page') {
  return `SELECT d.id, r.error_code AS run_error, o.status AS occurrence_status
  FROM delivery_records d
  JOIN delivery_rules p ON p.id = d.rule_id AND p.revision = d.rule_revision AND p.enabled = 1
    AND p.data_generation = d.data_generation AND p.scope = d.scope AND p.trigger = d.trigger AND p.content = d.content
  LEFT JOIN conversations c ON c.id = d.conversation_id
  LEFT JOIN runs r ON r.id = d.run_id
  LEFT JOIN automation_occurrences o ON o.id = d.occurrence_id
  LEFT JOIN automations a ON a.id = d.automation_id
  WHERE d.id ${scope === 'item' ? '= ?' : 'IN (SELECT value FROM json_each(?))'} AND d.data_generation = ${generation}
    AND EXISTS (SELECT 1 FROM json_each(p.targets_json) t
      WHERE t.value ->> 'targetId' = d.target_id AND t.value ->> 'bindingId' = d.binding_id)
    AND (d.conversation_id IS NULL OR (c.id IS NOT NULL AND c.deleted_at IS NULL AND c.archived_at IS NULL))
    AND (d.automation_id IS NULL OR (a.id IS NOT NULL AND a.deleted_at IS NULL))
    AND (d.occurrence_id IS NULL OR (o.automation_id = a.id AND o.deleted_at IS NULL))
    AND (d.run_id IS NULL OR (r.conversation_id = c.id AND r.branch_id = c.active_branch_id))
    AND CASE
      WHEN d.trigger = 'approval' THEN d.scope = 'global' AND d.content = 'status'
        AND (d.automation_id IS NULL OR a.revision = o.automation_revision)
        AND r.status IN ('queued','running') AND EXISTS (
          SELECT 1 FROM approvals q JOIN runs root ON root.id = r.root_run_id
          WHERE q.id = d.approval_id AND q.run_id = r.id AND q.status = 'pending'
            AND root.execution_kind = 'root' AND root.status IN ('queued','running')
            AND root.conversation_id = c.id AND root.branch_id = r.branch_id)
      WHEN d.scope = 'automation' THEN p.automation_id = a.id
        AND ((a.revision = p.automation_revision AND (a.status IN ('active','completed')
            OR (o.trigger_kind = 'manual' AND p.include_manual = 1
              AND (a.status = 'paused' OR (a.status = 'blocked' AND o.status = 'bound')))))
          OR (a.revision = p.automation_revision + 1 AND a.status = 'blocked' AND d.trigger = 'failed'
            AND d.run_id IS NULL AND (o.id IS NULL OR (o.status = 'skipped' AND o.error_code = a.blocked_reason))))
        AND ((d.occurrence_id IS NULL AND d.run_id IS NULL AND d.trigger = 'failed' AND a.status = 'blocked')
          OR (o.automation_revision = p.automation_revision AND (o.trigger_kind = 'scheduled' OR p.include_manual = 1)
            AND ((o.status IN ('skipped','expired') AND d.run_id IS NULL AND d.trigger = 'failed')
              OR (o.status = 'bound' AND r.id = o.run_id AND r.execution_kind = 'root' AND r.purpose = 'automation'
                AND ${automationDeliveryStatus('r')} = d.trigger))))
      ELSE r.purpose = 'chat' AND r.execution_kind = 'root' AND r.status = d.trigger
        AND ((p.scope = 'run' AND p.run_id = r.id) OR (p.scope = 'global' AND d.content = 'status'))
    END`
}

function filters(input: ListDeliveries | ListDeliveryRules) {
  const where: string[] = [`data_generation = ${generation}`]
  const params: string[] = []
  for (const [key, column] of [['automationId', 'automation_id'], ['occurrenceId', 'occurrence_id'], ['runId', 'run_id'], ['scope', 'scope']] as const) {
    const value = (input as ListDeliveries & ListDeliveryRules)[key]
    if (value) {
      where.push(`${column} = ?`)
      params.push(value)
    }
  }
  return { where, params }
}

export function createDeliveryRepository(db: DatabaseSync) {
  const get = db.prepare(`SELECT * FROM delivery_records WHERE id = ? AND data_generation = ${generation} AND status <> 'waiting'`)
  const permitted = db.prepare(permittedSource('item'))
  const retryablePage = db.prepare(permittedSource('page'))
  const enabled = db.prepare(`SELECT 1 FROM delivery_rules p WHERE enabled = 1 AND consumed = 0 AND data_generation = ${generation}
    AND (p.scope <> 'automation' OR EXISTS (SELECT 1 FROM automations a
      WHERE a.id = p.automation_id AND a.revision = p.automation_revision AND a.deleted_at IS NULL)) LIMIT 1`)
  const consumed = db.prepare(`SELECT 1 FROM delivery_rules WHERE run_id = ? AND consumed = 1 LIMIT 1`)
  const revocable = db.prepare(`SELECT 1 FROM delivery_records WHERE rule_id = ? AND rule_revision = ?
    AND status IN ('queued','failed','unknown') LIMIT 1`)
  const approvalRetry = db.prepare(`SELECT 1 FROM delivery_records WHERE run_id = ? AND trigger = 'approval'
    AND status IN ('failed','unknown') LIMIT 1`)
  const automationRetry = db.prepare(`SELECT 1 FROM delivery_records WHERE automation_id IN (SELECT value FROM json_each(?))
    AND status IN ('failed','unknown') LIMIT 1`)
  const hasQueued = db.prepare(`SELECT 1 FROM delivery_records WHERE status = 'queued' LIMIT 1`)
  const cancelHidden = db.prepare(`UPDATE delivery_records AS d SET status = 'cancelled', code = 'SOURCE_CHANGED', updated_at = ?
    WHERE d.conversation_id = ? AND d.status = 'queued' AND NOT EXISTS (
      SELECT 1 FROM conversations c JOIN runs r ON r.conversation_id = c.id AND r.branch_id = c.active_branch_id
      WHERE c.id = d.conversation_id AND r.id = d.run_id AND c.deleted_at IS NULL AND c.archived_at IS NULL)`)
  const queued = db.prepare(`SELECT * FROM delivery_records WHERE status = 'queued' AND (created_at, id) > (?, ?)
    ORDER BY created_at, id LIMIT 4`)
  const advance = db.prepare(`UPDATE delivery_records SET status = ?, code = ?, updated_at = ?, attempt = attempt + ?
    WHERE id = ? AND status = ? AND attempt = ?`)
  const cancelPending = (id: string) => {
    db.prepare('DELETE FROM delivery_records WHERE rule_id = ? AND status = \'waiting\'').run(id)
    db.prepare(`UPDATE delivery_records SET status = 'cancelled', updated_at = ?, code = 'RULE_REVOKED'
      WHERE rule_id = ? AND status = 'queued'`).run(new Date().toISOString(), id)
  }
  const transition = (item: DeliveryRecord, status: DeliveryRecord['status'], code?: string) => {
    return advance.run(status, code ?? null, new Date().toISOString(), status === 'sending' ? 1 : 0, item.deliveryId, item.status, item.attempt).changes === 1
  }
  return {
    enabled: () => !!enabled.get(),
    consumed: (runId: string) => !!consumed.get(runId),
    revocable: (id: string, revision: number) => !!revocable.get(id, revision),
    hasApprovalRetry: (runId: string) => !!approvalRetry.get(runId),
    hasAutomationRetry: (ids: string[]) => ids.length !== 0 && !!automationRetry.get(JSON.stringify(ids)),
    hasQueued: () => !!hasQueued.get(),
    cancelHidden(conversationId: string) {
      assertCommittedRead(db)
      return !!hasQueued.get() && withTransaction(db, () => !!cancelHidden.run(new Date().toISOString(), conversationId).changes)
    },
    recover() {
      if (!db.prepare('SELECT 1 FROM delivery_records WHERE status = \'sending\' LIMIT 1').get())
        return
      // A crash after claim does not prove whether the remote channel accepted it.
      withTransaction(db, () => db.prepare(`UPDATE delivery_records SET status = 'unknown', code = 'DELIVERY_INTERRUPTED', updated_at = ?
        WHERE status = 'sending'`).run(new Date().toISOString()))
    },
    listRules(input: ListDeliveryRules) {
      assertCommittedRead(db)
      const { where, params } = filters(input)
      where.push('(automation_id IS NULL OR EXISTS (SELECT 1 FROM automations a WHERE a.id = delivery_rules.automation_id AND a.deleted_at IS NULL))')
      return db.prepare(`SELECT * FROM delivery_rules WHERE consumed = 0 AND ${where.join(' AND ')} ORDER BY rowid`).all(...params).map(rule)
    },
    save(input: SaveDeliveryRule): DeliveryRule {
      assertCommittedRead(db)
      return withTransaction(db, () => {
        const runId = input.scope === 'run' ? input.runId : null
        const automationId = input.scope === 'automation' ? input.automationId : null
        const definition = input.scope === 'automation' ? input.automationRevision : null
        const manual = input.scope === 'automation' && input.includeManual ? 1 : 0
        const targets = JSON.stringify(input.targets)
        const id = input.ruleId ?? randomUUID()
        const current = db.prepare(`SELECT id, revision FROM delivery_rules WHERE scope = ? AND trigger = ?
          AND run_id IS ? AND automation_id IS ? AND data_generation = ${generation}`).get(input.scope, input.trigger, runId, automationId)
        if ((current?.id ?? undefined) !== input.ruleId || (current?.revision ?? null) !== input.expectedRevision)
          conflict()
        if ((input.enabled || !current) && runId && !db.prepare(`SELECT 1 FROM runs r JOIN conversations c ON c.id = r.conversation_id
          WHERE r.id = ? AND r.execution_kind = 'root' AND r.purpose = 'chat' AND r.status IN ('queued','running')
            AND c.deleted_at IS NULL AND c.archived_at IS NULL AND r.branch_id = c.active_branch_id`).get(runId)) {
          throw new BuddyServiceError('VALIDATION_FAILED')
        }
        if ((input.enabled || !current) && automationId && !db.prepare(`SELECT 1 FROM automations WHERE id = ? AND revision = ? AND deleted_at IS NULL`).get(automationId, definition))
          conflict()
        if (current) {
          cancelPending(id)
          db.prepare(`UPDATE delivery_rules SET revision = revision + 1, enabled = ?, content = ?, targets_json = ?,
            automation_revision = ?, include_manual = ? WHERE id = ?`).run(+input.enabled, input.content, targets, definition, manual, id)
        }
        else {
          db.prepare(`INSERT INTO delivery_rules (id, revision, data_generation, scope, run_id, automation_id, automation_revision,
            include_manual, enabled, trigger, content, targets_json) VALUES (?, 1, ${generation}, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(id, input.scope, runId, automationId, definition, manual, +input.enabled, input.trigger, input.content, targets)
        }
        return rule(db.prepare('SELECT * FROM delivery_rules WHERE id = ?').get(id)!)
      })
    },
    remove(input: RemoveDeliveryRule) {
      assertCommittedRead(db)
      return withTransaction(db, () => {
        if (!db.prepare(`DELETE FROM delivery_rules WHERE id = ? AND revision = ? AND data_generation = ${generation}`).run(input.ruleId, input.expectedRevision).changes)
          conflict()
        cancelPending(input.ruleId)
        return true
      })
    },
    list(input: ListDeliveries): DeliveryPage {
      assertCommittedRead(db)
      const { where, params } = filters(input)
      where.push('status <> \'waiting\'')
      if (input.cursor) {
        let decoded: unknown
        try {
          decoded = JSON.parse(Buffer.from(input.cursor, 'base64url').toString())
        }
        catch {
          throw new BuddyServiceError('VALIDATION_FAILED')
        }
        params.push(...parse(cursorSchema, decoded))
        where.push('(created_at, id) < (?, ?)')
      }
      const limit = input.limit ?? 50
      const rows = db.prepare(`SELECT * FROM delivery_records WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ?`).all(...params, limit + 1)
      const page = rows.slice(0, limit)
      const candidates = page.filter(row => row.status === 'failed' || row.status === 'unknown').map(row => row.id)
      const eligible = new Set(candidates.length ? retryablePage.all(JSON.stringify(candidates)).map(row => row.id) : [])
      const items = page.map(row => record(row, eligible.has(row.id)))
      const last = items.at(-1)
      return { items, nextCursor: rows.length > limit && last ? Buffer.from(JSON.stringify([last.createdAt, last.deliveryId])).toString('base64url') : null }
    },
    retry(input: RetryDelivery) {
      assertCommittedRead(db)
      return withTransaction(db, () => {
        const row = get.get(input.deliveryId)
        if (!row || row.attempt !== input.expectedAttempt)
          conflict()
        if (row.status !== 'failed' && !(row.status === 'unknown' && input.confirmDuplicateRisk === true))
          throw new BuddyServiceError('VALIDATION_FAILED')
        if (!permitted.get(input.deliveryId) || !transition(record(row), 'queued'))
          conflict()
        return record(get.get(input.deliveryId)!)
      })
    },
    queued(after?: DeliveryRecord) {
      assertCommittedRead(db)
      return queued.all(after?.createdAt ?? '', after?.deliveryId ?? '').map(row => record(row))
    },
    authorized(item: DeliveryRecord) {
      assertCommittedRead(db)
      return !!permitted.get(item.deliveryId)
    },
    cancel(item: DeliveryRecord) {
      return withTransaction(db, () => transition(item, 'cancelled', 'SOURCE_CHANGED'))
    },
    claim(item: DeliveryRecord) {
      assertCommittedRead(db)
      return withTransaction(db, () => {
        const source = permitted.get(item.deliveryId)
        if (!source) {
          transition(item, 'cancelled', 'SOURCE_CHANGED')
          return null
        }
        if (!transition(item, 'sending'))
          return null
        return { item: record(get.get(item.deliveryId)!), runError: source.run_error, occurrenceStatus: source.occurrence_status }
      })
    },
    finish(item: DeliveryRecord, result: MessageSendReceipt) {
      return withTransaction(db, () => transition(item, result.status, result.code))
    },
  }
}

export type DeliveryRepository = ReturnType<typeof createDeliveryRepository>
