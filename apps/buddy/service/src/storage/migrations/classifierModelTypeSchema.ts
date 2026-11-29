import type { DatabaseSync } from 'node:sqlite'

const PROVIDER_MODEL_STATE_COLUMNS = [
  'provider_id',
  'model_id',
  'display_name',
  'api',
  'input_json',
  'reasoning',
  'cost_json',
  'context_window',
  'max_tokens',
  'override_context_window',
  'override_max_tokens',
  'source_revision',
  'acknowledged_source_revision',
  'source',
  'enabled',
  'available',
  'last_seen_at',
  'created_at',
  'updated_at',
  'thinking_level_map_json',
  'sampling_params_json',
  'compat_json',
  'catalog_provider_id',
  'source_fingerprint',
  'catalog_model_id',
  'catalog_selection_json',
  'capability_overrides_json',
  'service_metadata_json',
  'model_type',
  'type_override',
  'resolution_json',
] as const

const PROVIDER_MODEL_STATE_COLUMN_LIST = PROVIDER_MODEL_STATE_COLUMNS.join(', ')

const CLASSIFIER_MODEL_TYPE_SCHEMA_SQL = `
CREATE TABLE provider_model_states_next (
  provider_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  api TEXT NOT NULL,
  input_json TEXT NOT NULL,
  reasoning INTEGER NOT NULL CHECK (reasoning IN (0, 1)),
  cost_json TEXT NOT NULL,
  context_window INTEGER CHECK (context_window > 0),
  max_tokens INTEGER CHECK (max_tokens > 0 AND max_tokens <= context_window),
  override_context_window INTEGER CHECK (override_context_window > 0),
  override_max_tokens INTEGER CHECK (override_max_tokens > 0),
  source_revision TEXT,
  acknowledged_source_revision TEXT,
  source TEXT NOT NULL CHECK (source IN ('builtin', 'manual', 'synced')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  available INTEGER NOT NULL CHECK (available IN (0, 1)),
  last_seen_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  thinking_level_map_json TEXT CHECK (thinking_level_map_json IS NULL OR json_valid(thinking_level_map_json)),
  sampling_params_json TEXT CHECK (sampling_params_json IS NULL OR json_valid(sampling_params_json)),
  compat_json TEXT CHECK (compat_json IS NULL OR json_valid(compat_json)),
  catalog_provider_id TEXT,
  source_fingerprint TEXT NOT NULL DEFAULT '',
  catalog_model_id TEXT,
  catalog_selection_json TEXT CHECK (catalog_selection_json IS NULL OR json_valid(catalog_selection_json)),
  capability_overrides_json TEXT CHECK (capability_overrides_json IS NULL OR json_valid(capability_overrides_json)),
  service_metadata_json TEXT CHECK (service_metadata_json IS NULL OR json_valid(service_metadata_json)),
  model_type TEXT NOT NULL DEFAULT 'chat' CHECK (model_type IN ('chat', 'transcription', 'speech', 'image-generation', 'classifier')),
  type_override TEXT CHECK (type_override IN ('chat', 'transcription', 'speech', 'image-generation', 'classifier')),
  resolution_json TEXT CHECK (resolution_json IS NULL OR json_valid(resolution_json)),
  CHECK (COALESCE(type_override, model_type) <> 'chat' OR (context_window IS NOT NULL AND max_tokens IS NOT NULL)),
  PRIMARY KEY (provider_id, model_id)
);

INSERT INTO provider_model_states_next (${PROVIDER_MODEL_STATE_COLUMN_LIST})
SELECT ${PROVIDER_MODEL_STATE_COLUMN_LIST} FROM provider_model_states;

DROP TABLE provider_model_states;
ALTER TABLE provider_model_states_next RENAME TO provider_model_states;

CREATE INDEX idx_provider_model_states_provider
  ON provider_model_states(provider_id, source, display_name, model_id);

CREATE TRIGGER provider_model_override_pair_insert
BEFORE INSERT ON provider_model_states
WHEN
  (NEW.override_context_window IS NULL) <> (NEW.override_max_tokens IS NULL)
  OR NEW.override_max_tokens > NEW.override_context_window
BEGIN
  SELECT RAISE(ABORT, 'provider model parameter override must be a valid pair');
END;

CREATE TRIGGER provider_model_override_pair_update
BEFORE UPDATE OF override_context_window, override_max_tokens ON provider_model_states
WHEN
  (NEW.override_context_window IS NULL) <> (NEW.override_max_tokens IS NULL)
  OR NEW.override_max_tokens > NEW.override_context_window
BEGIN
  SELECT RAISE(ABORT, 'provider model parameter override must be a valid pair');
END;

CREATE TRIGGER provider_resolution_invalidate_insert AFTER INSERT ON provider_model_states BEGIN
  DELETE FROM provider_resolution_checkpoints WHERE provider_id = NEW.provider_id;
END;
CREATE TRIGGER provider_resolution_invalidate_update AFTER UPDATE ON provider_model_states
WHEN OLD.provider_id IS NOT NEW.provider_id OR OLD.model_id IS NOT NEW.model_id
  OR OLD.api IS NOT NEW.api OR OLD.source IS NOT NEW.source
  OR OLD.model_type IS NOT NEW.model_type OR OLD.type_override IS NOT NEW.type_override
  OR OLD.catalog_provider_id IS NOT NEW.catalog_provider_id OR OLD.catalog_model_id IS NOT NEW.catalog_model_id
  OR OLD.catalog_selection_json IS NOT NEW.catalog_selection_json
  OR OLD.service_metadata_json IS NOT NEW.service_metadata_json
  OR OLD.resolution_json IS NOT NEW.resolution_json
BEGIN
  DELETE FROM provider_resolution_checkpoints WHERE provider_id IN (OLD.provider_id, NEW.provider_id);
END;
CREATE TRIGGER provider_resolution_invalidate_delete AFTER DELETE ON provider_model_states BEGIN
  DELETE FROM provider_resolution_checkpoints WHERE provider_id = OLD.provider_id;
END;
`

export function completeClassifierModelTypeSchema(database: DatabaseSync): void {
  const row = database.prepare(`
    SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'provider_model_states'
  `).get() as { sql: string | null } | undefined
  if (!row?.sql || row.sql.includes(`'classifier'`))
    return

  const foreignKeys = database.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number } | undefined
  const restoreForeignKeys = Number(foreignKeys?.foreign_keys) === 1
  if (restoreForeignKeys)
    database.exec('PRAGMA foreign_keys = OFF')
  try {
    database.exec('BEGIN IMMEDIATE')
    try {
      database.exec(CLASSIFIER_MODEL_TYPE_SCHEMA_SQL)
      const violations = database.prepare('PRAGMA foreign_key_check').all()
      if (violations.length > 0)
        throw new Error('inconsistent schema after classifier model type migration')
      database.exec('COMMIT')
    }
    catch (error) {
      if (database.isTransaction)
        database.exec('ROLLBACK')
      throw error
    }
  }
  finally {
    if (restoreForeignKeys)
      database.exec('PRAGMA foreign_keys = ON')
  }
}
