import type { BuddySettings } from '../../../shared/buddies/buddySettings'
import type { BuddyUserContentV1, BuddyUserMessageResourceSnapshot } from '../../../shared/conversation/buddyUserContent'
import type { InputMaterialProjectionState } from '../../../shared/conversation/inputMaterialProjection'
import type { AttachmentService } from '../attachments/AttachmentService'
import type { ComposerResourceService } from '../attachments/ComposerResourceService'
import type { BuddyDefinitionResolver } from '../buddies/BuddyDefinitionResolver'
import type { SpaceRecord } from '../storage/spaceRepository'
import type { PrepareTurnRequestInput } from '../storage/turnRequestRepository'
import type { ChatInputMaterializer } from './ChatInputMaterializer'
import type { ChatInputHistoryPoint } from './ChatInputValidationService'
import type { PreparedTurnAttachments } from './persistPreparedTurn'
import type { resolveChatInput } from './resolveChatInput'
import { randomUUID } from 'node:crypto'
import { bindResourceAttachments, buddyUserContentToText, buddyUserMessageContentV1Schema, getResourceAttachmentIds } from '../../../shared/conversation/buddyUserContent'
import { linuxWorkspaceOf } from '../../../shared/spaces/linuxWorkspace'
import { AttachmentError } from '../attachments/AttachmentError'
import { canReadReferenceSnapshots } from '../conversations/referenceSnapshotToolContract'
import { canReadSessionReferences } from '../conversations/sessionReferenceToolContract'
import { BuddyServiceError } from '../rpc/runtimeRequest'
import { toModelParameters } from './ChatInputMaterializer'
import { combinePreparedAttachments } from './persistPreparedTurn'

type PreparedInputFields = Pick<PrepareTurnRequestInput, 'expectedActorModelSelection' | 'actorSnapshot' | 'actorIds' | 'modelOverride' | 'buddyId' | 'attachmentBindings' | 'createdAt' | 'draft' | 'runExecutionProfile' | 'model' | 'modelParameters' | 'provider' | 'runInput' | 'runId' | 'userMessageContent' | 'userMessageId'>

interface PreparationOptions {
  definitions: Pick<BuddyDefinitionResolver, 'resolve' | 'validateActors'>
  resources?: Pick<ComposerResourceService, 'resolveInput'>
  attachments: Pick<AttachmentService, 'prepareMessageAttachments'>
  materials: ChatInputMaterializer
}

interface PreparationInput {
  draft: ReturnType<typeof resolveChatInput>
  buddyId: string
  actorIds: string[]
  newParticipants?: readonly string[]
  conversationId: string
  existingConversationId: string | null
  branchId: string
  space: SpaceRecord | null
  point?: ChatInputHistoryPoint
  sessionReferences: NonNullable<BuddyUserContentV1['sessionReferences']>
}

export function assertInputReferencesReadable(
  tools: BuddySettings['tools'],
  supportsTools: boolean,
  sessions: BuddyUserContentV1['sessionReferences'],
  projection?: InputMaterialProjectionState,
) {
  if (sessions?.length && (!supportsTools || !canReadSessionReferences(tools)))
    throw new BuddyServiceError('MODEL_INPUT_UNSUPPORTED')
  if (projection?.deferredReferences && (!supportsTools || !canReadReferenceSnapshots(tools)))
    throw new BuddyServiceError('MODEL_INPUT_UNSUPPORTED')
}

export class ChatInputPreparation {
  readonly #options: PreparationOptions

  constructor(options: PreparationOptions) {
    this.#options = options
  }

  async prepare<T>(input: PreparationInput, build: (fields: PreparedInputFields, records: Awaited<ReturnType<ChatInputMaterializer['prepare']>>['attachmentPrompt']['records']) => T): Promise<{ prepared: T, stagedAttachments: PreparedTurnAttachments }> {
    const { draft, buddyId, actorIds, conversationId, existingConversationId, branchId, space, sessionReferences } = input
    const resolvedActor = await this.#options.definitions.resolve({ buddyId, kind: 'actor', conversationId: existingConversationId, requestedModel: draft.modelSelection })
    const selectedModel = resolvedActor.selection
    const { tools, requiredSkills } = resolvedActor.definition.settings
    assertInputReferencesReadable(tools, selectedModel.toolCall !== false, sessionReferences)
    if (space && linuxWorkspaceOf(space) && requiredSkills?.length)
      await this.#options.materials.validateRequiredSkills(space, requiredSkills)
    this.#options.definitions.validateActors(actorIds, existingConversationId ?? undefined)
    if (input.newParticipants)
      this.#options.definitions.validateActors(input.newParticipants)
    if (!this.#options.resources)
      throw new BuddyServiceError('VALIDATION_FAILED')
    const materialized = await this.#options.resources.resolveInput(draft.draftId, draft.content, {
      branchId: existingConversationId ? branchId : null,
      conversationId: existingConversationId,
      spaceId: space?.id ?? null,
      ...(draft.commit === null && draft.scope.kind === 'message_edit' ? { editMessageId: draft.scope.userMessageId } : {}),
    }, selectedModel, draft.legacyResourceDraftId)
    let stagedAttachments: PreparedTurnAttachments | null = null
    try {
      const content = buddyUserContentToText(draft.content).trim()
      const resourceInputs = materialized.inputs
      if ((!content && draft.content.sessionReferences?.length) || (!content && resourceInputs.length === 0 && !draft.content.quotes?.length && !draft.content.resourceQuotes?.length))
        throw new BuddyServiceError('VALIDATION_FAILED')
      const attachmentIds = getResourceAttachmentIds(resourceInputs)
      const userMessageId = randomUUID()
      const { attachmentPrompt, prompt, reviewRequested, contextItems, selection, thinkingLevel } = await this.#options.materials.prepare({
        actorId: buddyId,
        attachmentIds,
        composer: {
          content: { ...draft.content, sessionReferences },
          resourceIds: resourceInputs.map(resource => resource.resourceId),
          resources: resourceInputs,
          unavailableDirectoryIds: materialized.unavailableDirectoryIds,
          sourceMessageId: userMessageId,
          quoteReadAvailable: selectedModel.toolCall !== false && canReadReferenceSnapshots(tools),
        },
        content: '',
        contextItems: [],
        conversationId,
        draftId: draft.draftId,
        legacyResourceDraftId: draft.legacyResourceDraftId,
        branchId,
        point: input.point,
        space,
        replay: null,
        requestedModel: draft.modelSelection,
        preparedSelection: selectedModel,
      })
      const attachments = await this.#options.attachments.prepareMessageAttachments({
        attachmentIds,
        conversationId,
        draftId: draft.draftId,
        legacyResourceDraftId: draft.legacyResourceDraftId,
        messageId: userMessageId,
      }).catch((error: NodeJS.ErrnoException) => {
        // A managed image or document need not be read until the transfer. Do not
        // classify an unrelated staging or storage failure as a missing source.
        if ((error?.code === 'ENOENT' || error?.code === 'ENOTDIR') && attachmentPrompt.records.some(record => record.storedPath === error.path))
          throw new AttachmentError('ATTACHMENT_NOT_FOUND', { cause: error })
        throw error
      })
      stagedAttachments = combinePreparedAttachments(attachments, materialized)
      const persistedAttachmentIds = stagedAttachments.bindings.map(binding => binding.id)
      const fields: PreparedInputFields = {
        expectedActorModelSelection: resolvedActor.memberModelSelection,
        actorSnapshot: resolvedActor.definition,
        actorIds,
        ...(draft.modelSelection ? { modelOverride: draft.modelSelection } : {}),
        buddyId,
        attachmentBindings: stagedAttachments.bindings,
        createdAt: new Date().toISOString(),
        draft: draft.commit,
        runExecutionProfile: reviewRequested ? 'read_only' : undefined,
        model: selection.modelId,
        modelParameters: toModelParameters(selection),
        provider: selection.providerId,
        runInput: { attachmentIds: persistedAttachmentIds, contextItems, prompt, reasoning: thinkingLevel ?? null, serviceTier: selection.serviceTier },
        runId: randomUUID(),
        userMessageContent: createPersistedUserMessageContent(
          { ...draft.content, sessionReferences: sessionReferences.length ? sessionReferences : undefined },
          bindResourceAttachments(resourceInputs, persistedAttachmentIds),
          attachmentPrompt.materialProjection,
          materialized.unavailableDirectoryIds,
        ),
        userMessageId,
      }
      return { prepared: build(fields, attachmentPrompt.records), stagedAttachments }
    }
    catch (error) {
      await (stagedAttachments ?? materialized).rollback().catch(() => undefined)
      throw error
    }
  }
}

function createPersistedUserMessageContent(
  userContent: BuddyUserContentV1,
  resourceSnapshots: readonly BuddyUserMessageResourceSnapshot[],
  materialProjection?: InputMaterialProjectionState,
  unavailableDirectoryIds?: readonly string[],
) {
  // History and editing keep the position, not an attachable resource or the model instructions.
  if (unavailableDirectoryIds?.length) {
    const labels = new Map(unavailableDirectoryIds.map((id, index) => [id, `[Directory unavailable #${index + 1}]`]))
    const panelOnly = new Set(unavailableDirectoryIds)
    const body = userContent.body.map(paragraph => ({
      ...paragraph,
      content: paragraph.content.map((node) => {
        if (node.type !== 'resource_ref' || !labels.has(node.resourceId))
          return node
        panelOnly.delete(node.resourceId)
        return { type: 'text' as const, text: labels.get(node.resourceId)! }
      }),
    }))
    // Keep leading commands such as /review recognizable on edits and regeneration.
    if (panelOnly.size) {
      const positions = userContent.panelResourceIds.flatMap((id, index) => panelOnly.has(id) ? [`[Panel item #${index + 1}: directory unavailable]`] : [])
      body.push({ type: 'paragraph', content: [{ type: 'text', text: positions.join(' ') }] })
    }
    userContent = { ...userContent, body, panelResourceIds: userContent.panelResourceIds.filter(id => !labels.has(id)) }
  }
  return buddyUserMessageContentV1Schema.parse({
    resourceSnapshots: [...resourceSnapshots],
    ...(materialProjection?.deferredReferences || materialProjection?.deferredResourceIds.length ? { materialProjection } : {}),
    userContent,
  })
}
