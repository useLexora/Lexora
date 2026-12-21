import type { DatabaseSync } from 'node:sqlite'
import type { BuddyComposerDraftScope } from '../../../../shared/conversation/composerDraft'
import type { SpaceWorkspace } from '../../../../shared/spaces/spaceApi'
import type { RuntimeModelProvider } from '../../providers/resolveInteractiveModelSelection'
import { createBuddyUserContent } from '../../../../shared/conversation/buddyUserContent'
import { BuddyDefinitionResolver } from '../../buddies/BuddyDefinitionResolver'
import { ChatTurnService } from '../../chat/ChatTurnService'
import { createBuddyRepository } from '../buddyRepository'
import { createChatQueueRepository } from '../chatQueueRepository'
import { createComposerDraftRepository } from '../composerDraftRepository'
import { createConversationMemberRepository } from '../conversationMemberRepository'
import { createConversationRepository } from '../conversationRepository'
import { createRunInputRepository } from '../runInputRepository'
import { createRunRepository } from '../runRepository'
import { createSpaceRepository } from '../spaceRepository'
import { createTurnRequestRepository } from '../turnRequestRepository'

export function createSpaceTurnFixture(database: DatabaseSync, workspace: SpaceWorkspace) {
  const now = '2026-08-14T00:00:00.000Z'
  const directory = (id: string) => ({ id, root: `/${id}`, canonicalRoot: `/${id}`, accessGrantedAt: now })
  const spaces = createSpaceRepository(database)
  const space = spaces.create({
    ...workspace,
    id: 'space',
    name: 'Development',
    memoryScope: 'space_only',
    createdAt: now,
    primaryDirectory: { ...directory('project'), resourcesTrustedAt: now },
    additionalDirectories: [directory('shared')],
  })
  const providers: RuntimeModelProvider = {
    getDefaultModel: async () => ({ providerId: 'fixture', modelId: 'fixture', reasoning: null, serviceTier: null }),
    executionModels: {
      getServiceTiers: () => [],
      resolveAvailable: async () => ({ api: 'openai-completions', baseUrl: 'https://models.example.test', id: 'fixture', provider: 'fixture', name: 'Fixture', input: ['text'], reasoning: true, contextWindow: 32000, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }),
    },
  }
  const runs = createRunRepository(database)
  const turns = createTurnRequestRepository(database)
  const queue = createChatQueueRepository(database)
  const conversations = createConversationRepository(database)
  const settlement = { commit: async () => {}, rollback: async () => {}, retain: async () => {} }
  const chat = new ChatTurnService({
    definitions: new BuddyDefinitionResolver({ buddies: createBuddyRepository(database), members: createConversationMemberRepository(database), providers }),
    getDefaultBuddyId: () => 'default',
    conversations,
    conversationLifecycle: { isDeleting: () => false },
    drafts: createComposerDraftRepository(database),
    providers,
    runInputs: createRunInputRepository(database),
    runs,
    spaces,
    runner: { cancel: async () => false },
    skills: { materializeForSpace: async () => [] },
    inputValidation: { validate: async () => {} },
    composerResources: { resolveInput: async () => ({ ...settlement, inputs: [], validate: () => {} }) },
    attachments: {
      getInputMetadata: () => [],
      prepareMessageAttachments: async () => ({ ...settlement, bindings: [] }),
      preparePrompt: async () => ({ documentReferences: [], imageReferences: [], prompt: 'Inspect this workspace', records: [] }),
    },
    turnLauncher: { launch: async () => { throw new Error('Unexpected launch') } },
    turnRequests: turns,
  })
  const snapshot = (id: string, scope: BuddyComposerDraftScope) => ({
    requestId: id,
    snapshot: { inputId: id, resourceOwnerId: id, content: createBuddyUserContent('Inspect this workspace'), modelSelection: null, scope, executionConfig: { approvalPolicy: 'policy' as const, executionProfile: 'workspace_write' as const } },
  })
  const prepare = async (id: string, branch?: { conversationId: string, branchId: string }) => {
    const scope = branch ? { kind: 'conversation_branch' as const, conversationId: branch.conversationId, branchId: branch.branchId } : { kind: 'space' as const, spaceId: space.id }
    return (await chat.prepareStart(snapshot(id, scope))).prepared
  }
  return { chat, conversations, database, now, prepare, queue, runs, snapshot, space, spaces, turns }
}
