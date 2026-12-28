import type { DatabaseSync } from 'node:sqlite'
import type { RuntimeRequestHandler } from '../../../../shared/runtime/rpcPeer'
import type { RuntimeRequestRegistrar } from '../../rpc/runtimeRequest'
import type { RegisterConversationRpcOptions } from '../registerConversationRpc'
import { afterEach, describe, expect, it } from 'vitest'
import { createBuddyUserContent } from '../../../../shared/conversation/buddyUserContent'
import { conversationResponseSchemas } from '../../../../shared/conversation/conversationApi'
import { RunEventCorruptionError } from '../../events/RunEventFailure'
import { RunEventProjector } from '../../events/RunEventProjector'
import { createArtifactRepository } from '../../storage/artifactRepository'
import { createAttachmentRepository } from '../../storage/attachmentRepository'
import { createBuddyRepository } from '../../storage/buddyRepository'
import { createConversationArchiveRepository } from '../../storage/conversationArchiveRepository'
import { createConversationRepository } from '../../storage/conversationRepository'
import { openBuddyDatabase, openBuddyMigrationCandidate } from '../../storage/database'
import { createRunInputRepository } from '../../storage/runInputRepository'
import { createRunRepository } from '../../storage/runRepository'
import { ConversationMetadataService } from '../ConversationMetadataService'
import { registerConversationRpc } from '../registerConversationRpc'
import { registerConversationTreeRpc } from '../registerConversationTreeRpc'

const databases: DatabaseSync[] = []

afterEach(() => {
  for (const database of databases.splice(0))
    database.close()
})

describe('registerConversationRpc', () => {
  it('projects attachments, public actor replies, root events and artifacts while paging through the root input', async () => {
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    databases.push(database)
    const conversations = createConversationRepository(database)
    conversations.create({
      branchId: 'branch-1',
      createdAt: '2026-08-27T00:00:00.000Z',
      approvalPolicy: 'policy' as const,
      executionProfile: 'workspace_write',
      id: 'conversation-1',
      spaceId: null,
      title: 'Timeline',
    })
    conversations.createMessage({
      branchId: 'branch-1',
      content: { attachmentIds: ['attachment-1'], text: 'Inspect this' },
      conversationId: 'conversation-1',
      createdAt: '2026-08-27T00:01:00.000Z',
      id: 'message-user',
      role: 'user',
      runId: null,
    })
    const run = {
      branchId: 'branch-1',
      completedAt: '2026-08-27T00:03:00.000Z',
      contextWindow: 128_000,
      conversationId: 'conversation-1',
      errorCode: null,
      executionContext: null,
      approvalPolicy: 'policy' as const,
      executionProfile: 'workspace_write' as const,
      id: 'run-1',
      maxTokens: 16_384,
      model: 'model-1',
      piSessionFile: '/private/session.jsonl',
      provider: 'provider-1',
      purpose: 'chat' as const,
      startedAt: '2026-08-27T00:01:00.000Z',
      status: 'completed' as const,
      triggeringMessageId: 'message-user',
    }
    const runs = createRunRepository(database)
    runs.create(run)
    conversations.createMessage({
      branchId: 'branch-1',
      content: { text: 'Done' },
      conversationId: 'conversation-1',
      createdAt: '2026-08-27T00:02:00.000Z',
      id: 'message-assistant',
      role: 'assistant',
      runId: 'run-1',
    })
    conversations.createMessage({
      branchId: 'branch-1',
      content: { text: 'Stored tool result' },
      conversationId: 'conversation-1',
      createdAt: '2026-08-27T00:01:30.000Z',
      id: 'message-tool',
      role: 'tool',
      runId: 'run-1',
    })
    const actor = createBuddyRepository(database).create({ kind: 'actor', name: 'Supporting actor' })
    const child = runs.create({ ...run, id: 'actor-child', buddyId: actor.id, rootRunId: run.id, parentRunId: run.id, executionKind: 'actor_child', triggeringMessageId: 'private-child-task', piSessionFile: null })
    new RunEventProjector(database).project([{ runId: child.id, sequence: 1, type: 'message.completed', createdAt: '2026-08-27T00:02:40.000Z', payload: { messageId: 'public-child-answer', role: 'assistant', stopReason: 'completed', content: { text: 'Public supporting actor answer' } } }])
    const toolEvent = {
      createdAt: '2026-08-27T00:01:30.000Z',
      payload: { isError: false, toolCallId: 'tool-1', toolName: 'read' },
      runId: 'run-1',
      sequence: 1,
      type: 'tool.completed',
    }
    const outputEvent = {
      createdAt: '2026-08-27T00:02:30.000Z',
      payload: {
        artifactIds: ['artifact-1'],
        sourceToolCallId: 'tool-1',
        sourceToolName: 'lexora_image_generate',
      },
      runId: 'run-1',
      sequence: 2,
      type: 'output.produced',
    }
    createArtifactRepository(database).save({
      conversationId: 'conversation-1',
      createdAt: '2026-08-27T00:02:20.000Z',
      currentPath: '/private/diagram.png',
      directoryGrantId: 'workspace-1',
      directoryRoot: '/private',
      id: 'artifact-1',
      kind: 'file',
      mimeType: 'image/png',
      name: 'diagram.png',
      relativePath: 'diagram.png',
      sizeBytes: 42,
      sourceArtifactId: null,
      updatedAt: '2026-08-27T00:02:20.000Z',
    })
    createAttachmentRepository(database).create({
      conversationId: 'conversation-1',
      createdAt: '2026-08-27T00:00:30.000Z',
      draftId: null,
      id: 'attachment-1',
      messageId: 'message-user',
      mimeType: 'application/json',
      name: 'input.json',
      sizeBytes: 24,
      storedPath: '/private/input.json',
    })
    database.prepare(`INSERT INTO run_inputs(run_id, prompt, attachment_ids_json, context_items_json, reasoning, created_at)
      VALUES (?, 'Inspect this', '["attachment-1"]', '[]', 'high', ?)`).run(run.id, run.startedAt)
    const harness = createRpcHarness()
    registerConversationRpc({
      ...emptyConversationDependencies(database, conversations),
      eventLog: { verifyRun: async () => {}, listForRuns: runIds => runIds.includes(run.id) ? [toolEvent, outputEvent] : [] },
      rpc: harness.rpc,
      runs,
    })

    const timeline = await harness.invoke('conversations.listTimeline', {
      conversationId: 'conversation-1',
      limit: 2,
    }) as Record<string, unknown>
    expect(timeline).toMatchObject({
      items: [
        {
          attachments: [{
            attachmentId: 'attachment-1',
            kind: 'text',
            mimeType: 'application/json',
            name: 'input.json',
            previewUrl: null,
            sizeBytes: 24,
          }],
          id: 'message-user',
        },
        { attachments: [], id: 'message-tool' },
        { attachments: [], id: 'message-assistant' },
        { attachments: [], id: 'public-child-answer', runId: child.id, content: { text: 'Public supporting actor answer' } },
      ],
      outputs: [{
        artifacts: [{
          artifactId: 'artifact-1',
          kind: 'file',
          name: 'diagram.png',
          path: '/private/diagram.png',
          previewUrl: null,
        }],
        runId: 'run-1',
        sourceToolCallId: 'tool-1',
      }],
      nextCursor: null,
      runEvents: [toolEvent, outputEvent],
      runs: [{
        id: 'run-1',
        modelId: 'model-1',
        providerId: 'provider-1',
        reasoningLevel: 'high',
      }],
    })
    expect(timeline).not.toHaveProperty('runs.0.piSessionFile')
    const append = database.prepare('INSERT INTO run_events(run_id,sequence,event_type,payload_json,created_at) VALUES (?,?,?,?,?)')
    const presentation = { card: 'generic', description: null, argumentNames: [], output: 'tool details', truncated: false }
    append.run(run.id, 1, 'tool.completed', JSON.stringify({ ...toolEvent.payload, presentation }), toolEvent.createdAt)
    append.run(run.id, 2, 'output.produced', JSON.stringify(outputEvent.payload), outputEvent.createdAt)
    append.run(run.id, 3, 'message.block.completed', JSON.stringify({ kind: 'reasoning', messageId: 'message-assistant', contentIndex: 0, content: 'reasoning details' }), outputEvent.createdAt)
    append.run(run.id, 4, 'message.block.delta', JSON.stringify({ kind: 'reasoning', messageId: 'interrupted', contentIndex: 0, delta: ' ' }), outputEvent.createdAt)
    append.run(run.id, 5, 'session.recovery.degraded', JSON.stringify({ missingAttachmentCount: 2 }), outputEvent.createdAt)
    const outline = await harness.invoke('conversations.listOutline', { conversationId: run.conversationId, branchId: run.branchId })
    expect(outline).toMatchObject([
      { id: 'message-user', sender: { kind: 'user', deviceId: null, source: 'unknown' } },
      { id: 'message-assistant', triggeringMessageId: 'message-user', sender: { kind: 'assistant' } },
      { id: 'public-child-answer', triggeringMessageId: 'message-user', sender: { kind: 'assistant', actorId: actor.id } },
    ])
    const reading = conversationResponseSchemas.timelinePage.parse(await harness.invoke('conversations.listTimeline', { conversationId: run.conversationId, eventView: 'reading', limit: 2 }))
    expect(reading).toMatchObject({
      eventWindows: [{ runId: run.id, throughSequence: 5, count: 5, summarized: true }],
      items: [{ id: 'message-user' }, { id: 'message-assistant' }, { id: 'public-child-answer' }],
      outputs: [{ runId: run.id, artifacts: [{ artifactId: 'artifact-1' }] }],
      runEvents: [
        { sequence: 1, detailDeferred: true, payload: { presentation: { card: 'generic', output: null } } },
        { sequence: 3, detailDeferred: true, payload: { kind: 'reasoning', contentIndex: 0 } },
        { sequence: 4, detailDeferred: true, payload: { kind: 'reasoning', messageId: 'interrupted' } },
        { sequence: 5, type: 'session.recovery.degraded', payload: { missingAttachmentCount: 2 } },
      ],
    })
    expect(JSON.stringify(reading)).not.toMatch(/tool details|reasoning details|Stored tool result/)
    database.prepare('UPDATE runs SET status = \'running\', completed_at = NULL WHERE id = ?').run(run.id)
    const progress = { phase: 'tool_input_generating', toolName: 'edit', toolInput: { toolCallId: 'tool-2', argumentChars: 10 } }
    append.run(run.id, 6, 'run.progress', JSON.stringify(progress), outputEvent.createdAt)
    const block = { kind: 'text', messageId: 'answer', contentIndex: 1, phase: 'commentary' }
    append.run(run.id, 7, 'message.block.delta', JSON.stringify({ ...block, delta: 'partial' }), outputEvent.createdAt)
    append.run(run.id, 8, 'message.block.completed', JSON.stringify({ ...block, content: 'partial message' }), outputEvent.createdAt)
    const activeInput = { conversationId: run.conversationId, eventView: 'reading', limit: 2 }
    const initial = await harness.invoke('conversations.listTimeline', { ...activeInput, summarizeActive: true })
    expect(initial).toMatchObject({
      eventWindows: [{ runId: run.id, summarized: true, throughSequence: 8, count: 8 }],
      runEvents: [...reading.runEvents, { sequence: 6, payload: progress }, { sequence: 8, payload: { content: 'partial message' } }],
    })
    const refresh = await harness.invoke('conversations.listTimeline', activeInput)
    expect(refresh).toMatchObject({ eventWindows: [{ runId: run.id, throughSequence: 8 }], runEvents: [] })
    database.prepare('UPDATE runs SET root_run_id = id WHERE id = ?').run(child.id)
    await expect(harness.invoke('conversations.listTimeline', { conversationId: 'conversation-1', limit: 2 })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
  })
})

it('resolves references across message pages but excludes unrelated, draft and foreign attachments', async () => {
  const database = openBuddyDatabase({ databasePath: ':memory:' })
  databases.push(database)
  const conversations = createConversationRepository(database)
  const attachments = createAttachmentRepository(database)
  const createdAt = '2026-11-01T00:00:00.000Z'
  for (const id of ['task', 'foreign']) {
    const branchId = `${id}-branch`
    conversations.create({ id, branchId, createdAt, approvalPolicy: 'policy', executionProfile: 'workspace_write', spaceId: null, title: id })
    conversations.createMessage({ id: `${id}-source`, conversationId: id, branchId, createdAt, role: 'user', runId: null, content: { text: 'Source' } })
  }
  for (const id of ['z', 'a', 'unused', 'foreign', 'draft']) {
    const conversationId = id === 'foreign' ? 'foreign' : 'task'
    attachments.create({
      id,
      conversationId: id === 'draft' ? null : conversationId,
      createdAt,
      draftId: id === 'draft' ? 'draft-id' : null,
      messageId: id === 'draft' ? null : `${conversationId}-source`,
      mimeType: 'text/plain',
      name: `${id}.txt`,
      sizeBytes: 1,
      storedPath: `/private/${id}.txt`,
    })
  }
  const base = { conversationId: 'task', branchId: 'task-branch', runId: null, role: 'user' as const }
  conversations.createMessage({ ...base, id: 'legacy', createdAt: '2026-11-01T00:00:01.000Z', content: { attachmentIds: ['z', 'missing', 'draft', 'foreign', 'a', 'z'] } })
  conversations.createMessage({
    ...base,
    id: 'current',
    createdAt: '2026-11-01T00:00:02.000Z',
    content: {
      userContent: { ...createBuddyUserContent('Inspect'), panelResourceIds: ['resource-z', 'resource-a'] },
      resourceSnapshots: [{ resourceId: 'resource-z', attachmentId: 'z' }, { resourceId: 'resource-a', attachmentId: 'a' }],
    },
  })
  const harness = createRpcHarness()
  const dependencies = { ...emptyConversationDependencies(database, conversations), rpc: harness.rpc }
  registerConversationRpc(dependencies)
  registerConversationTreeRpc({ ...dependencies, conversations, runs: createRunRepository(database) })
  const legacy = { id: 'legacy', attachments: [{ attachmentId: 'z' }, { attachmentId: 'a' }, { attachmentId: 'z' }] }
  const current = { id: 'current', attachments: [{ attachmentId: 'z' }, { attachmentId: 'a' }] }
  const page = await harness.invoke('conversations.listMessages', { conversationId: 'task', limit: 2 })
  expect(page).toMatchObject({ items: [legacy, current] })
  expect(JSON.stringify(page)).not.toContain('/private/')
  for (const message of [legacy, current]) {
    const detail = await harness.invoke('conversations.getNodeDetail', { conversationId: 'task', kind: 'question', messageId: message.id })
    expect(detail).toMatchObject({ items: [message] })
  }
  expect(attachments.listForMessages('task', ['task-source', 'foreign-source', 'task-source']).map(item => item.id)).toEqual(['a', 'unused', 'z'])
  expect(attachments.listForMessages('task', ['legacy', 'current'])).toEqual([])
  expect(attachments.listForConversationByIds('task', [...Array.from({ length: 1200 }, (_, i) => `missing-${i}`), 'z', 'z', 'foreign', 'draft']).map(item => item.id)).toEqual(['z'])
})

it('reads archived details, models, members and usage without permitting writes or exposing deleted history', async () => {
  const database = openBuddyMigrationCandidate({ databasePath: ':memory:' })
  databases.push(database)
  const now = '2026-11-07T00:00:00.000Z'
  const conversations = createConversationRepository(database)
  const runs = createRunRepository(database)
  conversations.create({ id: 'archived', branchId: 'archived-branch', createdAt: now, approvalPolicy: 'policy', executionProfile: 'workspace_write', spaceId: null, title: 'Archived detail' })
  conversations.createMessage({ id: 'input', conversationId: 'archived', branchId: 'archived-branch', role: 'user', runId: null, createdAt: now, content: { text: 'Original question' } })
  runs.create({ id: 'historical-run', conversationId: 'archived', branchId: 'archived-branch', triggeringMessageId: 'input', provider: 'fixture', model: 'model', purpose: 'chat', status: 'completed', startedAt: now, completedAt: now, approvalPolicy: 'policy', executionProfile: 'workspace_write', piSessionFile: null })
  conversations.createMessage({ id: 'answer', conversationId: 'archived', branchId: 'archived-branch', role: 'assistant', runId: 'historical-run', createdAt: now, content: { text: 'Archived answer' } })
  database.prepare(`INSERT INTO usage_records (id, run_id, source_entry_id, provider, model, purpose, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, input_cost, output_cost, cache_read_cost, cache_write_cost, total_cost, created_at)
    VALUES ('usage', 'historical-run', 'answer', 'fixture', 'model', 'chat', 10, 20, 0, 0, 30, 0, 0, 0, 0, 0, ?)`).run(now)
  createConversationArchiveRepository(database).archive('archived', now)
  const harness = createRpcHarness()
  const dependencies = emptyConversationDependencies(database, conversations)
  registerConversationRpc({ ...dependencies, rpc: harness.rpc })
  registerConversationTreeRpc({ ...dependencies, rpc: harness.rpc, database, conversations, runs })
  const scope = { conversationId: 'archived' }
  await expect(harness.invoke('conversations.list', {})).resolves.toEqual([])
  await expect(harness.invoke('conversations.list', { filter: { query: 'Archived' } })).resolves.toEqual([])
  await expect(harness.invoke('conversations.get', scope)).resolves.toMatchObject({ id: 'archived', archivedAt: now })
  await expect(harness.invoke('conversations.listBranches', scope)).resolves.toMatchObject([{ id: 'archived-branch' }])
  await expect(harness.invoke('conversations.listMessages', scope)).resolves.toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: 'answer' })]) })
  await expect(harness.invoke('conversations.listTimeline', scope)).resolves.toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: 'answer' })]) })
  await expect(harness.invoke('conversations.listMembers', scope)).resolves.toMatchObject([{ actorId: 'default' }])
  await expect(harness.invoke('conversations.getModelControls', scope)).resolves.toMatchObject({ next: { actorId: 'default', isMember: true } })
  await expect(harness.invoke('conversations.getTree', scope)).resolves.toMatchObject({ nodes: expect.arrayContaining([expect.objectContaining({ runId: 'historical-run', metadata: expect.objectContaining({ usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 } }) })]) })
  await expect(harness.invoke('conversations.getNodeDetail', { ...scope, kind: 'answer', runId: 'historical-run' })).resolves.toMatchObject({ items: [{ id: 'answer' }] })
  await expect(harness.invoke('conversations.rename', { ...scope, title: 'Must not change' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
  await expect(harness.invoke('conversations.setModelSelection', { ...scope, modelSelection: null })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
  expect(conversations.findById('archived')?.title).toBe('Archived detail')
  conversations.markDeleted('archived', now)
  for (const method of ['get', 'listBranches', 'listMessages', 'listTimeline', 'listMembers', 'getModelControls', 'getTree'])
    await expect(harness.invoke(`conversations.${method}`, scope)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
  await expect(harness.invoke('conversations.getNodeDetail', { ...scope, kind: 'answer', runId: 'historical-run' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
})

it('checks newly exposed history when repairing a stale projection changes the current page', async () => {
  const database = openBuddyDatabase({ databasePath: ':memory:' })
  databases.push(database)
  const conversations = createConversationRepository(database)
  const runs = createRunRepository(database)
  const now = '2026-11-02T00:00:00.000Z'
  conversations.create({ id: 'history', branchId: 'branch', createdAt: now, approvalPolicy: 'policy', executionProfile: 'workspace_write', spaceId: null, title: 'History' })
  for (const [id, createdAt] of [['bad', '2026-11-02T00:01:00.000Z'], ['stale', '2026-11-02T00:02:00.000Z']] as const) {
    runs.create({ id, conversationId: 'history', branchId: 'branch', triggeringMessageId: 'input', provider: 'fixture', model: 'model', purpose: 'chat', status: 'completed', startedAt: createdAt, completedAt: createdAt, approvalPolicy: 'policy', executionProfile: 'workspace_write', piSessionFile: null })
    conversations.createMessage({ id: `${id}-message`, conversationId: 'history', branchId: 'branch', role: 'assistant', runId: id, createdAt, content: { text: id } })
  }
  const harness = createRpcHarness()
  registerConversationRpc({
    ...emptyConversationDependencies(database, conversations),
    rpc: harness.rpc,
    eventLog: {
      listForRuns: () => [],
      async verifyRun(runId) {
        if (runId === 'stale')
          database.prepare('DELETE FROM messages WHERE id = ?').run('stale-message')
        else
          throw new RunEventCorruptionError(runId)
      },
    },
  })
  await expect(harness.invoke('conversations.listMessages', { conversationId: 'history', limit: 1 }))
    .rejects
    .toMatchObject({ code: 'EVENT_LOG_CORRUPTED' })
  expect(conversations.findMessageById('stale-message')).toBeNull()
  expect(conversations.findMessageById('bad-message')?.content).toEqual({ text: 'bad' })
})

function emptyConversationDependencies(
  database: DatabaseSync,
  conversations: ReturnType<typeof createConversationRepository>,
): Omit<RegisterConversationRpcOptions, 'rpc'> {
  return {
    database,
    artifacts: createArtifactRepository(database),
    attachments: createAttachmentRepository(database),
    changes: { listSummariesForRuns: () => [] },
    conversations,
    deleteConversation: () => Promise.resolve(false),
    eventLog: { verifyRun: async () => {}, listForRuns: () => [] },
    isDeleting: () => false,
    metadata: new ConversationMetadataService({ repository: conversations, resolveModelSelection: selection => Promise.resolve(selection), sessions: { invalidateConversation: () => Promise.resolve({ pending: 0, degraded: 0 }) } }),
    runInputs: createRunInputRepository(database),
    runs: { listForTimeline: () => [] },
  }
}

function createRpcHarness() {
  const handlers = new Map<string, RuntimeRequestHandler>()
  const rpc: RuntimeRequestRegistrar = {
    onRequest(method, handler) {
      handlers.set(method, handler)
      return () => handlers.delete(method)
    },
  }
  return {
    async invoke(method: string, params: unknown) {
      const handler = handlers.get(method)
      if (!handler)
        throw new Error(`Missing handler: ${method}`)
      return await handler(params)
    },
    rpc,
  }
}
