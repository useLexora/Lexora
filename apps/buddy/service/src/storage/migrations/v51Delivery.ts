// Only the live Core connection installs capture triggers. Neither migrations nor
// snapshot construction may turn historical facts into new deliveries.
export const BUDDY_V51_DELIVERY_DEFINITIONS = [
  `CREATE TABLE delivery_rules (
    id TEXT PRIMARY KEY NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0),
    data_generation TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('run', 'automation', 'global')),
    run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
    automation_id TEXT REFERENCES automations(id) ON DELETE CASCADE,
    automation_revision INTEGER CHECK (automation_revision > 0),
    include_manual INTEGER NOT NULL CHECK (include_manual IN (0, 1)),
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    consumed INTEGER NOT NULL DEFAULT 0 CHECK (consumed IN (0, 1) AND (scope = 'run' OR consumed = 0)),
    trigger TEXT NOT NULL CHECK (trigger IN ('completed', 'failed', 'approval')),
    content TEXT NOT NULL CHECK (content IN ('status', 'preview', 'result')),
    targets_json TEXT NOT NULL CHECK (
      json_valid(targets_json) AND json_type(targets_json) = 'array' AND json_array_length(targets_json) BETWEEN 1 AND 16
    ),
    CHECK ((scope = 'run') = (run_id IS NOT NULL)),
    CHECK ((scope = 'automation') = (automation_id IS NOT NULL)),
    CHECK ((scope = 'automation') = (automation_revision IS NOT NULL)),
    CHECK (scope = 'automation' OR include_manual = 0),
    CHECK (scope <> 'global' OR content = 'status'),
    CHECK (trigger <> 'approval' OR scope = 'global')
  ) STRICT`,
  `CREATE UNIQUE INDEX delivery_rules_run_trigger ON delivery_rules(run_id, trigger) WHERE scope = 'run'`,
  `CREATE UNIQUE INDEX delivery_rules_automation_trigger ON delivery_rules(automation_id, trigger) WHERE scope = 'automation'`,
  `CREATE UNIQUE INDEX delivery_rules_global_trigger ON delivery_rules(trigger) WHERE scope = 'global'`,
  'CREATE INDEX delivery_rules_enabled ON delivery_rules(enabled, consumed, scope, trigger, run_id, automation_id)',
  'CREATE INDEX delivery_rules_unconsumed ON delivery_rules(consumed) WHERE consumed = 0',
  'CREATE INDEX delivery_rules_run ON delivery_rules(run_id)',
  'CREATE INDEX delivery_rules_automation ON delivery_rules(automation_id)',

  // History survives rule removal, but never deletion of its underlying source.
  `CREATE TABLE delivery_records (
    id TEXT PRIMARY KEY NOT NULL,
    data_generation TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    rule_revision INTEGER NOT NULL CHECK (rule_revision > 0),
    scope TEXT NOT NULL CHECK (scope IN ('run', 'automation', 'global')),
    source_key TEXT NOT NULL,
    trigger TEXT NOT NULL CHECK (trigger IN ('completed', 'failed', 'approval')),
    content TEXT NOT NULL CHECK (content IN ('status', 'preview', 'result')),
    target_id TEXT NOT NULL,
    binding_id TEXT NOT NULL,
    conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
    run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
    automation_id TEXT REFERENCES automations(id) ON DELETE CASCADE,
    occurrence_id TEXT REFERENCES automation_occurrences(id) ON DELETE CASCADE,
    approval_id TEXT REFERENCES approvals(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('waiting', 'queued', 'sending', 'accepted', 'failed', 'blocked', 'unknown', 'cancelled')),
    attempt INTEGER NOT NULL CHECK (attempt >= 0),
    code TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (scope <> 'global' OR content = 'status'),
    CHECK (trigger <> 'approval' OR scope = 'global')
  ) STRICT`,
  'CREATE UNIQUE INDEX delivery_records_source ON delivery_records(source_key, trigger, target_id)',
  'CREATE INDEX delivery_records_status ON delivery_records(status, created_at, id)',
  'CREATE INDEX delivery_records_rule ON delivery_records(rule_id, status)',
  'CREATE INDEX delivery_records_occurrence ON delivery_records(occurrence_id, created_at, id)',
  'CREATE INDEX delivery_records_run ON delivery_records(run_id, created_at, id)',
  'CREATE INDEX delivery_records_automation ON delivery_records(automation_id, created_at, id)',
  'CREATE INDEX delivery_records_conversation ON delivery_records(conversation_id)',
  'CREATE INDEX delivery_records_approval ON delivery_records(approval_id)',
  'CREATE INDEX delivery_records_created ON delivery_records(created_at, id)',
] as const

export const BUDDY_V51_DELIVERY_SQL = `${BUDDY_V51_DELIVERY_DEFINITIONS.join(';\n')};`
