import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { createRequire, isBuiltin } from 'node:module'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../../../', import.meta.url))

export async function prepareTaskArchiveProfile(home, output, origin, { legacyTasks = 1, legacyFiles = 1 } = {}) {
  assert.ok(['upgraded', 'sqlite'].includes(origin), 'Archive fixture requires a profile origin')
  const upgrade = origin === 'upgraded'
  const sourceRoot = upgrade ? path.join(home, 'source') : home
  if (upgrade) {
    await fs.mkdir(sourceRoot, { mode: 0o700 })
    await fs.copyFile(path.join(home, 'config.toml'), path.join(sourceRoot, 'config.toml'))
  }
  assert(Number.isInteger(legacyTasks) && legacyTasks >= 1 && legacyTasks <= 100)
  assert(Number.isInteger(legacyFiles) && legacyFiles >= 1 && legacyFiles <= 64)
  const legacyTaskIds = Array.from({ length: legacyTasks }, (_, index) => index ? `archive-legacy-${index}` : 'archive-legacy')
  const requireBuddy = createRequire(path.join(root, 'apps/buddy/package.json'))
  const { build } = await import(pathToFileURL(requireBuddy.resolve('vite')).href)
  await build({ configFile: false, logLevel: 'error', build: {
    ssr: path.join(root, '.playwright/scripts/__tests__/task-archive-profile.ts'),
    outDir: output,
    target: 'node26',
    rolldownOptions: { external: isBuiltin, output: { entryFileNames: 'prepare.mjs', format: 'es' } },
  } })
  const { BUDDY_MIGRATION_SCHEMA_VERSION, BUDDY_SCHEMA_VERSION, activatePersistenceCandidate, openBuddyDatabase, openBuddySqliteDatabase, seedTaskSessions } = await import(pathToFileURL(path.join(output, 'prepare.mjs')).href)
  const open = upgrade ? openBuddyDatabase : openBuddySqliteDatabase
  const database = open({ databasePath: path.join(sourceRoot, 'buddy/buddy.sqlite3') })
  try {
    assert.equal(database.prepare('PRAGMA user_version').get().user_version, upgrade ? BUDDY_SCHEMA_VERSION : BUDDY_MIGRATION_SCHEMA_VERSION)
    const now = new Date().toISOString()
    const tasks = [
      ['archive-active', '可归档的历史任务', null, null],
      ['archive-existing', '已经归档的历史任务', now, null],
      ...legacyTaskIds.map((id, index) => [id, `模拟旧版已移除任务 ${index + 1}`, null, now]),
    ]
    for (const [id, title, archived, deleted] of tasks) {
      database.prepare('INSERT INTO conversations (id, title, buddy_id, active_branch_id, created_at, updated_at, archived_at, deleted_at) VALUES (?, ?, (SELECT default_buddy_id FROM buddy_catalog WHERE id = 1), ?, ?, ?, ?, ?)').run(id, title, `branch-${id}`, now, now, archived, deleted)
      database.prepare('INSERT INTO conversation_members (conversation_id, actor_id, joined_at) SELECT ?, default_buddy_id, ? FROM buddy_catalog WHERE id = 1').run(id, now)
      database.prepare('INSERT INTO task_attention (conversation_id) VALUES (?)').run(id)
      database.prepare('INSERT INTO conversation_branches (id, conversation_id, created_at) VALUES (?, ?, ?)').run(`branch-${id}`, id, now)
      database.prepare('INSERT INTO messages (id, conversation_id, branch_id, role, content_json, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(`message-${id}`, id, `branch-${id}`, 'user', JSON.stringify({ text: `保留的历史内容 ${id}` }), now)
    }
  }
  finally { database.close() }
  const profileRoot = upgrade
    ? (await activatePersistenceCandidate({ sourceRoot, candidateRoot: path.join(home, 'migration'), leaseDirectory: path.join(home, 'leases'), signal: new AbortController().signal })).profileRoot
    : home
  await seedTaskSessions(profileRoot, path.join(root, 'apps/buddy'))
  const databasePath = path.join(profileRoot, 'buddy/buddy.sqlite3')
  const ready = openBuddySqliteDatabase({ databasePath })
  try {
    assert.equal(ready.prepare('PRAGMA user_version').get().user_version, BUDDY_MIGRATION_SCHEMA_VERSION)
    assert.equal(ready.prepare('SELECT authority FROM storage_profile WHERE id = 1').get().authority, 'sqlite')
    assert.equal(ready.prepare('SELECT count(*) AS n FROM session_trees').get().n, legacyTasks + 2)
    assert.equal(ready.prepare('SELECT count(*) AS n FROM session_entries').get().n, (legacyTasks + 2) * 2)
  }
  finally { ready.close() }
  const owned = path.join(profileRoot, 'buddy/conversations/archive-legacy/workspace')
  const activeOwned = path.join(profileRoot, 'buddy/conversations/archive-active/workspace')
  for (const id of legacyTaskIds) {
    const directory = path.join(profileRoot, 'buddy/conversations', id, 'workspace')
    await fs.mkdir(directory, { recursive: true })
    await Promise.all(Array.from({ length: legacyFiles }, (_, index) => fs.writeFile(path.join(directory, index ? `owned-${index}.txt` : 'owned.txt'), 'Task-owned fixture')))
  }
  const external = path.join(home, 'external')
  await fs.mkdir(activeOwned, { recursive: true })
  await fs.mkdir(external, { recursive: true })
  await fs.writeFile(path.join(activeOwned, 'owned.txt'), 'Task-owned fixture')
  await fs.writeFile(path.join(external, 'keep.txt'), 'External fixture must survive')
  return { profileRoot, databasePath, owned, activeOwned, external, legacyTaskIds }
}

export async function taskExists(app, databasePath, id) {
  return app.evaluate(({ app }, { databasePath, id }) => {
    if (app.getName() !== 'Lexora Buddy Test')
      throw new Error('Archive assertions require an isolated test profile')
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    const database = new DatabaseSync(databasePath, { readOnly: true })
    try {
      const state = database.prepare(`
        SELECT EXISTS(SELECT 1 FROM conversations WHERE id = ?) AS present,
          (SELECT count(*) FROM session_trees WHERE conversation_id = ?) AS trees,
          (SELECT count(*) FROM session_entries WHERE session_file IN (SELECT session_file FROM session_trees WHERE conversation_id = ?)) AS entries,
          EXISTS(SELECT 1 FROM session_entries e LEFT JOIN session_trees t ON e.session_file = t.session_file WHERE t.session_file IS NULL) AS orphan
      `).get(id, id, id)
      if (state.trees !== state.present || state.entries !== state.present * 2 || state.orphan)
        throw new Error('Task and session tree have inconsistent lifetimes')
      return !!state.present
    }
    finally { database.close() }
  }, { databasePath, id })
}
