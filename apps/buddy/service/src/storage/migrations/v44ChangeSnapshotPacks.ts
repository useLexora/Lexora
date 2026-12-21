export const BUDDY_V44_CHANGE_SNAPSHOT_PACKS_SQL = `
CREATE TABLE change_snapshot_cleanup (
  change_set_id TEXT NOT NULL REFERENCES run_change_sets(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  PRIMARY KEY (change_set_id, name)
) STRICT;
CREATE INDEX capture_before_snapshot ON run_file_change_captures(before_snapshot_path COLLATE NOCASE) WHERE before_snapshot_path IS NOT NULL;
CREATE INDEX capture_after_snapshot ON run_file_change_captures(after_snapshot_path COLLATE NOCASE) WHERE after_snapshot_path IS NOT NULL;
`
