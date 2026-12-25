import assert from 'node:assert/strict'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// Read a single committed version even if the desktop app is still running.
export function readRunSession(home, runId) {
  const database = new DatabaseSync(path.join(home, 'buddy/buddy.sqlite3'), { readOnly: true })
  try {
    database.exec('BEGIN')
    const run = database.prepare(`
      SELECT id, conversation_id, thread_id, pi_session_file FROM runs
      WHERE (? IS NULL OR id = ?) ORDER BY started_at DESC, id DESC LIMIT 1
    `).get(runId ?? null, runId ?? null)
    assert.ok(run?.pi_session_file, 'Expected a persisted run session')
    const locator = run.pi_session_file
    assert.match(locator, /^sqlite:session:.+/)
    const tree = database.prepare('SELECT * FROM session_trees WHERE session_file = ?').get(locator)
    assert.equal(tree?.conversation_id, run.conversation_id)
    if (tree.thread_id !== null)
      assert.equal(tree.thread_id, run.thread_id)
    const header = JSON.parse(tree.header_json)
    assert.equal(header.type, 'session')
    const rows = database.prepare('SELECT seq, entry_json FROM session_entries WHERE session_file = ? ORDER BY seq').all(locator)
    assert.equal(rows.length, tree.entry_count)
    const entries = rows.map((row, index) => {
      assert.equal(row.seq, index + 1)
      return JSON.parse(row.entry_json)
    })
    const binding = database.prepare('SELECT thread_id, root_entry_id FROM execution_thread_bindings WHERE session_file = ?').get(locator)
    if (!tree.migrated_from || binding) {
      assert.equal(binding?.thread_id, run.thread_id)
      const root = entries.find(entry => entry.id === binding.root_entry_id)
      assert.equal(root?.customType, 'lexora.conversation.root.v1')
      assert.equal(root.data.conversationId, run.conversation_id)
      assert.equal(root.data.threadId, run.thread_id)
    }
    return { locator, records: [header, ...entries], migratedFrom: tree.migrated_from }
  }
  finally {
    database.close()
  }
}
