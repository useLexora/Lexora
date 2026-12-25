import { join } from 'node:path'
import process from 'node:process'
import { resolveBuddySession } from '../../../apps/buddy/platform/native/nativeHost'
import { BuddyTreeStore } from '../../../apps/buddy/service/src/agent/sessions/tree/BuddyTreeStore'
import { openBuddySqliteDatabase } from '../../../apps/buddy/service/src/storage/database'
import { createThreadBindingRepository } from '../../../apps/buddy/service/src/storage/threadBindingRepository'

export { openBuddyDatabase, openBuddySqliteDatabase } from '../../../apps/buddy/service/src/storage/database'
export { activatePersistenceCandidate } from '../../../apps/buddy/service/src/storage/persistenceMigration/activatePersistenceCandidate'
export { BUDDY_MIGRATION_SCHEMA_VERSION, BUDDY_SCHEMA_VERSION } from '../../../apps/buddy/service/src/storage/schema'

export async function seedTaskSessions(profileRoot: string, appPath: string) {
  const database = openBuddySqliteDatabase({ databasePath: join(profileRoot, 'buddy/buddy.sqlite3') })
  const original = process.env.LEXORA_BUDDY_SESSION
  try {
    process.env.LEXORA_BUDDY_SESSION ??= resolveBuddySession({ appPath, isPackaged: false, resourcesPath: '' })
    const threads = createThreadBindingRepository(database)
    const conversationsDirectory = join(profileRoot, 'buddy/conversations')
    const store = new BuddyTreeStore({ conversationsDirectory, threads })
    try {
      for (const row of database.prepare('SELECT id, buddy_id, active_branch_id, created_at FROM conversations').all()) {
        const id = String(row.id)
        const thread = threads.ensureActor(id, String(row.buddy_id), String(row.created_at), String(row.active_branch_id))
        const tree = await store.open(id, join(conversationsDirectory, id, 'workspace'), thread.id)
        tree.manager.appendMessage({ role: 'user', content: `保留的历史内容 ${id}`, timestamp: Date.parse(String(row.created_at)) })
      }
    }
    finally { store.dispose() }
  }
  finally {
    database.close()
    if (original === undefined)
      delete process.env.LEXORA_BUDDY_SESSION
  }
}
