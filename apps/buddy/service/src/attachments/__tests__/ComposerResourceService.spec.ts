import type { AgentSession } from '@earendil-works/pi-coding-agent'
import type { DatabaseSync } from 'node:sqlite'
import type { BuddyUserContentV1 } from '../../../../shared/conversation/buddyUserContent'
import type { BuddyComposerDraftScope } from '../../../../shared/conversation/composerDraft'
import type { InputModel } from '../../providers/modelCapabilities'
import type { RuntimeModelProvider } from '../../providers/resolveInteractiveModelSelection'
import type { ComposerResourceChange } from '../composerResourceEvents'
import type { ComposerResourceServiceOptions, PreparedComposerInput } from '../ComposerResourceService'
import { Buffer } from 'node:buffer'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BUDDY_ATTACHMENT_COUNT_LIMIT } from '../../../../shared/conversation/attachmentPolicy'
import { createBuddyUserContent, readBuddyUserMessageContent } from '../../../../shared/conversation/buddyUserContent'
import { createBuddyInputReference, createBuddyInputReferenceMessage } from '../../agent/context/BuddyInputReference'
import { BuddySessionBlueprintService } from '../../agent/sessions/BuddySessionBlueprintService'
import { createReusableBuddySession } from '../../agent/sessions/createReusableBuddySession'
import { BuddySessionRecoveryService } from '../../agent/sessions/recovery/BuddySessionRecoveryService'
import { BuddyConversationTree } from '../../agent/sessions/tree/BuddyConversationTree'
import { ArtifactService } from '../../artifacts/ArtifactService'
import { BuddyDefinitionResolver } from '../../buddies/BuddyDefinitionResolver'
import { BUDDY_REVIEW_PROMPT } from '../../chat/buddyReviewPrompt'
import { ChatInputValidationService } from '../../chat/ChatInputValidationService'
import { ChatQueueService } from '../../chat/ChatQueueService'
import { ChatTurnService } from '../../chat/ChatTurnService'
import { SessionReferenceService } from '../../conversations/SessionReferenceService'
import { RunEventProjector } from '../../events/RunEventProjector'
import { SpaceService } from '../../spaces/SpaceService'
import { createArtifactRepository } from '../../storage/artifactRepository'
import { createAttachmentRepository } from '../../storage/attachmentRepository'
import { BuddyDataPaths } from '../../storage/BuddyDataPaths'
import { createBuddyRepository } from '../../storage/buddyRepository'
import { createChatQueueRepository } from '../../storage/chatQueueRepository'
import { createComposerDraftRepository } from '../../storage/composerDraftRepository'
import { createComposerResourceRepository } from '../../storage/composerResourceRepository'
import { createConversationDirectoryGrantRepository } from '../../storage/conversationDirectoryGrantRepository'
import { createConversationMemberRepository } from '../../storage/conversationMemberRepository'
import { createConversationRepository } from '../../storage/conversationRepository'
import { createConversationTreeRepository } from '../../storage/conversationTreeRepository'
import { openBuddyDatabase, openBuddySqliteDatabase } from '../../storage/database'
import { createRunInputRepository } from '../../storage/runInputRepository'
import { createRunRepository } from '../../storage/runRepository'
import { createSessionReferenceRepository } from '../../storage/sessionReferenceRepository'
import { createSpaceRepository } from '../../storage/spaceRepository'
import { createThreadBindingRepository } from '../../storage/threadBindingRepository'
import { createTurnRequestRepository } from '../../storage/turnRequestRepository'
import { createUsageRepository } from '../../storage/usageRepository'
import { normalizeComposerWorkspace } from '../../workspace/normalizeComposerWorkspace'
import { AttachmentService } from '../AttachmentService'
import { AttachmentToolWorkspace } from '../AttachmentToolWorkspace'
import { ComposerResourceService } from '../ComposerResourceService'

const preparedInputs: PreparedComposerInput[] = []
const databases: DatabaseSync[] = []
const directories: string[] = []

describe('attachment validation errors', () => {
  it('reads a persisted text snapshot only through its owning draft and preserves the original bytes', async () => {
    const { service, drafts, attachmentRepository } = await setup()
    const draftId = 'pasted-text'
    drafts.open({ draftId, initialContent: createBuddyUserContent(), initialExecutionConfig: { executionProfile: 'read_only', approvalPolicy: 'manual' }, initialModelSelection: null, now: '2026-10-10T00:00:00.000Z', scope: { kind: 'global' } })
    const text = `  中文\t  \r\n\r\n${'content\n'.repeat(220)}\n`
    const bytes = Buffer.from(text)
    await service.accept({ draftId, resources: [{ resourceId: 'pasted-resource', name: 'pasted.txt', nameSource: 'clipboard', mimeType: 'text/plain', sizeBytes: bytes.length }] })
    await expect(service.readText({ draftId, resourceId: 'pasted-resource' })).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    const ready = await service.complete({ draftId, resourceId: 'pasted-resource', bytes })
    expect(ready).toMatchObject({ state: 'ready', nameSource: 'clipboard', kind: 'text' })
    await expect(service.readText({ draftId, resourceId: 'pasted-resource' })).resolves.toBe(text)
    await expect(service.readText({ draftId: 'other-draft', resourceId: 'pasted-resource' })).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    const attachment = attachmentRepository.findById('attachmentId' in ready ? ready.attachmentId : '')!
    expect(await readFile(attachment.storedPath)).toEqual(bytes)
    await truncate(attachment.storedPath, 1024 * 1024 + 1)
    await expect(service.readText({ draftId, resourceId: 'pasted-resource' })).rejects.toBeDefined()
  })

  it.each([
    [{ name: 'pasted.txt', nameSource: 'clipboard' as const, mimeType: 'text/plain', sizeBytes: 1024 * 1024 + 1 }, 'ATTACHMENT_TOO_LARGE'],
    [{ name: 'audio.m4a', mimeType: 'audio/x-m4a', sizeBytes: 10 * 1024 * 1024 + 1 }, 'ATTACHMENT_TOO_LARGE'],
    [{ name: 'audio.m4a', mimeType: 'audio/x-m4a', sizeBytes: 0 }, 'ATTACHMENT_INVALID'],
  ])('rejects invalid metadata before creating a resource: %j', async (metadata, code) => {
    const { service } = await setup()
    await expect(service.accept({ draftId: 'invalid', resources: [{ resourceId: 'invalid-resource', ...metadata }] })).rejects.toMatchObject({ code })
    expect(service.list('invalid')).toEqual([])
  })
})
afterEach(async () => {
  for (const input of preparedInputs.splice(0))
    await input.rollback()
  databases.splice(0).forEach(database => database.close())
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function setup(open = openBuddyDatabase, linuxFiles?: ComposerResourceServiceOptions['linuxFiles']) {
  const root = await mkdtemp(join(tmpdir(), 'buddy-composer-resource-'))
  directories.push(root)
  const database = open({ databasePath: ':memory:' })
  databases.push(database)
  const paths = new BuddyDataPaths(root)
  const repository = createComposerResourceRepository(database)
  const attachmentRepository = createAttachmentRepository(database)
  const attachments = new AttachmentService({ paths, repository: attachmentRepository })
  const drafts = createComposerDraftRepository(database)
  const spaces = createSpaceRepository(database)
  const conversations = createConversationRepository(database)
  const conversationGrants = createConversationDirectoryGrantRepository(database)
  const artifacts = new ArtifactService({ repository: createArtifactRepository(database), paths })
  const projector = new RunEventProjector(database)
  return {
    artifacts,
    attachments,
    attachmentRepository,
    conversations,
    conversationGrants,
    database,
    drafts,
    run() {
      const conversation = conversations.findById('conversation-1')!
      createRunRepository(database).create({ id: 'run-1', conversationId: conversation.id, branchId: conversation.activeBranchId!, triggeringMessageId: 'input-1', provider: 'fixture', model: 'fixture', purpose: 'chat', status: 'completed', piSessionFile: null, approvalPolicy: conversation.approvalPolicy, executionProfile: conversation.executionProfile, startedAt: '2026-09-06T00:00:20.000Z' })
    },
    publish: (event: Parameters<RunEventProjector['project']>[0][number]) => projector.project([event]),
    paths,
    repository,
    root,
    service: new ComposerResourceService({
      artifacts,
      linuxFiles,
      attachments,
      conversationGrants,
      conversations,
      drafts,
      publications: createConversationTreeRepository(database),
      paths,
      repository,
      spaces,
    }),
    spaces,
  }
}

async function resolveInputs(service: ComposerResourceService, ...args: Parameters<ComposerResourceService['resolveInput']>) {
  const prepared = await service.resolveInput(...args)
  preparedInputs.push(prepared)
  return prepared.inputs
}

function imageBytes() {
  return Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAFElEQVR4AQEJAPb/AP8AAP8AAP//D/kD/aYucFEAAAAASUVORK5CYII=', 'base64')
}

describe('attachment submission validation', () => {
  it('reserves existing snapshots before optional native copies regardless of resource order', async () => {
    const fixture = await setup()
    const bytes = Buffer.alloc(8 * 1024 * 1024)
    bytes.write('RIFF')
    bytes.write('WAVE', 8)
    for (const id of ['b-copy', 'c-copy', 'd-copy']) {
      await fixture.service.accept({ draftId: 'budget', resources: [{ resourceId: id, name: `${id}.wav`, mimeType: 'audio/wav', sizeBytes: bytes.length }] })
      await fixture.service.complete({ draftId: 'budget', resourceId: id, bytes })
    }
    const local = join(fixture.root, 'local.wav')
    await writeFile(local, bytes)
    await truncate(local, 10 * 1024 * 1024)
    await fixture.service.selectSource({ draftId: 'budget', resourceId: 'a-local', source: { localPath: local } })
    const result = await resolveInputs(fixture.service, 'budget', { ...createBuddyUserContent(), panelResourceIds: ['a-local', 'b-copy', 'c-copy', 'd-copy'] }, { branchId: null, conversationId: null, spaceId: null }, { api: 'openai-completions', input: ['text'], fileInputMimeTypes: ['audio/wav'] })
    expect(result.map(resource => resource.resourceId)).toEqual(['a-local', 'b-copy', 'c-copy', 'd-copy'])
    expect(result[0]).toMatchObject({ localReference: { path: local } })
    expect(result[0]!.attachmentId).toBeUndefined()
    expect(result.slice(1).every(resource => resource.attachmentId)).toBe(true)
    expect(fixture.attachmentRepository.listDraftsBefore('9999')).toHaveLength(3)
  })
  it.each([false, true])('keeps the queued snapshot when revalidation fails before dispatch or steering (active: %s)', async (active) => {
    const fixture = await checkedTurns({ api: 'openai-completions' })
    fixture.control.completeRuns = !active
    const bytes = Buffer.alloc(8 * 1024 * 1024)
    bytes.write('RIFF')
    bytes.write('WAVE', 8)
    const first = await fixture.draft('first', 'first.wav', bytes)
    const started = await fixture.turns.start({ draftId: first.draftId, expectedRevision: first.revision, requestId: 'first' })
    const second = await fixture.draft('second', 'second.wav', bytes, { kind: 'conversation_branch', conversationId: started.conversationId, branchId: started.branchId })
    const repository = createChatQueueRepository(fixture.database)
    const queue = new ChatQueueService({ getRunPermissionCeiling: () => undefined, eventLog: { state: 'open' }, runInputs: createRunInputRepository(fixture.database), queue: repository, turns: fixture.turns, runs: fixture.runs, requests: createTurnRequestRepository(fixture.database), launcher: fixture.launcher, runner: { hasActiveExecution: () => active, hasDegradedCleanup: () => false, isStopping: false, followUp: () => false, steer: (_runId, prepare) => {
      prepare()
      return true
    } } })
    try {
      const queued = await queue.enqueue({ draftId: second.draftId, expectedRevision: second.revision, requestId: 'queued' })
      repository.pause(started.conversationId)
      fixture.model.api = 'google-generative-ai'
      fixture.control.history = [{ role: 'user', content: 'x'.repeat(20 * 1024 * 1024), timestamp: 0 }]
      await expect(queue.steer(queued)).rejects.toMatchObject({ code: 'MODEL_INPUT_TOO_LARGE' })
      expect(repository.list(queued)).toMatchObject([{ id: queued.id, state: 'paused', attachments: [{ sizeBytes: bytes.length, mimeType: 'audio/wav' }] }])
      expect(fixture.runs.listRecent()).toHaveLength(1)
      expect(fixture.runs.findById(started.runId)?.status).toBe(active ? 'running' : 'completed')
      expect(fixture.conversations.listBranchMessages(started.conversationId, started.branchId).filter(message => message.role === 'user')).toHaveLength(1)
    }
    finally {
      queue.dispose()
    }
  })

  it.each(['bound', 'steering'] as const)('retains the supplement draft when a required %s snapshot is unavailable', async (mode) => {
    const f = await checkedTurns({ input: ['text', 'image'] }, openBuddySqliteDatabase)
    f.control.completeRuns = false
    const first = await f.draft('first', 'image.png', imageBytes())
    const { conversationId, branchId, runId } = await f.turns.start({ draftId: first.draftId, expectedRevision: first.revision, requestId: 'first' })
    const record = f.attachmentRepository.listAll().find(item => item.messageId)!
    await rm(record.storedPath)
    await expect(f.attachments.readSnapshotBytes(record.id, conversationId)).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    expect(f.attachmentRepository.persistence!.get(record.storedPath)?.state).toBe('unavailable')
    const input = createBuddyInputReference({ messageId: record.messageId!, prompt: 'Inspect', images: [{ attachmentId: record.id, mimeType: record.mimeType }] })
    const current = mode === 'bound' ? input : createBuddyInputReference({ messageId: 'initial', prompt: 'Start', images: [] })
    const live = createReusableBuddySession({
      session: {
        model: f.model,
        messages: [createBuddyInputReferenceMessage(current, 1)],
        agent: { state: { isStreaming: true }, steer: () => {} },
        subscribe: () => () => {},
      } as unknown as AgentSession,
      runContext: { current: { runId, signal: new AbortController().signal, inputMessageIds: new Set([current.messageId]), flushProjectedEvents: async () => {}, onToolExecutionAuthorized: async () => {} } },
      inputReferences: { pending: null },
      assertModelAccess: async () => f.model,
      materializeInput: async input => input.prompt,
      shutdown: async () => {},
    })
    f.control.live = live
    if (mode === 'steering')
      expect(live.steer!(() => input)).toBe(true)
    const content = createBuddyUserContent('One more detail')
    const now = new Date().toISOString()
    const opened = f.drafts.open({ draftId: 'supplement', initialContent: content, initialExecutionConfig: { approvalPolicy: 'manual', executionProfile: 'read_only' }, initialModelSelection: null, scope: { kind: 'conversation_branch', conversationId, branchId }, now })
    const draft = f.drafts.save({ ...opened, content, expectedRevision: opened.revision, now })
    const queue = createChatQueueRepository(f.database)
    const service = new ChatQueueService({ getRunPermissionCeiling: () => undefined, eventLog: { state: 'open' }, runInputs: createRunInputRepository(f.database), queue, turns: f.turns, runs: f.runs, requests: createTurnRequestRepository(f.database), launcher: f.launcher, runner: { hasActiveExecution: () => true, hasDegradedCleanup: () => false, isStopping: false, followUp: () => false, steer: () => false } })
    try {
      await expect(service.enqueue({ draftId: draft.draftId, expectedRevision: draft.revision, requestId: 'supplement' })).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
      expect(f.drafts.findById(draft.draftId)).toEqual(draft)
      expect(queue.list({ conversationId, branchId })).toEqual([])
      expect(f.conversations.listBranchMessages(conversationId, branchId).filter(message => message.role === 'user')).toHaveLength(1)
    }
    finally {
      service.dispose()
      await live.shutdown('quit')
    }
  })

  it('forks before a delivered in-run supplement when editing after cancellation', async () => {
    const f = await checkedTurns()
    f.control.completeRuns = false
    const executionConfig = { approvalPolicy: 'manual', executionProfile: 'read_only' } as const
    const open = (draftId: string, text: string, scope: BuddyComposerDraftScope) => {
      const now = new Date().toISOString()
      const content = createBuddyUserContent(text)
      const draft = f.drafts.open({ draftId, scope, initialContent: content, initialExecutionConfig: executionConfig, initialModelSelection: null, now })
      return f.drafts.save({ ...draft, expectedRevision: draft.revision, content, now })
    }
    const first = open('first', 'original request', { kind: 'global' })
    const { conversationId, branchId, runId } = await f.turns.start({ draftId: first.draftId, expectedRevision: first.revision, requestId: 'first' })
    const firstId = f.runs.findById(runId)!.triggeringMessageId
    f.conversations.createMessage({ id: 'intermediate-tool', role: 'tool', conversationId, branchId, runId, content: { text: 'Tool output' }, createdAt: new Date().toISOString() })
    const supplement = open('more', 'original supplement', { kind: 'conversation_branch', conversationId, branchId })
    const queue = createChatQueueRepository(f.database)
    const { prepared, stagedAttachments } = await f.turns.prepareStart({ draftId: supplement.draftId, expectedRevision: supplement.revision, requestId: 'supplement' })
    const queued = queue.enqueue(prepared)
    await stagedAttachments.commit()
    const pending = queue.pending(queued)!
    queue.commitInRun({ ...pending, actorSnapshot: prepared.actorSnapshot }, runId, pending.runExecutionProfile)
    f.runs.reconcileTerminal(runId, 'cancelled', new Date().toISOString(), null)
    f.control.completeRuns = true
    const editedDraft = open('edit', 'revised supplement', { kind: 'message_edit', conversationId, branchId, userMessageId: queued.id })
    const edited = await f.turns.editUserMessage({ conversationId, userMessageId: queued.id, draftId: editedDraft.draftId, expectedRevision: editedDraft.revision, requestId: 'edit' })
    const inputs = (branch: string) => f.conversations.listBranchMessages(conversationId, branch).filter(message => message.role === 'user').map(message => message.id)
    expect(inputs(branchId)).toEqual([firstId, queued.id])
    expect(inputs(edited.branchId)).toEqual([firstId, f.runs.findById(edited.runId)!.triggeringMessageId])
    expect(f.conversations.listBranches(conversationId).find(branch => branch.id === edited.branchId)?.forkedFromMessageId).toBe(firstId)
    expect(createRunInputRepository(f.database).findByRunId(edited.runId)?.prompt).toBe('revised supplement')
  })

  it('retains an oversized second draft and permits a text-only continuation', async () => {
    const fixture = await checkedTurns()
    const bytes = Buffer.alloc(8 * 1024 * 1024)
    bytes.write('RIFF')
    bytes.write('WAVE', 8)
    const first = await fixture.draft('first', 'first.wav', bytes)
    const started = await fixture.turns.start({ draftId: first.draftId, expectedRevision: first.revision, requestId: 'first' })
    const second = await fixture.draft('second', 'second.wav', bytes, { kind: 'conversation_branch', conversationId: started.conversationId, branchId: started.branchId })
    fixture.control.history = [{ role: 'user', content: 'x'.repeat(20 * 1024 * 1024), timestamp: 0 }]
    await expect(fixture.turns.start({ draftId: second.draftId, expectedRevision: second.revision, requestId: 'second' })).rejects.toMatchObject({ code: 'MODEL_INPUT_TOO_LARGE' })
    expect(fixture.drafts.findById(second.draftId)).toEqual(second)
    expect(fixture.runs.listRecent()).toHaveLength(1)
    const resource = fixture.service.list(second.draftId)[0]!
    expect(resource.state).toBe('ready')
    fixture.control.history = []
    const plain = fixture.drafts.save({ ...second, expectedRevision: second.revision, content: createBuddyUserContent('Continue without another attachment'), now: new Date().toISOString() })
    await expect(fixture.turns.start({ draftId: plain.draftId, expectedRevision: plain.revision, requestId: 'plain' })).resolves.toMatchObject({ conversationId: started.conversationId })
    expect(fixture.runs.listRecent()).toHaveLength(2)
    expect(fixture.conversations.listBranchMessages(started.conversationId, started.branchId).filter(message => message.role === 'user')).toHaveLength(2)
  })
})

async function checkedTurns(overrides: Partial<InputModel> = {}, open = openBuddyDatabase, linuxFiles?: ComposerResourceServiceOptions['linuxFiles']) {
  const fixture = await setup(open, linuxFiles)
  const { database, attachments, conversations, paths } = fixture
  const runs = createRunRepository(database)
  const runInputs = createRunInputRepository(database)
  const model: InputModel = { api: 'google-generative-ai', provider: 'fixture', id: 'fixture', name: 'Fixture', baseUrl: 'https://example.test', contextWindow: 1_000_000, maxTokens: 8192, input: ['text'], audioInput: true, reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...overrides }
  const models = { resolve: () => model, resolveAvailable: async () => model, getServiceTiers: () => [] }
  const control = { completeRuns: true, history: [] as { role: 'user', content: string, timestamp: number }[], live: null as ReturnType<typeof createReusableBuddySession> | null }
  const launcher = { launch: async (runId: string) => {
    if (!control.completeRuns) {
      runs.markRunning(runId, new Date().toISOString())
      return { runId, completion: new Promise<NonNullable<ReturnType<typeof runs.findById>>>(() => {}) }
    }
    runs.reconcileTerminal(runId, 'completed', new Date().toISOString(), null)
    const run = runs.findById(runId)!
    conversations.createMessage({ id: `answer-${runId}`, conversationId: run.conversationId, branchId: run.branchId, runId, role: 'assistant', content: { text: 'Accepted' }, createdAt: new Date().toISOString() })
    return { runId, completion: Promise.resolve(run) }
  } }
  const recovery = new BuddySessionRecoveryService({ attachments, conversations, models, runs, runInputs, usage: createUsageRepository(database) })
  const tree = new BuddyConversationTree({ threads: createThreadBindingRepository(database), conversationsDirectory: paths.conversationsDirectory, runs, recovery, repository: createConversationTreeRepository(database) })
  const providers: RuntimeModelProvider = { executionModels: models, getDefaultModel: async () => ({ modelId: model.id, providerId: model.provider, reasoning: null, serviceTier: null }) }
  const turns = new ChatTurnService({
    definitions: new BuddyDefinitionResolver({ buddies: createBuddyRepository(database), members: createConversationMemberRepository(database), providers }),
    getDefaultBuddyId: () => 'default',
    inputValidation: new ChatInputValidationService({ attachments, models, paths, runInputs, runs, tree, sessions: { getReady: () => control.live ?? (control.history.length ? { getInputContext: () => ({ messages: control.history }) } as never : null) } }),
    attachments,
    composerResources: fixture.service,
    conversations,
    drafts: fixture.drafts,
    spaces: fixture.spaces,
    runs,
    runInputs,
    conversationLifecycle: { isDeleting: () => false },
    providers,
    runner: { cancel: async () => false },
    skills: { materializeForSpace: async () => [] },
    turnRequests: createTurnRequestRepository(database),
    turnLauncher: launcher,
  })
  return { ...fixture, turns, runs, model, control, launcher, async draft(id: string, name: string, bytes: Buffer, scope: BuddyComposerDraftScope = { kind: 'global' }) {
    const content = { ...createBuddyUserContent('Inspect the file'), panelResourceIds: [id] }
    const opened = fixture.drafts.open({ draftId: id, initialContent: content, initialExecutionConfig: { approvalPolicy: 'manual', executionProfile: 'read_only' }, initialModelSelection: null, scope, now: new Date().toISOString() })
    const draft = fixture.drafts.save({ ...opened, content, expectedRevision: opened.revision, now: new Date().toISOString() })
    await fixture.service.accept({ draftId: draft.draftId, resources: [{ resourceId: id, name, mimeType: '', sizeBytes: bytes.length }] })
    await fixture.service.complete({ draftId: draft.draftId, resourceId: id, bytes: Uint8Array.from(bytes) })
    return draft
  } }
}

describe('current input with unavailable references', () => {
  const executionConfig = { approvalPolicy: 'manual', executionProfile: 'read_only' } as const

  it.each(['local', 'space'])('keeps valid materials in order and freezes the missing %s directory at its original positions', async (source) => {
    const f = await checkedTurns({ input: ['text', 'image'] }, openBuddySqliteDatabase)
    const draftId = 'note'
    const missing = join(f.root, 'private-missing-directory')
    const panelMissing = join(f.root, 'private-panel-directory')
    const image = join(f.root, 'photo.png')
    const present = join(f.root, 'present')
    await mkdir(missing)
    await mkdir(panelMissing)
    await mkdir(present)
    await writeFile(image, imageBytes())
    const space = source === 'space' ? await new SpaceService(f.spaces).create({ name: 'Space', memoryScope: 'space_only', primaryDirectory: { id: null, root: f.root }, primaryDirectorySelectionVerified: true }) : null
    const draft = await f.draft(draftId, 'note.txt', Buffer.from('Stored evidence'), space ? { kind: 'space', spaceId: space.id } : { kind: 'global' })
    await f.service.selectSource({ draftId, resourceId: 'gone', source: space ? { spaceId: space.id, bindingId: space.primaryDirectory!.id, relativePath: 'private-missing-directory' } : { localPath: missing } })
    await f.service.selectSource({ draftId, resourceId: 'image', source: { localPath: image } })
    await f.service.selectSource({ draftId, resourceId: 'missing-panel', source: { localPath: panelMissing } })
    await f.service.selectSource({ draftId, resourceId: 'present', source: { localPath: present } })
    const content: BuddyUserContentV1 = {
      ...draft.content,
      body: [{ type: 'paragraph', content: [
        { type: 'text', text: 'Summarize [UNAVAILABLE#9] and ' },
        { type: 'resource_ref', resourceId: 'image' },
        { type: 'text', text: '. Compare ' },
        { type: 'resource_ref', resourceId: 'gone' },
        { type: 'text', text: ' with ' },
        { type: 'resource_ref', resourceId: 'present' },
        { type: 'text', text: ' only if available: ' },
        { type: 'resource_ref', resourceId: 'gone' },
      ] }],
      panelResourceIds: ['note', 'missing-panel', 'gone'],
    }
    const saved = f.drafts.save({ ...draft, content, expectedRevision: draft.revision, now: new Date().toISOString() })
    await rm(missing, { recursive: true })
    await rm(panelMissing, { recursive: true })
    const turn = await f.turns.start({ draftId, expectedRevision: saved.revision, requestId: 'send-with-directory' })
    const runInputs = createRunInputRepository(f.database)
    const input = runInputs.findByRunId(turn.runId)!
    expect(input.prompt).toContain('[FILE#1]\n[UNAVAILABLE#1]\n\nSummarize ［UNAVAILABLE#9］ and [FILE#2]. Compare [UNAVAILABLE#2] with [LOCAL#1] only if available: [UNAVAILABLE#2]')
    expect(input.prompt).toContain('[UNAVAILABLE#2] {"kind":"directory","status":"unavailable","contentsIncluded":false}')
    expect(input.prompt).not.toContain('private-panel-directory')
    expect(input.prompt).toContain('Do not substitute another reference')
    expect(input.prompt).not.toContain('private-missing-directory')
    expect(input.prompt).not.toContain('ENOENT')
    expect(input.prompt).toContain('Stored evidence')
    expect(input.prompt).toContain(present)
    expect(input.attachmentIds).toHaveLength(2)
    expect(await f.attachments.readSnapshotBytes(input.attachmentIds[1]!, turn.conversationId)).toEqual(imageBytes())
    const message = f.conversations.listBranchMessages(turn.conversationId, turn.branchId).find(item => item.role === 'user')!
    const sent = readBuddyUserMessageContent(message.content)!
    expect(sent.resourceSnapshots.map(item => item.resourceId)).toEqual(['note', 'image', 'present'])
    expect(sent.userContent.panelResourceIds).toEqual(['note'])
    expect(sent.userContent.body[0]?.content).toEqual(content.body[0]!.content.map(node => node.type === 'resource_ref' && node.resourceId === 'gone' ? { type: 'text', text: '[Directory unavailable #2]' } : node))
    expect(sent.userContent.body[1]?.content).toEqual([{ type: 'text', text: '[Panel item #2: directory unavailable]' }])
    expect(f.conversations.listBranchMessages(turn.conversationId, turn.branchId).map(item => item.role)).toEqual(['user', 'assistant'])
    await mkdir(missing)
    const replay = await f.turns.regenerateAssistant({ conversationId: turn.conversationId, sourceRunId: turn.runId, requestId: 'regenerate' })
    expect(runInputs.findByRunId(replay.runId)?.prompt).toBe(input.prompt)
  })

  it.each(['image.png', 'document.pdf'])('refuses %s when the managed bytes disappear before handoff', async (name) => {
    const f = await checkedTurns({ input: ['text', 'image'] }, openBuddySqliteDatabase)
    const bytes = name.endsWith('.png') ? imageBytes() : Buffer.from('%PDF-1.7\nExample\n%%EOF\n')
    const draft = await f.draft('missing-managed', name, bytes)
    const record = f.attachmentRepository.listAll()[0]!
    await rm(record.storedPath)
    await expect(f.turns.start({ draftId: draft.draftId, expectedRevision: draft.revision, requestId: 'missing-managed' })).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    expect(f.drafts.findById(draft.draftId)).toEqual(draft)
    expect(f.attachmentRepository.listAll()).toEqual([record])
    expect(f.database.prepare('SELECT COUNT(*) AS count FROM runs').get()).toEqual({ count: 0 })
  })

  it('keeps a frozen excerpt without an attachment id even after its original disappears', async () => {
    const f = await checkedTurns()
    const original = join(f.root, 'notes.txt')
    await writeFile(original, 'Frozen excerpt')
    const space = await new SpaceService(f.spaces).create({ name: 'Space', memoryScope: 'space_only', primaryDirectory: { id: null, root: f.root }, primaryDirectorySelectionVerified: true })
    const file = { spaceId: space.id, directoryId: space.primaryDirectory!.id, revision: space.primaryDirectory!.revision, path: 'notes.txt' }
    const content: BuddyUserContentV1 = { ...createBuddyUserContent('Summarize the excerpt'), resourceQuotes: [{ id: 'quote', text: await readFile(original, 'utf8'), source: { kind: 'file', title: 'notes.txt', file, format: 'source' } }] }
    const draft = f.drafts.open({ draftId: 'excerpt', initialContent: content, initialExecutionConfig: executionConfig, initialModelSelection: null, scope: { kind: 'space', spaceId: space.id }, now: new Date().toISOString() })
    await rm(original)
    const turn = await f.turns.start({ draftId: draft.draftId, expectedRevision: draft.revision, requestId: 'quote' })
    const input = createRunInputRepository(f.database).findByRunId(turn.runId)!
    expect(input.prompt).toContain('Frozen excerpt')
    expect(input.prompt).not.toContain('[UNAVAILABLE#')
    expect(input.attachmentIds).toEqual([])
    const message = f.conversations.listBranchMessages(turn.conversationId, turn.branchId).find(item => item.role === 'user')!
    expect(message.content).toMatchObject({ userContent: content, resourceSnapshots: [] })
  })

  it('does not downgrade a revoked Space binding even when the selected directory is missing', async () => {
    const f = await checkedTurns()
    const space = await new SpaceService(f.spaces).create({ name: 'Space', memoryScope: 'space_only', primaryDirectory: { id: null, root: f.root }, primaryDirectorySelectionVerified: true })
    const bindingId = space.primaryDirectory!.id
    const folder = join(f.root, 'folder')
    const draftId = 'revoked'
    await mkdir(folder)
    await f.service.selectSpaceFile({ draftId, resourceId: 'directory', source: { spaceId: space.id, bindingId, relativePath: 'folder' } })
    const content = { ...createBuddyUserContent('Answer what you can'), panelResourceIds: ['directory'] }
    const draft = f.drafts.open({ draftId, initialContent: content, initialExecutionConfig: executionConfig, initialModelSelection: null, scope: { kind: 'space', spaceId: space.id }, now: new Date().toISOString() })
    await rm(folder, { recursive: true })
    const pending = await f.service.resolveInput(draftId, content, { spaceId: space.id, conversationId: null, branchId: null })
    preparedInputs.push(pending)
    expect(pending.unavailableDirectoryIds).toEqual(['directory'])
    f.database.prepare('UPDATE space_directory_bindings SET revision = revision + 1 WHERE id = ?').run(bindingId)
    expect(() => pending.validate()).toThrow(expect.objectContaining({ code: 'DIRECTORY_NOT_AUTHORIZED' }))
    await expect(f.turns.start({ draftId, expectedRevision: draft.revision, requestId: 'revoked' })).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    expect(f.drafts.findById(draftId)).toEqual(draft)
  })

  it('shows a non-actionable placeholder without losing the review permission ceiling on edit and replay', async () => {
    const f = await checkedTurns()
    const folder = join(f.root, 'unavailable')
    await mkdir(folder)
    const draftId = 'panel'
    await f.service.selectSource({ draftId, resourceId: 'folder', source: { localPath: folder } })
    const reviewConfig = { approvalPolicy: 'manual', executionProfile: 'workspace_write' } as const
    const draft = f.drafts.open({ draftId, initialContent: { ...createBuddyUserContent('/review check the changes'), panelResourceIds: ['folder'] }, initialExecutionConfig: reviewConfig, initialModelSelection: null, scope: { kind: 'global' }, now: new Date().toISOString() })
    await rm(folder, { recursive: true })
    const turn = await f.turns.start({ draftId, expectedRevision: draft.revision, requestId: 'panel' })
    const message = f.conversations.listBranchMessages(turn.conversationId, turn.branchId).find(item => item.role === 'user')!
    const sent = readBuddyUserMessageContent(message.content)!
    expect(sent.resourceSnapshots).toEqual([])
    expect(sent.userContent).toEqual(createBuddyUserContent('/review check the changes\n[Panel item #1: directory unavailable]'))
    expect(f.conversations.findById(turn.conversationId)?.executionProfile).toBe('workspace_write')
    expect(turn.run.executionProfile).toBe('read_only')
    const edit = f.drafts.open({ draftId: 'edit', initialContent: sent.userContent, initialExecutionConfig: reviewConfig, initialModelSelection: null, scope: { kind: 'message_edit', conversationId: turn.conversationId, branchId: turn.branchId, userMessageId: message.id }, now: new Date().toISOString() })
    const edited = await f.turns.editUserMessage({ conversationId: turn.conversationId, userMessageId: message.id, draftId: edit.draftId, expectedRevision: edit.revision, requestId: 'edit-panel' })
    const input = createRunInputRepository(f.database).findByRunId(edited.runId)!
    expect(input.prompt).toContain('[Panel item #1: directory unavailable]')
    expect(input.prompt).not.toContain(folder)
    expect(input.attachmentIds).toEqual([])
    expect(edited.run.executionProfile).toBe('read_only')
    const replay = await f.turns.regenerateAssistant({ conversationId: turn.conversationId, sourceRunId: turn.runId, requestId: 'panel-replay' })
    expect(replay.run.executionProfile).toBe('read_only')
  })

  it.each([
    ['directory-only', 'ATTACHMENT_NOT_FOUND'],
    ['deleted-image', 'ATTACHMENT_NOT_FOUND'],
    ['deleted-document', 'ATTACHMENT_NOT_FOUND'],
    ['invalid-image', 'ATTACHMENT_INVALID'],
    ['changed-kind', 'DIRECTORY_NOT_AUTHORIZED'],
    ['missing-primary', 'RESOURCE_UNAVAILABLE'],
    ['outside-binding', 'PATH_OUTSIDE_GRANTED_DIRECTORY'],
    ['dangling-link', 'ATTACHMENT_NOT_FOUND'],
    ['redirected-parent', 'PATH_NOT_FOUND'],
  ])('keeps the draft and refuses to substitute a required or unsafe reference: %s', async (scenario, code) => {
    const f = await checkedTurns({ input: ['text', 'image'] })
    const root = join(f.root, 'primary')
    await mkdir(root)
    const filename = scenario.endsWith('image') ? 'photo.png' : scenario === 'deleted-document' ? 'document.pdf' : 'directory'
    const selected = join(root, filename)
    if (filename === 'directory')
      await mkdir(selected)
    else
      await writeFile(selected, imageBytes())
    const space = ['missing-primary', 'outside-binding', 'redirected-parent'].includes(scenario) ? await new SpaceService(f.spaces).create({ name: 'Space', memoryScope: 'space_only', primaryDirectory: { id: null, root }, primaryDirectorySelectionVerified: true }) : null
    const draftId = 'required'
    await f.service.selectSource({ draftId, resourceId: 'required-item', source: space ? { spaceId: space.id, bindingId: space.primaryDirectory!.id, relativePath: filename } : { localPath: selected } })
    const content = { ...createBuddyUserContent(scenario === 'directory-only' ? '  ' : 'Inspect my selection'), panelResourceIds: ['required-item'] }
    const draft = f.drafts.open({ draftId, initialContent: content, initialExecutionConfig: executionConfig, initialModelSelection: null, scope: space ? { kind: 'space', spaceId: space.id } : { kind: 'global' }, now: new Date().toISOString() })
    await rm(scenario === 'missing-primary' || scenario === 'redirected-parent' ? root : selected, { recursive: true })
    if (scenario === 'changed-kind' || scenario === 'invalid-image')
      await writeFile(selected, 'replacement')
    if (scenario === 'outside-binding')
      await symlink(f.root, selected, 'dir')
    if (scenario === 'dangling-link')
      await symlink(join(root, 'other-missing'), selected, 'dir')
    if (scenario === 'redirected-parent')
      await symlink(f.root, root, 'dir')
    await expect(f.turns.start({ draftId, expectedRevision: draft.revision, requestId: 'not-sent' })).rejects.toMatchObject({ code })
    expect(f.drafts.findById(draftId)).toEqual(draft)
    expect(f.service.list(draftId).map(item => item.resourceId)).toEqual(['required-item'])
    expect(f.attachmentRepository.listAll()).toEqual([])
    expect(f.database.prepare('SELECT COUNT(*) AS count FROM runs').get()).toEqual({ count: 0 })
    expect(f.database.prepare('SELECT COUNT(*) AS count FROM messages').get()).toEqual({ count: 0 })
  })
})

describe('saved reference input projection', () => {
  it.each(['adaptive', 'model_without_tools', 'role_without_tools'] as const)('preserves the snapshot and prepares readable input with %s', async (mode) => {
    const f = await checkedTurns({ toolCall: mode !== 'model_without_tools' })
    if (mode === 'role_without_tools')
      f.database.prepare('UPDATE buddies SET settings_json = json_set(settings_json, \'$.tools\', json(?)) WHERE id = \'default\'').run(JSON.stringify({ mode: 'none' }))
    const text = `${'需要按需读取的中文资料。'.repeat(4000)}正文末尾`
    const content: BuddyUserContentV1 = { ...createBuddyUserContent('读取引用'), resourceQuotes: [{ id: 'reference', text, source: { kind: 'view', provider: 'extension:tests.office', title: '选区', target: { extensionId: 'tests.office' } } }] }
    const draft = f.drafts.open({ draftId: 'reference-draft', scope: { kind: 'global' }, initialContent: content, initialExecutionConfig: { approvalPolicy: 'manual', executionProfile: 'read_only' }, initialModelSelection: null, now: new Date().toISOString() })
    if (mode !== 'adaptive') {
      await expect(f.turns.start({ draftId: draft.draftId, expectedRevision: draft.revision, requestId: 'reference-start' })).rejects.toMatchObject({ code: 'MODEL_INPUT_TOO_LARGE' })
      expect(f.drafts.findById(draft.draftId)?.content).toEqual(content)
      expect(f.database.prepare('SELECT count(*) AS count FROM runs').get()).toEqual({ count: 0 })
      return
    }
    const turn = await f.turns.start({ draftId: draft.draftId, expectedRevision: draft.revision, requestId: 'reference-start' })
    const messageId = f.runs.findById(turn.runId)!.triggeringMessageId
    const input = createRunInputRepository(f.database).findByRunId(turn.runId)!
    const saved = f.conversations.listBranchMessages(turn.conversationId, turn.branchId).find(message => message.id === messageId)!
    expect(saved.content).toMatchObject({ userContent: { resourceQuotes: [{ text }] } })
    expect(input.prompt).toContain(`"sourceMessageId":"${messageId}"`)
    expect(input.prompt).not.toContain('正文末尾')
    expect(input.prompt).toContain('lexora_reference_read')
    expect(input.prompt.length).toBeLessThan(3000)
    expect(saved.content).toMatchObject({ materialProjection: { deferredReferences: true, deferredResourceIds: [] } })
  })
  it.each([true, false])('projects uploaded text and preserves the original through replay with toolCall=%s', async (toolCall) => {
    const f = await checkedTurns({ toolCall })
    const text = `${'冻结附件😀。'.repeat(5000)}END_OF_SNAPSHOT`
    const draft = await f.draft('long-attachment', 'long.txt', Buffer.from(text))
    const turn = await f.turns.start({ draftId: draft.draftId, expectedRevision: draft.revision, requestId: 'attachment-start' })
    const input = createRunInputRepository(f.database).findByRunId(turn.runId)!
    const sourceRun = f.runs.findById(turn.runId)!
    const saved = f.conversations.listBranchMessages(turn.conversationId, turn.branchId).find(message => message.id === sourceRun.triggeringMessageId)!
    expect(saved.content).toMatchObject({ materialProjection: { deferredReferences: false, deferredResourceIds: ['long-attachment'] } })
    expect(input.prompt).toContain('"kind":"attachment"')
    expect(input.prompt).toContain(`"sourceMessageId":"${sourceRun.triggeringMessageId}"`)
    expect(input.prompt).toContain('"referenceId":"long-attachment"')
    expect(input.prompt).not.toContain('END_OF_SNAPSHOT')
    expect(input.prompt).not.toContain('lexora_reference_read')
    expect(input.prompt.length).toBeLessThan(2500)
    expect(await f.attachments.readText(input.attachmentIds[0]!, null, turn.conversationId)).toBe(text)
    const scratch = f.paths.conversationWorkspace(turn.conversationId)
    await mkdir(scratch, { recursive: true })
    const reference = createBuddyInputReference({ attachmentIds: [...input.attachmentIds], images: [], messageId: sourceRun.triggeringMessageId, prompt: input.prompt })
    const manifest = await f.attachments.materializeInputResources(reference, turn.conversationId, new AttachmentToolWorkspace(scratch), readBuddyUserMessageContent(saved.content))
    expect(JSON.parse(manifest.split('\n')[1]!)[0]).toMatchObject({ content: 'file_only', snapshotRead: { referenceId: 'long-attachment', sourceMessageId: sourceRun.triggeringMessageId, kind: 'attachment' } })
    const linuxManifest = await f.attachments.materializeInputResources(reference, turn.conversationId, undefined, readBuddyUserMessageContent(saved.content), { canUse: () => toolCall })
    expect(JSON.parse(linuxManifest.split('\n')[1]!)[0]).toEqual({
      attachmentId: input.attachmentIds[0],
      label: '[FILE#1]',
      name: 'long.txt',
      mimeType: 'text/plain',
      content: 'file_only',
      ...toolCall
        ? { readTool: 'lexora_reference_read', copyTool: 'lexora_reference_materialize', snapshotRead: { referenceId: 'long-attachment', sourceMessageId: sourceRun.triggeringMessageId, kind: 'attachment' } }
        : { snapshotReference: { referenceId: 'long-attachment', sourceMessageId: sourceRun.triggeringMessageId } },
    })
    const regenerated = await f.turns.regenerateAssistant({ conversationId: turn.conversationId, sourceRunId: turn.runId, requestId: 'attachment-replay' })
    expect(createRunInputRepository(f.database).findByRunId(regenerated.runId)?.prompt).toBe(input.prompt)
  })
})

describe('review turn boundaries', () => {
  const executionConfig = { approvalPolicy: 'policy' as const, executionProfile: 'workspace_write' as const }
  function reviewContent(mode: 'text' | 'directive' | 'directive_with_arguments', focus: string): BuddyUserContentV1 {
    if (mode === 'text')
      return createBuddyUserContent(`/review ${focus}`)
    return { ...createBuddyUserContent(), body: [{ type: 'paragraph', content: mode === 'directive'
      ? [
          { type: 'prompt_directive', directive: 'slash_command', commandMode: 'prompt', value: '/review' },
          { type: 'text', text: ` ${focus}` },
        ]
      : [{ type: 'prompt_directive', directive: 'slash_command', commandMode: 'prompt', value: `/review ${focus}` }] }] }
  }

  it.each(['text', 'directive', 'directive_with_arguments'] as const)('keeps reviews read-only through send, edit and regeneration without narrowing the next ordinary turn (%s)', async (mode) => {
    const f = await checkedTurns()
    const inputs = createRunInputRepository(f.database)
    const draft = f.drafts.open({ draftId: 'review-draft', scope: { kind: 'global' }, initialContent: reviewContent(mode, 'first focus'), initialExecutionConfig: executionConfig, initialModelSelection: null, now: new Date().toISOString() })
    const first = await f.turns.start({ draftId: draft.draftId, expectedRevision: draft.revision, requestId: 'review-start' })
    expect(first.run.executionProfile).toBe('read_only')
    expect(f.conversations.findById(first.conversationId)?.executionProfile).toBe('workspace_write')
    expect(inputs.findByRunId(first.runId)?.prompt.split(BUDDY_REVIEW_PROMPT)).toHaveLength(2)
    expect(inputs.findByRunId(first.runId)?.prompt.split('first focus')).toHaveLength(2)
    const source = f.runs.findById(first.runId)!
    const edit = f.drafts.open({ draftId: 'review-edit', scope: { kind: 'message_edit', conversationId: first.conversationId, branchId: first.branchId, userMessageId: source.triggeringMessageId }, initialContent: reviewContent(mode, 'edited focus'), initialExecutionConfig: executionConfig, initialModelSelection: null, now: new Date().toISOString() })
    const edited = await f.turns.editUserMessage({ conversationId: first.conversationId, userMessageId: source.triggeringMessageId, draftId: edit.draftId, expectedRevision: edit.revision, requestId: 'review-edit' })
    expect(edited.run.executionProfile).toBe('read_only')
    expect(inputs.findByRunId(edited.runId)?.prompt.split(BUDDY_REVIEW_PROMPT)).toHaveLength(2)
    expect(inputs.findByRunId(edited.runId)?.prompt.split('edited focus')).toHaveLength(2)
    expect(f.conversations.listBranchMessages(first.conversationId, first.branchId).find(message => message.id === source.triggeringMessageId)?.content).toMatchObject({ userContent: draft.content })
    const regenerated = await f.turns.regenerateAssistant({ conversationId: first.conversationId, sourceRunId: edited.runId, requestId: 'review-regenerate' })
    expect(regenerated.run.executionProfile).toBe('read_only')
    expect(inputs.findByRunId(regenerated.runId)?.prompt).toBe(inputs.findByRunId(edited.runId)?.prompt)
    const next = f.drafts.open({ draftId: 'ordinary', scope: { kind: 'conversation_branch', conversationId: first.conversationId, branchId: regenerated.branchId }, initialContent: createBuddyUserContent('continue normally'), initialExecutionConfig: executionConfig, initialModelSelection: null, now: new Date().toISOString() })
    const ordinary = await f.turns.start({ draftId: next.draftId, expectedRevision: next.revision, requestId: 'ordinary' })
    expect(ordinary.run.executionProfile).toBe('workspace_write')
    expect(inputs.findByRunId(ordinary.runId)?.prompt).toBe('continue normally')
  })

  it.each([
    ['workspace_write', 'read_only'],
    ['read_only', 'workspace_write'],
    ['full_access', 'workspace_write'],
  ] as const)('regenerates a %s run under the current %s permission', async (sourceProfile, currentProfile) => {
    const f = await checkedTurns()
    const draft = f.drafts.open({ draftId: 'ordinary', scope: { kind: 'global' }, initialContent: createBuddyUserContent('inspect'), initialExecutionConfig: { ...executionConfig, executionProfile: sourceProfile }, initialModelSelection: null, now: new Date().toISOString() })
    const first = await f.turns.start({ draftId: draft.draftId, expectedRevision: draft.revision, requestId: 'ordinary' })
    f.conversations.setPermissionSettings({ id: first.conversationId, approvalPolicy: 'policy', executionProfile: currentProfile, updatedAt: new Date().toISOString() })
    const regenerated = await f.turns.regenerateAssistant({ conversationId: first.conversationId, sourceRunId: first.runId, requestId: 'narrowed' })
    expect(regenerated.run.executionProfile).toBe(currentProfile)
    expect(f.runs.findById(first.runId)?.executionProfile).toBe(sourceProfile)
  })

  it.each(['/plan', '/status', '/skills', '/review'])('keeps a legacy %s draft usable without reviving retired prompt behavior', async (command) => {
    const f = await checkedTurns()
    const legacy = { drafts: [{ draftId: 'legacy', targetKey: 'global', composerContent: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'chatPromptToken', attrs: { kind: 'slashCommand', value: command } }] }] } }] }
    const normalized = await normalizeComposerWorkspace(legacy, { resources: f.service, conversations: f.conversations })
    expect(normalized).toMatchObject({ drafts: [{ composerContent: { content: [{ content: [command === '/review'
      ? { type: 'chatPromptDirective', attrs: { directive: 'slash_command', commandMode: 'prompt', value: '/review' } }
      : { type: 'text', text: command }] }] } }] })
    const content: BuddyUserContentV1 = { ...createBuddyUserContent(), body: [{ type: 'paragraph', content: [{ type: 'prompt_directive', directive: 'slash_command', commandMode: 'prompt', value: command }] }] }
    const draft = f.drafts.open({ draftId: 'legacy', scope: { kind: 'global' }, initialContent: content, initialExecutionConfig: executionConfig, initialModelSelection: null, now: new Date().toISOString() })
    const turn = await f.turns.start({ draftId: draft.draftId, expectedRevision: draft.revision, requestId: 'legacy' })
    expect(createRunInputRepository(f.database).findByRunId(turn.runId)?.prompt).toBe(command === '/review' ? BUDDY_REVIEW_PROMPT : command)
    expect(turn.run.executionProfile).toBe(command === '/review' ? 'read_only' : 'workspace_write')
  })
})

describe('attachment working copies', () => {
  it.each([['application/zip', 'archive.zip'], ['image/x-fixture', 'scan.raw']])('keeps %s as a file-only input through send and recovery', async (mimeType, name) => {
    const f = await checkedTurns({ input: ['text', 'image'] })
    const bytes = Buffer.from([0x50, 0x4B, 0x03, 0x04, 0xFE, 0xFF])
    const draft = f.drafts.open({ draftId: 'binary', scope: { kind: 'global' }, initialContent: { ...createBuddyUserContent(), panelResourceIds: ['file'] }, initialExecutionConfig: { approvalPolicy: 'manual', executionProfile: 'read_only' }, initialModelSelection: null, now: new Date().toISOString() })
    await f.service.accept({ draftId: draft.draftId, resources: [{ resourceId: 'file', name, mimeType, sizeBytes: bytes.length }] })
    expect(await f.service.complete({ draftId: draft.draftId, resourceId: 'file', bytes })).toMatchObject({ kind: 'binary', previewUrl: null, state: 'ready' })
    const turn = await f.turns.start({ draftId: draft.draftId, expectedRevision: draft.revision, requestId: 'send' })
    const input = createRunInputRepository(f.database).findByRunId(turn.runId)!
    expect(input.prompt).toContain(`[FILE#1] "${name}" (BINARY)`)
    for (const resolve of [f.attachments.resolveInputReferences.bind(f.attachments), f.attachments.resolveRecoveryInputReferences.bind(f.attachments)])
      expect(await resolve(input.attachmentIds, turn.conversationId, input.prompt)).toMatchObject({ images: [], documents: [] })
    const scratch = f.paths.conversationWorkspace(turn.conversationId)
    await mkdir(scratch, { recursive: true })
    const manifest = await f.attachments.materializeInputResources(createBuddyInputReference({ attachmentIds: [...input.attachmentIds], images: [], messageId: 'message', prompt: input.prompt }), turn.conversationId, new AttachmentToolWorkspace(scratch))
    const [file] = JSON.parse(manifest.split('\n')[1]!)
    expect(file).toMatchObject({ mimeType, name, label: '[FILE#1]', content: 'file_only' })
    expect(await readFile(file.path)).toEqual(bytes)
  })

  it('preserves working edits across restart and restores deleted copies without modifying the snapshot', async () => {
    const fixture = await checkedTurns({ api: 'openai-completions' })
    const bytes = Buffer.from([0x1A, 0x45, 0xDF, 0xA3, 0, 0, 0, 0])
    const draft = await fixture.draft('video', 'deepseek.webm', bytes)
    const turn = await fixture.turns.start({ draftId: draft.draftId, expectedRevision: draft.revision, requestId: 'video' })
    const [snapshot] = fixture.attachments.listForConversation(turn.conversationId)
    const scratch = fixture.paths.conversationWorkspace(turn.conversationId)
    await mkdir(scratch, { recursive: true })
    const input = createBuddyInputReference({ attachmentIds: [snapshot!.id], images: [], documents: [], messageId: 'message', prompt: 'Convert to GIF' })
    const workspace = new AttachmentToolWorkspace(scratch)
    const manifest = async (target = workspace) => JSON.parse((await fixture.attachments.materializeInputResources(input, turn.conversationId, target)).split('\n')[1]!) as { path: string, content: string, label: string }[]
    const [resource] = await manifest()
    expect(resource).toMatchObject({ content: 'file_only', label: '[FILE#1]' })
    expect(resource!.path.startsWith(scratch)).toBe(true)
    expect(await readFile(resource!.path)).toEqual(bytes)
    await writeFile(resource!.path, 'edited copy')
    expect((await manifest())[0]!.path).toBe(resource!.path)
    expect(await readFile(snapshot!.storedPath)).toEqual(bytes)
    const [restored] = await manifest(new AttachmentToolWorkspace(scratch))
    expect(restored!.path).toBe(resource!.path)
    expect(await readFile(restored!.path, 'utf8')).toBe('edited copy')
    await rm(restored!.path)
    expect((await manifest())[0]!.path).toBe(restored!.path)
    expect(await readFile(restored!.path)).toEqual(bytes)
    const unsafe = new AttachmentToolWorkspace(scratch)
    const [safe] = await manifest(unsafe)
    await rm(safe!.path)
    await symlink(snapshot!.storedPath, safe!.path)
    await expect(manifest(unsafe)).rejects.toThrow('working copy')
    await rm(dirname(safe!.path), { recursive: true })
    await symlink(dirname(snapshot!.storedPath), dirname(safe!.path))
    await expect(manifest(new AttachmentToolWorkspace(scratch))).rejects.toThrow('directory identity changed')
    expect(await readFile(snapshot!.storedPath)).toEqual(bytes)
  })

  it('keeps message labels when an earlier snapshot is missing during recovery', async () => {
    const fixture = await checkedTurns()
    const bytes = imageBytes()
    const first = await fixture.draft('first', 'first.png', bytes)
    await fixture.service.accept({ draftId: first.draftId, resources: [{ resourceId: 'second', name: 'second.png', mimeType: 'image/png', sizeBytes: bytes.length }] })
    await fixture.service.complete({ draftId: first.draftId, resourceId: 'second', bytes })
    const draft = fixture.drafts.save({ ...first, expectedRevision: first.revision, content: { ...first.content, panelResourceIds: ['first', 'second'] }, now: new Date().toISOString() })
    const turn = await fixture.turns.start({ draftId: draft.draftId, expectedRevision: draft.revision, requestId: 'two-images' })
    const records = fixture.attachments.listForConversation(turn.conversationId)
    const missing = records.find(record => record.name === 'first.png')!
    const available = records.find(record => record.name === 'second.png')!
    await rm(missing.storedPath)
    const recovery = await fixture.attachments.resolveRecoveryInputReferences([missing.id, available.id], turn.conversationId, 'Inspect the files')
    expect(recovery.missingAttachmentIds).toEqual([missing.id])
    expect(recovery.resourceLabels?.[available.id]).toBe('[FILE#2]')
    const scratch = fixture.paths.conversationWorkspace(turn.conversationId)
    await mkdir(scratch, { recursive: true })
    const input = createBuddyInputReference({ attachmentIds: [available.id], resourceLabels: recovery.resourceLabels, images: [], messageId: 'message', prompt: 'Inspect the files' })
    const manifest = await fixture.attachments.materializeInputResources(input, turn.conversationId, new AttachmentToolWorkspace(scratch))
    expect(JSON.parse(manifest.split('\n')[1]!)).toMatchObject([{ attachmentId: available.id, label: '[FILE#2]' }])
  })

  it('keeps an ordinary desktop ZIP selection as a live local reference', async () => {
    const f = await checkedTurns()
    const path = join(f.root, 'archive.zip')
    await writeFile(path, Buffer.from('uninspected'))
    const [resource] = await f.service.registerFiles({ draftId: 'local-zip', paths: [path] })
    const draft = f.drafts.open({ draftId: 'local-zip', initialContent: { ...createBuddyUserContent('Inspect'), panelResourceIds: [resource!.resourceId] }, initialExecutionConfig: { approvalPolicy: 'manual', executionProfile: 'read_only' }, initialModelSelection: null, scope: { kind: 'global' }, now: new Date().toISOString() })
    const turn = await f.turns.start({ draftId: draft.draftId, expectedRevision: draft.revision, requestId: 'local-zip' })
    const input = createRunInputRepository(f.database).findByRunId(turn.runId)!
    expect(input.prompt).toContain('localReference')
    expect(input.prompt).toContain(JSON.stringify(path))
    expect(input.attachmentIds).toEqual([])
    expect(f.attachments.listForConversation(turn.conversationId)).toEqual([])
  })

  it('keeps an explicitly saved copy separate from the original and does not follow it during materialization', async () => {
    const fixture = await checkedTurns()
    const sourcePath = join(fixture.root, 'source.txt')
    await writeFile(sourcePath, 'original')
    await fixture.service.accept({ draftId: 'selected', resources: [{ resourceId: 'selected-file', name: 'source.txt', mimeType: 'text/plain', sizeBytes: 8, sourcePath, storage: 'snapshot' }] })
    const resource = await fixture.service.complete({ draftId: 'selected', resourceId: 'selected-file', bytes: Buffer.from('original') })
    expect(resource).toMatchObject({ nameSource: 'file', sourcePath })
    const draft = fixture.drafts.open({ draftId: 'selected', initialContent: { ...createBuddyUserContent('Edit this file'), panelResourceIds: [resource!.resourceId] }, initialExecutionConfig: { approvalPolicy: 'manual', executionProfile: 'read_only' }, initialModelSelection: null, scope: { kind: 'global' }, now: new Date().toISOString() })
    const turn = await fixture.turns.start({ draftId: draft.draftId, expectedRevision: draft.revision, requestId: 'selected' })
    const [snapshot] = fixture.attachments.listForConversation(turn.conversationId)
    expect(snapshot?.sourcePath).toBe(sourcePath)
    await writeFile(sourcePath, 'changed source')
    const scratch = fixture.paths.conversationWorkspace(turn.conversationId)
    await mkdir(scratch, { recursive: true })
    const input = createBuddyInputReference({ attachmentIds: [snapshot!.id], images: [], messageId: 'selected', prompt: 'Edit this file' })
    const manifest = JSON.parse((await fixture.attachments.materializeInputResources(input, turn.conversationId, new AttachmentToolWorkspace(scratch))).split('\n')[1]!) as { path: string, sourcePath: string }[]
    expect(manifest[0]!.sourcePath).toBe(sourcePath)
    expect(manifest[0]!.path).not.toBe(sourcePath)
    expect(await readFile(manifest[0]!.path, 'utf8')).toBe('original')
    await writeFile(manifest[0]!.path, 'edited working copy')
    expect(await readFile(sourcePath, 'utf8')).toBe('changed source')
    await rm(sourcePath)
    const replay = await fixture.attachments.materializeInputResources(input, turn.conversationId, new AttachmentToolWorkspace(scratch))
    expect(JSON.parse(replay.split('\n')[1]!)[0].sourcePath).toBe(sourcePath)
  })
})

describe('isolated Linux inputs', () => {
  it.each([
    { ssh: { alias: 'dev', identity: 'a'.repeat(64), home: '/home/dev', uid: 1000, user: 'dev' } },
    { wsl: { distributionId: '4049a729-a130-4c05-bc5b-60efb89e89cc', distributionName: 'Dev', home: '/home/dev', uid: 1000, user: 'dev' } },
  ])('keeps live workspace references bound through selection, submission, reuse and revocation (%#)', async (target) => {
    const size = 256 * 1024 * 1024
    const timestamp = new Date().toISOString()
    let root = ''
    const f = await checkedTurns({}, openBuddySqliteDatabase, {
      async search() {
        return {
          path: root,
          term: '',
          revision: 1,
          hasMore: false,
          entries: [{ directoryId: 'primary', name: 'large.txt', kind: 'file', path: join(root, 'large.txt'), relativePath: 'large.txt', root }],
        }
      },
      async inspect({ path }) {
        return { path: join(root, path), kind: path === 'folder' ? 'directory' : 'file', sizeBytes: path === 'folder' ? 0 : size }
      },
    })
    root = f.root
    await writeFile(join(root, 'large.txt'), 'HOST_ONLY')
    const space = f.spaces.create({
      ...target,
      id: 'linux',
      name: 'Linux',
      memoryScope: 'space_only',
      createdAt: timestamp,
      primaryDirectory: { id: 'primary', root, canonicalRoot: root, accessGrantedAt: timestamp, resourcesTrustedAt: timestamp },
      additionalDirectories: [],
    })
    const draftId = 'linux-draft'
    const scope = { branchId: null, conversationId: null, spaceId: space.id }
    const result = await f.service.listSources({ draftId, ...scope, query: '' })
    expect(result.directory?.status).toBe('ready')
    const source = { spaceId: space.id, bindingId: 'primary', bindingRevision: 1, relativePath: 'large.txt' }
    expect(result.files[0]?.source).toEqual(source)
    const file = await f.service.selectSource({ draftId, resourceId: 'large', source })
    expect(file).toMatchObject({ kind: 'text', sizeBytes: size })
    expect(file.sourcePath).toBeUndefined()
    expect(file.localReference).toBeUndefined()
    const folder = await f.service.selectSource({ draftId, resourceId: 'folder', source: { ...source, relativePath: 'folder' } })
    expect(folder.kind).toBe('directory')
    const content = { ...createBuddyUserContent('Read'), panelResourceIds: ['large', 'folder'] }
    const denied = { code: 'DIRECTORY_NOT_AUTHORIZED' }
    await expect(f.service.resolveInput(draftId, content)).rejects.toMatchObject(denied)
    await expect(f.service.selectSource({ draftId, resourceId: 'escape', source: { ...source, relativePath: '../host.txt' } })).rejects.toMatchObject(denied)
    const draft = f.drafts.open({ draftId, initialContent: content, initialExecutionConfig: { approvalPolicy: 'manual', executionProfile: 'read_only' }, initialModelSelection: null, scope: { kind: 'space', spaceId: space.id }, now: timestamp })
    const turn = await f.turns.start({ draftId, expectedRevision: draft.revision, requestId: 'workspace' })
    const input = createRunInputRepository(f.database).findByRunId(turn.runId)!
    expect(input.attachmentIds).toEqual([])
    expect(input.prompt).toContain('[WORKSPACE#1]')
    expect(input.prompt).toContain(JSON.stringify(join(root, 'large.txt')))
    expect(input.prompt).toContain('"kind":"directory"')
    expect(input.prompt).not.toMatch(/HOST_ONLY|localReference|directoryId/)
    const next = { draftId: 'reuse', conversationId: turn.conversationId, branchId: f.runs.findById(turn.runId)!.branchId, spaceId: space.id }
    const references = new SessionReferenceService({
      attachments: f.attachments,
      artifacts: f.artifacts,
      conversations: f.conversations,
      publications: createConversationTreeRepository(f.database),
      references: createSessionReferenceRepository(f.database),
    })
    expect(references.searchResources(references.requireSession(turn.conversationId), {}).resources).toEqual([])
    const history = await f.service.listSources({ ...next, query: 'large' })
    const previous = history.files.find(file => file.category === 'history')!.source
    await f.service.selectSource({ draftId: next.draftId, resourceId: 'again', source: previous })
    const reused = { ...content, panelResourceIds: ['again'] }
    const pending = await f.service.resolveInput(next.draftId, reused, next)
    preparedInputs.push(pending)
    expect(pending.inputs[0]?.workspaceReference?.target).toEqual({ spaceId: space.id, directoryId: 'primary', revision: 1, path: 'large.txt' })
    f.database.prepare('UPDATE space_directory_bindings SET revision = revision + 1 WHERE id = ?').run('primary')
    expect(() => pending.validate()).toThrow()
    await expect(f.service.resolveInput(next.draftId, reused, next)).rejects.toMatchObject(denied)
    await expect(f.service.selectSource({ draftId: next.draftId, resourceId: 'stale', source })).rejects.toMatchObject(denied)
    await expect(f.service.selectSource({ draftId: next.draftId, resourceId: 'old', source: previous })).rejects.toMatchObject(denied)
    await expect(f.turns.prepareRegenerate({ requestId: 'replay', conversationId: turn.conversationId, sourceRunId: turn.runId })).rejects.toMatchObject(denied)
  })

  it('reattaches published Linux text and binary outputs as independent snapshots', async () => {
    const f = await checkedTurns({}, openBuddySqliteDatabase)
    const timestamp = '2026-09-15T00:00:00.000Z'
    const spaceId = 'linux'
    const conversationId = 'conversation-1'
    const branchId = 'branch-1'
    f.spaces.create({
      ssh: { alias: 'dev', identity: 'a'.repeat(64), home: '/home/dev', uid: 1000, user: 'dev' },
      id: spaceId,
      name: 'Linux',
      memoryScope: 'space_only',
      createdAt: timestamp,
      primaryDirectory: { id: 'primary', root: '/project', canonicalRoot: '/project', accessGrantedAt: timestamp, resourcesTrustedAt: timestamp },
      additionalDirectories: [],
    })
    f.conversations.create({ id: conversationId, branchId, spaceId, title: 'Remote', approvalPolicy: 'manual', executionProfile: 'read_only', createdAt: timestamp })
    f.run()
    const binary = Buffer.from([0, 255, 1])
    const [artifact, data] = await f.artifacts.presentLinuxOutputs({
      conversationId,
      paths: ['/project/result.txt', '/project/data.bin'],
      workspace: { bytes: async path => path.endsWith('.bin') ? binary : Buffer.from('published content') },
    })
    const draftId = 'reattach'
    const source = { artifactId: artifact!.id, conversationId, branchId }
    await expect(f.service.selectSource({ draftId, resourceId: 'result', source })).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    f.publish({ createdAt: timestamp, payload: { artifactIds: [artifact!.id, data!.id], sourceToolCallId: 'output', sourceToolName: 'lexora_output_present' }, runId: 'run-1', sequence: 1, type: 'output.produced' })
    const catalog = await f.service.listSources({ branchId, conversationId, spaceId, draftId, query: '' })
    expect(catalog.files).toContainEqual(expect.objectContaining({ category: 'artifact', path: null, source }))
    const selectedData = await f.service.selectSource({ draftId, resourceId: 'data', source: { ...source, artifactId: data!.id } })
    expect(selectedData.localReference).toBeUndefined()
    expect(selectedData.sourcePath).toBeUndefined()
    const selected = await f.service.selectSource({ draftId, resourceId: 'result', source })
    expect(selected.localReference).toBeUndefined()
    const draft = f.drafts.open({ draftId, initialContent: { ...createBuddyUserContent('Read'), panelResourceIds: ['result', 'data'] }, initialExecutionConfig: { approvalPolicy: 'manual', executionProfile: 'read_only' }, initialModelSelection: null, scope: { kind: 'conversation_branch', conversationId, branchId }, now: timestamp })
    const turn = await f.turns.start({ draftId, expectedRevision: draft.revision, requestId: 'reattach' })
    const input = createRunInputRepository(f.database).findByRunId(turn.runId)!
    expect(input.prompt).toContain('published content')
    expect(input.prompt).not.toContain('localReference')
    await rm(artifact!.currentPath)
    await rm(data!.currentPath)
    expect(await f.attachments.readSnapshotBytes(input.attachmentIds[1]!, conversationId)).toEqual(binary)
    expect(await f.attachments.readText(input.attachmentIds[0]!, null, conversationId)).toBe('published content')
  })

  it.each([
    { ssh: { alias: 'dev', identity: 'a'.repeat(64), home: '/home/dev', uid: 1000, user: 'dev' } },
    { wsl: { distributionId: '4049a729-a130-4c05-bc5b-60efb89e89cc', distributionName: 'Dev', home: '/home/dev', uid: 1000, user: 'dev' } },
  ])('binds desktop originals outside the snapshot quota without revealing host paths in Linux input (%#)', async (target) => {
    const f = await checkedTurns({ input: ['text', 'image'] }, openBuddySqliteDatabase)
    const root = join(f.root, 'host-project')
    await mkdir(root)
    const sourcePath = join(root, 'report.txt')
    const image = join(root, 'image.png')
    await writeFile(sourcePath, 'host only')
    await writeFile(image, imageBytes())
    const space = f.spaces.create({
      ...target,
      id: 'linux',
      name: 'Linux',
      memoryScope: 'space_only',
      createdAt: '2026-09-15T00:00:00.000Z',
      primaryDirectory: { id: 'primary', root, canonicalRoot: root, accessGrantedAt: 'now', resourcesTrustedAt: 'now' },
      additionalDirectories: [],
    })
    const draftId = 'linux-draft'
    const scope = { kind: 'space' as const, spaceId: space.id }
    const sourceList = await f.service.listSources({ draftId, spaceId: space.id, branchId: null, conversationId: null, query: '' })
    expect(sourceList).toMatchObject({ files: [], directory: { status: 'unavailable' } })
    await expect(f.service.selectSpaceFilePath(draftId, space.id, 'report.txt')).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    await expect(f.service.selectSpaceFile({ draftId, resourceId: 'wrong-space', source: { spaceId: space.id, bindingId: 'primary', relativePath: 'report.txt' } })).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    const draft = f.drafts.open({ draftId, initialContent: createBuddyUserContent('Inspect'), initialExecutionConfig: { approvalPolicy: 'manual', executionProfile: 'read_only' }, initialModelSelection: null, scope, now: new Date().toISOString() })
    await expect(f.service.selectSource({ draftId, resourceId: 'arbitrary', source: { localPath: sourcePath } })).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    await expect(f.service.registerFiles({ draftId, paths: [sourcePath, root] })).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    await expect(f.service.accept({ draftId, resources: [
      { resourceId: 'text', name: 'pasted.txt', mimeType: 'text/plain', sizeBytes: 2, storage: 'snapshot' },
      { resourceId: 'folder', name: 'fake.zip', mimeType: 'application/zip', sizeBytes: 21, sourcePath: root, storage: 'reference' },
    ] })).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    expect(f.service.list(draftId)).toEqual([])
    const archive = join(root, 'large.zip')
    await writeFile(archive, '')
    await truncate(archive, 2_022_933_504)
    const [native, local, large] = await f.service.registerFiles({ draftId, paths: [image, sourcePath, archive] })
    expect(large).toMatchObject({ sizeBytes: 2_022_933_504, state: 'ready', source: { desktopVersion: expect.stringMatching(/^[a-f0-9]{64}$/) } })
    const content = { ...createBuddyUserContent('Inspect'), panelResourceIds: [native!.resourceId, local!.resourceId, large!.resourceId] }
    const bytes = Buffer.from('explicit snapshot')
    await f.service.accept({ draftId, resources: [{ resourceId: 'copy', name: 'report.txt', mimeType: 'text/plain', sizeBytes: bytes.length, storage: 'snapshot', sourcePath }] })
    await f.service.complete({ draftId, resourceId: 'copy', bytes })
    const saved = f.drafts.save({ ...draft, expectedRevision: draft.revision, content: { ...content, panelResourceIds: [...content.panelResourceIds, 'copy'] }, now: new Date().toISOString() })
    const turn = await f.turns.start({ draftId, expectedRevision: saved.revision, requestId: 'copies' })
    const input = createRunInputRepository(f.database).findByRunId(turn.runId)!
    expect(input.prompt).toContain('explicit snapshot')
    expect(input.prompt).not.toContain('host only')
    expect(input.prompt).not.toContain('localReference')
    expect(input.prompt).not.toContain('desktopVersion')
    expect(input.prompt).not.toContain(root)
    expect(input.prompt).toContain('large.zip')
    expect(input.attachmentIds).toHaveLength(2)
    const messageId = f.runs.findById(turn.runId)!.triggeringMessageId
    expect(input.prompt).toContain(JSON.stringify({ desktopReference: { sourceMessageId: messageId, referenceId: large!.resourceId }, kind: 'attachment', mimeType: large!.mimeType, sizeBytes: 2_022_933_504 }))
    const [first, second] = input.attachmentIds
    const reference = createBuddyInputReference({ attachmentIds: [...input.attachmentIds], images: [{ attachmentId: first!, mimeType: 'image/png' }], messageId: f.runs.findById(turn.runId)!.triggeringMessageId, prompt: input.prompt })
    const sent = f.conversations.listBranchMessages(turn.conversationId, turn.branchId).find(message => message.id === reference.messageId)!
    const manifest = await f.attachments.materializeInputResources(reference, turn.conversationId, undefined, readBuddyUserMessageContent(sent.content))
    expect(JSON.parse(manifest.split('\n')[1]!)).toMatchObject([
      { attachmentId: first, label: '[FILE#1]', content: 'native', mimeType: 'image/png', name: 'image.png' },
      { attachmentId: second, label: '[FILE#2]', content: 'text', mimeType: 'text/plain', name: 'report.txt' },
    ])
    expect(manifest).not.toContain(root)
    expect((await readdir(root)).sort()).toEqual(['image.png', 'large.zip', 'report.txt'])
    const history = { conversationId: turn.conversationId, branchId: turn.branchId, messageId, resourceId: local!.resourceId }
    const { draftId: branchDraft } = f.drafts.open({ draftId: 'linux-next', initialContent: createBuddyUserContent(), initialExecutionConfig: draft.executionConfig, initialModelSelection: null, scope: { kind: 'conversation_branch', conversationId: turn.conversationId, branchId: turn.branchId }, now: new Date().toISOString() })
    const listing = await f.service.listSources({ draftId: branchDraft, spaceId: space.id, branchId: turn.branchId, conversationId: turn.conversationId, query: '' })
    expect(listing.files).toContainEqual(expect.objectContaining({ path: null, source: history }))
    await expect(f.service.registerFiles({ draftId: branchDraft, paths: [root] })).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    await f.service.selectSource({ draftId: branchDraft, resourceId: 'reused', source: history })
    const [beforeChange] = await f.service.registerFiles({ draftId: branchDraft, paths: [sourcePath] })
    await rm(sourcePath)
    await writeFile(sourcePath, 'new bytes')
    await expect(f.service.resolveInput(branchDraft, { ...createBuddyUserContent(), panelResourceIds: [beforeChange!.resourceId] }, { conversationId: turn.conversationId, branchId: turn.branchId, spaceId: space.id })).rejects.toMatchObject({ code: 'ATTACHMENT_INVALID' })
    await expect(f.service.selectSource({ draftId: branchDraft, resourceId: 'changed', source: history })).rejects.toMatchObject({ code: 'ATTACHMENT_INVALID' })
    expect(f.service.list(branchDraft).some(item => item.resourceId === 'changed')).toBe(false)
    await rm(f.attachments.listForConversation(turn.conversationId)[0]!.storedPath)
    await expect(f.attachments.materializeInputResources(reference, turn.conversationId, undefined)).rejects.toBeDefined()
  })
})

describe('composer resource import', () => {
  it('filters by kind before ranking and truncating both direct and indexed directory results', async () => {
    const f = await setup()
    const root = join(f.root, 'primary')
    const folder = join(root, 'last-doc')
    await mkdir(folder, { recursive: true })
    await Promise.all(Array.from({ length: 67 }, async (_, index) => {
      await mkdir(join(root, `node-${index}`))
      await writeFile(join(root, `doc-${index}.txt`), '')
    }))
    await writeFile(join(root, 'last-node.txt'), '')
    await writeFile(join(folder, 'nested-node.txt'), '')
    f.spaces.create({ id: 'space', name: 'Space', memoryScope: 'space_only', createdAt: '2026-09-15T00:00:00.000Z', primaryDirectory: { id: 'primary', root, canonicalRoot: root, accessGrantedAt: 'now', resourcesTrustedAt: 'now' }, additionalDirectories: [] })
    const scope = { draftId: 'draft', spaceId: 'space', conversationId: null, branchId: null, query: 'node' }
    for (const [query, first, kind, name] of [['node', 'directory', 'file', 'last-node.txt'], ['doc', 'file', 'directory', 'last-doc']] as const) {
      const ordinary = await f.service.listSources({ ...scope, query })
      expect(ordinary.files).toHaveLength(50)
      expect(ordinary.files.every(item => item.kind === first)).toBe(true)
      expect(ordinary.directory?.hasMore).toBe(true)
      expect(await f.service.listSources({ ...scope, query, entryKind: kind })).toMatchObject({ directory: { hasMore: false }, files: [{ kind, name }] })
    }
    const files = await f.service.listSources({ ...scope, query: '', entryKind: 'file' })
    expect(files.files).toHaveLength(50)
    expect(files.files.every(item => item.kind === 'file')).toBe(true)
    expect(files.directory?.hasMore).toBe(true)
    const mixed = await f.service.listSources({ ...scope, query: 'last' })
    expect(mixed.files.map(item => item.name)).toEqual(['last-doc', 'last-node.txt'])
    await expect.poll(async () => {
      const indexed = await f.service.listSources({ ...scope, entryKind: 'file', deepSearch: true, section: 'directory', continuation: true })
      return indexed.files.map(item => item.name)
    }).toEqual(['last-node.txt', 'nested-node.txt'])
    await f.service.dispose()
  })

  it('distinguishes bound directories from owned execution storage and stale additional grants', async () => {
    const fixture = await setup()
    const primary = join(fixture.root, 'primary')
    const extra = join(fixture.root, 'extra')
    const stale = join(fixture.root, 'removed')
    await mkdir(primary)
    await mkdir(extra)
    await writeFile(join(primary, 'root.txt'), 'root')
    await writeFile(join(extra, 'external.txt'), 'external')
    fixture.spaces.create({ id: 'space', name: 'Space', memoryScope: 'space_only', createdAt: '2026-09-15T00:00:00.000Z', primaryDirectory: { id: 'primary', root: primary, canonicalRoot: primary, accessGrantedAt: 'now', resourcesTrustedAt: 'now' }, additionalDirectories: [{ id: 'extra', root: extra, canonicalRoot: extra, accessGrantedAt: 'now' }, { id: 'stale', root: stale, canonicalRoot: stale, accessGrantedAt: 'now' }] })
    const scope = { draftId: 'draft', spaceId: 'space', conversationId: null, branchId: null, query: '' }
    const catalog = await fixture.service.listSources(scope)
    expect(catalog.directory).toMatchObject({ workingDirectory: primary, path: primary, status: 'ready' })
    expect(catalog.files.map(file => [file.name, file.category])).toEqual([['root.txt', 'space'], ['extra', 'external']])
    expect((await fixture.service.listSources({ ...scope, entryKind: 'file' })).files.map(file => file.name)).toEqual(['root.txt'])
    expect((await fixture.service.listSources({ ...scope, entryKind: 'directory' })).files.map(file => file.name)).toEqual(['extra'])
    const externalRoot = catalog.files.find(file => file.category === 'external')!
    expect((await fixture.service.selectSource({ draftId: 'draft', resourceId: 'directory', source: externalRoot.source })).localReference?.path).toBe(extra)
    const external = await fixture.service.listSources({ ...scope, query: `${extra}/` })
    expect(external.files.map(file => file.name)).toEqual(['external.txt'])
    expect(external.directory).toMatchObject({ workingDirectory: primary, path: extra })
    fixture.spaces.create({ id: 'owned-space', name: 'Owned', memoryScope: 'space_only', createdAt: '2026-09-15T00:00:00.000Z', primaryDirectory: null, additionalDirectories: [{ id: 'removed-extra', root: stale, canonicalRoot: stale, accessGrantedAt: 'now' }] })
    expect(await fixture.service.listSources({ ...scope, spaceId: 'owned-space' })).toEqual({ files: [], directory: undefined })
    const owned = fixture.paths.spaceWorkspace('owned-space')
    await mkdir(owned, { recursive: true })
    await writeFile(join(owned, 'internal.txt'), 'internal')
    expect(await fixture.service.listSources({ ...scope, spaceId: 'owned-space' })).toEqual({ files: [], directory: undefined })
    const explicit = await fixture.service.listSources({ ...scope, spaceId: 'owned-space', query: `${owned}/` })
    expect(explicit.directory).toMatchObject({ path: owned, query: '', status: 'ready' })
    expect(explicit.directory?.workingDirectory).toBeUndefined()
    expect(explicit.files.map(file => [file.name, file.category])).toEqual([['internal.txt', 'external']])
    const empty = join(primary, 'empty')
    await mkdir(empty)
    expect(await fixture.service.listSources({ ...scope, query: `${empty}/` })).toMatchObject({ files: [], directory: { workingDirectory: primary, path: empty, query: '', status: 'ready' } })
    expect(await fixture.service.listSources({ ...scope, query: 'absent-file' })).toMatchObject({ files: [], directory: { workingDirectory: primary, query: 'absent-file', status: 'ready' } })
  })

  it('numbers historical clipboard images in message order, identifies their source message and preserves filenames for uploaded images', async () => {
    const fixture = await setup()
    fixture.conversations.create({ id: 'history', branchId: 'branch', title: 'History', spaceId: null, approvalPolicy: 'policy', executionProfile: 'workspace_write', createdAt: '2026-09-15T00:00:00.000Z' })
    fixture.conversations.createMessage({ id: 'first', conversationId: 'history', branchId: 'branch', role: 'user', runId: null, content: 'Text without files', createdAt: '2026-09-15T00:00:01.000Z' })
    fixture.conversations.createMessage({ id: 'answer', conversationId: 'history', branchId: 'branch', role: 'assistant', runId: null, content: 'Answer', createdAt: '2026-09-15T00:00:02.000Z' })
    const ids = ['second-image', 'first-image', 'file-image']
    fixture.conversations.createMessage({ id: 'images', conversationId: 'history', branchId: 'branch', role: 'user', runId: null, createdAt: '2026-09-15T00:00:03.000Z', content: { userContent: { ...createBuddyUserContent(), panelResourceIds: ids }, resourceSnapshots: ids.map(resourceId => ({ resourceId, attachmentId: resourceId })) } })
    for (const id of [...ids].reverse()) {
      const imagePath = join(fixture.root, `${id}.png`)
      await writeFile(imagePath, imageBytes())
      fixture.attachmentRepository.create({ id, messageId: 'images', conversationId: 'history', draftId: null, name: id === 'file-image' ? 'uploaded.png' : 'image.png', nameSource: id === 'file-image' ? 'file' : 'clipboard', mimeType: 'image/png', sizeBytes: imageBytes().length, storedPath: imagePath, createdAt: '2026-09-15T00:00:03.000Z' })
    }
    const scope = { draftId: 'draft', conversationId: 'history', branchId: 'branch', spaceId: null, query: '' }
    const catalog = await fixture.service.listSources(scope)
    expect(catalog.directory).toBeUndefined()
    expect(catalog.files.map(file => [file.label, file.history?.messageNumber])).toEqual([['[Image #1]', 2], ['[Image #2]', 2], ['uploaded.png', 2]])
    const filtered = await fixture.service.listSources({ ...scope, query: 'Image #2' })
    expect(filtered.files).toHaveLength(1)
    expect(filtered.files[0]).toMatchObject({ label: '[Image #2]', source: { messageId: 'images', resourceId: 'first-image' }, history: { messageNumber: 2 } })
    const edited = { ...createBuddyUserContent('Edited'), panelResourceIds: ['first-image', 'second-image'] }
    expect(await resolveInputs(fixture.service, 'new-input', edited, { ...scope, editMessageId: 'images' })).toEqual([
      { resourceId: 'first-image', attachmentId: 'first-image' },
      { resourceId: 'second-image', attachmentId: 'second-image' },
    ])
    await expect(fixture.service.resolveInput('new-input', edited, { ...scope, editMessageId: 'first' })).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    await expect(fixture.service.resolveInput('new-input', edited, scope)).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    const selected = await fixture.service.selectSource({ draftId: 'draft', resourceId: 'selected-image', source: filtered.files[0]!.source })
    expect(await resolveInputs(fixture.service, 'draft', { ...createBuddyUserContent(), panelResourceIds: [selected.resourceId] }, scope)).toEqual([{ resourceId: selected.resourceId, attachmentId: 'first-image' }])
  })

  it('lists and references directories, AVIF and oversized videos without importing their contents', async () => {
    const fixture = await checkedTurns({ input: ['text', 'image'] })
    const folder = join(fixture.root, 'media folder')
    await mkdir(folder)
    const avif = join(folder, 'doro.avif')
    const video = join(folder, 'large.mp4')
    const bytes = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypavif'), Buffer.alloc(8)])
    await writeFile(avif, bytes)
    await writeFile(video, 'ftyp')
    await truncate(video, 60 * 1024 * 1024)
    const space = await new SpaceService(fixture.spaces).create({ name: 'Media', memoryScope: 'space_only', primaryDirectory: { id: null, root: fixture.root }, primaryDirectorySelectionVerified: true })
    const scope = { branchId: null, conversationId: null, spaceId: space.id }
    const rootCatalog = await fixture.service.listSources({ ...scope, draftId: 'local', query: '' })
    expect(rootCatalog.files).toContainEqual(expect.objectContaining({ name: 'media folder', kind: 'directory' }))
    const children = await fixture.service.listSources({ ...scope, draftId: 'local', query: `${folder}/` })
    expect(children.files.map(file => file.name)).toEqual(['doro.avif', 'large.mp4'])
    const resources = await fixture.service.registerFiles({ draftId: 'local', paths: [folder, avif, video] })
    const draft = fixture.drafts.open({ draftId: 'local', initialContent: { ...createBuddyUserContent('Inspect these originals'), panelResourceIds: resources.map(resource => resource.resourceId) }, initialExecutionConfig: { approvalPolicy: 'manual', executionProfile: 'read_only' }, initialModelSelection: null, scope: { kind: 'space', spaceId: space.id }, now: new Date().toISOString() })
    const turn = await fixture.turns.start({ draftId: draft.draftId, expectedRevision: draft.revision, requestId: 'local' })
    const message = fixture.conversations.listBranchMessages(turn.conversationId, turn.branchId).find(message => message.role === 'user')!
    expect(message.content).toMatchObject({ resourceSnapshots: resources.map(resource => ({ resourceId: resource.resourceId, localReference: resource.localReference })) })
    const runInput = createRunInputRepository(fixture.database).findByRunId(turn.runId)!
    expect(runInput.attachmentIds).toEqual([])
    expect(runInput.prompt).toContain(avif)
    expect(runInput.prompt).toContain('not access grants')
    expect(fixture.attachmentRepository.listDraftsBefore('9999')).toEqual([])
    expect(fixture.attachments.listForConversation(turn.conversationId)).toEqual([])
    expect(await readFile(avif)).toEqual(bytes)
    await fixture.service.cleanupDrafts(new Date('2099-01-01').getTime())
    expect(await readFile(avif)).toEqual(bytes)
  })

  it('automatically freezes supported native inputs and reuses historical snapshots after the original disappears', async () => {
    const fixture = await checkedTurns({ input: ['text', 'image'] })
    const image = join(fixture.root, 'original.png')
    await writeFile(image, imageBytes())
    const [resource] = await fixture.service.registerFiles({ draftId: 'native', paths: [image] })
    const draft = fixture.drafts.open({ draftId: 'native', initialContent: { ...createBuddyUserContent('Look'), panelResourceIds: [resource!.resourceId] }, initialExecutionConfig: { approvalPolicy: 'manual', executionProfile: 'read_only' }, initialModelSelection: null, scope: { kind: 'global' }, now: new Date().toISOString() })
    await expect(fixture.service.resolvePreview({ draftId: 'native', resourceId: resource!.resourceId })).resolves.toEqual({ mimeType: 'image/png', path: image })
    const turn = await fixture.turns.start({ draftId: 'native', expectedRevision: draft.revision, requestId: 'native' })
    const snapshot = fixture.attachments.listForConversation(turn.conversationId)[0]!
    expect(snapshot.sourcePath).toBe(image)
    expect(await readFile(snapshot.storedPath)).toEqual(imageBytes())
    const message = fixture.conversations.listBranchMessages(turn.conversationId, turn.branchId).find(message => message.role === 'user')!
    await rm(image)
    const historical = await fixture.service.selectSource({ draftId: 'edit', resourceId: 'historical', source: { conversationId: turn.conversationId, branchId: turn.branchId, messageId: message.id, resourceId: resource!.resourceId } })
    const resolved = await resolveInputs(fixture.service, 'edit', { ...createBuddyUserContent(), panelResourceIds: [historical.resourceId] }, { conversationId: turn.conversationId, branchId: turn.branchId, spaceId: null }, { api: 'google-generative-ai', input: ['text', 'image'], fileInputMimeTypes: [] })
    expect(resolved).toMatchObject([{ resourceId: 'historical', attachmentId: snapshot.id, localReference: { path: image } }])
    expect(await readFile(snapshot.storedPath)).toEqual(imageBytes())
    await expect(resolveInputs(fixture.service, 'edit', { ...createBuddyUserContent(), panelResourceIds: [historical.resourceId] })).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
  })

  it('keeps unsupported model inputs as local references and accepts mixed batches atomically', async () => {
    const fixture = await setup()
    const path = join(fixture.root, 'image.png')
    await writeFile(path, imageBytes())
    const input = { draftId: 'batch', resources: [{ resourceId: 'one', sourcePath: path, name: 'image.png', mimeType: '', sizeBytes: 0, storage: 'reference' as const }, { resourceId: 'two', sourcePath: path, name: 'image.png', mimeType: '', sizeBytes: 0, storage: 'reference' as const }, { resourceId: 'copy', name: 'note.txt', mimeType: 'text/plain', sizeBytes: 2 }] }
    const accepted = await fixture.service.accept(input)
    expect(accepted.map(resource => resource.resourceId)).toEqual(['one', 'two', 'copy'])
    await fixture.service.complete({ draftId: 'batch', resourceId: 'copy', bytes: Buffer.from('hi') })
    const resolved = await resolveInputs(fixture.service, 'batch', { ...createBuddyUserContent(), panelResourceIds: ['one', 'two', 'copy'] }, { branchId: null, conversationId: null, spaceId: null }, { api: 'openai-completions', input: ['text'], fileInputMimeTypes: [] })
    expect(resolved).toMatchObject([{ localReference: { path } }, { localReference: { path } }, { attachmentId: expect.any(String) }])
    expect(resolved.slice(0, 2).every(resource => !resource.attachmentId)).toBe(true)
    await expect(fixture.service.accept({ draftId: 'invalid', resources: [input.resources[0]!, { ...input.resources[1]!, sourcePath: join(fixture.root, 'missing') }] })).rejects.toThrow()
    expect(fixture.service.list('invalid')).toEqual([])
  })
  it.each([
    { name: 'tone.wav', mimeType: 'audio/wav', kind: 'audio', bytes: Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(32)]) },
    { name: 'tone.mp3', mimeType: 'audio/mpeg', kind: 'audio', bytes: Buffer.from('ID3\0\0\0\0\0\0\0fixture') },
    { name: 'voice.m4a', mimeType: 'audio/mp4', inputMimeType: 'audio/x-m4a', kind: 'audio', bytes: Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypM4A '), Buffer.alloc(8)]) },
    { name: 'clip.mp4', mimeType: 'video/mp4', kind: 'video', bytes: Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisomfixture')]) },
    { name: 'clip.webm', mimeType: 'video/webm', kind: 'video', bytes: Buffer.from([0x1A, 0x45, 0xDF, 0xA3, 0, 0, 0, 0]) },
    { name: 'report.pdf', mimeType: 'application/pdf', kind: 'pdf', bytes: Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from([0xFF, 0xFE]), Buffer.from('\n%%EOF\n')]) },
  ])('preserves $name as binary bytes with an owned typed reference', async ({ name, mimeType, inputMimeType = '', kind, bytes }) => {
    const { service, attachments, attachmentRepository } = await setup()
    expect((await service.accept({ draftId: 'media-draft', resources: [{ resourceId: 'media', name, mimeType: inputMimeType, sizeBytes: bytes.length }] }))[0])
      .toMatchObject({ kind, mimeType })
    const resource = await service.complete({ draftId: 'media-draft', resourceId: 'media', bytes })
    if (resource.state !== 'ready' || !('attachmentId' in resource))
      throw new Error('Media import failed')
    expect(await readFile(attachmentRepository.findById(resource.attachmentId)!.storedPath)).toEqual(bytes)
    const prepared = await attachments.preparePrompt([resource.attachmentId], 'Inspect this media', null, 'media-draft')
    expect(prepared.imageReferences).toEqual([])
    expect(prepared.documentReferences).toEqual([{ attachmentId: resource.attachmentId, mimeType }])
    expect(await attachments.materializeDocumentInputs(prepared.documentReferences, null, 'media-draft')).toEqual([{ mimeType, name, data: bytes.toString('base64') }])
    expect(prepared.prompt).toContain(name)
    expect(prepared.prompt).not.toContain(bytes.toString('base64'))
    if (kind === 'pdf') {
      expect(prepared.prompt).not.toContain('%PDF')
      await expect(attachments.materializeDocumentInputs(prepared.documentReferences, null, 'different-draft')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    }
  })

  it('keeps legacy message attachments and granted Artifacts available without creating a Space', async () => {
    const fixture = await setup()
    const workspace = join(fixture.root, 'conversation-workspace')
    await mkdir(workspace)
    fixture.conversations.create({
      approvalPolicy: 'policy',
      branchId: 'branch-1',
      createdAt: '2026-09-06T00:00:00.000Z',
      executionProfile: 'workspace_write',
      id: 'conversation-1',
      spaceId: null,
      title: 'Sources without Space',
    })
    fixture.run()
    fixture.conversationGrants.grant({
      canonicalRoot: workspace,
      conversationId: 'conversation-1',
      createdAt: '2026-09-06T00:00:00.000Z',
      id: 'conversation-grant-1',
      root: workspace,
    })
    fixture.conversations.createMessage({
      branchId: 'branch-1',
      content: {
        attachmentIds: ['attachment-history'],
        text: 'legacy attachment message',
      },
      conversationId: 'conversation-1',
      createdAt: '2026-09-06T00:01:00.000Z',
      id: 'message-1',
      role: 'user',
      runId: 'run-1',
    })
    const historyPath = join(fixture.root, 'history.txt')
    await writeFile(historyPath, 'history')
    fixture.attachmentRepository.create({
      conversationId: 'conversation-1',
      createdAt: '2026-09-06T00:01:00.000Z',
      draftId: null,
      id: 'attachment-history',
      messageId: 'message-1',
      mimeType: 'text/plain',
      name: 'history.txt',
      sizeBytes: 7,
      storedPath: historyPath,
    })
    const artifactPath = join(workspace, 'artifact.txt')
    await writeFile(artifactPath, 'artifact')
    const [artifact] = await fixture.artifacts.presentOutputs({
      conversationId: 'conversation-1',
      cwd: workspace,
      grants: [{ canonicalRoot: workspace, grantId: 'conversation-grant-1', kind: 'workspace', root: workspace }],
      paths: [artifactPath],
    })
    fixture.publish({
      createdAt: '2026-09-06T00:02:00.000Z',
      payload: { artifactIds: [artifact!.id], sourceToolCallId: 'tool-1', sourceToolName: 'output_present' },
      runId: 'run-1',
      sequence: 1,
      type: 'output.produced',
    })

    const catalog = await fixture.service.listSources({
      branchId: 'branch-1',
      conversationId: 'conversation-1',
      draftId: 'draft-1',
      query: '',
      spaceId: null,
    })

    expect(new Set(catalog.files.map(item => item.category))).toEqual(new Set(['external', 'history', 'artifact']))
    const history = catalog.files.find(item => item.category === 'history')!
    expect(history.source).toMatchObject({
      attachmentId: 'attachment-history',
      messageId: 'message-1',
    })
    const selectedHistory = await fixture.service.selectSource({
      draftId: 'draft-1',
      resourceId: 'history-resource',
      source: history.source,
    })
    await expect(resolveInputs(fixture.service, 'draft-1', { ...createBuddyUserContent(), panelResourceIds: [selectedHistory.resourceId] }, { branchId: 'branch-1', conversationId: 'conversation-1', spaceId: null })).resolves.toEqual([{
      attachmentId: 'attachment-history',
      resourceId: selectedHistory.resourceId,
    }])
    expect(fixture.database.prepare('SELECT count(*) AS count FROM spaces').get()).toEqual({ count: 0 })
    fixture.conversationGrants.revokeAll('conversation-1', '2026-09-06T00:03:00.000Z')
    const afterRevocation = await fixture.service.listSources({
      branchId: 'branch-1',
      conversationId: 'conversation-1',
      draftId: 'draft-1',
      query: '',
      spaceId: null,
    })
    expect(afterRevocation.files.map(item => item.category)).toEqual(['history', 'artifact'])
  })

  it.each(['owned', 'external'])('retains %s outputs after moving without extending the new execution grants', async (location) => {
    const fixture = await setup()
    const timestamp = '2026-09-06T00:00:00.000Z'
    fixture.conversations.create({ id: 'conversation-1', branchId: 'branch-1', spaceId: null, title: 'Original', approvalPolicy: 'policy', executionProfile: 'workspace_write', createdAt: timestamp })
    const owned = fixture.paths.conversationWorkspace('conversation-1')
    const external = join(fixture.root, 'external')
    const target = join(fixture.root, 'target')
    for (const path of [owned, external, target])
      await mkdir(path, { recursive: true })
    await writeFile(join(owned, 'unpublished.txt'), 'unfinished work')
    fixture.conversationGrants.grant({ id: 'old-grant', conversationId: 'conversation-1', root: external, canonicalRoot: external, createdAt: timestamp })
    const root = location === 'owned' ? owned : external
    const artifactPath = join(root, 'result.txt')
    await writeFile(artifactPath, 'old output')
    fixture.run()
    const [artifact] = await fixture.artifacts.presentOutputs({ conversationId: 'conversation-1', cwd: root, grants: [{ canonicalRoot: root, root, grantId: location === 'owned' ? 'conversation-1' : 'old-grant', kind: 'workspace' }], paths: [artifactPath] })
    fixture.publish({ createdAt: timestamp, payload: { artifactIds: [artifact!.id], sourceToolCallId: 'output', sourceToolName: 'lexora_output_present' }, runId: 'run-1', sequence: 1, type: 'output.produced' })
    fixture.spaces.create({ id: 'target', name: 'Target', memoryScope: 'space_only', createdAt: timestamp, primaryDirectory: { id: 'target-directory', root: target, canonicalRoot: target, accessGrantedAt: timestamp, resourcesTrustedAt: timestamp }, additionalDirectories: [] })
    fixture.conversations.setSpace({ id: 'conversation-1', spaceId: 'target', updatedAt: timestamp })
    const scope = { branchId: 'branch-1', conversationId: 'conversation-1', draftId: 'moved-draft', query: '', spaceId: 'target' }
    const option = (await fixture.service.listSources(scope)).files.find(item => item.category === 'artifact')!
    expect(option.path).toBe(artifactPath)
    const selected = await fixture.service.selectSource({ draftId: scope.draftId, resourceId: 'old-result', source: option.source })
    expect(await resolveInputs(fixture.service, scope.draftId, { ...createBuddyUserContent(), panelResourceIds: [selected.resourceId] }, scope)).toEqual([{ resourceId: selected.resourceId, localReference: { kind: 'file', mimeType: 'text/plain', name: 'result.txt', path: artifactPath, sizeBytes: 10 } }])
    const blueprint = await new BuddySessionBlueprintService({ paths: fixture.paths, conversationGrants: fixture.conversationGrants, spaces: fixture.spaces, skills: { materializeForSpace: async () => [], loadForSpace: async spaceId => ({ diagnostics: [], readRoots: [], references: [], paths: [], skills: [], revision: `skills-${spaceId}` }) } }).createForConversation({ branchId: 'branch-1', conversationId: 'conversation-1', approvalPolicy: 'policy', executionProfile: 'workspace_write', sessionMode: 'interactive', spaceId: 'target' })
    expect(blueprint.canonicalRoot).toBe(target)
    expect(blueprint.grants.map(grant => grant.canonicalRoot)).toEqual([target, fixture.paths.spaceWorkspace('target')])
    expect(await readFile(join(owned, 'unpublished.txt'), 'utf8')).toBe('unfinished work')
    expect(await readFile(artifactPath, 'utf8')).toBe('old output')
    expect(await readdir(target)).toEqual([])
    if (location === 'external') {
      fixture.conversationGrants.revokeAll('conversation-1', timestamp)
      expect((await fixture.service.listSources(scope)).files.filter(item => item.category === 'artifact')).toHaveLength(1)
      await expect(fixture.service.selectSource({ draftId: scope.draftId, resourceId: 'revoked', source: option.source })).resolves.toMatchObject({ resourceId: 'old-result' })
      expect((await fixture.artifacts.readText(artifact!.id)).text).toBe('old output')
    }
  })

  it('filters history and published artifacts before applying their separate category limits', async () => {
    const f = await setup()
    const conversationId = 'conversation-1'
    const branchId = 'branch-1'
    const createdAt = '2026-09-06T00:00:00.000Z'
    f.conversations.create({ id: conversationId, branchId, createdAt, approvalPolicy: 'policy', executionProfile: 'workspace_write', title: null, spaceId: null })
    f.run()
    const repository = createArtifactRepository(f.database)
    const artifactIds: string[] = []
    for (let i = 0; i <= 32; i++) {
      const kind = i === 32 ? 'directory' : 'file'
      const name = kind === 'directory' ? 'folder' : `item-${i}.txt`
      const path = join(f.root, name)
      if (kind === 'directory')
        await mkdir(path)
      else
        await writeFile(path, '')
      const mimeType = kind === 'directory' ? 'inode/directory' : 'text/plain'
      const localReference = { kind, name, path, mimeType, sizeBytes: 0 } as const
      const id = `output-${32 - i}`
      artifactIds.push(id)
      repository.save({ id, conversationId, directoryGrantId: conversationId, directoryRoot: f.root, name, currentPath: path, relativePath: name, kind, sizeBytes: 0, mimeType, createdAt, updatedAt: createdAt, sourceArtifactId: null })
      f.conversations.createMessage({
        id: `input-${String(i).padStart(2, '0')}`,
        conversationId,
        branchId,
        createdAt,
        role: 'user',
        runId: null,
        content: { userContent: { ...createBuddyUserContent(), panelResourceIds: [id] }, resourceSnapshots: [{ resourceId: id, localReference }] },
      })
    }
    f.publish({ runId: 'run-1', createdAt, sequence: 1, type: 'output.produced', payload: { artifactIds, sourceToolCallId: 'call', sourceToolName: 'present' } })
    const scope = { conversationId, branchId, spaceId: null, draftId: 'draft', query: '' }
    const ordinary = await f.service.listSources(scope)
    expect(ordinary.files).toHaveLength(64)
    expect(ordinary.files.every(item => item.kind === 'file')).toBe(true)
    const folders = await f.service.listSources({ ...scope, entryKind: 'directory' })
    expect(folders.files.map(item => [item.category, item.name])).toEqual([['history', 'folder'], ['artifact', 'folder']])
  })

  it('refreshes cached reference candidates on committed changes without crossing a fork or retaining a rolled back result', async () => {
    const f = await setup(openBuddySqliteDatabase)
    const conversationId = 'history'
    const branchId = 'main'
    const createdAt = '2026-09-15T00:00:00.000Z'
    f.conversations.create({ id: conversationId, branchId, createdAt, spaceId: null, title: null, approvalPolicy: 'policy', executionProfile: 'workspace_write' })
    const add = (name: string, position: number) => {
      const localReference = { kind: 'file', name, sizeBytes: 1, mimeType: 'text/plain', path: join(f.root, name) }
      f.conversations.createMessage({
        id: name,
        conversationId,
        branchId,
        role: 'user',
        runId: null,
        createdAt: new Date(Date.parse(createdAt) + position * 1000).toISOString(),
        content: { userContent: { ...createBuddyUserContent(), panelResourceIds: [name] }, resourceSnapshots: [{ resourceId: name, localReference }] },
      })
    }
    const list = async (branch = branchId, query = '') => {
      const result = await f.service.listSources({ draftId: 'draft', conversationId, branchId: branch, spaceId: null, query, section: 'history' })
      return result.files.map(entry => [entry.label, entry.history?.messageNumber])
    }
    add('one', 1)
    expect(await list()).toEqual([['one', 1]])
    add('two', 2)
    expect(await list()).toEqual([['one', 1], ['two', 2]])
    f.conversations.createBranch({ id: 'child', conversationId, parentBranchId: branchId, forkedFromMessageId: 'one', createdAt: '2026-09-15T00:00:03.000Z', activate: true })
    expect(await list('child')).toEqual([['one', 1]])
    expect(await list(branchId, 'two')).toEqual([['two', 2]])
    f.database.exec('BEGIN')
    try {
      f.database.prepare('UPDATE messages SET content_json = ? WHERE id = ?').run(JSON.stringify('Removed'), 'two')
      expect(await list()).toEqual([['one', 1]])
    }
    finally {
      f.database.exec('ROLLBACK')
    }
    expect(await list(branchId, 'two')).toEqual([['two', 2]])
    f.database.prepare('UPDATE messages SET content_json = ? WHERE id = ?').run(JSON.stringify('Removed'), 'one')
    expect(await list('child')).toEqual([])
    expect(await list()).toEqual([['two', 2]])
  })

  it('fills the recent artifact window past missing paths without widening its catalogue or losing late matches', async () => {
    const f = await setup()
    const conversationId = 'conversation-1'
    const branchId = 'branch-1'
    const createdAt = '2026-09-06T00:00:00.000Z'
    f.conversations.create({ id: conversationId, branchId, createdAt, approvalPolicy: 'policy', executionProfile: 'workspace_write', title: null, spaceId: null })
    f.run()
    const repository = createArtifactRepository(f.database)
    const ids: string[] = []
    for (let i = 0; i <= 512; i++) {
      const id = `file-${String(i).padStart(3, '0')}`
      const name = `${id}.txt`
      const currentPath = join(f.root, name)
      repository.save({ id, conversationId, directoryGrantId: conversationId, directoryRoot: f.root, name, currentPath, relativePath: name, kind: 'file', sizeBytes: 1, mimeType: 'text/plain', createdAt, updatedAt: createdAt, sourceArtifactId: null })
      if (i <= 1 || i >= 475) {
        ids.push(id)
        if (i !== 512 && i !== 507)
          await writeFile(currentPath, 'a')
      }
    }
    f.publish({ runId: 'run-1', createdAt, sequence: 1, type: 'output.produced', payload: { artifactIds: ids, sourceToolCallId: 'call', sourceToolName: 'present' } })
    const list = async (query: string) => (await f.service.listSources({ conversationId, branchId, spaceId: null, draftId: 'draft', query })).files.map(option => option.name)
    expect(await list('file-')).toEqual(ids.slice(2).reverse().filter(id => id !== 'file-507' && id !== 'file-512').slice(0, 32).map(id => `${id}.txt`))
    expect(await list('FILE-001')).toEqual(['file-001.txt'])
    expect(await list('file-000')).toEqual([])
  })

  it.each(['conversation', 'space', 'space-with-primary'])('preserves owned Artifacts and historical copies but rechecks reselected live paths in %s', async (owner) => {
    const fixture = await setup()
    const spaceId = owner === 'conversation' ? null : 'space-1'
    const ownerId = spaceId ?? 'conversation-1'
    const workspace = spaceId ? fixture.paths.spaceWorkspace(spaceId) : fixture.paths.conversationWorkspace(ownerId)
    await mkdir(workspace, { recursive: true })
    const primary = join(fixture.root, 'primary')
    await mkdir(primary)
    if (spaceId) {
      fixture.spaces.create({
        id: spaceId,
        name: 'Space',
        memoryScope: 'space_only',
        createdAt: '2026-09-06T00:00:00.000Z',
        additionalDirectories: [],
        primaryDirectory: owner === 'space-with-primary' ? { id: 'binding-1', root: primary, canonicalRoot: primary, accessGrantedAt: 'now', resourcesTrustedAt: 'now' } : null,
      })
    }
    fixture.conversations.create({
      approvalPolicy: 'policy',
      branchId: 'branch-1',
      createdAt: '2026-09-06T00:00:00.000Z',
      executionProfile: 'workspace_write',
      id: 'conversation-1',
      spaceId,
      title: 'Conversation output',
    })
    fixture.run()
    const historicalPath = join(fixture.root, 'original.txt')
    await writeFile(historicalPath, 'original')
    const localReference = { kind: 'file' as const, mimeType: 'text/plain', name: 'original.txt', path: historicalPath, sizeBytes: 8 }
    fixture.conversations.createMessage({
      id: 'input-1',
      conversationId: 'conversation-1',
      branchId: 'branch-1',
      runId: 'run-1',
      role: 'user',
      createdAt: '2026-09-06T00:00:30.000Z',
      content: { userContent: { ...createBuddyUserContent(), panelResourceIds: ['local-1', 'snapshot-1'] }, resourceSnapshots: [{ resourceId: 'local-1', localReference }, { resourceId: 'snapshot-1', attachmentId: 'history-copy' }] },
    })
    const copy = join(fixture.root, 'history.txt')
    await writeFile(copy, 'original')
    fixture.attachmentRepository.create({ id: 'history-copy', conversationId: 'conversation-1', messageId: 'input-1', draftId: null, name: 'history.txt', mimeType: 'text/plain', sizeBytes: 8, storedPath: copy, createdAt: '2026-09-06T00:00:30.000Z' })
    fixture.conversations.createMessage({
      branchId: 'branch-1',
      content: { text: 'generated output' },
      conversationId: 'conversation-1',
      createdAt: '2026-09-06T00:01:00.000Z',
      id: 'message-1',
      role: 'assistant',
      runId: 'run-1',
    })
    const artifactPath = join(workspace, 'artifact.txt')
    await writeFile(artifactPath, 'artifact')
    const [artifact] = await fixture.artifacts.presentOutputs({
      conversationId: 'conversation-1',
      cwd: workspace,
      grants: [{ canonicalRoot: workspace, grantId: ownerId, kind: 'workspace', root: workspace }],
      paths: [artifactPath],
    })
    fixture.publish({
      createdAt: '2026-09-06T00:02:00.000Z',
      payload: { artifactIds: [artifact!.id], sourceToolCallId: 'tool-1', sourceToolName: 'output_present' },
      runId: 'run-1',
      sequence: 1,
      type: 'output.produced',
    })

    const catalog = await fixture.service.listSources({
      branchId: 'branch-1',
      conversationId: 'conversation-1',
      draftId: 'draft-1',
      query: '',
      spaceId,
    })

    expect(catalog.files.filter(item => item.category === 'history').map(item => item.label)).toEqual(['original.txt', 'history.txt'])
    const historical = await fixture.service.selectSource({ draftId: 'draft-1', resourceId: 'historical-local', source: catalog.files.find(item => item.label === 'original.txt')!.source })
    const scope = { branchId: 'branch-1', conversationId: 'conversation-1', spaceId }
    const original = { ...createBuddyUserContent(), panelResourceIds: [historical.resourceId] }
    expect(await resolveInputs(fixture.service, 'draft-1', original, scope)).toEqual([{ resourceId: 'historical-local', localReference }])
    await rm(historicalPath)
    await expect(resolveInputs(fixture.service, 'draft-1', original, scope)).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    const saved = await fixture.service.selectSource({ draftId: 'draft-1', resourceId: 'historical-copy', source: catalog.files.find(item => item.label === 'history.txt')!.source })
    expect(await resolveInputs(fixture.service, 'draft-1', { ...createBuddyUserContent(), panelResourceIds: [saved.resourceId] }, scope)).toEqual([{ resourceId: 'historical-copy', attachmentId: 'history-copy' }])
    expect(await readFile(copy, 'utf8')).toBe('original')
    const artifactOption = catalog.files.find(item => item.category === 'artifact')
    expect(artifactOption).toMatchObject({
      label: 'artifact.txt',
      source: { artifactId: artifact!.id, conversationId: 'conversation-1' },
    })
    const selected = await fixture.service.selectSource({
      draftId: 'draft-1',
      resourceId: 'artifact-resource',
      source: artifactOption!.source,
    })
    const input = await resolveInputs(fixture.service, 'draft-1', { ...createBuddyUserContent(), panelResourceIds: [selected.resourceId] }, { branchId: 'branch-1', conversationId: 'conversation-1', spaceId })
    expect(input).toEqual([{ resourceId: selected.resourceId, localReference: { kind: 'file', mimeType: 'text/plain', name: 'artifact.txt', path: artifactPath, sizeBytes: 8 } }])
    expect(fixture.attachmentRepository.listDraftsBefore('9999')).toEqual([])
    const foreignRoot = join(fixture.root, 'foreign-workspace')
    await mkdir(foreignRoot)
    const foreignPath = join(foreignRoot, 'foreign.txt')
    await writeFile(foreignPath, 'foreign')
    const [foreign] = await fixture.artifacts.presentOutputs({ conversationId: 'conversation-1', cwd: foreignRoot, grants: [{ canonicalRoot: foreignRoot, grantId: ownerId, kind: 'workspace', root: foreignRoot }], paths: [foreignPath] })
    fixture.publish({ createdAt: '2026-09-06T00:03:00.000Z', runId: 'run-1', sequence: 2, type: 'output.produced', payload: { artifactIds: [artifact!.id, foreign!.id], sourceToolCallId: 'tool-1', sourceToolName: 'output_present' } })
    const updated = await fixture.service.listSources({ branchId: 'branch-1', conversationId: 'conversation-1', spaceId, draftId: 'draft-1', query: '' })
    expect(updated.files.filter(item => item.category === 'artifact').map(item => item.label).sort()).toEqual(['artifact.txt', 'foreign.txt'])
    await expect(fixture.service.selectSource({ draftId: 'draft-1', resourceId: 'foreign', source: { artifactId: foreign!.id, conversationId: 'conversation-1', branchId: 'branch-1' } })).resolves.toMatchObject({ resourceId: 'foreign' })
    fixture.conversations.createBranch({ id: 'early-artifact-fork', conversationId: 'conversation-1', parentBranchId: 'branch-1', forkedFromMessageId: 'message-1', createdAt: '2026-09-06T00:04:00.000Z', activate: true })
    const forkScope = { branchId: 'early-artifact-fork', conversationId: 'conversation-1', spaceId, draftId: 'draft-1', query: '' }
    expect((await fixture.service.listSources(forkScope)).files.filter(item => item.category === 'artifact')).toEqual([])
    await expect(fixture.service.selectSource({ draftId: 'draft-1', resourceId: 'after-fork', source: { artifactId: artifact!.id, conversationId: 'conversation-1', branchId: 'early-artifact-fork' } })).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
  })

  it('lists visible lineage sources, reuses historical bytes, and references the current text Artifact', async () => {
    const fixture = await setup()
    const workspace = join(fixture.root, 'workspace')
    await mkdir(workspace)
    await writeFile(join(workspace, 'space.txt'), 'space')
    fixture.spaces.create({
      id: 'space-1',
      name: 'Workspace',
      memoryScope: 'personal_and_space',
      createdAt: '2026-09-06T00:00:00.000Z',
      additionalDirectories: [],
      primaryDirectory: { id: 'binding-1', root: workspace, canonicalRoot: workspace, accessGrantedAt: 'now', resourcesTrustedAt: 'now' },
    })
    fixture.conversations.create({
      approvalPolicy: 'policy',
      branchId: 'branch-1',
      createdAt: '2026-09-06T00:00:00.000Z',
      executionProfile: 'workspace_write',
      id: 'conversation-1',
      spaceId: 'space-1',
      title: 'Sources',
    })
    fixture.run()
    const messageContent = {
      resourceSnapshots: [{ attachmentId: 'attachment-history', resourceId: 'history-snapshot' }],
      userContent: { ...createBuddyUserContent(), panelResourceIds: ['history-snapshot'] },
    }
    fixture.conversations.createMessage({
      branchId: 'branch-1',
      content: messageContent,
      conversationId: 'conversation-1',
      createdAt: '2026-09-06T00:01:00.000Z',
      id: 'message-1',
      role: 'user',
      runId: 'run-1',
    })
    const historyPath = join(fixture.root, 'history.txt')
    await writeFile(historyPath, 'immutable')
    fixture.attachmentRepository.create({
      conversationId: 'conversation-1',
      createdAt: '2026-09-06T00:01:00.000Z',
      draftId: null,
      id: 'attachment-history',
      messageId: 'message-1',
      mimeType: 'text/plain',
      name: 'history.txt',
      sizeBytes: 9,
      storedPath: historyPath,
    })
    const artifactPath = join(workspace, 'artifact.txt')
    await writeFile(artifactPath, 'before')
    const [artifact] = await fixture.artifacts.presentOutputs({
      conversationId: 'conversation-1',
      cwd: workspace,
      grants: [{ canonicalRoot: workspace, grantId: 'binding-1', kind: 'workspace', root: workspace }],
      paths: [artifactPath],
    })
    fixture.publish({
      createdAt: '2026-09-06T00:02:00.000Z',
      payload: { artifactIds: [artifact!.id], sourceToolCallId: 'tool-1', sourceToolName: 'output_present' },
      runId: 'run-1',
      sequence: 1,
      type: 'output.produced',
    })
    const scope = { branchId: 'branch-1', conversationId: 'conversation-1', spaceId: 'space-1' }
    const catalog = await fixture.service.listSources({ ...scope, draftId: 'draft-1', query: '' })
    expect(new Set(catalog.files.map(item => item.category))).toEqual(new Set(['space', 'history', 'artifact']))

    const history = catalog.files.find(item => item.category === 'history')!
    const firstHistory = await fixture.service.selectSource({ draftId: 'draft-1', resourceId: 'history-1', source: history.source })
    expect(await fixture.service.selectSource({ draftId: 'draft-1', resourceId: 'history-2', source: history.source })).toEqual(firstHistory)
    const historyInput = await resolveInputs(fixture.service, 'draft-1', { ...createBuddyUserContent(), panelResourceIds: [firstHistory.resourceId] }, scope)
    expect(historyInput).toEqual([{ attachmentId: 'attachment-history', resourceId: firstHistory.resourceId }])

    const artifactOption = catalog.files.find(item => item.category === 'artifact')!
    const artifactResource = await fixture.service.selectSource({ draftId: 'draft-1', resourceId: 'artifact-1', source: artifactOption.source })
    await writeFile(artifactPath, 'at send')
    const artifactInput = await resolveInputs(fixture.service, 'draft-1', { ...createBuddyUserContent(), panelResourceIds: [artifactResource.resourceId] }, scope)
    expect(artifactInput).toEqual([{ resourceId: artifactResource.resourceId, localReference: { kind: 'file', mimeType: 'text/plain', name: 'artifact.txt', path: artifactPath, sizeBytes: 7 } }])
    await writeFile(artifactPath, 'later')
    expect(artifactInput[0]!.localReference!.sizeBytes).toBe(7)
    expect(fixture.attachmentRepository.listDraftsBefore('9999')).toEqual([])
    await expect(fixture.service.selectSource({
      draftId: 'draft-1',
      resourceId: 'hidden',
      source: { ...history.source, branchId: 'hidden-branch' },
    })).rejects.toBeInstanceOf(Error)
  })

  it('selects references atomically in picker order, reuses identities and publishes only committed additions', async () => {
    const { root, service } = await setup(openBuddySqliteDatabase)
    const facts: ComposerResourceChange[] = []
    service.onDidChange(event => facts.push(event))
    const item = (resourceId: string, name: string) => ({ resourceId, source: { localPath: join(root, name) } })
    const select = (...sources: ReturnType<typeof item>[]) => service.selectSources({ draftId: 'draft', sources })
    await Promise.all(['first', 'second', 'third'].map(name => writeFile(join(root, name), name)))
    const first = item('first-id', 'first')
    const second = item('second-id', 'second')
    const third = item('third-id', 'third')
    const selected = await select(second, first, item('repeated-id', 'second'))
    expect(selected.map(resource => resource.resourceId)).toEqual(['second-id', 'first-id', 'second-id'])
    expect(facts).toMatchObject([{ reason: 'selection', resources: [{ resourceId: 'second-id' }, { resourceId: 'first-id' }] }])
    expect((await select(item('another-id', 'first'), second)).map(resource => resource.resourceId)).toEqual(['first-id', 'second-id'])
    await expect(select(third, item('first-id', 'second'))).rejects.toThrow('Resource identity conflict')
    await expect(select(third, item('missing-id', 'absent'))).rejects.toThrow()
    await expect(select(...Array.from({ length: BUDDY_ATTACHMENT_COUNT_LIMIT + 1 }, (_, i) => item(String(i), 'third')))).rejects.toThrow()
    expect(service.list('draft').map(resource => resource.resourceId).sort()).toEqual(['first-id', 'second-id'])
    expect(facts).toHaveLength(1)
  })

  it('keeps Space text references live, preserves metadata at send, and migrates legacy draft tokens', async () => {
    const { service, root, spaces, attachmentRepository, database, drafts } = await setup()
    const directory = join(root, 'workspace')
    await mkdir(directory)
    await writeFile(join(directory, 'note.txt'), 'before')
    spaces.create({
      id: 'space-1',
      name: 'Workspace',
      memoryScope: 'personal_and_space',
      createdAt: new Date().toISOString(),
      additionalDirectories: [],
      primaryDirectory: { id: 'binding-1', root: directory, canonicalRoot: directory, accessGrantedAt: 'now', resourcesTrustedAt: 'now' },
    })
    const input = { draftId: 'draft-1', resourceId: 'resource-1', source: { spaceId: 'space-1', bindingId: 'binding-1', relativePath: 'note.txt' } }
    const facts: ComposerResourceChange[] = []
    service.onDidChange(event => facts.push(event))
    const selected = await service.selectSpaceFile(input)
    expect(selected).toMatchObject({ resourceId: 'resource-1', state: 'ready', sourcePath: join(directory, 'note.txt'), source: { origin: { ...input.source, bindingRevision: 1 } } })
    expect(await service.selectSpaceFile(input)).toEqual(selected)
    expect(await service.selectSpaceFile({ ...input, resourceId: 'resource-duplicate' })).toEqual(selected)
    expect(facts).toMatchObject([{ reason: 'selection', resources: [{ kind: 'created', resourceId: selected.resourceId }] }])
    expect(database.prepare('SELECT count(*) AS count FROM attachments').get()).toEqual({ count: 0 })
    const content = { ...createBuddyUserContent(), panelResourceIds: ['resource-1'] }
    drafts.open({
      draftId: 'draft-1',
      initialContent: content,
      initialExecutionConfig: { approvalPolicy: 'policy', executionProfile: 'workspace_write' },
      initialModelSelection: null,
      now: new Date().toISOString(),
      scope: { kind: 'global' },
    })
    await service.cleanupDrafts(new Date('2099-01-01').getTime())
    expect(service.list('draft-1')).toContainEqual(selected)
    await writeFile(join(directory, 'note.txt'), 'at send')
    const frozen = await resolveInputs(service, 'draft-1', content, { branchId: null, conversationId: null, spaceId: 'space-1' })
    expect(frozen[0]).toEqual({ resourceId: 'resource-1', localReference: { kind: 'file', mimeType: 'text/plain', name: 'note.txt', path: join(directory, 'note.txt'), sizeBytes: 7 } })
    expect(attachmentRepository.listDraftsBefore('9999')).toEqual([])
    await writeFile(join(directory, 'note.txt'), 'later')
    expect(frozen[0]!.localReference!.sizeBytes).toBe(7)
    expect((await resolveInputs(service, 'draft-1', content, { branchId: null, conversationId: null, spaceId: 'space-1' }))[0]!.localReference!.sizeBytes).toBe(5)
    await expect(resolveInputs(service, 'draft-1', content)).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    const legacy = { drafts: [{ draftId: 'draft-1', targetKey: 'space:space-1', content: '$writer @note.txt', composerContent: { type: 'doc', attrs: { panelResourceIds: [] }, content: [{ type: 'paragraph', content: [
      { type: 'chatPromptToken', attrs: { kind: 'skill', value: 'writer' } },
      { type: 'text', text: ' ' },
      { type: 'chatPromptToken', attrs: { kind: 'file', value: join(directory, 'note.txt') } },
      { type: 'chatResourceReference', attrs: { resourceId: 'resource-1' } },
    ] }] } }] }
    const normalized = await normalizeComposerWorkspace(legacy, { resources: service, conversations: createConversationRepository(database) })
    expect(normalized).toMatchObject({ drafts: [{ composerContent: { content: [{ content: [
      { type: 'chatPromptDirective', attrs: { directive: 'skill', value: 'writer' } },
      { type: 'text', text: ' ' },
      { type: 'chatResourceReference', attrs: { resourceId: 'resource-1' } },
      { type: 'chatResourceReference', attrs: { resourceId: 'resource-1' } },
    ] }] } }] })
    expect(legacy.drafts[0]!.composerContent.content[0]!.content[0]!.type).toBe('chatPromptToken')
    expect(await normalizeComposerWorkspace(legacy, { resources: service, conversations: createConversationRepository(database) })).toEqual(normalized)
    expect(facts).toHaveLength(1)
    const partial = { drafts: [{ draftId: 'partial', targetKey: 'space:space-1', composerContent: { type: 'doc', content: ['note.txt', 'missing.txt'].map(value => ({ type: 'chatPromptToken', attrs: { kind: 'file', value } })) } }] }
    const conversions: Promise<unknown>[] = []
    const resources = { selectSpaceFilePath: (...args: Parameters<ComposerResourceService['selectSpaceFilePath']>) => {
      const conversion = service.selectSpaceFilePath(...args)
      conversions.push(conversion)
      return conversion
    } }
    await expect(normalizeComposerWorkspace(partial, { resources, conversations: createConversationRepository(database) })).rejects.toBeInstanceOf(Error)
    await Promise.allSettled(conversions)
    const retained = service.list('partial')[0]!
    expect(service.list('partial')).toHaveLength(1)
    expect(facts.at(-1)).toMatchObject({ reason: 'compatibility', resources: [{ kind: 'created', resourceId: retained.resourceId }] })
    await writeFile(join(directory, 'missing.txt'), 'recovered')
    await normalizeComposerWorkspace(partial, { resources: service, conversations: createConversationRepository(database) })
    expect(service.list('partial')).toHaveLength(2)
    expect(service.list('partial')).toContainEqual(retained)
    expect(facts.flatMap(fact => fact.resources).filter(resource => resource.resourceId === retained.resourceId)).toHaveLength(1)
    await writeFile(join(directory, '.env'), 'synthetic=value')
    await expect(service.selectSpaceFile({ ...input, resourceId: 'environment', source: { ...input.source, relativePath: '.env' } })).resolves.toMatchObject({ localReference: { name: '.env', path: join(directory, '.env') } })
    await writeFile(join(directory, 'note.txt'), Uint8Array.of(255))
    await expect(resolveInputs(service, 'draft-1', content, { branchId: null, conversationId: null, spaceId: 'space-1' })).resolves.toMatchObject([{ localReference: { sizeBytes: 1 } }])
    await rm(join(directory, 'note.txt'))
    await writeFile(join(root, 'outside.txt'), 'outside')
    await symlink(join(root, 'outside.txt'), join(directory, 'note.txt'))
    await expect(resolveInputs(service, 'draft-1', content, { branchId: null, conversationId: null, spaceId: 'space-1' })).rejects.toBeInstanceOf(Error)
  })

  it('sends a panel-only resource through the real turn transaction and replays the immutable input', async () => {
    const { service, attachments, database, attachmentRepository } = await setup()
    const conversations = createConversationRepository(database)
    const drafts = createComposerDraftRepository(database)
    const runs = createRunRepository(database)
    const runInputs = createRunInputRepository(database)
    let failNextLaunch = false
    const providers: RuntimeModelProvider = {
      getDefaultModel: async () => ({ modelId: 'offline', providerId: 'fixture', reasoning: null, serviceTier: null }),
      executionModels: { getServiceTiers: () => [], resolveAvailable: async () => ({
        api: 'openai-completions',
        id: 'offline',
        name: 'Offline',
        provider: 'fixture',
        baseUrl: 'http://127.0.0.1:9',
        reasoning: false,
        input: ['text', 'image'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 4096,
      }) },
    }
    const turns = new ChatTurnService({
      definitions: new BuddyDefinitionResolver({ buddies: createBuddyRepository(database), members: createConversationMemberRepository(database), providers }),
      getDefaultBuddyId: () => 'default',
      inputValidation: { validate: async () => {} },
      attachments,
      composerResources: service,
      conversations,
      drafts,
      runs,
      runInputs,
      turnRequests: createTurnRequestRepository(database),
      spaces: createSpaceRepository(database),
      conversationLifecycle: { isDeleting: () => false },
      skills: { materializeForSpace: async () => [] },
      runner: { cancel: async () => false },
      providers,
      turnLauncher: {
        launch: async (runId) => {
          if (failNextLaunch) {
            failNextLaunch = false
            runs.reconcileTerminal(runId, 'failed', new Date().toISOString(), 'AGENT_RUN_FAILED')
          }
          return { runId, completion: Promise.resolve(runs.findById(runId)!) }
        },
      },
    })
    const userContent = { ...createBuddyUserContent(), panelResourceIds: ['resource-1'] }
    const draft = drafts.open({
      draftId: 'draft-1',
      initialContent: userContent,
      initialExecutionConfig: {
        approvalPolicy: 'policy',
        executionProfile: 'workspace_write',
      },
      initialModelSelection: null,
      now: '2026-09-06T00:00:00.000Z',
      scope: { kind: 'global' },
    })
    await service.accept({ draftId: 'draft-1', resources: [{ resourceId: 'resource-1', mimeType: 'text/plain', name: 'note.txt', sizeBytes: 3, sourcePath: '/fixture/note.txt' }] })
    const request = {
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      requestId: 'request-1',
    }
    await expect(turns.start(request)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    expect(database.prepare('SELECT count(*) AS count FROM messages').get()).toEqual({ count: 0 })
    const ready = await service.complete({ draftId: 'draft-1', resourceId: 'resource-1', bytes: new TextEncoder().encode('abc') })
    database.exec(`
      CREATE TRIGGER fail_precommit_run
      BEFORE INSERT ON runs
      BEGIN
        SELECT RAISE(ABORT, 'injected precommit failure');
      END;
    `)
    await expect(turns.start({ ...request, requestId: 'precommit-failure' })).rejects.toThrow(
      'injected precommit failure',
    )
    database.exec('DROP TRIGGER fail_precommit_run')
    expect(database.prepare('SELECT count(*) AS count FROM messages').get()).toEqual({ count: 0 })
    expect(database.prepare('SELECT count(*) AS count FROM runs').get()).toEqual({ count: 0 })
    expect(drafts.findById(draft.draftId)).toEqual(draft)
    expect(attachmentRepository.listAll()).toHaveLength(1)
    expect(await attachments.reconcileStorage()).toMatchObject({ removedOrphanFiles: 0 })
    const turn = await turns.start(request)
    expect(await turns.start(request)).toEqual(turn)
    expect(database.prepare('SELECT count(*) AS count FROM runs').get()).toEqual({ count: 1 })
    const message = conversations.listBranchMessages(turn.conversationId, turn.branchId)[0]!
    expect(message.content).toMatchObject({
      userContent,
      resourceSnapshots: [{ resourceId: 'resource-1', attachmentId: expect.any(String) }],
    })
    const stored = runInputs.findByRunId(turn.runId)!
    expect(stored.prompt).toBe('[FILE#1]\n\n[FILE#1] "note.txt" (TEXT)\nabc')
    expect(stored.attachmentIds).toHaveLength(1)
    const snapshot = attachmentRepository.findById(stored.attachmentIds[0]!)!
    expect(snapshot.sourcePath).toBe('/fixture/note.txt')
    expect(snapshot.messageId).toBe(message.id)
    expect(await readFile(snapshot.storedPath, 'utf8')).toBe('abc')
    expect(service.list('draft-1')).toEqual([ready])

    runs.reconcileTerminal(turn.runId, 'failed', new Date().toISOString(), 'RUNTIME_RESTARTED')
    const interrupted = await turns.start(request)
    expect(interrupted.runId).toBe(turn.runId)
    expect(interrupted.run.status).toBe('failed')
    expect(database.prepare('SELECT count(*) AS count FROM runs').get()).toEqual({ count: 1 })
    expect(database.prepare('SELECT count(*) AS count FROM messages').get()).toEqual({ count: 1 })

    const originalMessage = conversations.listBranchMessages(turn.conversationId, turn.branchId)[0]!
    const editDraft = drafts.open({
      draftId: 'message-edit-draft',
      initialContent: createBuddyUserContent(),
      initialExecutionConfig: {
        approvalPolicy: 'policy',
        executionProfile: 'workspace_write',
      },
      initialModelSelection: null,
      now: '2026-09-06T00:00:00.500Z',
      scope: {
        branchId: turn.branchId,
        conversationId: turn.conversationId,
        kind: 'message_edit',
        userMessageId: originalMessage.id,
      },
    })
    const editedResource = await service.selectSource({
      draftId: editDraft.draftId,
      resourceId: 'edited-resource',
      source: {
        attachmentId: snapshot.id,
        branchId: turn.branchId,
        conversationId: turn.conversationId,
        messageId: originalMessage.id,
      },
    })
    const editedContent = {
      ...createBuddyUserContent(),
      body: [{
        type: 'paragraph' as const,
        content: [
          { type: 'prompt_directive' as const, directive: 'slash_command' as const, commandMode: 'prompt' as const, value: '/plan' },
          { type: 'text' as const, text: ' revise with the snapshot' },
        ],
      }],
      panelResourceIds: [editedResource.resourceId],
    }
    const savedEditDraft = drafts.save({
      content: editedContent,
      draftId: editDraft.draftId,
      executionConfig: editDraft.executionConfig,
      expectedRevision: editDraft.revision,
      modelSelection: editDraft.modelSelection,
      now: '2026-09-06T00:00:00.600Z',
    })
    const editedTurn = await turns.editUserMessage({
      conversationId: turn.conversationId,
      draftId: savedEditDraft.draftId,
      expectedRevision: savedEditDraft.revision,
      requestId: 'edit-message-1',
      userMessageId: originalMessage.id,
    })
    expect(editedTurn.draftReceipt).toEqual({
      committedRevision: savedEditDraft.revision + 1,
      draftId: savedEditDraft.draftId,
      sourceRevision: savedEditDraft.revision,
    })
    const originalAfterEdit = conversations.listBranchMessages(turn.conversationId, turn.branchId)[0]!
    expect(originalAfterEdit.id).toBe(originalMessage.id)
    expect(originalAfterEdit.content).toEqual(originalMessage.content)
    const editedBranchMessage = conversations.listBranchMessages(turn.conversationId, editedTurn.branchId)[0]!
    expect(editedBranchMessage.id).not.toBe(originalMessage.id)
    expect(editedBranchMessage.content).toMatchObject({
      resourceSnapshots: [{ resourceId: 'edited-resource', attachmentId: expect.any(String) }],
      userContent: editedContent,
    })
    const editedAttachmentId = (editedBranchMessage.content as { resourceSnapshots: Array<{ attachmentId: string }> }).resourceSnapshots[0]!.attachmentId
    expect(attachmentRepository.findById(editedAttachmentId)?.sourcePath).toBe('/fixture/note.txt')
    expect(editedAttachmentId).not.toBe((originalMessage.content as { resourceSnapshots: Array<{ attachmentId: string }> }).resourceSnapshots[0]!.attachmentId)
    expect(await readFile(attachmentRepository.findById(editedAttachmentId)!.storedPath, 'utf8')).toBe('abc')
    expect(runInputs.findByRunId(editedTurn.runId)!.prompt).toContain('/plan revise with the snapshot')

    const runsBefore = database.prepare('SELECT count(*) AS count FROM runs').get()
    const badDraft = drafts.open({
      draftId: 'draft-bad-command',
      initialContent: { ...createBuddyUserContent(), body: [{ type: 'paragraph', content: [{ type: 'prompt_directive', directive: 'slash_command', commandMode: 'prompt', value: '/compact' }] }] },
      initialExecutionConfig: {
        approvalPolicy: 'policy',
        executionProfile: 'workspace_write',
      },
      initialModelSelection: null,
      now: '2026-09-06T00:00:02.000Z',
      scope: { kind: 'global' },
    })
    await expect(turns.start({
      draftId: badDraft.draftId,
      expectedRevision: badDraft.revision,
      requestId: 'bad-command',
    })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    expect(database.prepare('SELECT count(*) AS count FROM runs').get()).toEqual(runsBefore)

    const postCommitContent = {
      ...createBuddyUserContent(),
      body: [{ type: 'paragraph' as const, content: [{ type: 'text' as const, text: 'post-commit launch' }] }],
    }
    const postCommitDraft = drafts.save({
      content: postCommitContent,
      draftId: badDraft.draftId,
      executionConfig: badDraft.executionConfig,
      expectedRevision: badDraft.revision,
      modelSelection: badDraft.modelSelection,
      now: '2026-09-06T00:00:03.000Z',
    })
    failNextLaunch = true
    const failedTurn = await turns.start({
      draftId: postCommitDraft.draftId,
      expectedRevision: postCommitDraft.revision,
      requestId: 'postcommit-failure',
    })
    expect(failedTurn.run).toMatchObject({ errorCode: 'AGENT_RUN_FAILED', status: 'failed' })
    expect(drafts.findById(postCommitDraft.draftId)).toMatchObject({
      content: createBuddyUserContent(),
      revision: postCommitDraft.revision + 1,
      scope: {
        branchId: failedTurn.branchId,
        conversationId: failedTurn.conversationId,
        kind: 'conversation_branch',
      },
    })
    const messageCount = database.prepare('SELECT count(*) AS count FROM messages').get()
    const retriedTurn = await turns.regenerateAssistant({
      conversationId: failedTurn.conversationId,
      requestId: 'retry-postcommit-failure',
      sourceRunId: failedTurn.runId,
    })
    expect(retriedTurn.runId).not.toBe(failedTurn.runId)
    expect(retriedTurn.branchId).not.toBe(failedTurn.branchId)
    expect(database.prepare('SELECT count(*) AS count FROM messages').get()).toEqual(messageCount)
  })

  it('accepts metadata before bytes, binds a distinct immutable file identity, and replays completion', async () => {
    const { service, paths, attachmentRepository } = await setup()
    const facts: ComposerResourceChange[] = []
    service.onDidChange(event => facts.push(event))
    const bytes = imageBytes()
    const input = { draftId: 'draft-1', resources: [{ resourceId: 'resource-1', mimeType: 'image/png', name: 'two-pixels.png', sizeBytes: bytes.length }] }
    expect(await service.accept(input)).toEqual([{ ...input.resources[0], nameSource: 'file', draftId: 'draft-1', kind: 'image', state: 'importing' }])
    await expect(readdir(paths.draftAttachments('draft-1'))).rejects.toMatchObject({ code: 'ENOENT' })
    const ready = await service.complete({ draftId: 'draft-1', resourceId: 'resource-1', bytes })
    expect(ready.state).toBe('ready')
    if (ready.state !== 'ready' || !('attachmentId' in ready))
      throw new Error('Expected ready resource')
    expect(ready.attachmentId).not.toBe(ready.resourceId)
    expect(await readFile(attachmentRepository.findById(ready.attachmentId)!.storedPath)).toEqual(Buffer.from(bytes))
    expect(await service.complete({ draftId: 'draft-1', resourceId: 'resource-1', bytes })).toEqual(ready)
    expect(await readdir(paths.draftAttachments('draft-1'))).toHaveLength(1)
    expect(await service.accept(input)).toEqual([ready])
    await expect(service.complete({ draftId: 'draft-1', resourceId: 'resource-1', bytes: Uint8Array.of(1) })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    expect(service.list('draft-1')).toEqual([ready])
    expect(facts.map(fact => fact.resources.map(resource => [resource.kind, resource.state]))).toEqual([[['created', 'importing']], [['changed', 'ready']]])
  })

  it('rejects a whole invalid or conflicting metadata batch without partially accepting it', async () => {
    const { service } = await setup()
    const text = { resourceId: 'existing', mimeType: 'text/plain', name: 'note.txt', sizeBytes: 1 }
    await service.accept({ draftId: 'draft-1', resources: [text] })
    await expect(service.accept({ draftId: 'draft-1', resources: [{ ...text, resourceId: 'new' }, { ...text, name: 'changed.txt' }] })).rejects.toThrow()
    expect(service.list('draft-1').map(resource => resource.resourceId)).toEqual(['existing'])
    await expect(service.accept({ draftId: 'draft-1', resources: [{ ...text, resourceId: 'new' }, { ...text, resourceId: 'bad', name: 'empty.pdf', mimeType: 'application/pdf', sizeBytes: 0 }] })).rejects.toMatchObject({ code: 'ATTACHMENT_INVALID' })
    expect(service.list('draft-1')).toHaveLength(1)
  })

  it.each([
    ['audio/x-m4a', 'bad.m4a', Uint8Array.of(0, 1, 2, 3), 4],
    ['video/mp4', 'bad.mp4', Buffer.from('not a media file'), 16],
    ['application/pdf', 'bad.pdf', Uint8Array.of(1, 2), 2],
    ['image/png', 'bad.png', Uint8Array.of(1, 2), 2],
    ['text/plain', 'bad.txt', Uint8Array.of(255, 254), 2],
    ['text/plain', 'short.txt', Uint8Array.of(65), 2],
  ])('keeps invalid %s input failed, without publishing a file', async (mimeType, name, bytes, sizeBytes) => {
    const { service, attachmentRepository } = await setup()
    await service.accept({ draftId: 'draft-1', resources: [{ resourceId: 'resource-1', mimeType, name, sizeBytes }] })
    await expect(service.complete({ draftId: 'draft-1', resourceId: 'resource-1', bytes })).rejects.toMatchObject({ code: 'ATTACHMENT_INVALID' })
    const failed = service.list('draft-1')[0]
    expect(failed).toMatchObject({ resourceId: 'resource-1', state: 'failed', errorCode: 'IMPORT_FAILED' })
    expect(attachmentRepository.listDraftsBefore('9999')).toHaveLength(0)
  })

  it('retries the same resource identity and does not allow cross-draft completion', async () => {
    const { service } = await setup()
    await service.accept({ draftId: 'draft-1', resources: [{ resourceId: 'resource-1', mimeType: 'text/plain', name: 'note.txt', sizeBytes: 2 }] })
    const target = { draftId: 'draft-1', resourceId: 'resource-1' }
    await expect(service.complete({ ...target, draftId: 'draft-2', bytes: Uint8Array.of(65, 66) })).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    service.fail(target)
    expect(service.retry(target)).toMatchObject({ ...target, state: 'importing' })
    expect(await service.complete({ ...target, bytes: Uint8Array.of(65, 66) })).toMatchObject({ ...target, state: 'ready' })
    service.recoverInterruptedImports()
    expect(service.list('draft-1')[0]!.state).toBe('ready')
  })

  it('recovers interrupted and unavailable resources, retaining only referenced bytes after cleanup', async () => {
    const { service, drafts, attachmentRepository } = await setup()
    await service.accept({ draftId: 'draft-1', resources: ['retained', 'interrupted', 'orphan', 'unavailable'].map(resourceId => ({ resourceId, mimeType: 'text/plain', name: `${resourceId}.txt`, sizeBytes: 1 })) })
    const completed = []
    for (const resourceId of ['retained', 'orphan', 'unavailable']) {
      const resource = await service.complete({ draftId: 'draft-1', resourceId, bytes: Uint8Array.of(65) })
      if (resource.state !== 'ready' || !('attachmentId' in resource))
        throw new Error('Expected ready resource')
      completed.push(resource)
    }
    const [retained, orphan, unavailable] = completed
    drafts.open({
      draftId: 'draft-1',
      initialContent: { ...createBuddyUserContent(), panelResourceIds: ['retained'] },
      initialExecutionConfig: { approvalPolicy: 'policy', executionProfile: 'workspace_write' },
      initialModelSelection: null,
      now: new Date().toISOString(),
      scope: { kind: 'global' },
    })
    const recovery: ComposerResourceChange[] = []
    service.onDidChange(event => recovery.push(event))
    service.recoverInterruptedImports([unavailable!.attachmentId])
    service.recoverInterruptedImports([unavailable!.attachmentId])
    expect(recovery).toMatchObject([{
      reason: 'recovery',
      resources: [
        { draftId: 'draft-1', resourceId: 'interrupted', state: 'failed', kind: 'changed' },
        { draftId: 'draft-1', resourceId: 'unavailable', state: 'failed', kind: 'changed' },
      ],
    }])
    expect(service.list('draft-1')).toEqual(expect.arrayContaining([
      retained,
      orphan,
      expect.objectContaining({ resourceId: 'interrupted', state: 'failed', errorCode: 'IMPORT_INTERRUPTED' }),
      expect.objectContaining({ resourceId: 'unavailable', state: 'failed', errorCode: 'IMPORT_INTERRUPTED' }),
    ]))
    expect('attachmentId' in service.list('draft-1').find(resource => resource.resourceId === 'unavailable')!).toBe(false)
    await expect(service.cleanupDrafts(new Date('2099-01-01').getTime())).resolves.toEqual(expect.arrayContaining([orphan!.attachmentId]))
    expect(service.list('draft-1')).toEqual([retained])
    expect(attachmentRepository.findById(orphan!.attachmentId)).toBeNull()
    expect(await readFile(attachmentRepository.findById(retained!.attachmentId)!.storedPath)).toEqual(Buffer.from('A'))
  })

  it('rejects native files beyond the current resource capacity before copying them', async () => {
    const { service, attachmentRepository, root } = await setup()
    const sourcePath = join(root, 'note.txt')
    await writeFile(sourcePath, 'note')
    const resources = Array.from({ length: BUDDY_ATTACHMENT_COUNT_LIMIT }, (_, index) => ({
      mimeType: 'text/plain',
      name: `${index}.txt`,
      resourceId: `resource-${index}`,
      sizeBytes: 1,
    }))
    await service.accept({ draftId: 'draft-1', resources })

    await expect(service.registerFiles({
      draftId: 'draft-1',
      paths: [sourcePath],
      referencedResourceIds: resources.map(resource => resource.resourceId),
    })).rejects.toMatchObject({ code: 'ATTACHMENT_LIMIT_EXCEEDED' })
    expect(attachmentRepository.listDraftsBefore('9999')).toEqual([])
  })

  it('projects two images with repeat references and a panel-only text file exactly once', async () => {
    const { service, attachments } = await setup()
    const bytes = imageBytes()
    for (const id of ['red', 'blue']) {
      await service.accept({ draftId: 'draft-1', resources: [{ resourceId: id, mimeType: 'image/png', name: `${id}.png`, sizeBytes: bytes.length }] })
      await service.complete({ draftId: 'draft-1', resourceId: id, bytes })
    }
    await service.accept({ draftId: 'draft-1', resources: [{ resourceId: 'note', mimeType: 'text/plain', name: 'note.txt', sizeBytes: 3 }] })
    await service.complete({ draftId: 'draft-1', resourceId: 'note', bytes: new TextEncoder().encode('abc') })
    const content = { ...createBuddyUserContent(), panelResourceIds: ['red', 'blue', 'note'], body: [{ type: 'paragraph' as const, content: [
      { type: 'resource_ref' as const, resourceId: 'red' },
      { type: 'text' as const, text: ' vs ' },
      { type: 'resource_ref' as const, resourceId: 'blue' },
      { type: 'resource_ref' as const, resourceId: 'red' },
    ] }] }
    const bindings = await resolveInputs(service, 'draft-1', content)
    const result = await attachments.materializePrompt(bindings.flatMap(binding => binding.attachmentId ? [binding.attachmentId] : []), '', null, 'draft-1', { content, resourceIds: bindings.map(binding => binding.resourceId) })
    expect(result.prompt).toBe('[FILE#1]\n\n[FILE#2] vs [FILE#3][FILE#2]\n\n[FILE#1] "note.txt" (TEXT)\nabc\n\n[FILE#2] "red.png" (IMAGE)\n\n[FILE#3] "blue.png" (IMAGE)')
    expect(result.images).toHaveLength(2)
    expect(result.records).toHaveLength(3)
  })
})

describe('composer input preparation ownership', () => {
  const model = { api: 'openai-completions', input: ['text', 'image'] as Array<'text' | 'image'>, fileInputMimeTypes: [] }

  async function local(fixture: Awaited<ReturnType<typeof setup>>, draftId: string, resourceId: string) {
    const path = join(fixture.root, `${resourceId}.png`)
    await writeFile(path, imageBytes())
    await fixture.service.selectSource({ draftId, resourceId, source: { localPath: path } })
    return path
  }

  it('rolls back only newly converted bytes when a later resource cannot be read', async () => {
    const f = await setup()
    await f.service.accept({ draftId: 'partial', resources: [{ resourceId: 'existing', name: 'existing.txt', mimeType: 'text/plain', sizeBytes: 1 }] })
    await f.service.complete({ draftId: 'partial', resourceId: 'existing', bytes: Uint8Array.of(65) })
    const existing = f.attachmentRepository.listAll()[0]!
    const source = await local(f, 'partial', 'first')
    const missing = await local(f, 'partial', 'second')
    await rm(missing)
    for (let retry = 0; retry < 2; retry++) {
      await expect(f.service.resolveInput('partial', { ...createBuddyUserContent(), panelResourceIds: ['existing', 'first', 'second'] }, undefined, model)).rejects.toBeInstanceOf(Error)
      expect(f.attachmentRepository.listAll()).toEqual([existing])
      expect(await readdir(f.paths.draftAttachments('partial'))).toHaveLength(1)
    }
    expect(await readFile(source)).toEqual(imageBytes())
    await f.attachments.dispose()
  })

  it('reclaims a late conversion when discard completes before file registration', async () => {
    const f = await setup()
    await local(f, 'discarded', 'local')
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const prepareUploads = f.attachments.prepareUploads.bind(f.attachments)
    f.attachments.prepareUploads = async (...args) => {
      entered.resolve()
      await resume.promise
      return prepareUploads(...args)
    }
    const resolving = f.service.resolveInput('discarded', { ...createBuddyUserContent(), panelResourceIds: ['local'] }, undefined, model)
    const rejected = expect(resolving).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    await entered.promise
    await f.service.discard('discarded')
    resume.resolve()
    await rejected
    expect(f.service.list('discarded')).toEqual([])
    expect(f.attachmentRepository.listAll()).toEqual([])
    expect(await readdir(f.paths.draftAttachments('discarded'))).toEqual([])
    await f.attachments.dispose()
  })

  it('leases prepared bytes until rollback and rejects a resource discarded before SQL handoff', async () => {
    const f = await setup()
    await local(f, 'held', 'local')
    const prepared = await f.service.resolveInput('held', { ...createBuddyUserContent(), panelResourceIds: ['local'] }, undefined, model)
    const owned = f.attachmentRepository.findById(prepared.inputs[0]!.attachmentId!)!
    await f.service.discard('held')
    expect(await readFile(owned.storedPath)).toEqual(imageBytes())
    expect(() => prepared.validate()).toThrow(expect.objectContaining({ code: 'ATTACHMENT_NOT_FOUND' }))
    await prepared.rollback()
    await prepared.rollback()
    expect(f.attachmentRepository.listAll()).toEqual([])
    await expect(readFile(owned.storedPath)).rejects.toMatchObject({ code: 'ENOENT' })
    await f.attachments.dispose()
  })

  it('reclaims an upload when the resource binding SQL fails and permits a clean retry', async () => {
    const f = await setup()
    await f.service.accept({ draftId: 'import', resources: [{ resourceId: 'item', name: 'note.txt', mimeType: 'text/plain', sizeBytes: 1 }] })
    f.database.exec(`CREATE TRIGGER reject_resource_ready BEFORE UPDATE ON composer_resources WHEN NEW.state = 'ready' BEGIN SELECT RAISE(ABORT, 'fixture binding failure'); END`)
    expect(await f.service.complete({ draftId: 'import', resourceId: 'item', bytes: Uint8Array.of(65) })).toMatchObject({ state: 'failed' })
    expect(f.attachmentRepository.listAll()).toEqual([])
    expect(await readdir(f.paths.draftAttachments('import'))).toEqual([])
    f.database.exec('DROP TRIGGER reject_resource_ready')
    f.service.retry({ draftId: 'import', resourceId: 'item' })
    expect(await f.service.complete({ draftId: 'import', resourceId: 'item', bytes: Uint8Array.of(65) })).toMatchObject({ state: 'ready' })
    expect(f.attachmentRepository.listAll()).toHaveLength(1)
    await f.attachments.dispose()
  })

  it('preserves an upload whose resource binding committed before an error was reported', async () => {
    const f = await setup()
    await f.service.accept({ draftId: 'import', resources: [{ resourceId: 'item', name: 'note.txt', mimeType: 'text/plain', sizeBytes: 1 }] })
    const finish = f.repository.finish.bind(f.repository)
    f.repository.finish = (input) => {
      finish(input)
      throw new Error('fixture post-commit read failure')
    }
    const result = await f.service.complete({ draftId: 'import', resourceId: 'item', bytes: Uint8Array.of(65) })
    expect(result).toMatchObject({ state: 'ready' })
    const record = f.attachmentRepository.findById(f.repository.findById('item')!.attachmentId!)!
    expect(await readFile(record.storedPath)).toEqual(Buffer.from('A'))
    await f.attachments.dispose()
  })

  it('drains an accepted import through binding and lease release after dispose begins', async () => {
    const f = await setup()
    await f.service.accept({ draftId: 'draining', resources: [{ resourceId: 'item', name: 'note.txt', mimeType: 'text/plain', sizeBytes: 1 }] })
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const prepareUploads = f.attachments.prepareUploads.bind(f.attachments)
    f.attachments.prepareUploads = async (...args) => {
      const upload = await prepareUploads(...args)
      entered.resolve()
      await resume.promise
      return upload
    }
    const bytes = Uint8Array.of(65)
    const completing = f.service.complete({ draftId: 'draining', resourceId: 'item', bytes })
    bytes.fill(0)
    await entered.promise
    let disposed = false
    const stopping = f.service.dispose().then(() => {
      disposed = true
    })
    await Promise.resolve()
    expect(disposed).toBe(false)
    resume.resolve()
    expect(await completing).toMatchObject({ state: 'ready' })
    await stopping
    const record = f.attachmentRepository.listAll()[0]!
    expect(await readFile(record.storedPath)).toEqual(Buffer.from('A'))
    await f.attachments.dispose()
  })

  it.each(['start', 'enqueue', 'edit'] as const)('reclaims materialized bytes after failed %s SQL and transfers ownership on retry', async (mode) => {
    const f = await checkedTurns({ api: 'openai-completions', input: ['text', 'image'] })
    let scope: BuddyComposerDraftScope = { kind: 'global' }
    let editing: { conversationId: string, userMessageId: string } | undefined
    if (mode !== 'start') {
      const first = f.drafts.open({ draftId: 'first', initialContent: createBuddyUserContent('hello'), initialExecutionConfig: { approvalPolicy: 'manual', executionProfile: 'read_only' }, initialModelSelection: null, scope, now: new Date().toISOString() })
      const turn = await f.turns.start({ draftId: first.draftId, expectedRevision: first.revision, requestId: 'first' })
      if (mode === 'enqueue') {
        scope = { kind: 'conversation_branch', conversationId: turn.conversationId, branchId: turn.branchId }
      }
      else {
        editing = { conversationId: turn.conversationId, userMessageId: f.runs.findById(turn.runId)!.triggeringMessageId }
        scope = { kind: 'message_edit', conversationId: turn.conversationId, branchId: turn.branchId, userMessageId: editing.userMessageId }
      }
    }
    const content = { ...createBuddyUserContent('Inspect'), panelResourceIds: ['native'] }
    const opened = f.drafts.open({ draftId: 'send', initialContent: content, initialExecutionConfig: { approvalPolicy: 'manual', executionProfile: 'read_only' }, initialModelSelection: null, scope, now: new Date().toISOString() })
    const draft = f.drafts.save({ ...opened, content, expectedRevision: opened.revision, now: new Date().toISOString() })
    const source = await local(f, draft.draftId, 'native')
    const queue = mode === 'enqueue' ? new ChatQueueService({ getRunPermissionCeiling: () => undefined, eventLog: { state: 'open' }, runInputs: createRunInputRepository(f.database), queue: createChatQueueRepository(f.database), turns: f.turns, runs: f.runs, requests: createTurnRequestRepository(f.database), launcher: f.launcher, runner: { hasActiveExecution: () => false, hasDegradedCleanup: () => false, isStopping: false, followUp: () => false, steer: () => false } }) : null
    const submit = () => {
      const input = { draftId: draft.draftId, expectedRevision: draft.revision, requestId: 'materialized' }
      return queue ? queue.enqueue(input) : editing ? f.turns.editUserMessage({ ...input, ...editing }) : f.turns.start(input)
    }
    try {
      f.database.exec(`CREATE TRIGGER reject_submission BEFORE INSERT ON ${mode === 'enqueue' ? 'chat_queue' : 'runs'} BEGIN SELECT RAISE(ABORT, 'fixture submission failure'); END`)
      await expect(submit()).rejects.toThrow('fixture submission failure')
      expect(f.attachmentRepository.listAll()).toEqual([])
      expect(f.drafts.findById(draft.draftId)).toEqual(draft)
      expect(await readdir(f.paths.draftAttachments(draft.draftId))).toEqual([])
      f.database.exec('DROP TRIGGER reject_submission')
      const outcomes = await Promise.all([submit(), submit()])
      expect(outcomes[1]).toEqual(outcomes[0])
      const result = outcomes[0]!
      const owned = f.attachmentRepository.listAll()[0]!
      expect(f.attachmentRepository.listAll()).toHaveLength(1)
      expect(owned.draftId).toBe('id' in result ? result.id : null)
      expect(await readFile(owned.storedPath)).toEqual(imageBytes())
      expect(await readFile(source)).toEqual(imageBytes())
      expect(await readdir(f.paths.draftAttachments(draft.draftId))).toEqual([])
    }
    finally {
      queue?.dispose()
      await queue?.drain()
      await f.turns.dispose()
      await f.service.dispose()
      await f.attachments.dispose()
    }
  })
})
