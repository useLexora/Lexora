import type { DatabaseSync } from 'node:sqlite'
import { withTransaction } from '../transaction'

export function completeMutationCallIdentitySchema(database: DatabaseSync): void {
  const columns = new Set(database.prepare('PRAGMA table_info(run_mutation_leases)').all().map(row => row.name))
  if (columns.has('tool_call_sequence'))
    return
  withTransaction(database, () => {
    database.exec(`
      ALTER TABLE run_mutation_leases ADD COLUMN tool_call_id TEXT;
      ALTER TABLE run_mutation_leases ADD COLUMN tool_name TEXT;
      ALTER TABLE run_mutation_leases ADD COLUMN tool_call_sequence INTEGER
        CHECK ((tool_call_sequence IS NULL AND tool_call_id IS NULL AND tool_name IS NULL)
          OR (tool_call_sequence IS NOT NULL AND tool_call_sequence >= 0 AND tool_call_id IS NOT NULL AND tool_name IS NOT NULL));
      CREATE INDEX mutation_leases_call ON run_mutation_leases(run_id, tool_call_id, tool_name);
    `)
  })
}
