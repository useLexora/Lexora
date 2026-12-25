export const BUDDY_V51_SESSION_TREES_SQL = `
CREATE TABLE session_trees (
  session_file TEXT PRIMARY KEY CHECK (session_file GLOB 'sqlite:session:?*'),
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  thread_id TEXT REFERENCES execution_threads(id) ON DELETE CASCADE,
  migrated_from TEXT,
  header_json TEXT NOT NULL CHECK (json_valid(header_json) AND json_extract(header_json, '$.type') IS 'session'),
  entry_count INTEGER NOT NULL DEFAULT 0 CHECK (entry_count >= 0)
) STRICT;
CREATE INDEX session_tree_conversation ON session_trees(conversation_id);
CREATE INDEX session_tree_thread ON session_trees(thread_id);

CREATE TABLE session_entries (
  session_file TEXT NOT NULL REFERENCES session_trees(session_file) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq > 0),
  entry_json TEXT NOT NULL CHECK (
    json_valid(entry_json) AND json_type(entry_json) = 'object'
    AND json_type(entry_json, '$.type') IS 'text' AND json_extract(entry_json, '$.type') != 'session'
  ),
  PRIMARY KEY(session_file, seq)
) STRICT;
`
