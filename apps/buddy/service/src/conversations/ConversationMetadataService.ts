import type { DatabaseSync } from 'node:sqlite'
import type { EventSnapshot } from '../../../shared/events/eventTypes'
import type { BuddiesService } from '../buddies/BuddiesService'
import type { ConversationModelSelection, ConversationRecord } from '../storage/conversationRecord'
import type { ConversationRepository, RenameConversationInput, RenameGeneratedConversationInput, SetConversationPermissionSettingsInput } from '../storage/conversationRepository'
import type { RunInputRepository } from '../storage/runInputRepository'
import type { RunRecord } from '../storage/runRecord'
import type { RunRepository } from '../storage/runRepository'
import type { SpaceRepository } from '../storage/spaceRepository'
import type { ConversationMutationGuard } from './ConversationMutationGuard'
import { randomUUID } from 'node:crypto'
import { Emitter } from '../../../shared/events/Emitter'
import { copyEventSnapshot } from '../../../shared/events/eventSnapshot'
import { BuddyServiceError } from '../rpc/runtimeRequest'
import { requireActiveSpace } from '../spaces/requireActiveSpace'
import { createSpaceExecutionContext, matchesSpaceExecutionContext } from '../spaces/spaceExecutionContext'
import { afterTransactionCommit } from '../storage/transaction'

export type ConversationMetadataCommit = EventSnapshot<{
  commitId: string
  kind: 'title' | 'permissions' | 'model' | 'branch' | 'branch_created' | 'buddy' | 'space'
  conversation: ConversationRecord
  actorId?: string
  titleRevision?: number
  titleSource?: 'legacy' | 'manual' | 'fallback' | 'generated'
}>

export interface ConversationMetadataServiceOptions {
  database?: DatabaseSync
  buddies?: Pick<BuddiesService, 'get'>
  runInputs?: Pick<RunInputRepository, 'findByRunId'>
  runs?: Pick<RunRepository, 'findById' | 'setModelSelection' | 'findActiveForConversation'>
  repository: Pick<ConversationRepository, 'findById' | 'rename' | 'renameGenerated' | 'getTitleState' | 'setPermissionSettings' | 'setModelSelection' | 'findMember' | 'listMembers' | 'addMember' | 'removeMember' | 'setBuddy' | 'setSpace' | 'activateBranch' | 'forkBranch'>
  spaces?: Pick<SpaceRepository, 'findById'>
  spaceMoves?: {
    mutations: ConversationMutationGuard
    hasPendingMessages: (conversationId: string) => boolean
    hasActiveExecution: (conversationId: string) => boolean
    validateTarget: (conversation: ConversationRecord, spaceId: string) => Promise<void>
  }
  resolveModelSelection: (selection: ConversationModelSelection) => Promise<ConversationModelSelection>
  sessions: {
    invalidateConversation: (conversationId: string) => Promise<{ pending: number, degraded: number }>
    applyPermissionSettings?: (conversation: ConversationRecord) => Promise<{ pending: number, degraded: number }>
    refreshModelSelection?: (runId: string) => void
  }
  onObserverError?: (error: unknown) => void
}

export class ConversationMetadataService {
  readonly #options: ConversationMetadataServiceOptions
  readonly #committed: Emitter<ConversationMetadataCommit>
  readonly #pendingPermissions = new Map<string, symbol>()
  readonly #spaceApplications = new Map<string, Promise<void>>()
  readonly #pending = new Set<Promise<unknown>>()
  readonly onDidCommit: Emitter<ConversationMetadataCommit>['event']
  #disposed = false

  constructor(options: ConversationMetadataServiceOptions) {
    this.#options = options
    this.#committed = new Emitter(options.onObserverError ?? (() => {}))
    this.onDidCommit = this.#committed.event
  }

  getTitleState(conversationId: string) {
    return this.#options.repository.getTitleState(conversationId)
  }

  rename(input: RenameConversationInput): ConversationRecord {
    this.#requireActive(input.id)
    const conversation = this.#options.repository.rename(input)
    this.#publish('title', conversation)
    return conversation
  }

  renameGenerated(input: RenameGeneratedConversationInput): ConversationRecord | null {
    if (this.#disposed)
      throw new BuddyServiceError('VALIDATION_FAILED')
    const conversation = this.#options.repository.renameGenerated(input)
    if (conversation)
      this.#publish('title', conversation)
    return conversation
  }

  setPermissionSettings(input: Omit<SetConversationPermissionSettingsInput, 'updatedAt'>): Promise<ConversationRecord> {
    return this.#run(() => this.#setPermissionSettings({ ...input }))
  }

  async #setPermissionSettings(input: Omit<SetConversationPermissionSettingsInput, 'updatedAt'>): Promise<ConversationRecord> {
    const conversation = this.commitPermissionSettings(input, false)
    await this.#applyPermissions(input.id)
    return conversation
  }

  commitPermissionSettings(input: Omit<SetConversationPermissionSettingsInput, 'updatedAt'>, deferApplication = true): ConversationRecord {
    const { id, approvalPolicy, executionProfile } = input
    const current = this.#requireActive(id)
    const conversation = current.approvalPolicy === approvalPolicy && current.executionProfile === executionProfile
      ? current
      : this.#options.repository.setPermissionSettings({ id, approvalPolicy, executionProfile, updatedAt: new Date().toISOString() })
    if (!conversation)
      throw new BuddyServiceError('VALIDATION_FAILED')
    if (conversation !== current) {
      this.#afterCommit(() => this.#pendingPermissions.set(id, Symbol('permission-invalidation')))
      this.#publish('permissions', conversation)
    }
    if (deferApplication)
      this.#afterCommit(() => this.#run(() => this.#applyPermissions(id)))
    return conversation
  }

  listMembers(conversationId: string) {
    const conversation = this.#requireReadable(conversationId)
    return this.#options.repository.listMembers(conversationId).map(({ actorId, joinedAt }) => ({ actorId, joinedAt, ...(conversation.metadataRevision !== undefined ? { metadataRevision: conversation.metadataRevision } : {}) }))
  }

  addMember(input: { id: string, buddyId: string }) {
    this.#requireActive(input.id)
    this.#options.repository.addMember({ ...input, updatedAt: new Date().toISOString() })
    this.#publish('buddy', this.#requireActive(input.id))
    return this.listMembers(input.id)
  }

  removeMember(input: { id: string, buddyId: string }) {
    this.#requireActive(input.id)
    this.#options.repository.removeMember({ ...input, updatedAt: new Date().toISOString() })
    this.#publish('buddy', this.#requireActive(input.id))
    return this.listMembers(input.id)
  }

  setBuddy(input: { id: string, buddyId: string }): ConversationRecord {
    const current = this.#requireActive(input.id)
    const conversation = this.#options.repository.setBuddy({ ...input, updatedAt: new Date().toISOString() })
    if (!conversation)
      throw new BuddyServiceError('VALIDATION_FAILED')
    if (current.buddyId !== conversation.buddyId)
      this.#publish('buddy', conversation)
    return conversation
  }

  moveToSpace(input: { id: string, spaceId: string }): Promise<ConversationRecord> {
    return this.#run(() => this.#moveToSpace(input))
  }

  async #moveToSpace(input: { id: string, spaceId: string }): Promise<ConversationRecord> {
    const moves = this.#options.spaceMoves
    const spaces = this.#options.spaces
    if (!moves || !spaces)
      throw new BuddyServiceError('VALIDATION_FAILED')
    return moves.mutations.run(input.id, async () => {
      const current = this.#requireActive(input.id)
      requireActiveSpace(spaces.findById(input.spaceId))
      if (current.spaceId === input.spaceId)
        return current
      if (current.spaceId !== null)
        throw new BuddyServiceError('CONVERSATION_SPACE_CONFLICT')
      const assertIdle = () => {
        if (this.#options.runs?.findActiveForConversation(input.id) || moves.hasActiveExecution(input.id))
          throw new BuddyServiceError('CONVERSATION_BUSY')
        if (moves.hasPendingMessages(input.id))
          throw new BuddyServiceError('CONVERSATION_QUEUE_NOT_EMPTY')
      }
      assertIdle()
      const target = createSpaceExecutionContext(requireActiveSpace(spaces.findById(input.spaceId)))
      await moves.validateTarget(current, input.spaceId)
      const result = await this.#options.sessions.invalidateConversation(input.id)
      if (result.degraded)
        throw new BuddyServiceError('MUTATION_RESOURCE_UNSAFE')
      if (result.pending)
        throw new BuddyServiceError('CONVERSATION_BUSY')
      this.#requireActive(input.id)
      assertIdle()
      if (!matchesSpaceExecutionContext(requireActiveSpace(spaces.findById(input.spaceId)), target))
        throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
      const conversation = this.#options.repository.setSpace({ ...input, updatedAt: new Date().toISOString() })
      if (!conversation)
        throw new BuddyServiceError('CONVERSATION_SPACE_CONFLICT')
      this.#publish('space', conversation)
      return conversation
    })
  }

  withMutationScope<T>(conversationId: string, operation: () => Promise<T>): Promise<T> {
    const scoped = async () => {
      const result = await operation()
      await this.#spaceApplications.get(conversationId)?.catch(() => {})
      return result
    }
    return this.#options.spaceMoves?.mutations.run(conversationId, scoped) ?? scoped()
  }

  async prepareSpaceMove(input: { id: string, spaceId: string }) {
    const current = this.#requireActive(input.id)
    const moves = this.#options.spaceMoves
    if (!moves || !this.#options.spaces)
      throw new BuddyServiceError('VALIDATION_FAILED')
    if (current.spaceId !== null && current.spaceId !== input.spaceId)
      throw new BuddyServiceError('CONVERSATION_SPACE_CONFLICT')
    this.#assertMoveIdle(input.id)
    const context = createSpaceExecutionContext(requireActiveSpace(this.#options.spaces.findById(input.spaceId)))
    await moves.validateTarget(current, input.spaceId)
    return { ...input, context }
  }

  commitSpaceMove(input: Awaited<ReturnType<ConversationMetadataService['prepareSpaceMove']>>): ConversationRecord {
    const current = this.#requireActive(input.id)
    this.#assertMoveIdle(input.id)
    if (!this.#options.spaces || !matchesSpaceExecutionContext(requireActiveSpace(this.#options.spaces.findById(input.spaceId)), input.context))
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    if (current.spaceId === input.spaceId)
      return current
    if (current.spaceId !== null)
      throw new BuddyServiceError('CONVERSATION_SPACE_CONFLICT')
    const conversation = this.#options.repository.setSpace({ id: input.id, spaceId: input.spaceId, updatedAt: new Date().toISOString() })
    if (!conversation)
      throw new BuddyServiceError('CONVERSATION_SPACE_CONFLICT')
    this.#publish('space', conversation)
    this.#afterCommit(() => {
      const applied = this.#run(async () => {
        const result = await this.#options.sessions.invalidateConversation(input.id)
        if (result.pending || result.degraded)
          throw new ConversationSettingsApplicationError(result.degraded ? 'CONVERSATION_SETTINGS_FAILED' : 'CONVERSATION_SETTINGS_PENDING')
      }).finally(() => {
        if (this.#spaceApplications.get(input.id) === applied)
          this.#spaceApplications.delete(input.id)
      })
      this.#spaceApplications.set(input.id, applied)
      return applied
    })
    return conversation
  }

  #assertMoveIdle(conversationId: string): void {
    if (this.#options.runs?.findActiveForConversation(conversationId) || this.#options.spaceMoves?.hasActiveExecution(conversationId))
      throw new BuddyServiceError('CONVERSATION_BUSY')
    if (this.#options.spaceMoves?.hasPendingMessages(conversationId))
      throw new BuddyServiceError('CONVERSATION_QUEUE_NOT_EMPTY')
  }

  getModelControls(conversationId: string, actorId?: string, branchId?: string) {
    const conversation = this.#requireReadable(conversationId)
    const nextActorId = actorId ?? conversation.buddyId
    const run = this.#options.runs?.findActiveForConversation(conversationId, nextActorId, branchId)
    const buddy = this.#options.buddies?.get(nextActorId)
    if (!conversation.archivedAt && buddy && (buddy.kind !== 'actor' || !buddy.enabled || buddy.deletedAt))
      throw new BuddyServiceError('BUDDY_NOT_ACTOR')
    const member = this.#options.repository.findMember(conversationId, nextActorId)
    return {
      ...(conversation.metadataRevision !== undefined ? { metadataRevision: conversation.metadataRevision } : {}),
      current: run ? { runId: run.id, ...(conversation.metadataRevision !== undefined ? { generation: run.generation } : {}), actorId: run.buddyId, modelSelection: this.#runModelSelection(run) } : null,
      next: { actorId: nextActorId, isMember: Boolean(member), modelSelection: member?.modelSelection ?? (nextActorId === conversation.buddyId ? conversation.modelSelection : null) ?? buddy?.settings.model ?? null },
    }
  }

  #runModelSelection(run: RunRecord): ConversationModelSelection {
    const stored = this.#options.runInputs?.findByRunId(run.id)
    return run.modelOverride ?? run.actorSnapshot?.model ?? { providerId: run.provider, modelId: run.model, reasoning: stored?.reasoning ?? null, serviceTier: stored?.serviceTier ?? null }
  }

  setModelSelection(input: { id: string, actorId?: string, runId?: string, modelSelection: ConversationModelSelection | null }): Promise<ConversationRecord> {
    return this.#run(async () => this.commitModelSelection(await this.prepareModelSelection({
      id: input.id,
      actorId: input.actorId,
      runId: input.runId,
      modelSelection: input.modelSelection === null ? null : { ...input.modelSelection },
    })))
  }

  async prepareModelSelection(input: { id: string, actorId?: string, branchId?: string, runId?: string, modelSelection: ConversationModelSelection | null }) {
    const id = input.id
    const actorId = input.actorId ?? this.#targetRunActor(input.runId, id) ?? this.#requireActive(id).buddyId
    this.#targetRunActor(input.runId, id, actorId)
    this.#requireActive(id)
    if (!input.runId && !this.#options.repository.findMember(id, actorId))
      throw new BuddyServiceError('VALIDATION_FAILED')
    const resolved = input.modelSelection === null ? null : await this.#options.resolveModelSelection({ ...input.modelSelection })
    this.#requireActive(id)
    const selection: ConversationModelSelection | null = resolved === null
      ? null
      : {
          providerId: resolved.providerId,
          modelId: resolved.modelId,
          reasoning: resolved.reasoning,
          serviceTier: resolved.serviceTier,
        }
    return { id, actorId, branchId: input.branchId, runId: input.runId, selection }
  }

  commitModelSelection(input: Awaited<ReturnType<ConversationMetadataService['prepareModelSelection']>>): ConversationRecord {
    const { id, actorId, selection } = input
    const current = this.#requireActive(id)
    if (input.runId) {
      this.#targetRunActor(input.runId, id, actorId)
      if (!this.#options.runs?.setModelSelection(input.runId, selection))
        throw new BuddyServiceError('VALIDATION_FAILED')
      this.#publish('model', current, actorId)
      this.#afterCommit(() => this.#options.sessions.refreshModelSelection?.(input.runId!))
      return current
    }
    const member = this.#options.repository.findMember(id, actorId)
    if (!member)
      throw new BuddyServiceError('VALIDATION_FAILED')
    this.#targetRunActor(input.runId, id, actorId)
    if (sameSelection(member.modelSelection, selection)
      && (selection === null || member.modelSelectionSource === 'explicit')) {
      if (this.#refreshActorModel(id, actorId, selection, input.branchId))
        this.#publish('model', current, actorId)
      return current
    }
    const conversation = this.#options.repository.setModelSelection({ id, actorId, modelSelection: selection })
    if (!conversation)
      throw new BuddyServiceError('VALIDATION_FAILED')
    this.#refreshActorModel(id, actorId, selection, input.branchId)
    this.#publish('model', conversation, actorId)
    return conversation
  }

  #refreshActorModel(conversationId: string, actorId: string, selection: ConversationModelSelection | null, branchId?: string): boolean {
    const run = this.#options.runs?.findActiveForConversation(conversationId, actorId, branchId)
    if (!run || run.buddyId !== actorId || sameSelection(this.#runModelSelection(run), selection))
      return false
    if (!this.#options.runs?.setModelSelection(run.id, selection))
      return false
    this.#afterCommit(() => this.#options.sessions.refreshModelSelection?.(run.id))
    return true
  }

  #targetRunActor(runId: string | undefined, conversationId: string, actorId?: string): string | undefined {
    if (!runId)
      return undefined
    const run = this.#options.runs?.findById(runId)
    if (!run || run.conversationId !== conversationId || !['queued', 'running'].includes(run.status) || (actorId && actorId !== run.buddyId))
      throw new BuddyServiceError('VALIDATION_FAILED')
    return run.buddyId
  }

  forkBranch(input: { conversationId: string, sourceBranchId: string }) {
    const conversation = this.#requireActive(input.conversationId)
    const branch = this.#options.repository.forkBranch({ ...input, id: randomUUID(), createdAt: new Date().toISOString() })
    this.#publish('branch_created', conversation)
    return branch
  }

  activateBranch(input: { conversationId: string, branchId: string }): ConversationRecord {
    const current = this.#requireActive(input.conversationId)
    if (current.activeBranchId === input.branchId)
      return current
    const conversation = this.#options.repository.activateBranch({ ...input, updatedAt: new Date().toISOString() })
    this.#publish('branch', conversation)
    return conversation
  }

  async dispose(): Promise<void> {
    this.#disposed = true
    await Promise.allSettled(this.#pending)
    this.#committed.dispose()
  }

  #run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#disposed)
      return Promise.reject(new BuddyServiceError('VALIDATION_FAILED'))
    const pending = Promise.withResolvers<T>()
    this.#pending.add(pending.promise)
    void operation().then((value) => {
      this.#pending.delete(pending.promise)
      pending.resolve(value)
    }, (error) => {
      this.#pending.delete(pending.promise)
      pending.reject(error)
    })
    return pending.promise
  }

  #requireActive(id: string): ConversationRecord {
    const conversation = this.#requireReadable(id)
    if (conversation.archivedAt)
      throw new BuddyServiceError('VALIDATION_FAILED')
    return conversation
  }

  #requireReadable(id: string): ConversationRecord {
    const conversation = this.#options.repository.findById(id)
    if (this.#disposed || !conversation || conversation.deletedAt !== null)
      throw new BuddyServiceError('VALIDATION_FAILED')
    return conversation
  }

  async #applyPermissions(id: string): Promise<void> {
    const pending = this.#pendingPermissions.get(id)
    if (!pending)
      return
    const result = this.#options.sessions.applyPermissionSettings
      ? await this.#options.sessions.applyPermissionSettings(this.#requireActive(id))
      : await this.#options.sessions.invalidateConversation(id)
    if (result.pending || result.degraded)
      throw new ConversationSettingsApplicationError(result.degraded ? 'CONVERSATION_SETTINGS_FAILED' : 'CONVERSATION_SETTINGS_PENDING')
    if (this.#pendingPermissions.get(id) === pending)
      this.#pendingPermissions.delete(id)
  }

  #afterCommit(operation: () => unknown): void {
    const onError = this.#options.onObserverError ?? (() => {})
    if (this.#options.database)
      afterTransactionCommit(this.#options.database, operation, onError)
    else
      void Promise.resolve(operation()).catch(onError)
  }

  #publish(kind: ConversationMetadataCommit['kind'], conversation: ConversationRecord, actorId?: string): void {
    const title = kind === 'title' ? this.#options.repository.getTitleState(conversation.id) : null
    const event = copyEventSnapshot({
      commitId: randomUUID(),
      kind,
      conversation,
      ...(actorId ? { actorId } : {}),
      ...(title ? { titleRevision: title.revision, titleSource: title.source } : {}),
    })
    this.#afterCommit(() => this.#committed.fire(event))
  }
}

class ConversationSettingsApplicationError extends Error {
  readonly code: 'CONVERSATION_SETTINGS_FAILED' | 'CONVERSATION_SETTINGS_PENDING'

  constructor(code: ConversationSettingsApplicationError['code']) {
    super('Lexora Buddy conversation settings are committed but session invalidation is incomplete')
    this.name = 'ConversationSettingsApplicationError'
    this.code = code
  }
}

function sameSelection(left: ConversationModelSelection | null, right: ConversationModelSelection | null): boolean {
  if (left === null || right === null)
    return left === right
  return left?.modelId === right.modelId && left.providerId === right.providerId
    && left.reasoning === right.reasoning && left.serviceTier === right.serviceTier
}
