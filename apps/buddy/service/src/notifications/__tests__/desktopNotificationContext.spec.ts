import type { RuntimeRequestHandler } from '../../../../shared/runtime/rpcPeer'
import { describe, expect, it, onTestFinished } from 'vitest'
import { SqliteRunEventWriter } from '../../events/SqliteRunEventWriter'
import { seedSqliteRun, sqliteRunFixtureTime } from '../../storage/__tests__/sqliteRunFixture'
import { createConversationRepository } from '../../storage/conversationRepository'
import { openBuddyMigrationCandidate } from '../../storage/database'
import { registerDesktopNotificationContextRpc } from '../registerNotificationRpc'

function fixture() {
  const database = openBuddyMigrationCandidate({ databasePath: ':memory:' })
  database.exec(`UPDATE storage_profile SET authority = 'sqlite', migration_state = 'ready'`)
  seedSqliteRun(database, 'root')
  database.exec(`UPDATE conversations SET title = '当前任务'`)
  const writer = new SqliteRunEventWriter(database)
  const handlers = new Map<string, RuntimeRequestHandler>()
  const dispose = registerDesktopNotificationContextRpc({
    database,
    conversations: createConversationRepository(database),
    rpc: {
      onRequest(method, handler) {
        handlers.set(method, handler)
        return () => handlers.delete(method)
      },
    },
  })
  onTestFinished(() => {
    dispose()
    writer.dispose()
    database.close()
  })
  const read = (event: { runId: string, type: string, sequence: number, createdAt: string }, includeSubtasks = true) => {
    const { runId, sequence, type, createdAt } = event
    return handlers.get('notifications.desktopContext')!({ runId, sequence, type, createdAt, includeSubtasks })
  }
  const append = (runId: string, type: string, payload: unknown = {}) => writer.append({ runId, type, createdAt: sqliteRunFixtureTime, payload })
  return { database, read, append }
}

describe('desktop notification context', () => {
  it('only returns the exact committed event and visible result, without its private payload', () => {
    const { database, append, read } = fixture()
    const event = append('root', 'run.failed', { errorMessage: 'private error text' })
    expect(read(event, false)).toEqual({ conversationId: 'task-1', runId: 'root', title: '当前任务', kind: 'root', revealResult: true })
    expect(read({ ...event, sequence: event.sequence + 1 })).toBeNull()
    expect(read({ ...event, type: 'run.completed' })).toBeNull()
    expect(read({ ...event, createdAt: '2026-10-01T00:00:00.000Z' })).toBeNull()
    database.exec(`UPDATE conversations SET deleted_at = created_at`)
    expect(read(event)).toBeNull()
  })

  it('returns only the enabled child excerpt and its ordinal across actor and NPC children', () => {
    const { database, append, read } = fixture()
    for (const kind of ['actor_child', 'npc_child']) {
      seedSqliteRun(database, kind)
      database.prepare(`UPDATE runs SET root_run_id = 'root', parent_run_id = 'root', execution_kind = ? WHERE id = ?`).run(kind, kind)
    }
    database.prepare(`INSERT INTO run_inputs (run_id, prompt, attachment_ids_json, context_items_json, created_at)
      VALUES ('npc_child', ?, '[]', '[]', ?)`).run(`${'摘'.repeat(300)}private suffix`, sqliteRunFixtureTime)
    const event = append('npc_child', 'run.completed')
    expect(read(event, false)).toBeNull()
    expect(read(event)).toEqual({
      conversationId: 'task-1',
      runId: 'npc_child',
      title: '当前任务',
      kind: 'npc_child',
      buddyName: expect.any(String),
      ordinal: 2,
      task: '摘'.repeat(300),
    })
    database.exec(`INSERT INTO conversation_branches (id, conversation_id, created_at) VALUES ('hidden', 'task-1', '${sqliteRunFixtureTime}');
      UPDATE runs SET branch_id = 'hidden' WHERE id = 'npc_child'`)
    expect(read(event)).toBeNull()
  })

  it('checks the specific approval rather than any pending approval in the run', () => {
    const { append, read } = fixture()
    append('root', 'run.started')
    const request = (id: string) => append('root', 'approval.requested', {
      id,
      runId: 'root',
      toolCallId: `tool-${id}`,
      kind: 'shell',
      status: 'pending',
      summary: 'Private summary',
      payload: { card: 'shell', toolName: 'bash', command: 'fixture', allowForTurn: false },
      createdAt: sqliteRunFixtureTime,
      resolvedAt: null,
    })
    const first = request('first')
    const second = request('second')
    expect(read(first)).toEqual({ conversationId: 'task-1', runId: 'root', title: '当前任务', kind: 'root', revealResult: false })
    append('root', 'approval.resolved', { id: 'first', status: 'denied', resolvedAt: sqliteRunFixtureTime })
    expect(read(first)).toBeNull()
    expect(read(second)).toMatchObject({ runId: 'root', revealResult: false })
    append('root', 'run.completed')
    expect(read(second)).toBeNull()
  })
})
