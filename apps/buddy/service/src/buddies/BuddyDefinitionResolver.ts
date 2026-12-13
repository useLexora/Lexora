import type { BuddySettings } from '../../../shared/buddies/buddySettings'
import type { InteractiveModelSelection, RuntimeModelProvider } from '../providers/resolveInteractiveModelSelection'
import type { ConversationMemberRepository } from '../storage/conversationMemberRepository'
import type { BuddiesService } from './BuddiesService'
import type { BuddyExecutionDefinition } from './BuddyExecutionDefinition'
import { ProviderAuthenticationRequiredError } from '../providers/ProviderFailure'
import { resolveInteractiveModelSelection } from '../providers/resolveInteractiveModelSelection'
import { BuddyServiceError } from '../rpc/runtimeRequest'
import { buddyExecutionDefinitionSchema } from './BuddyExecutionDefinition'
import { readAvailableNpcIds } from './readAvailableBuddy'

export interface ResolveBuddyDefinitionInput {
  buddyId: string
  kind: 'actor' | 'npc'
  conversationId: string | null
  requestedModel?: InteractiveModelSelection | null
  callerModel?: InteractiveModelSelection
  fileAccessLimit?: BuddySettings['limits']['fileAccess']
}

export class BuddyDefinitionResolver {
  readonly options: {
    buddies: Pick<BuddiesService, 'get'>
    members: Pick<ConversationMemberRepository, 'find'>
    providers: RuntimeModelProvider
  }

  constructor(options: BuddyDefinitionResolver['options']) {
    this.options = options
  }

  validateActors(ids: readonly string[], conversationId?: string) {
    return [...new Set(ids)].map((id) => {
      const buddy = this.options.buddies.get(id)
      if (buddy.deletedAt)
        throw new BuddyServiceError('BUDDY_DELETED')
      if (!buddy.enabled)
        throw new BuddyServiceError('BUDDY_DISABLED')
      if (buddy.kind !== 'actor')
        throw new BuddyServiceError('BUDDY_NOT_ACTOR')
      if (conversationId && this.options.members.find(conversationId, buddy.id) === null)
        throw new BuddyServiceError('BUDDY_NOT_MEMBER')
      return { id: buddy.id, name: buddy.name }
    })
  }

  async resolve(input: ResolveBuddyDefinitionInput) {
    const captured = await this.capture(input)
    const selection = await resolveInteractiveModelSelection(this.options.providers, captured.definition.model)
    this.#validateCaptured(input, captured.definition, captured.memberModelSelection)
    return { ...captured, selection }
  }

  resolveSnapshotIdentity(definition: BuddyExecutionDefinition): BuddyExecutionDefinition {
    if (definition.name !== undefined && definition.description !== undefined)
      return definition
    try {
      const profile = this.options.buddies.get(definition.id)
      return { ...definition, name: definition.name ?? profile.name, description: definition.description ?? profile.description }
    }
    catch (error) {
      if (error instanceof BuddyServiceError && error.code === 'BUDDY_NOT_FOUND')
        return definition
      throw error
    }
  }

  async capture(input: ResolveBuddyDefinitionInput) {
    const buddy = this.options.buddies.get(input.buddyId)
    if (buddy.deletedAt)
      throw new BuddyServiceError('BUDDY_DELETED')
    if (!buddy.enabled)
      throw new BuddyServiceError('BUDDY_DISABLED')
    if (buddy.kind !== input.kind)
      throw new BuddyServiceError('BUDDY_NOT_ACTOR')
    const member = input.kind === 'actor' && input.conversationId
      ? this.options.members.find(input.conversationId, buddy.id)
      : null
    if (input.kind === 'actor' && input.conversationId && !member)
      throw new BuddyServiceError('BUDDY_NOT_MEMBER')
    const requested = input.requestedModel ?? member?.modelSelection ?? buddy.settings.model
      ?? (input.kind === 'npc' ? input.callerModel ?? null : null)
    const modelSource: BuddyExecutionDefinition['modelSource'] = input.requestedModel
      ? 'input'
      : member?.modelSelection
        ? 'conversation'
        : buddy.settings.model
          ? 'definition'
          : input.kind === 'npc' && input.callerModel ? 'caller' : 'application'
    if (input.kind === 'npc' && !requested)
      throw new BuddyServiceError('VALIDATION_FAILED')
    const selection = requested ?? await this.options.providers.getDefaultModel()
    if (!selection)
      throw new ProviderAuthenticationRequiredError()
    const memberModelSelection = member?.modelSelection ?? null
    const definition = buddyExecutionDefinitionSchema.parse({
      version: 1,
      id: buddy.id,
      kind: buddy.kind,
      name: buddy.name,
      description: buddy.description,
      revision: buddy.executionRevision ?? buddy.revision,
      settings: {
        ...buddy.settings,
        limits: { fileAccess: input.fileAccessLimit === 'read_only' ? 'read_only' : buddy.settings.limits.fileAccess },
      },
      model: {
        providerId: selection.providerId,
        modelId: selection.modelId,
        reasoning: selection.reasoning ?? null,
        serviceTier: 'serviceTier' in selection ? selection.serviceTier ?? null : null,
      },
      modelSource,
    })
    this.#validateCaptured(input, definition, memberModelSelection)
    return { definition, memberModelSelection }
  }

  #validateCaptured(input: ResolveBuddyDefinitionInput, definition: BuddyExecutionDefinition, memberModelSelection: InteractiveModelSelection | null) {
    const current = this.options.buddies.get(definition.id)
    if ((current.executionRevision ?? current.revision) !== definition.revision)
      throw new BuddyServiceError('BUDDY_CONFLICT')
    if (current.deletedAt)
      throw new BuddyServiceError('BUDDY_DELETED')
    if (!current.enabled)
      throw new BuddyServiceError('BUDDY_DISABLED')
    definition.settings.npcIds = definition.settings.npcTeamEnabled
      ? readAvailableNpcIds(id => this.options.buddies.get(id), definition.settings.npcIds)
      : []
    if (input.kind === 'actor' && input.conversationId && this.options.members.find(input.conversationId, definition.id) === null)
      throw new BuddyServiceError('BUDDY_NOT_MEMBER')
    if (input.kind === 'actor' && input.conversationId && JSON.stringify(this.options.members.find(input.conversationId, definition.id)?.modelSelection ?? null) !== JSON.stringify(memberModelSelection))
      throw new BuddyServiceError('BUDDY_CONFLICT')
  }
}
