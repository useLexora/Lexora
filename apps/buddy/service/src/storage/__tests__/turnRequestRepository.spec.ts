import type { DatabaseSync } from 'node:sqlite'
import type { UserQuestionRequest } from '../../../../shared/questions/userQuestionApi'
import type { ChatTurnServiceOptions } from '../../chat/ChatTurnService'
import type { TurnRequestCommit } from '../../chat/TurnRequestService'
import { afterEach, describe, expect, it } from 'vitest'
import { createBuddyUserContent } from '../../../../shared/conversation/buddyUserContent'
import { ChatTurnService } from '../../chat/ChatTurnService'
import { TurnRequestService } from '../../chat/TurnRequestService'
import { RunEventCorruptionError } from '../../events/RunEventFailure'
import { createAttachmentRepository } from '../attachmentRepository'

import { ComposerDraftCommitConflictError } from '../commitComposerDraft'
import { createComposerDraftRepository } from '../composerDraftRepository'
import { createConversationRepository } from '../conversationRepository'
import { openBuddyDatabase, withTransaction } from '../database'
import { createRunInputRepository } from '../runInputRepository'
import { createRunRepository } from '../runRepository'
import { createThreadBindingRepository } from '../threadBindingRepository'
import {
  createTurnRequestRepository,
  TurnRequestConflictError,
} from '../turnRequestRepository'
import { createExecutionStorageFixture } from './executionFixture'

const databases: DatabaseSync[] = []

afterEach(() => {
  for (const database of databases.splice(0))
    database.close()
})

describe('turnRequestRepository', () => {
  it('publishes accepted facts only after the outer owner transaction commits', () => {
    const database = createDatabase()
    const service = new TurnRequestService(database)
    const events: TurnRequestCommit[] = []
    service.onDidCommit(event => events.push(event))
    const original = createComposerDraftRepository(database).findById('draft-1')
    expect(() => withTransaction(database, () => {
      service.prepare(createInput())
      expect(events).toEqual([])
      throw new Error('owner rejected')
    })).toThrow('owner rejected')
    expect(database.prepare('SELECT id FROM runs').all()).toEqual([])
    expect(createComposerDraftRepository(database).findById('draft-1')).toEqual(original)
    expect(events).toEqual([])
    withTransaction(database, () => {
      service.prepare(createInput())
      expect(events).toEqual([])
    })
    expect(events).toHaveLength(1)
    expect(database.prepare('SELECT id FROM runs').all()).toEqual([{ id: 'run-1' }])
    service.dispose()
  })

  it('continues a persisted question answer without reading or consuming a composer draft', () => {
    const database = createDatabase()
    const repository = createTurnRequestRepository(database)
    repository.prepare(createInput())
    database.prepare('UPDATE runs SET status = \'completed\' WHERE id = \'run-1\'').run()
    database.prepare('UPDATE execution_state SET phase = \'closed\', cleanup_state = \'clean\' WHERE run_id = \'run-1\'').run()
    const draft = createComposerDraftRepository(database).findById('draft-1')
    const input = { ...createInput(), draft: null, requestId: 'question-reply:question', requestFingerprint: 'question-answer', questionReply: { requestId: 'question', sourceRunId: 'run-1' }, runId: 'reply-run', userMessageId: 'reply-message', actorIds: ['default'] }
    expect(() => repository.prepare(input)).toThrow(TurnRequestConflictError)
    database.prepare('INSERT INTO user_questions (id, run_id, tool_call_id, request_json) VALUES (?, ?, ?, ?)')
      .run('question', 'run-1', 'ask-call', JSON.stringify({ id: 'question', status: 'answered', conversationId: input.conversationId, branchId: input.branchId }))
    expect(() => repository.prepare({ ...input, branchId: 'foreign' })).toThrow(TurnRequestConflictError)
    const reply = repository.prepare(input)
    expect(reply.draftReceipt).toBeNull()
    expect(reply.committedFacts?.some(fact => fact.kind === 'draft.consumed')).toBe(false)
    expect(repository.prepare(input)).toMatchObject({ created: false, runId: reply.runId })
    expect(createComposerDraftRepository(database).findById('draft-1')).toEqual(draft)
    expect(database.prepare('SELECT draft_id FROM turn_requests WHERE request_id = ?').get(input.requestId)?.draft_id).toBeNull()
    expect(database.prepare('SELECT COUNT(*) AS count FROM runs').get()?.count).toBe(2)
  })

  it.each(['inherited', 'role', 'historical'] as const)('preserves separate permissions for a late question reply with %s read-only restrictions', async (kind) => {
    const f = createExecutionStorageFixture()
    databases.push(f.database)
    f.executions.admitChild(f.child('source', f.actor.id))
    const snapshot = f.snapshot(f.actor.id)
    if (kind === 'role')
      snapshot.settings.limits.fileAccess = 'read_only'
    const base = kind === 'historical' ? 'read_only' : 'full_access'
    f.database.prepare('UPDATE conversations SET execution_profile = ?').run('full_access')
    f.database.prepare('UPDATE runs SET execution_profile = ?, actor_snapshot_json = ? WHERE id = ?').run(base, JSON.stringify(snapshot), 'source')
    if (kind === 'inherited')
      f.executions.setFileAccessCeiling('source')
    f.database.prepare('UPDATE runs SET status = \'completed\'').run()
    f.database.prepare('UPDATE execution_state SET phase = \'closed\', cleanup_state = \'clean\'').run()
    const source = f.runs.findById('source')!
    const request: UserQuestionRequest = {
      id: 'question',
      runId: source.id,
      rootRunId: source.rootRunId,
      conversationId: source.conversationId,
      branchId: source.branchId,
      buddyName: 'Reviewer',
      status: 'answered',
      createdAt: source.startedAt,
      resolvedAt: source.startedAt,
      questions: [{ id: 'budget', question: 'What is the budget?', kind: 'text', options: [] }],
      response: { answers: [{ questionId: 'budget', selectedOptionIds: [], text: '200' }] },
    }
    f.database.prepare('INSERT INTO user_questions (id, run_id, tool_call_id, request_json) VALUES (?, ?, ?, ?)')
      .run(request.id, source.id, 'ask-call', JSON.stringify(request))
    const repository = createTurnRequestRepository(f.database)
    const service = new ChatTurnService({
      definitions: { resolve: async () => ({ definition: snapshot, selection: { ...snapshot.model, contextWindow: 16384, maxTokens: 1024 }, memberModelSelection: snapshot.model }) },
      conversations: f.conversations,
      conversationLifecycle: { isDeleting: () => false },
      inputValidation: { validate: async () => {} },
      runs: f.runs,
      runInputs: { findByRunId: () => null },
      turnRequests: repository,
      turnLauncher: { launch: async (runId: string) => ({ runId, completion: Promise.resolve() }) },
    } as unknown as ChatTurnServiceOptions)
    try {
      const runId = await service.continueQuestion(request, source)
      expect(f.executions.find(runId)).toMatchObject({
        fileAccessCeiling: 'read_only',
        run: { executionProfile: base, executionKind: 'root', threadId: source.threadId },
      })
      expect(await service.continueQuestion(request, source)).toBe(runId)
      expect(f.database.prepare('SELECT COUNT(*) AS count FROM runs WHERE thread_id = ?').get(source.threadId)?.count).toBe(2)
    }
    finally {
      await service.dispose()
    }
  })

  it('continues the question owner thread after the same actor completes unrelated work', () => {
    const database = createDatabase()
    const repository = createTurnRequestRepository(database)
    const runs = createRunRepository(database)
    repository.prepare(createInput())
    const source = runs.findById('run-1')!
    const threads = createThreadBindingRepository(database)
    const original = threads.createIsolated(source.conversationId, source.buddyId, 'actor', source.startedAt).id
    const unrelated = threads.createIsolated(source.conversationId, source.buddyId, 'actor', source.startedAt).id
    database.prepare('UPDATE runs SET status = \'completed\', thread_id = ?, pi_session_file = ? WHERE id = ?').run(original, '/fixture/original.jsonl', source.id)
    database.prepare('UPDATE execution_state SET phase = \'closed\', cleanup_state = \'clean\' WHERE run_id = ?').run(source.id)
    runs.create({ ...source, id: 'unrelated-run', triggeringMessageId: 'unrelated-message', status: 'completed', threadId: unrelated, piSessionFile: '/fixture/unrelated.jsonl' })
    database.prepare('INSERT INTO user_questions (id, run_id, tool_call_id, request_json) VALUES (?, ?, ?, ?)')
      .run('question', source.id, 'ask-call', JSON.stringify({ id: 'question', status: 'answered', conversationId: source.conversationId, branchId: source.branchId }))
    const input = { ...createInput(), draft: null, requestId: 'question-reply:question', requestFingerprint: 'question-answer', questionReply: { requestId: 'question', sourceRunId: source.id }, runId: 'reply-run', userMessageId: 'reply-message', actorIds: [source.buddyId] }
    repository.prepare(input)
    expect(runs.findById('reply-run')).toMatchObject({ threadId: original, piSessionFile: '/fixture/original.jsonl' })
    expect(runs.findById('unrelated-run')).toMatchObject({ threadId: unrelated, piSessionFile: '/fixture/unrelated.jsonl' })
  })

  it('continues a completed NPC question on its owning actor thread and rejects another actor', () => {
    const f = createExecutionStorageFixture()
    databases.push(f.database)
    f.executions.admitChild(f.child('owner', f.actor.id))
    f.executions.claimWorking(f.fence('owner'))
    f.executions.admitChild(f.child('question-npc', f.npc.id, 'owner'))
    const owner = f.runs.findById('owner')!
    f.database.prepare('UPDATE runs SET status = \'completed\'').run()
    f.database.prepare('UPDATE execution_state SET phase = \'closed\', cleanup_state = \'clean\'').run()
    f.database.prepare('UPDATE runs SET pi_session_file = ? WHERE id = ?').run('/fixture/actor.jsonl', owner.id)
    f.database.prepare('UPDATE runs SET pi_session_file = ? WHERE id = ?').run('/fixture/npc.jsonl', 'question-npc')
    f.database.prepare('INSERT INTO user_questions (id, run_id, tool_call_id, request_json) VALUES (?, ?, ?, ?)')
      .run('question', 'question-npc', 'ask-call', JSON.stringify({ id: 'question', status: 'answered', conversationId: owner.conversationId, branchId: owner.branchId }))
    const repository = createTurnRequestRepository(f.database)
    const input = { ...createInput(), conversationId: owner.conversationId, branchId: owner.branchId, draft: null, requestId: 'question-reply:question', requestFingerprint: 'question-answer', questionReply: { requestId: 'question', sourceRunId: 'question-npc' }, runId: 'reply-run', userMessageId: 'reply-message', buddyId: owner.buddyId, actorIds: [owner.buddyId] }
    expect(() => repository.prepare({ ...input, buddyId: 'default', actorIds: ['default'] })).toThrow(TurnRequestConflictError)
    repository.prepare(input)
    expect(f.runs.findById('reply-run')).toMatchObject({ buddyId: owner.buddyId, threadId: owner.threadId, piSessionFile: '/fixture/actor.jsonl' })
  })

  it.each([
    { mode: 'current', mentioned: false, reuseWork: false },
    { mode: 'current', mentioned: true, reuseWork: true },
    { mode: 'next', mentioned: false, reuseWork: true },
  ] as const)('separates automatic input lanes from explicit and legacy queued continuation ($mode, $mentioned)', ({ mode, mentioned, reuseWork }) => {
    const database = createDatabase()
    const repository = createTurnRequestRepository(database)
    repository.prepare(createInput())
    const taskThread = database.prepare('SELECT thread_id FROM runs WHERE id = ?').get('run-1')!.thread_id
    const privateThread = createThreadBindingRepository(database).createIsolated('conversation-1', 'default', 'actor', createInput().createdAt).id
    database.prepare(`UPDATE runs SET status = 'completed', thread_id = ?, pi_session_file = ? WHERE id = ?`)
      .run(privateThread, '/private/original.jsonl', 'run-1')
    database.prepare(`UPDATE execution_state SET phase = 'closed', cleanup_state = 'clean' WHERE run_id = ?`).run('run-1')
    const revision = createComposerDraftRepository(database).findById('draft-1')!.revision
    repository.prepare({
      ...createInput(),
      requestId: 'request-2',
      requestFingerprint: 'fingerprint-2',
      runId: 'run-2',
      userMessageId: 'message-2',
      buddyId: 'default',
      actorIds: mentioned ? ['default'] : undefined,
      delivery: { mode, actorId: 'default', target: null },
      draft: { draftId: 'draft-1', expectedRevision: revision },
    })
    expect(database.prepare('SELECT scheduling_lane, thread_id FROM runs WHERE id = ?').get('run-2'))
      .toEqual({ scheduling_lane: 'actor', thread_id: reuseWork ? privateThread : taskThread })
    expect(database.prepare('SELECT thread_id, pi_session_file FROM runs WHERE id = ?').get('run-1'))
      .toEqual({ thread_id: privateThread, pi_session_file: '/private/original.jsonl' })
  })

  it('rejects new and retried acceptance without consuming drafts or changing requests while quarantined', () => {
    const database = createDatabase()
    const repository = createTurnRequestRepository(database)
    const failure = new RunEventCorruptionError('historical-run')
    const service = new TurnRequestService(database, undefined, {
      assertConversationWritable: () => { throw failure },
    })
    const original = createComposerDraftRepository(database).findById('draft-1')
    expect(() => service.prepare(createInput())).toThrow(failure)
    expect(createComposerDraftRepository(database).findById('draft-1')).toEqual(original)
    expect(repository.findByRequestId('request-1')).toBeNull()
    repository.prepare(createInput())
    database.exec('UPDATE runs SET status = \'failed\', error_code = \'RUNTIME_RESTARTED\'')
    const request = repository.findByRequestId('request-1')
    expect(() => service.retryInterrupted({ requestId: 'request-1', runId: 'new-run', createdAt: '2026-08-14T00:01:00.000Z' })).toThrow(failure)
    expect(repository.findByRequestId('request-1')).toEqual(request)
    expect(database.prepare('SELECT id FROM runs').all()).toEqual([{ id: 'run-1' }])
    service.dispose()
  })

  it('commits message attachment ownership in the same batch and exposes no staged paths', () => {
    const database = createDatabase()
    const attachments = createAttachmentRepository(database)
    attachments.create({ id: 'owned-attachment', conversationId: null, draftId: 'draft-1', messageId: null, name: 'private-name.txt', mimeType: 'text/plain', sizeBytes: 1, storedPath: '/private/source.txt', createdAt: '2026-08-14T00:00:00.000Z' })
    const input = createInput()
    const prepared = { ...input, runInput: { ...input.runInput, attachmentIds: ['owned-attachment'] }, attachmentBindings: [{ id: 'owned-attachment', sourceAttachmentId: 'owned-attachment', sourceDraftId: 'draft-1', messageId: input.userMessageId, storedPath: '/private/destination.txt', createdAt: input.createdAt }] }
    const service = new TurnRequestService(database)
    const events: TurnRequestCommit[] = []
    service.onDidCommit(event => events.push(event))
    expect(() => service.prepare({ ...prepared, draft: { draftId: 'draft-1', expectedRevision: 99 } })).toThrow(ComposerDraftCommitConflictError)
    expect(events).toEqual([])
    expect(attachments.findById('owned-attachment')).toMatchObject({ draftId: 'draft-1', messageId: null })
    service.prepare(prepared)
    expect(attachments.findById('owned-attachment')).toMatchObject({ draftId: null, messageId: input.userMessageId, conversationId: input.conversationId })
    expect(events[0]!.facts.find(fact => fact.kind === 'attachments.bound')).toEqual({ kind: 'attachments.bound', messageId: input.userMessageId, attachmentIds: ['owned-attachment'] })
    expect(JSON.stringify(events)).not.toMatch(/private-name|\/private\//)
    service.dispose()
  })

  it('publishes one frozen transaction batch and no facts for rollback or request replay', () => {
    const database = createDatabase()
    const service = new TurnRequestService(database)
    const events: TurnRequestCommit[] = []
    service.onDidCommit(event => events.push(event))
    const input = createInput()
    expect(() => service.prepare({ ...input, draft: { draftId: 'draft-1', expectedRevision: 99 } })).toThrow(ComposerDraftCommitConflictError)
    expect(events).toEqual([])
    for (const table of ['conversations', 'messages', 'runs'])
      expect(database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 })
    expect(createComposerDraftRepository(database).findById('draft-1')).toMatchObject({ revision: 0, scope: { kind: 'global' } })
    const result = service.prepare(input)
    expect(events[0]).toMatchObject({ commitId: result.runId, requestId: result.requestId, conversationId: result.conversationId, branchId: result.branchId })
    expect(events[0]!.facts.map(fact => fact.kind)).toEqual(['task.created', 'branch.created', 'task.branch_activated', 'task.model_changed', 'message.created', 'run.queued', 'draft.consumed'])
    const consumed = events[0]!.facts.find(fact => fact.kind === 'draft.consumed')!
    expect(Reflect.set(consumed.receipt, 'committedRevision', 9)).toBe(false)
    expect(service.prepare(input)).toMatchObject({ created: false, draftReceipt: { committedRevision: 1 } })
    expect(events).toHaveLength(1)
    service.dispose()
  })

  it('rejects an actor model changed after preparation without consuming the next input', () => {
    const database = createDatabase()
    const repository = createTurnRequestRepository(database)
    repository.prepare(createInput())
    database.prepare('UPDATE runs SET status = \'completed\' WHERE id = \'run-1\'').run()
    const original = createComposerDraftRepository(database).findById('draft-1')!
    const selection = { providerId: 'fixture', modelId: 'new-model', reasoning: null, serviceTier: null }
    const captured = createConversationRepository(database).findById('conversation-1')!.modelSelection
    createConversationRepository(database).setModelSelection({ id: 'conversation-1', modelSelection: selection })
    expect(() => repository.prepare({ ...createInput(), expectedActorModelSelection: captured, runId: 'run-2', requestId: 'request-2', requestFingerprint: 'request-2', userMessageId: 'message-2', draft: { draftId: 'draft-1', expectedRevision: original.revision } })).toThrow(expect.objectContaining({ code: 'BUDDY_CONFLICT' }))
    expect(database.prepare('SELECT id FROM runs WHERE id = \'run-2\'').get()).toBeUndefined()
    expect(createComposerDraftRepository(database).findById('draft-1')).toEqual(original)
    expect(createConversationRepository(database).findById('conversation-1')?.modelSelection).toEqual(selection)
  })

  it('freezes the first accepted model for an inherited task and preserves it on later turns', () => {
    const database = createDatabase()
    const repository = createTurnRequestRepository(database)
    const input = { ...createInput(), modelOverride: undefined }
    const result = repository.prepare(input)
    const conversations = createConversationRepository(database)
    expect(conversations.findById(input.conversationId)?.modelSelection).toEqual(createInput().modelOverride)
    expect(database.prepare('SELECT model_selection_source FROM conversation_members').get()).toEqual({ model_selection_source: 'snapshot' })
    expect(result.committedFacts).toContainEqual({ kind: 'task.model_changed' })
    expect(database.prepare('SELECT model, model_override_json FROM runs').get()).toEqual({ model: input.model, model_override_json: null })

    database.prepare('UPDATE runs SET status = \'completed\' WHERE id = ?').run(input.runId)
    const draft = createComposerDraftRepository(database).findById('draft-1')!
    repository.prepare({ ...input, requestId: 'next', requestFingerprint: 'next', runId: 'next', userMessageId: 'next', draft: { draftId: draft.draftId, expectedRevision: draft.revision }, model: 'another-model' })
    expect(conversations.findById(input.conversationId)?.modelSelection).toEqual(createInput().modelOverride)
  })

  it('narrows only the run profile and rejects wider overrides without consuming the draft', () => {
    const database = createDatabase()
    const repository = createTurnRequestRepository(database)
    const drafts = createComposerDraftRepository(database)
    const original = drafts.findById('draft-1')
    expect(() => repository.prepare({ ...createInput(), runExecutionProfile: 'full_access' })).toThrow(TurnRequestConflictError)
    expect(database.prepare('SELECT COUNT(*) AS count FROM conversations').get()).toEqual({ count: 0 })
    expect(database.prepare('SELECT COUNT(*) AS count FROM runs').get()).toEqual({ count: 0 })
    expect(drafts.findById('draft-1')).toEqual(original)

    repository.prepare({ ...createInput(), runExecutionProfile: 'read_only' })
    expect(database.prepare('SELECT execution_profile FROM runs').get()).toEqual({ execution_profile: 'read_only' })
    expect(database.prepare('SELECT execution_profile FROM conversations').get()).toEqual({ execution_profile: 'workspace_write' })
    expect(drafts.findById('draft-1')).toMatchObject({ revision: 1, executionConfig: { executionProfile: 'workspace_write' } })
  })

  it('creates a followup branch only when its source and draft commit succeed, preserving the original draft', () => {
    const database = createDatabase()
    const repository = createTurnRequestRepository(database)
    repository.prepare(createInput())
    database.exec(`
      INSERT INTO messages VALUES ('answer-1', 'conversation-1', 'branch-1', 'run-1', 'assistant', '{"text":"answer"}', '2026-08-14T00:00:01.000Z');
    `)
    const drafts = createComposerDraftRepository(database)
    const original = drafts.findById('draft-1')
    drafts.open({
      ...createDraftInput(),
      draftId: 'followup-draft',
      scope: { kind: 'message_followup', conversationId: 'conversation-1', branchId: 'branch-1', assistantMessageId: 'answer-1' },
    })
    const followup = {
      ...createInput(),
      requestId: 'followup-request',
      runId: 'run-followup',
      branchId: 'branch-followup',
      userMessageId: 'question-followup',
      createdAt: '2026-08-14T00:00:02.000Z',
      draft: { draftId: 'followup-draft', expectedRevision: 0 },
      followup: { parentBranchId: 'branch-1', sourceRunId: 'run-1', sourceMessageId: 'answer-1' },
    }
    expect(() => repository.prepare(followup)).toThrow(TurnRequestConflictError)
    expect(database.prepare('SELECT COUNT(*) AS count FROM conversation_branches').get()).toEqual({ count: 1 })
    expect(drafts.findById('followup-draft')?.revision).toBe(0)
    database.prepare('UPDATE runs SET status = ? WHERE id = ?').run('completed', 'run-1')
    expect(() => repository.prepare({ ...followup, draft: { ...followup.draft, expectedRevision: 1 } }))
      .toThrow(ComposerDraftCommitConflictError)
    expect(database.prepare('SELECT COUNT(*) AS count FROM conversation_branches').get()).toEqual({ count: 1 })
    expect(repository.prepare(followup)).toMatchObject({ created: true, branchId: 'branch-followup' })
    expect(repository.prepare(followup)).toMatchObject({ created: false, branchId: 'branch-followup' })
    expect(database.prepare('SELECT * FROM run_tree_sources WHERE run_id = ?').get('run-followup'))
      .toEqual({ run_id: 'run-followup', source_run_id: 'run-1', position: 'after' })
    expect(drafts.findById('draft-1')).toEqual(original)
    expect(drafts.findById('followup-draft')?.scope)
      .toEqual({ kind: 'conversation_branch', conversationId: 'conversation-1', branchId: 'branch-followup' })
    expect(createConversationRepository(database).listBranchMessages('conversation-1', 'branch-followup').map(message => message.id))
      .toEqual(['message-1', 'answer-1', 'question-followup'])
  })

  it.each(['failed', 'cancelled'] as const)('retries a %s answer on a separate branch while preserving its input and history', (status) => {
    const database = createDatabase()
    const repository = createTurnRequestRepository(database)
    repository.prepare(createInput())
    database.prepare('UPDATE runs SET status = ? WHERE id = ?').run(status, 'run-1')
    const input = {
      approvalPolicy: 'policy' as const,
      executionProfile: 'workspace_write' as const,
      branchId: 'branch-retry',
      parentBranchId: 'branch-1',
      conversationId: 'conversation-1',
      createdAt: '2026-08-14T00:00:02.000Z',
      forkedFromMessageId: 'message-1',
      requestFingerprint: 'retry',
      requestId: 'retry',
      runId: 'run-retry',
      sourceRunId: 'run-1',
      model: createInput().model,
      provider: createInput().provider,
      modelParameters: createInput().modelParameters,
      reasoning: createInput().runInput.reasoning,
      serviceTier: null,
      expectedModelSelection: createConversationRepository(database).findById('conversation-1')!.modelSelection,
    }
    expect(repository.regenerate(input)).toMatchObject({ created: true, branchId: 'branch-retry' })
    expect(database.prepare('SELECT COUNT(*) AS count FROM conversation_branches').get()).toEqual({ count: 2 })
    expect(database.prepare('SELECT * FROM run_tree_sources WHERE run_id = ?').get('run-retry'))
      .toEqual({ run_id: 'run-retry', source_run_id: 'run-1', position: 'before' })
    expect(repository.regenerate(input)).toMatchObject({ created: false, branchId: 'branch-retry', runId: 'run-retry' })
    expect(database.prepare('SELECT status FROM runs WHERE id = ?').get('run-1')).toEqual({ status })
    expect(database.prepare('SELECT triggering_message_id FROM runs WHERE id = ?').get('run-retry'))
      .toEqual({ triggering_message_id: 'message-1' })
    expect(database.prepare('SELECT COUNT(*) AS count FROM messages').get()).toEqual({ count: 1 })
    expect(createConversationRepository(database).listBranchMessages('conversation-1', 'branch-retry').map(message => message.id))
      .toEqual(['message-1'])
  })

  it('commits one draft and preserves newer edits across idempotent retries', () => {
    const database = createDatabase()
    const repository = createTurnRequestRepository(database)
    const input = createInput()
    const drafts = createComposerDraftRepository(database)

    expect(repository.prepare(input)).toMatchObject({
      created: true,
      draftReceipt: {
        committedRevision: 1,
        draftId: 'draft-1',
        sourceRevision: 0,
      },
      runId: 'run-1',
    })
    expect(repository.prepare(input)).toMatchObject({
      created: false,
      draftReceipt: {
        committedRevision: 1,
        draftId: 'draft-1',
        sourceRevision: 0,
      },
      runId: 'run-1',
    })
    expect(database.prepare('SELECT COUNT(*) AS count FROM messages').get()).toEqual({ count: 1 })
    expect(database.prepare('SELECT COUNT(*) AS count FROM runs').get()).toEqual({ count: 1 })
    expect(database.prepare(`
      SELECT context_window, max_tokens FROM runs WHERE id = ?
    `).get('run-1')).toEqual({ context_window: 200_000, max_tokens: 32_000 })
    expect(database.prepare('SELECT * FROM run_inputs WHERE run_id = ?').get('run-1'))
      .toMatchObject({
        attachment_ids_json: '[]',
        context_items_json: '[{"kind":"file","value":"notes.md"}]',
        prompt: 'Materialized Hello',
        reasoning: 'high',
        service_tier: null,
      })
    expect(createConversationRepository(database).findById('conversation-1')?.modelSelection)
      .toEqual({
        modelId: 'claude-sonnet-4-5',
        providerId: 'anthropic',
        reasoning: 'high',
        serviceTier: null,
      })
    expect(drafts.findById('draft-1')).toMatchObject({
      content: createBuddyUserContent(),
      revision: 1,
      scope: { branchId: 'branch-1', conversationId: 'conversation-1', kind: 'conversation_branch' },
    })
    const newer = drafts.save({
      content: createBuddyUserContent('Newer input'),
      draftId: 'draft-1',
      executionConfig: { approvalPolicy: 'policy', executionProfile: 'workspace_write' },
      expectedRevision: 1,
      modelSelection: { modelId: 'claude-sonnet-4-5', providerId: 'anthropic', reasoning: 'high', serviceTier: null },
      now: '2026-08-14T00:00:02.000Z',
    })
    expect(repository.prepare(input)).toMatchObject({ created: false })
    expect(drafts.findById('draft-1')).toEqual(newer)
    expect(() => repository.prepare({ ...input, requestFingerprint: 'different' })).toThrow(TurnRequestConflictError)
    expect(() => repository.prepare({
      ...input,
      draft: { draftId: 'draft-1', expectedRevision: newer.revision },
      requestFingerprint: 'fingerprint-2',
      requestId: 'request-2',
      runId: 'run-2',
      userMessageId: 'message-2',
    })).toThrow(TurnRequestConflictError)
    expect(database.prepare('SELECT COUNT(*) AS count FROM runs').get()).toEqual({ count: 1 })
    expect(drafts.findById('draft-1')).toEqual(newer)
  })

  it('atomically replaces an interrupted run without duplicating the user message', () => {
    const database = createDatabase()
    const service = new TurnRequestService(database)
    const events: TurnRequestCommit[] = []
    service.onDidCommit(event => events.push(event))
    service.prepare(createInput())
    database.prepare(`
      UPDATE runs
      SET status = 'failed', error_code = 'RUNTIME_RESTARTED', completed_at = ?
      WHERE id = 'run-1'
    `).run('2026-08-14T00:00:01.000Z')

    expect(service.retryInterrupted({
      createdAt: '2026-08-14T00:00:02.000Z',
      requestId: 'request-1',
      runId: 'run-2',
    })).toMatchObject({ created: true, runId: 'run-2' })
    expect(service.retryInterrupted({
      createdAt: '2026-08-14T00:00:03.000Z',
      requestId: 'request-1',
      runId: 'run-3',
    })).toMatchObject({ created: false, runId: 'run-2' })
    expect(events.map(event => event.commitId)).toEqual(['run-1', 'run-2'])
    expect(events[1]!.facts).toEqual([{ kind: 'request.retried', previousRunId: 'run-1' }, { kind: 'run.queued' }])
    expect(database.prepare('SELECT COUNT(*) AS count FROM messages').get()).toEqual({ count: 1 })
    expect(database.prepare('SELECT COUNT(*) AS count FROM runs').get()).toEqual({ count: 2 })
    expect(database.prepare(`
      SELECT run_id, prompt, attachment_ids_json, context_items_json, reasoning, service_tier
      FROM run_inputs ORDER BY run_id
    `).all()).toEqual([
      {
        attachment_ids_json: '[]',
        context_items_json: '[{"kind":"file","value":"notes.md"}]',
        prompt: 'Materialized Hello',
        reasoning: 'high',
        run_id: 'run-1',
        service_tier: null,
      },
      {
        attachment_ids_json: '[]',
        context_items_json: '[{"kind":"file","value":"notes.md"}]',
        prompt: 'Materialized Hello',
        reasoning: 'high',
        run_id: 'run-2',
        service_tier: null,
      },
    ])
    service.dispose()
  })

  it('rejects retrying an interrupted request while another run is incomplete', () => {
    const database = createDatabase()
    const repository = createTurnRequestRepository(database)
    repository.prepare(createInput())
    database.prepare(`
      UPDATE runs
      SET status = 'failed', error_code = 'RUNTIME_RESTARTED', completed_at = ?
      WHERE id = 'run-1'
    `).run('2026-08-14T00:00:01.000Z')
    database.exec(`
      INSERT INTO runs (
        id, conversation_id, branch_id, triggering_message_id, provider, model,
        context_window, max_tokens, purpose, status, pi_session_file, error_code,
        started_at, completed_at, execution_profile
      )
      SELECT
        'run-other', conversation_id, branch_id, triggering_message_id, provider, model,
        context_window, max_tokens, purpose, 'queued', pi_session_file, NULL,
        '2026-08-14T00:00:02.000Z', NULL, execution_profile
      FROM runs WHERE id = 'run-1'
    `)

    expect(() => repository.retryInterrupted({
      createdAt: '2026-08-14T00:00:03.000Z',
      requestId: 'request-1',
      runId: 'run-2',
    })).toThrow(TurnRequestConflictError)
  })

  it('rejects new and interrupted turns after conversation deletion is requested', () => {
    const database = createDatabase()
    const repository = createTurnRequestRepository(database)
    repository.prepare(createInput())
    database.prepare(`
      UPDATE runs
      SET status = 'failed', error_code = 'RUNTIME_RESTARTED', completed_at = ?
      WHERE id = 'run-1'
    `).run('2026-08-14T00:00:01.000Z')
    database.prepare(`
      UPDATE conversations SET deleted_at = '2026-08-14T00:00:02.000Z'
      WHERE id = 'conversation-1'
    `).run()

    expect(() => repository.prepare({
      ...createInput(),
      requestId: 'request-2',
      runId: 'run-2',
      userMessageId: 'message-2',
    })).toThrow(TurnRequestConflictError)
    expect(() => repository.retryInterrupted({
      createdAt: '2026-08-14T00:00:03.000Z',
      requestId: 'request-1',
      runId: 'run-3',
    })).toThrow(TurnRequestConflictError)
  })

  it('regenerates with the current selection while preserving the original input, model and history', () => {
    const database = createDatabase()
    const repository = createTurnRequestRepository(database)
    repository.prepare(createInput())
    database.prepare(`
      UPDATE runs SET status = 'completed', completed_at = ? WHERE id = 'run-1'
    `).run('2026-08-14T00:00:01.000Z')
    createConversationRepository(database).createMessage({
      branchId: 'branch-1',
      content: { text: 'First answer' },
      conversationId: 'conversation-1',
      createdAt: '2026-08-14T00:00:01.000Z',
      id: 'assistant-1',
      role: 'assistant',
      runId: 'run-1',
    })
    const regeneration = {
      branchId: 'branch-2',
      conversationId: 'conversation-1',
      createdAt: '2026-08-14T00:00:02.000Z',
      approvalPolicy: 'policy' as const,
      executionProfile: 'workspace_write' as const,
      forkedFromMessageId: 'message-1',
      parentBranchId: 'branch-1',
      requestFingerprint: 'regenerate-fingerprint-1',
      requestId: 'regenerate-request-1',
      runId: 'run-2',
      sourceRunId: 'run-1',
      model: 'replacement-model',
      provider: 'replacement-provider',
      modelParameters: { contextWindow: 128_000, maxTokens: 16_000 },
      reasoning: 'low' as const,
      serviceTier: 'priority' as const,
      expectedModelSelection: { modelId: 'replacement-model', providerId: 'replacement-provider', reasoning: 'low' as const, serviceTier: 'priority' as const },
    }
    const conversations = createConversationRepository(database)
    conversations.setModelSelection({ id: 'conversation-1', modelSelection: regeneration.expectedModelSelection })

    expect(repository.regenerate(regeneration)).toMatchObject({
      branchId: 'branch-2',
      created: true,
      runId: 'run-2',
    })
    expect(repository.regenerate({ ...regeneration, runId: 'run-3' })).toMatchObject({
      branchId: 'branch-2',
      created: false,
      runId: 'run-2',
    })
    expect(database.prepare('SELECT COUNT(*) AS count FROM messages').get()).toEqual({ count: 2 })
    expect(database.prepare('SELECT COUNT(*) AS count FROM runs').get()).toEqual({ count: 2 })
    expect(database.prepare('SELECT COUNT(*) AS count FROM run_inputs').get()).toEqual({ count: 2 })
    expect(database.prepare('SELECT model, provider, context_window, max_tokens FROM runs WHERE id = ?').get('run-2'))
      .toEqual({ model: regeneration.model, provider: regeneration.provider, context_window: 128_000, max_tokens: 16_000 })
    expect(database.prepare('SELECT model, provider FROM runs WHERE id = ?').get('run-1')).toEqual({ model: createInput().model, provider: createInput().provider })
    expect(conversations.findById('conversation-1')?.modelSelection).toEqual(regeneration.expectedModelSelection)
    expect(database.prepare('SELECT reasoning, service_tier FROM run_inputs WHERE run_id = ?').get('run-2')).toEqual({ reasoning: 'low', service_tier: 'priority' })
    const inputs = createRunInputRepository(database)
    const recovered = inputs.findByMessageIds('conversation-1', ['message-1'])
    expect(recovered.get('message-1')).toEqual(inputs.findByMessageId('message-1'))
    expect(recovered.get('message-1')?.runId).toBe('run-2')
    expect(createConversationRepository(database)
      .listBranchMessages('conversation-1', 'branch-2')
      .map(message => message.id)).toEqual(['message-1'])
    expect(database.prepare('SELECT prompt FROM run_inputs WHERE run_id = ?').get('run-2'))
      .toEqual({ prompt: 'Materialized Hello' })
  })

  it('atomically replaces a first user input on a sibling root branch', () => {
    const database = createDatabase()
    const repository = createTurnRequestRepository(database)
    repository.prepare(createInput())
    database.prepare(`
      UPDATE runs SET status = 'completed', completed_at = ? WHERE id = 'run-1'
    `).run('2026-08-14T00:00:01.000Z')
    createComposerDraftRepository(database).open({
      ...createDraftInput(),
      draftId: 'draft-edit-1',
      now: '2026-08-14T00:00:01.500Z',
      scope: {
        branchId: 'branch-1',
        conversationId: 'conversation-1',
        kind: 'message_edit',
        userMessageId: 'message-1',
      },
    })

    const edited = repository.edit({
      ...createInput(),
      branchId: 'branch-2',
      createdAt: '2026-08-14T00:00:02.000Z',
      draft: { draftId: 'draft-edit-1', expectedRevision: 0 },
      forkedFromMessageId: null,
      parentBranchId: 'branch-1',
      requestFingerprint: 'edit-fingerprint-1',
      requestId: 'edit-request-1',
      runId: 'run-2',
      sourceUserMessageId: 'message-1',
      userMessageContent: { text: 'Edited hello' },
      userMessageId: 'message-2',
    })

    expect(edited).toMatchObject({ branchId: 'branch-2', created: true, runId: 'run-2' })
    expect(createConversationRepository(database)
      .listBranchMessages('conversation-1', 'branch-2')
      .map(message => [message.id, message.content]))
      .toEqual([['message-2', { text: 'Edited hello' }]])
    expect(createConversationRepository(database).listBranches('conversation-1')).toEqual([
      expect.objectContaining({ id: 'branch-1', parentBranchId: null }),
      expect.objectContaining({ id: 'branch-2', parentBranchId: null }),
    ])
  })
})

function createDatabase(): DatabaseSync {
  const database = openBuddyDatabase({ databasePath: ':memory:' })
  databases.push(database)
  createComposerDraftRepository(database).open(createDraftInput())
  return database
}

function createInput() {
  return {
    modelOverride: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5', reasoning: 'high' as const, serviceTier: null },
    attachmentBindings: [],
    attachmentIds: [],
    branchId: 'branch-1',
    conversationId: 'conversation-1',
    createdAt: '2026-08-14T00:00:00.000Z',
    approvalPolicy: 'policy' as const,
    executionProfile: 'workspace_write' as const,
    draft: { draftId: 'draft-1', expectedRevision: 0 },
    model: 'claude-sonnet-4-5',
    modelParameters: { contextWindow: 200_000, maxTokens: 32_000 },
    spaceId: null,
    provider: 'anthropic',
    requestFingerprint: 'fingerprint-1',
    requestId: 'request-1',
    runInput: {
      attachmentIds: [],
      contextItems: [{ kind: 'file' as const, value: 'notes.md' }],
      prompt: 'Materialized Hello',
      reasoning: 'high' as const,
      serviceTier: null,
    },
    runId: 'run-1',
    title: 'Hello',
    userMessageContent: { text: 'Hello' },
    userMessageId: 'message-1',
  }
}

function createDraftInput() {
  return {
    draftId: 'draft-1',
    initialContent: createBuddyUserContent('Hello'),
    initialExecutionConfig: {
      approvalPolicy: 'policy' as const,
      executionProfile: 'workspace_write' as const,
    },
    initialModelSelection: {
      modelId: 'claude-sonnet-4-5',
      providerId: 'anthropic',
      reasoning: 'high' as const,
      serviceTier: null,
    },
    now: '2026-08-14T00:00:00.000Z',
    scope: { kind: 'global' as const },
  }
}
