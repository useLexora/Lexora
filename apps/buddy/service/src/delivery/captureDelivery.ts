import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { withTransaction } from '../storage/transaction'

const now = `strftime('%Y-%m-%dT%H:%M:%fZ','now')`

// Expiring an approval only requests cancellation. Wait for the run's terminal
// status, and classify the same way during capture, dispatch and explicit retry.
export function automationDeliveryStatus(row: 'NEW' | 'r') {
  return `CASE WHEN ${row}.status = 'cancelled' AND ${row}.error_code IN ('AUTOMATION_RUN_TIMEOUT','AUTOMATION_APPROVAL_EXPIRED')
    THEN 'failed' ELSE ${row}.status END`
}

// Only the live Core writer installs these triggers. The jobs, unlike the triggers,
// are durable and commit (or roll back) with the source fact. No transport runs here.
function capture(input: {
  key: string
  match: string
  joins?: string
  conversation?: string
  run?: string
  automation?: string
  occurrence?: string
  approval?: string
  status?: string
  order?: string
}) {
  return `INSERT INTO delivery_records (
    id, data_generation, rule_id, rule_revision, scope, source_key, trigger, content,
    target_id, binding_id, conversation_id, run_id, automation_id, occurrence_id, approval_id,
    status, attempt, code, created_at, updated_at
  ) SELECT lower(hex(randomblob(16))), d.data_generation, d.id, d.revision, d.scope, ${input.key}, d.trigger, d.content,
    t.value ->> 'targetId', t.value ->> 'bindingId', ${input.conversation ?? 'NULL'}, ${input.run ?? 'NULL'},
    ${input.automation ?? 'NULL'}, ${input.occurrence ?? 'NULL'}, ${input.approval ?? 'NULL'},
    ${input.status ?? '\'queued\''}, 0, NULL, ${now}, ${now}
  FROM delivery_rules d
  JOIN storage_profile p ON p.id = 1 AND p.data_generation = d.data_generation
  ${input.joins ?? ''}
  CROSS JOIN json_each(d.targets_json) t
  WHERE d.enabled = 1 AND d.consumed = 0 AND ${input.match}
    AND t.type = 'object' AND json_type(t.value, '$.targetId') = 'text' AND json_type(t.value, '$.bindingId') = 'text'
  ${input.order ?? ''}
  ON CONFLICT(source_key, trigger, target_id) DO NOTHING;`
}

const triggers = {
  chat: `AFTER UPDATE OF status ON main.runs
    WHEN OLD.status IN ('queued','running') AND NEW.status IN ('completed','failed','cancelled')
      AND NEW.execution_kind = 'root' AND NEW.purpose = 'chat'
    BEGIN
      ${capture({
        key: '\'run:\' || NEW.id',
        match: `d.trigger = NEW.status AND (d.scope = 'global' OR (d.scope = 'run' AND d.run_id = NEW.id))`,
        run: 'NEW.id',
        conversation: 'NEW.conversation_id',
        // An explicit per-run choice takes precedence over a global status to the same target.
        order: 'ORDER BY d.scope = \'run\' DESC',
      })}
      UPDATE delivery_rules SET consumed = 1 WHERE run_id = NEW.id AND scope = 'run';
    END`,
  approval: `AFTER INSERT ON main.approvals WHEN NEW.status = 'pending'
    BEGIN
      ${capture({
        key: '\'approval:\' || NEW.id',
        match: 'd.scope = \'global\' AND d.trigger = \'approval\'',
        joins: `JOIN runs r ON r.id = NEW.run_id AND r.status IN ('queued','running')
          JOIN runs root ON root.id = r.root_run_id AND root.execution_kind = 'root'
            AND root.conversation_id = r.conversation_id AND root.branch_id = r.branch_id
            AND root.status IN ('queued','running') AND root.purpose IN ('chat','automation')
          LEFT JOIN automation_occurrences o ON o.run_id = root.id`,
        run: 'r.id',
        conversation: 'r.conversation_id',
        automation: 'o.automation_id',
        occurrence: 'o.id',
        approval: 'NEW.id',
      })}
    END`,
  occurrence: `AFTER INSERT ON main.automation_occurrences
    WHEN NEW.deleted_at IS NULL AND NEW.status IN ('queued','skipped','expired')
    BEGIN
      ${capture({
        key: '\'occurrence:\' || NEW.id',
        match: `d.scope = 'automation' AND d.automation_id = NEW.automation_id
          AND d.automation_revision = NEW.automation_revision
          AND (NEW.trigger_kind = 'scheduled' OR d.include_manual = 1)
          AND (NEW.status = 'queued' OR d.trigger = 'failed')`,
        automation: 'NEW.automation_id',
        occurrence: 'NEW.id',
        status: 'CASE WHEN NEW.status = \'queued\' THEN \'waiting\' ELSE \'queued\' END',
      })}
    END`,
  occurrence_status: `AFTER UPDATE OF status ON main.automation_occurrences
    WHEN OLD.status = 'queued' AND NEW.status <> 'queued'
    BEGIN
      UPDATE delivery_records SET run_id = NEW.run_id, conversation_id = NEW.conversation_id
        WHERE NEW.status = 'bound' AND occurrence_id = NEW.id AND status = 'waiting';
      UPDATE delivery_records SET status = 'queued', created_at = ${now}, updated_at = ${now}
        WHERE NEW.status IN ('skipped','expired') AND NEW.deleted_at IS NULL
          AND occurrence_id = NEW.id AND status = 'waiting' AND trigger = 'failed';
      DELETE FROM delivery_records WHERE NEW.status <> 'bound' AND occurrence_id = NEW.id AND status = 'waiting';
    END`,
  automation_run: `AFTER UPDATE OF status ON main.runs
    WHEN OLD.status IN ('queued','running') AND NEW.status IN ('completed','failed','cancelled')
      AND NEW.execution_kind = 'root' AND NEW.purpose = 'automation'
    BEGIN
      UPDATE delivery_records SET status = 'queued', created_at = ${now}, updated_at = ${now}
        WHERE run_id = NEW.id AND status = 'waiting'
          AND trigger = ${automationDeliveryStatus('NEW')};
      DELETE FROM delivery_records WHERE run_id = NEW.id AND status = 'waiting';
    END`,
  definition_changed: `AFTER UPDATE OF revision, deleted_at ON main.automations
    WHEN NEW.revision <> OLD.revision OR NEW.deleted_at IS NOT NULL
    BEGIN
      DELETE FROM delivery_records WHERE status = 'waiting'
        AND rule_id IN (SELECT id FROM delivery_rules WHERE automation_id = NEW.id);
      DELETE FROM delivery_rules WHERE automation_id = NEW.id AND NEW.deleted_at IS NOT NULL;
    END`,
  remove_occurrence: `AFTER UPDATE OF deleted_at ON main.automation_occurrences WHEN NEW.deleted_at IS NOT NULL
    BEGIN DELETE FROM delivery_records WHERE occurrence_id = NEW.id; END`,
}

// A standalone definition block has no occurrence. finishQueuedAndBlock already owns
// its skipped occurrence, and must not bypass includeManual via a second failure.
const standaloneBlock = new WeakMap<DatabaseSync, StatementSync>()
export function captureStandaloneBlock(database: DatabaseSync, automationId: string, revision: number) {
  standaloneBlock.get(database)?.run(automationId, revision)
}

export function installDeliveryCapture(database: DatabaseSync) {
  const blocked = database.prepare(capture({
    key: '\'blocked:\' || d.automation_id || \':\' || d.automation_revision',
    match: `d.scope = 'automation' AND d.trigger = 'failed' AND d.automation_id = ? AND d.automation_revision = ?`,
    automation: 'd.automation_id',
  }))
  withTransaction(database, () => {
    for (const [name, sql] of Object.entries(triggers))
      database.exec(`CREATE TEMP TRIGGER delivery_${name} ${sql}`)
  })
  standaloneBlock.set(database, blocked)
  return () => {
    standaloneBlock.delete(database)
    if (database.isOpen) {
      withTransaction(database, () => {
        for (const name of Object.keys(triggers))
          database.exec(`DROP TRIGGER temp.delivery_${name}`)
      })
    }
  }
}
