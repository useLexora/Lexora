export const BUDDY_V49_EXECUTION_REVISION_SQL = `
ALTER TABLE buddies ADD COLUMN execution_revision INTEGER NOT NULL DEFAULT 1 CHECK (execution_revision > 0);
UPDATE buddies SET execution_revision = revision;
`
