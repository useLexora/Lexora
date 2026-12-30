import { afterEach, describe, expect, it } from 'vitest'
import { executionMailboxMessageSchema } from '../../../../shared/executions/executionApi'
import { SqliteRunEventWriter } from '../../events/SqliteRunEventWriter'
import { seedQueuedAutomationRun } from '../../notifications/__tests__/automationResultFixture'
import { seedSqliteRun, sqliteRunFixtureTime } from '../../storage/__tests__/sqliteRunFixture'
import { openBuddySqliteDatabase } from '../../storage/database'
import { withTransaction } from '../../storage/transaction'
import { readDeliveryResult } from '../readDeliveryResult'

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const close of cleanup.splice(0))
    close()
})

function fixture() {
  const database = openBuddySqliteDatabase({ databasePath: ':memory:' })
  const writer = new SqliteRunEventWriter(database)
  cleanup.push(() => {
    writer.dispose()
    database.close()
  })
  seedSqliteRun(database, 'root')
  const append = (type: string, payload: unknown = {}, runId = 'root') => writer.append({ runId, type, payload, createdAt: sqliteRunFixtureTime })
  const answer = (messageId: string, text: string, runId = 'root') => append('message.completed', {
    role: 'assistant',
    messageId,
    content: { text },
    stopReason: 'completed',
  }, runId)
  const result = (runId = 'root') => readDeliveryResult(database, runId, 'result')
  const preview = (runId = 'root') => readDeliveryResult(database, runId, 'preview')
  append('run.started')
  return { database, writer, append, answer, result, preview }
}

const final = { role: 'assistant', messageId: 'final', phase: 'final_answer', content: { text: 'Final reply', providerId: 'fixture', modelId: 'model' }, stopReason: 'completed' }

describe('readDeliveryResult', () => {
  it('uses the exact completed root and last event sequence, even for tied timestamps and compacted history', () => {
    const { database, writer, append, answer, result, preview } = fixture()
    answer('z-earlier', 'Earlier conclusion')
    append('message.completed', { ...final, messageId: 'progress', phase: 'commentary', content: { text: 'Progress' } })
    append('tool.completed', { text: 'Tool secret' })
    append('message.tool_result', { role: 'tool', messageId: 'tool', content: { toolCallId: 'call', toolName: 'read', isError: false } })
    append('message.started', { role: 'assistant', messageId: 'final' })
    append('message.block.completed', { kind: 'reasoning', messageId: 'final', content: 'Thinking', contentIndex: 0 })
    append('message.block.completed', { kind: 'text', phase: 'commentary', messageId: 'final', content: 'Interim', contentIndex: 1 })
    append('message.delta', { messageId: 'final', delta: 'Draft' })
    append('message.completed', final)
    expect(result()).toBeNull()
    append('run.completed', { text: 'Not the result' })
    seedSqliteRun(database, 'another')
    append('run.started', {}, 'another')
    answer('latest', 'Other reply', 'another')
    append('run.completed', {}, 'another')
    expect(result('missing')).toBeNull()
    expect(result('another')).toBe('Other reply')
    expect(result()).toBe('Final reply')
    expect(writer.compactTerminalRun('root')).toBeGreaterThan(0)
    expect(result()).toBe('Final reply')
    expect(preview()).toBe('【回复预览】\nFinal reply')
  })

  it('keeps the full original result and marks a short preview without cutting a surrogate pair', () => {
    const { append, answer, result, preview } = fixture()
    const prefix = '字'.repeat(239)
    const text = `  ${prefix}🚀${'x'.repeat(4096)}\n`
    answer('answer', text)
    append('run.completed')
    expect(result()).toBe(text)
    expect(preview()).toBe(`【回复预览】\n${prefix}…`)
  })

  it('accepts a real automation binding and rejects its deleted occurrence', () => {
    const { database, append, answer, result } = fixture()
    seedQueuedAutomationRun(database, 'daily')
    append('run.started', {}, 'run-daily')
    answer('automation-answer', 'Report', 'run-daily')
    append('run.completed', {}, 'run-daily')
    expect(result('run-daily')).toBe('Report')
    database.prepare('UPDATE automation_occurrences SET deleted_at = ? WHERE run_id = ?').run(sqliteRunFixtureTime, 'run-daily')
    expect(result('run-daily')).toBeNull()
  })

  it.each(['actor_child', 'npc_child', 'maintenance'])('does not promote a %s reply to the root result', (kind) => {
    const { database, append, answer, result } = fixture()
    seedSqliteRun(database, 'child')
    database.prepare(`UPDATE runs SET execution_kind = ?, root_run_id = 'root', parent_run_id = 'root' WHERE id = 'child'`).run(kind)
    append('run.started', {}, 'child')
    answer('child-answer', 'Child reply', 'child')
    if (kind === 'npc_child') {
      const sent = append('execution.mailbox.sent', { kind: 'result', messageId: 'private', targetRunId: 'root', targetGeneration: 0, text: 'Private report' }, 'child')
      const { messageId, sourceRunId, payloadHash } = executionMailboxMessageSchema.parse(sent.payload)
      const receipt = { messageId, sourceRunId, payloadHash, contextEntryId: 'entry' }
      append('execution.mailbox.accepted', receipt)
      append('execution.mailbox.consumed', receipt)
    }
    append('run.completed', {}, 'child')
    append('run.completed')
    expect(result('child')).toBeNull()
    expect(result()).toBeNull()
  })

  it('refuses unphased text combined with commentary in the same message', () => {
    const { append, answer, result } = fixture()
    append('message.block.completed', { kind: 'text', phase: 'commentary', messageId: 'mixed', content: 'Interim', contentIndex: 0 })
    answer('mixed', 'InterimReply')
    append('run.completed')
    expect(result()).toBeNull()
  })

  it.each([
    ['commentary', 'message.completed', { ...final, phase: 'commentary' }],
    ['tool use', 'message.completed', { ...final, stopReason: 'tool_use' }],
    ['deferred', 'message.completed', { ...final, stopReason: 'deferred' }],
    ['failed', 'message.completed', { ...final, stopReason: 'failed' }],
    ['length limit', 'message.completed', { ...final, stopReason: 'length' }],
    ['truncated projection', 'message.completed', { ...final, content: { text: 'Partial', truncated: true } }],
    ['blank', 'message.completed', { ...final, content: { text: ' \n ' } }],
    ['interrupted', 'message.interrupted', { role: 'assistant', messageId: 'final', reason: 'runtime_restarted', content: { text: 'Partial', state: 'interrupted', truncated: false } }],
    ['unfinished', 'message.delta', { messageId: 'final', delta: 'Draft' }],
  ] as const)('does not fall back to earlier text for a %s ending', (_, type, payload) => {
    const { append, answer, result, preview } = fixture()
    answer('earlier', 'Do not send')
    append(type, payload)
    append('run.completed')
    expect(result()).toBeNull()
    expect(preview()).toBeNull()
  })

  it.each([
    ['missing publication', `DELETE FROM conversation_publications WHERE message_id = 'final'`],
    ['missing completion event', `DELETE FROM run_events WHERE sequence = 3`],
    ['missing message', `DELETE FROM messages WHERE id = 'final'`],
    ['stale public head', `UPDATE conversation_public_heads SET sequence = 2`],
    ['wrong author', `UPDATE conversation_publications SET author_actor_id = 'other' WHERE message_id = 'final'`],
    ['wrong source', `UPDATE conversation_publications SET source_sequence = 2 WHERE message_id = 'final'`],
    ['unrelated text', `UPDATE messages SET content_json = '{"text":"Private"}' WHERE id = 'final'`],
    ['malformed event', `UPDATE run_events SET payload_json = 'invalid' WHERE sequence = 3`],
    ['different message ID', `UPDATE run_events SET payload_json = json_set(payload_json, '$.messageId', 'earlier') WHERE sequence = 3`],
    ['unsupported payload', `UPDATE run_events SET payload_json = json_set(payload_json, '$.private', 1) WHERE sequence = 3`],
    ['wrong format', `UPDATE run_events SET format_version = 2 WHERE sequence = 3`],
  ])('refuses a %s even if the previous segment was valid', (_, sql) => {
    const { database, append, answer, result, preview } = fixture()
    answer('earlier', 'Earlier reply')
    append('message.completed', final)
    database.exec(sql)
    append('run.completed')
    expect(result()).toBeNull()
    expect(preview()).toBeNull()
  })

  it('checks the active branch and inherited triggering input, including invalidated ancestry', () => {
    const { database, append, answer, result } = fixture()
    database.exec(`INSERT INTO conversation_branches (id, conversation_id, parent_branch_id, forked_from_message_id, created_at)
      SELECT 'fork', conversation_id, branch_id, id, created_at FROM messages WHERE id = 'input-root';
      UPDATE runs SET branch_id = 'fork' WHERE id = 'root'`)
    answer('answer', 'Regenerated')
    append('run.completed')
    expect(result()).toBeNull()
    database.exec(`UPDATE conversations SET active_branch_id = 'fork'`)
    expect(result()).toBe('Regenerated')
    database.exec(`UPDATE conversation_branches SET forked_from_message_id = 'missing' WHERE id = 'fork'`)
    expect(result()).toBeNull()
  })

  it.each([
    ['deleted task', `UPDATE conversations SET deleted_at = updated_at`],
    ['archived task', `UPDATE conversations SET archived_at = updated_at`],
    ['invalid input', `UPDATE runs SET triggering_message_id = 'answer'`],
    ['invalid root', `UPDATE runs SET root_run_id = NULL`],
    ['compaction', `UPDATE runs SET purpose = 'conversation.compaction'`],
    ['unbound automation', `UPDATE runs SET purpose = 'automation'`],
    ['invalidated projection', `UPDATE run_event_maintenance SET recovery_pending = 1`],
  ])('rechecks a %s when delivery is retried', (_, sql) => {
    const { database, append, answer, result } = fixture()
    answer('answer', 'Reply')
    append('run.completed')
    expect(result()).toBe('Reply')
    database.exec(sql)
    expect(result()).toBeNull()
  })

  it('rejects uncommitted completion and a subsequent failure', () => {
    const { database, append, answer, result } = fixture()
    answer('answer', 'Reply')
    expect(() => withTransaction(database, () => {
      append('run.completed')
      result()
    })).toThrow('active transaction')
    expect(result()).toBeNull()
    append('run.failed', { errorCode: 'FAILED' })
    expect(result()).toBeNull()
  })
})
