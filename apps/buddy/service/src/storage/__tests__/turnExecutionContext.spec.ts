import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { recoverSqliteRuns } from '../../runs/recoverSqliteRuns'
import { createSpaceExecutionContext } from '../../spaces/spaceExecutionContext'
import { createChatQueueRepository } from '../chatQueueRepository'
import { openBuddySqliteDatabase } from '../database'
import { createRunRepository } from '../runRepository'
import { createTurnRequestRepository } from '../turnRequestRepository'
import { createSpaceTurnFixture } from './turnExecutionContextFixture'

const workspace = { wsl: { distributionId: '4b15bbcb-76fe-4c80-883e-82d39658b854', distributionName: 'Example', uid: 1000, user: 'dev', home: '/home/dev' } }
const denied = expect.objectContaining({ code: 'DIRECTORY_NOT_AUTHORIZED' })

function fixture(local = false) {
  const database = openBuddySqliteDatabase({ databasePath: ':memory:' })
  onTestFinished(() => database.close())
  return createSpaceTurnFixture(database, local ? {} : workspace)
}

describe('interactive turn execution targets', () => {
  it('preserves the accepted directory versions through restart, interrupted retry and paused queue dispatch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'buddy-turn-target-'))
    const databasePath = join(root, 'test.sqlite3')
    let database = openBuddySqliteDatabase({ databasePath })
    onTestFinished(() => {
      database.close()
      rmSync(root, { recursive: true, force: true })
    })
    const f = createSpaceTurnFixture(database, workspace)
    const context = createSpaceExecutionContext(f.space)
    const initial = f.turns.prepare(await f.prepare('initial'))
    const queued = f.queue.enqueue(await f.prepare('queued', initial))
    database.close()
    database = openBuddySqliteDatabase({ databasePath })
    await recoverSqliteRuns({ database, conversationsDirectory: join(root, 'conversations') })
    const runs = createRunRepository(database)
    const turns = createTurnRequestRepository(database)
    const queue = createChatQueueRepository(database)
    expect(runs.findById(initial.runId)).toMatchObject({ status: 'failed', errorCode: 'RUNTIME_RESTARTED', executionContext: context })
    expect(queue.list(initial)).toMatchObject([{ id: queued.id, state: 'paused' }])
    const retry = turns.retryInterrupted({ runId: 'retry', requestId: initial.requestId, createdAt: f.now })
    expect(runs.findById(retry.runId)?.executionContext).toEqual(context)
    runs.reconcileTerminal(retry.runId, 'completed', f.now, null)
    const pending = queue.pending(queued)!
    expect(pending.executionContext).toEqual(context)
    const dispatched = turns.prepare(pending)
    expect(runs.findById(dispatched.runId)?.executionContext).toEqual(context)
    expect(queue.list(initial)).toEqual([])
  })

  it('rejects a changed target at commit, including a forged refreshed queue envelope, without consuming the item', async () => {
    const f = fixture()
    const root = f.turns.prepare(await f.prepare('start'))
    f.runs.markRunning(root.runId, f.now)
    const accepted = f.queue.enqueue(await f.prepare('queued', root))
    const pending = await f.chat.refreshQueuedInput(f.queue.pending(accepted)!)
    const next = await f.prepare('later', root)
    f.database.prepare('UPDATE space_directory_bindings SET revoked_at = ? WHERE id = ?').run(f.now, 'shared')
    const changed = createSpaceExecutionContext(f.spaces.findById(f.space.id)!)
    const forged = { ...pending, executionContext: changed }
    expect(() => f.queue.enqueue(next)).toThrow(denied)
    expect(() => f.queue.commitInRun(forged, root.runId, undefined)).toThrow(denied)
    await expect(f.chat.refreshQueuedInput(pending)).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    f.runs.reconcileTerminal(root.runId, 'completed', f.now, null)
    expect(() => f.turns.prepare(forged)).toThrow(denied)
    expect(f.queue.list(root)).toMatchObject([{ id: accepted.id, state: 'waiting' }])
    expect(f.conversations.listBranchMessages(root.conversationId, root.branchId)).toHaveLength(1)
    f.queue.cancel(accepted)
    expect(() => f.turns.prepare(next)).toThrow(denied)
    const fresh = f.turns.prepare(await f.prepare('fresh', root))
    expect(f.runs.findById(fresh.runId)?.executionContext).toEqual(changed)
    expect(f.runs.findById(root.runId)?.executionContext).toEqual(createSpaceExecutionContext(f.space))
  })

  it('accepts same-target steering and refuses a late question answer after the original directory is replaced', async () => {
    const f = fixture()
    const root = f.turns.prepare(await f.prepare('first'))
    f.runs.markRunning(root.runId, f.now)
    const delivery = { mode: 'current' as const, actorId: 'default', target: { runId: root.runId, rootRunId: root.runId } }
    const item = f.queue.enqueue({ ...await f.prepare('steer', root), delivery })
    const pending = await f.chat.refreshQueuedInput(f.queue.pending(item)!)
    f.queue.commitInRun(pending, root.runId, undefined)
    expect(f.queue.list(root)).toEqual([])
    expect(f.conversations.listBranchMessages(root.conversationId, root.branchId)).toHaveLength(2)
    f.runs.reconcileTerminal(root.runId, 'completed', f.now, null)
    f.database.prepare('UPDATE execution_state SET cleanup_state = \'clean\' WHERE run_id = ?').run(root.runId)
    const request = { id: 'question', status: 'answered', conversationId: root.conversationId, branchId: root.branchId }
    f.database.prepare('INSERT INTO user_questions (id, run_id, tool_call_id, request_json) VALUES (?, ?, ?, ?)').run(request.id, root.runId, 'ask', JSON.stringify(request))
    f.database.prepare('UPDATE space_directory_bindings SET revision = revision + 1 WHERE id = ?').run('project')
    const answer = { ...await f.prepare('answer', root), draft: null, requestId: `question-reply:${request.id}`, questionReply: { requestId: request.id, sourceRunId: root.runId } }
    expect(() => f.turns.prepare(answer)).toThrow(denied)
    expect(f.turns.findByRequestId(answer.requestId)).toBeNull()
  })

  it('does not retarget a retry, but uses the current binding for a newly prepared edit or regeneration', async () => {
    const f = fixture()
    const start = await f.prepare('start')
    const first = f.turns.prepare(start)
    f.runs.reconcileTerminal(first.runId, 'failed', f.now, 'RUNTIME_RESTARTED')
    const edit = () => f.chat.prepareEdit({ ...f.snapshot('edit', { kind: 'message_edit', conversationId: first.conversationId, branchId: first.branchId, userMessageId: start.userMessageId }), conversationId: first.conversationId, userMessageId: start.userMessageId })
    const regenerate = () => f.chat.prepareRegenerate({ requestId: 'regenerate', conversationId: first.conversationId, sourceRunId: first.runId })
    const staleEdit = await edit()
    const staleRegeneration = await regenerate()
    f.database.prepare('UPDATE space_directory_bindings SET revision = revision + 1 WHERE id = ?').run('project')
    expect(() => f.turns.retryInterrupted({ runId: 'retry', requestId: first.requestId, createdAt: f.now })).toThrow(denied)
    expect(() => f.turns.edit(staleEdit.prepared)).toThrow(denied)
    expect(() => f.turns.regenerate(staleRegeneration)).toThrow(denied)
    expect(f.turns.prepare(start)).toMatchObject({ created: false, runId: first.runId })
    expect(f.conversations.listBranches(first.conversationId)).toHaveLength(1)
    const current = createSpaceExecutionContext(f.spaces.findById(f.space.id)!)
    const edited = f.turns.edit((await edit()).prepared)
    const regenerated = f.turns.regenerate(await regenerate())
    expect(f.runs.findById(edited.runId)?.executionContext).toEqual(current)
    expect(f.runs.findById(regenerated.runId)?.executionContext).toEqual(current)
  })

  it('keeps unbound history unchanged after a move and never retries local work on a Linux target', async () => {
    const f = fixture()
    const input = await f.chat.prepareStart(f.snapshot('global', { kind: 'global' }))
    const first = f.turns.prepare(input.prepared)
    f.runs.reconcileTerminal(first.runId, 'failed', f.now, 'RUNTIME_RESTARTED')
    f.conversations.setSpace({ id: first.conversationId, spaceId: f.space.id, updatedAt: f.now })
    expect(() => f.turns.retryInterrupted({ runId: 'retry', requestId: first.requestId, createdAt: f.now })).toThrow(denied)
    const fresh = f.turns.prepare(await f.prepare('moved', first))
    expect(f.runs.findById(fresh.runId)?.executionContext).toEqual(createSpaceExecutionContext(f.space))
    expect(f.runs.findById(first.runId)?.executionContext).toBeNull()
  })

  it('refuses a restored Linux space without a current primary grant, including input prepared before revocation', async () => {
    const f = fixture()
    const prepared = await f.prepare('before')
    f.database.prepare('UPDATE space_directory_bindings SET revoked_at = ?, resources_trusted_at = NULL WHERE space_id = ?').run(f.now, f.space.id)
    expect(() => f.turns.prepare(prepared)).toThrow(denied)
    await expect(f.prepare('after')).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    expect(f.conversations.findById(prepared.conversationId)).toBeNull()
  })

  it.each(['local', 'linux'])('keeps legacy %s queue data readable without inventing a remote grant', async (kind) => {
    const f = fixture(kind === 'local')
    const first = f.turns.prepare(await f.prepare('initial'))
    const item = f.queue.enqueue(await f.prepare('queued', first))
    f.runs.reconcileTerminal(first.runId, 'completed', f.now, null)
    f.database.prepare(`UPDATE chat_queue SET prepared_json = json_remove(prepared_json, '$.executionContext') WHERE id = ?`).run(item.id)
    const pending = f.queue.pending(item)!
    if (kind === 'local') {
      const fresh = f.turns.prepare(await f.chat.refreshQueuedInput(pending))
      expect(f.runs.findById(fresh.runId)?.executionContext).toEqual(createSpaceExecutionContext(f.space))
    }
    else {
      await expect(f.chat.refreshQueuedInput(pending)).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
      expect(() => f.turns.prepare(pending)).toThrow(denied)
      expect(f.queue.list(first)).toMatchObject([{ id: item.id }])
      expect(f.queue.cancel(item)).toBe(true)
    }
  })
})
