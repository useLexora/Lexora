import type { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { createBuddyUserContent } from '../../../../shared/conversation/buddyUserContent'
import { ChatCommandService } from '../../chat/ChatCommandService'
import { ChatInputCommandService } from '../../chat/ChatInputCommandService'
import { ComposerDraftCommandService } from '../../chat/ComposerDraftCommandService'
import { ComposerDraftService } from '../../chat/ComposerDraftService'
import { PreparedRunCommandService } from '../../chat/PreparedRunCommandService'
import { CommandAdmissionService, createLocalCommandPrincipal } from '../../commands/CommandAdmissionService'
import { createCommandRequestRepository } from '../../storage/commandRequestRepository'
import { createComposerDraftRepository } from '../../storage/composerDraftRepository'
import { createConversationRepository } from '../../storage/conversationRepository'
import { openBuddyMigrationCandidate } from '../../storage/database'
import { createRunRepository } from '../../storage/runRepository'
import { createSpaceRepository } from '../../storage/spaceRepository'
import { createTurnRequestRepository } from '../../storage/turnRequestRepository'
import { createProductCommandHandlers } from '../createProductCommandHandlers'
import { ProductContentReferences } from '../ProductContentReferences'

const databases: DatabaseSync[] = []
const client = { supportedContentKinds: ['buddy-user-content-v1'], supportedReviewKinds: [] }
const executionConfig = { approvalPolicy: 'policy', executionProfile: 'workspace_write' } as const

afterEach(() => {
  for (const database of databases.splice(0))
    database.close()
})

describe('product /compact command', () => {
  it.each([
    ['without arguments', '/compact'],
    ['with arguments', '/compact focus on decisions'],
  ])('saves and executes the built-in action draft the desktop writes %s', async (_label, content) => {
    const f = fixture()
    const saved = await f.save(content)
    expect(saved).toMatchObject({ receipt: { decision: 'accepted' } })

    const executed = await f.execute('command-1', { draftId: 'compact-draft', expectedRevision: '1' })
    expect(executed).toMatchObject({ receipt: { decision: 'accepted' } })
    await f.input.waitForDispatches()

    expect(f.database.prepare('SELECT command, arguments FROM command_requests').all()).toEqual([
      { command: 'compact', arguments: content === '/compact' ? '' : 'focus on decisions' },
    ])
    expect(f.database.prepare('SELECT purpose FROM runs WHERE purpose = \'conversation.compaction\'')).not.toBeUndefined()
    expect(f.database.prepare('SELECT COUNT(*) AS count FROM runs WHERE purpose = \'conversation.compaction\'').get()).toEqual({ count: 1 })
    expect(f.launched).toHaveLength(1)
    expect(f.drafts.findById('compact-draft')).toMatchObject({ content: createBuddyUserContent(), revision: 2 })
  })

  it('keeps explicit command ids strict for the shared whitelist', async () => {
    const f = fixture()
    await expect(f.save('/compact', { commandId: 'plugins.install' })).rejects.toMatchObject({ code: 'ACTION_NOT_ALLOWED' })
    expect(f.drafts.findById('compact-draft')?.revision).toBe(0)
    expect(f.database.prepare('SELECT COUNT(*) AS count FROM command_requests').get()).toEqual({ count: 0 })
  })

  it('still rejects a built-in action draft that carries a command id at compaction validation', async () => {
    const f = fixture()
    expect(await f.save('/compact', { commandId: 'compact' })).toMatchObject({ receipt: { decision: 'accepted' } })
    const executed = await f.execute('command-1', { draftId: 'compact-draft', expectedRevision: '1' })
    expect(executed).toMatchObject({ receipt: { decision: 'rejected', errorCode: 'VALIDATION_FAILED' } })
    expect(f.database.prepare('SELECT COUNT(*) AS count FROM command_requests').get()).toEqual({ count: 0 })
    expect(f.launched).toEqual([])
  })
})

function fixture() {
  const database = openBuddyMigrationCandidate({ databasePath: ':memory:' })
  databases.push(database)
  database.exec('UPDATE storage_profile SET authority = \'sqlite\', migration_state = \'ready\'')
  seedConversation(database)
  const drafts = createComposerDraftRepository(database)
  drafts.open({
    draftId: 'compact-draft',
    initialContent: createBuddyUserContent(),
    initialExecutionConfig: executionConfig,
    initialModelSelection: null,
    now: '2026-01-01T00:00:02.000Z',
    scope: { kind: 'conversation_branch', conversationId: 'conversation-1', branchId: 'branch-1' },
  })
  const admission = new CommandAdmissionService({ database, principal: createLocalCommandPrincipal(database), sourceInstanceId: 'instance' })
  const draftService = new ComposerDraftService(drafts, async () => {})
  const draftCommands = new ComposerDraftCommandService({ database, actorId: 'desktop-local', admission, drafts: draftService, prepareAttachments: async () => {
    throw new Error('Unexpected attachment copy')
  }, releaseResources: async () => {}, onCleanupError: (error) => {
    throw error
  } })
  const runs = createRunRepository(database)
  const launched: string[] = []
  const compact = new ChatCommandService({
    commands: createCommandRequestRepository(database),
    conversations: createConversationRepository(database),
    drafts,
    runs,
    spaces: createSpaceRepository(database),
    conversationLifecycle: { isDeleting: () => false },
    turnLauncher: { launch: async (runId) => {
      launched.push(runId)
      return { runId, completion: Promise.resolve(runs.findById(runId)!) }
    } },
  })
  const preparedRuns = new PreparedRunCommandService({ database, sourceInstanceId: 'instance' })
  const input = new ChatInputCommandService({
    database,
    admission,
    drafts: draftService,
    preparedRuns,
    onDispatchError: () => {},
    queue: { async prepareEnqueue() {
      throw new Error('Not used')
    }, commitEnqueue() {
      throw new Error('Not used')
    }, publishEnqueued() {} },
    compact: { prepare: request => compact.prepare(request) },
    turns: { async prepareStart() {
      throw new Error('Not used')
    }, async prepareEdit() {
      throw new Error('Not used')
    }, async prepareRegenerate() {
      throw new Error('Not used')
    }, async launchAccepted(runId) {
      launched.push(runId)
    } },
  })
  const references = new ProductContentReferences(database, 'desktop-local')
  const handlers = createProductCommandHandlers({
    commands: { admission, drafts: draftCommands, input } as never,
    assertOwner: () => {},
    allowedActions: new Set(['compact']),
    resolveQuote: id => references.resolve(id),
  })
  const dataGeneration = String(database.prepare('SELECT data_generation FROM storage_profile').get()!.data_generation)
  return {
    database,
    drafts,
    input,
    launched,
    save: (content: string, options: { commandId?: string } = {}) => handlers['composerDrafts.save']!.handle({
      commandId: 'save-1',
      dataGeneration,
      expectedServiceInstanceId: 'instance',
      intent: {
        content: actionContent(content, options.commandId),
        draftId: 'compact-draft',
        executionConfig,
        expectedRevision: '0',
        modelSelection: null,
      },
    }, {} as never, client),
    execute: (commandId: string, intent: { draftId: string, expectedRevision: string }) => handlers['chat.executeCommand']!.handle({
      commandId,
      dataGeneration,
      expectedServiceInstanceId: 'instance',
      intent,
    }, {} as never, client),
  }
}

function actionContent(content: string, commandId?: string) {
  const invocation = content.split(/\s/u)[0]!
  const args = content.slice(invocation.length)
  return {
    version: 1 as const,
    body: [{
      type: 'paragraph' as const,
      content: [
        { commandMode: 'action' as const, directive: 'slash_command' as const, type: 'prompt_directive' as const, value: invocation, ...(commandId ? { commandId } : {}) },
        ...(args ? [{ text: args, type: 'text' as const }] : []),
      ],
    }],
    panelResourceIds: [],
  }
}

function seedConversation(database: DatabaseSync) {
  createTurnRequestRepository(database).prepare({
    attachmentBindings: [],
    branchId: 'branch-1',
    conversationId: 'conversation-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    approvalPolicy: 'policy',
    executionProfile: 'workspace_write',
    draft: null,
    model: 'model-1',
    spaceId: null,
    provider: 'provider-1',
    requestFingerprint: 'seed-fingerprint',
    requestId: 'seed-request',
    runInput: { attachmentIds: [], contextItems: [], prompt: 'Hello', reasoning: null, serviceTier: null },
    runId: 'source-run',
    title: 'Hello',
    userMessageContent: { text: 'Hello' },
    userMessageId: 'message-1',
  })
  database.prepare('UPDATE runs SET status = \'completed\', pi_session_file = \'/tmp/pi-session.jsonl\', completed_at = ? WHERE id = ?')
    .run('2026-01-01T00:00:01.000Z', 'source-run')
}
