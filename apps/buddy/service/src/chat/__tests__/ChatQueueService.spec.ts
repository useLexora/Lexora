import type { Api, Model } from '@earendil-works/pi-ai'
import type { DatabaseSync } from 'node:sqlite'
import type { BuddyPermissionSettings } from '../../../../shared/permissions/permissionMode'
import type { BuddyInputReferenceV1 } from '../../agent/context/BuddyInputReference'
import type { ExecutionSettled } from '../../agent/execution/ActiveRunRegistry'
import type { BuddyServiceCommands } from '../../BuddyService'
import type { BuddyRunEvent } from '../../events/BuddyRunEvent'
import type { RunEventObservation } from '../../events/RunEventPorts'
import type { RuntimeModelProvider } from '../../providers/resolveInteractiveModelSelection'
import type { ConversationModelSelection } from '../../storage/conversationRecord'
import type { PrepareTurnRequestInput } from '../../storage/turnRequestRepository'
import type { ChatQueueChange, ChatQueueServiceOptions } from '../ChatQueueService'
import type { TurnRequestCommit } from '../TurnRequestService'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buddySettingsSchema } from '../../../../shared/buddies/buddySettings'
import { createBuddyUserContent } from '../../../../shared/conversation/buddyUserContent'
import { chatQueueItemSchema, queueReceiptSchema } from '../../../../shared/conversation/chatQueueApi'
import { Emitter } from '../../../../shared/events/Emitter'
import { isExecutionTextInput } from '../../../../shared/executions/executionComposerInput'
import { resolveBuddyPermissionSettings } from '../../../../shared/permissions/permissionMode'
import { productQueueControlsInputSchema, productQueueControlsPageSchema } from '../../../../shared/productProtocol/queries'
import { createTestExecutionCoordinator } from '../../agent/execution/__tests__/executionCoordinatorFixture'
import { BuddyRunExecutionPlanner } from '../../agent/execution/BuddyRunExecutionPlanner'
import { BuddyTurnLauncher } from '../../agent/execution/BuddyTurnLauncher'
import { BuddySessionBlueprintService } from '../../agent/sessions/BuddySessionBlueprintService'
import { InputMaterialProjector } from '../../attachments/InputMaterialProjector'
import { BuddyDefinitionResolver } from '../../buddies/BuddyDefinitionResolver'
import { CommandAdmissionService, createLocalCommandPrincipal } from '../../commands/CommandAdmissionService'
import { ConversationMetadataService } from '../../conversations/ConversationMetadataService'
import { RunEventCorruptionError } from '../../events/RunEventFailure'
import { SqliteRunEventLog } from '../../events/SqliteRunEventLog'
import { createProductCommandHandlers } from '../../productProtocol/createProductCommandHandlers'
import { ProductConnection } from '../../productProtocol/ProductConnection'
import { ProductQueueControls } from '../../productProtocol/ProductQueueControls'
import { resolveInteractiveModelSelection } from '../../providers/resolveInteractiveModelSelection'
import { toPublicRun } from '../../runs/publicRun'
import { RunLifecycleService } from '../../runs/RunLifecycleService'
import { SkillError } from '../../skills/skillFiles'
import { SkillService } from '../../skills/SkillService'
import { createAttachmentRepository } from '../../storage/attachmentRepository'
import { BuddyDataPaths } from '../../storage/BuddyDataPaths'
import { createBuddyRepository } from '../../storage/buddyRepository'
import { ChatControlCommandRepository } from '../../storage/ChatControlCommandRepository'
import { createChatQueueRepository } from '../../storage/chatQueueRepository'
import { createCommandRequestRepository } from '../../storage/commandRequestRepository'
import { createComposerDraftRepository } from '../../storage/composerDraftRepository'
import { createConversationMemberRepository } from '../../storage/conversationMemberRepository'
import { createConversationRepository } from '../../storage/conversationRepository'
import { openBuddyDatabase, openBuddyMigrationCandidate, openBuddySqliteDatabase } from '../../storage/database'
import { createExecutionRepository } from '../../storage/executionRepository'
import { createRunInputRepository } from '../../storage/runInputRepository'
import { createRunRepository } from '../../storage/runRepository'
import { createSkillRepository } from '../../storage/skillRepository'
import { createSpaceRepository } from '../../storage/spaceRepository'
import { createThreadBindingRepository } from '../../storage/threadBindingRepository'
import { createTurnRequestRepository, TurnRequestAttachmentError } from '../../storage/turnRequestRepository'
import { isReviewUserMessage } from '../buddyReviewPrompt'
import { ChatControlCommandService } from '../ChatControlCommandService'
import { ChatInputCommandService } from '../ChatInputCommandService'
import { ChatQueueService } from '../ChatQueueService'
import { ChatTurnService } from '../ChatTurnService'
import { ComposerDraftService } from '../ComposerDraftService'
import { PreparedRunCommandService } from '../PreparedRunCommandService'
import { QueueContinuation } from '../QueueContinuation'
import { TurnRequestService } from '../TurnRequestService'

const fixtures: Array<{ database: DatabaseSync, service: ChatQueueService, continuation: QueueContinuation }> = []
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    const stopped = fixture.continuation.dispose()
    fixture.service.dispose()
    await stopped
    await fixture.service.drain()
    fixture.database.close()
  }
})

describe('persistent chat queue scheduling', () => {
  it.each([
    { kind: 'root', change: 'model' },
    { kind: 'actor_child', change: 'reasoning' },
  ] as const)('delivers current input to $kind after a live $change change using resolved request limits', async ({ kind, change }) => {
    const f = fixture()
    await f.enableDefinitions()
    if (kind === 'actor_child') {
      const caller = f.buddies.create({ name: 'Caller' })
      f.conversations.addMember({ id: 'conversation', buddyId: caller.id, updatedAt: '2026-10-25T00:00:00.000Z' })
      f.runs.create({ ...f.runs.findById('run-initial')!, id: 'caller', buddyId: caller.id, rootRunId: 'caller', schedulingLane: 'actor' })
      f.database.exec('UPDATE runs SET execution_kind = \'actor_child\', parent_run_id = \'caller\', root_run_id = \'caller\' WHERE id = \'run-initial\'')
    }
    const original = f.runs.findById('run-initial')!
    const originalInput = f.runInputs.findByRunId('run-initial')
    const selection: ConversationModelSelection = { providerId: change === 'model' ? 'other-provider' : 'provider', modelId: change === 'model' ? 'larger-model' : 'model', reasoning: 'high', serviceTier: change === 'model' ? 'priority' : null }
    f.resolveModel.mockImplementation(async ({ modelId, providerId }) => ({ ...f.model(modelId, providerId), contextWindow: 64000, maxTokens: 4096 }))
    await setLiveModel(f, selection)
    expect(f.runs.findById('run-initial')).toMatchObject({ model: original.model, provider: original.provider, contextWindow: 32000, maxTokens: 2048, modelOverride: selection })
    expect(f.runInputs.findByRunId('run-initial')).toEqual(originalInput)
    const prepared = await prepareCurrentInput(f, 'live-input', selection)
    expect(prepared.modelParameters).toEqual({ contextWindow: 64000, maxTokens: 4096 })
    const attachments = createAttachmentRepository(f.database)
    if (kind === 'actor_child') {
      attachments.create({ id: 'live-image', conversationId: null, draftId: 'draft', messageId: null, name: 'reference.png', mimeType: 'image/png', sizeBytes: 12, storedPath: '/private/source.png', createdAt: prepared.createdAt })
      prepared.runInput.attachmentIds = ['live-image']
      prepared.attachmentBindings = [{ id: 'live-image', sourceAttachmentId: 'live-image', sourceDraftId: 'draft', messageId: prepared.userMessageId, storedPath: '/private/queued.png', createdAt: prepared.createdAt, mimeType: 'image/png' }]
    }
    await f.service.enqueue(enqueueRequest(f, prepared))
    await f.service.drain()
    expect(f.delivered).toEqual(['steer:live-input'])
    expect(f.database.prepare('SELECT run_id FROM chat_queue WHERE id = ?').get('live-input')).toEqual({ run_id: 'run-initial' })
    expect(f.runs.findById('run-live-input')).toBeNull()
    if (kind === 'actor_child')
      expect(attachments.findById('live-image')).toMatchObject({ messageId: 'live-input', draftId: null })
  })

  it.each(['model', 'capability', 'permission'] as const)('still rejects a current %s mismatch against the effective live selection', async (mismatch) => {
    const f = fixture()
    await f.enableDefinitions()
    const selection: ConversationModelSelection = { providerId: 'provider', modelId: 'changed-model', reasoning: 'high', serviceTier: 'priority' }
    await setLiveModel(f, selection)
    const requested = { ...selection }
    if (mismatch === 'model') {
      requested.modelId = 'different-model'
    }
    else if (mismatch === 'capability') {
      const buddy = f.buddies.get('default')
      f.buddies.update({ buddyId: buddy.id, expectedRevision: buddy.revision, settings: buddySettingsSchema.parse({ ...buddy.settings, tools: { mode: 'none' } }) })
    }
    const prepared = await prepareCurrentInput(f, 'incompatible', requested)
    if (mismatch === 'permission')
      prepared.runExecutionProfile = 'read_only'
    const draft = f.drafts.findById('draft')
    await expect(f.service.enqueue(enqueueRequest(f, prepared))).rejects.toMatchObject({ code: 'INPUT_DELIVERY_INCOMPATIBLE' })
    expect(f.drafts.findById('draft')).toEqual(draft)
    expect(f.queue.list(f.scope)).toEqual([])
    expect(f.delivered).toEqual([])
    expect(f.runs.findById('run-initial')?.modelOverride).toEqual(selection)
  })

  it.each(['enqueue', 'steer'] as const)('rechecks a run-only model override changed during %s validation', async (boundary) => {
    const f = fixture()
    await f.enableDefinitions()
    const selection: ConversationModelSelection = { providerId: 'provider', modelId: 'changed-model', reasoning: 'high', serviceTier: null }
    await setLiveModel(f, selection)
    const prepared = await prepareCurrentInput(f, 'stale-model', selection)
    const draft = f.drafts.findById('draft')
    const changeModel = () => setLiveModel(f, { ...selection, reasoning: 'low' }, 'run-initial')
    if (boundary === 'enqueue') {
      await expect(f.service.enqueue(enqueueRequest(f, prepared, changeModel))).rejects.toMatchObject({ code: 'INPUT_DELIVERY_INCOMPATIBLE' })
      expect(f.drafts.findById('draft')).toEqual(draft)
      expect(f.queue.list(f.scope)).toEqual([])
    }
    else {
      f.validate.mockImplementationOnce(changeModel)
      await f.service.enqueue(enqueueRequest(f, prepared))
      await f.service.drain()
      expect(f.queue.list(f.scope)).toMatchObject([{ id: 'stale-model', state: 'paused' }])
    }
    expect(f.delivered).toEqual([])
    expect(f.database.prepare('SELECT id FROM messages').all()).toEqual([{ id: 'initial' }])
  })

  it('uses the refreshed run selection when a current follow-up becomes compatible during input refresh', async () => {
    const f = fixture()
    await f.enableDefinitions()
    const selection: ConversationModelSelection = { providerId: 'provider', modelId: 'changed-model', reasoning: 'high', serviceTier: null }
    await setLiveModel(f, selection)
    const prepared = await prepareCurrentInput(f, 'refreshed-model', selection)
    f.queue.enqueue(prepared)
    await setLiveModel(f, { ...selection, modelId: 'temporary-model' }, 'run-initial')
    f.turns.refreshQueuedInput = async (input) => {
      const refreshed = await f.actualTurns.refreshQueuedInput(input)
      await setLiveModel(f, selection, 'run-initial')
      return refreshed
    }

    expect(await f.service.followUp('run-initial', f.controller.signal)).toBe(true)
    expect(f.delivered).toEqual(['followUp:refreshed-model'])
    expect(f.queue.list(f.scope)).toEqual([])
    expect(f.database.prepare('SELECT run_id FROM chat_queue WHERE id = ?').get('refreshed-model')).toEqual({ run_id: 'run-initial' })
    expect(f.runs.findById('run-refreshed-model')).toBeNull()
  })

  it.each(['none', 'single'] as const)('rejects a first delivery that disagrees with the %s mention routing without consuming its draft', async (mentions) => {
    const f = fixture()
    const other = f.buddies.create({ name: 'Other actor' })
    f.conversations.addMember({ id: 'conversation', buddyId: other.id, updatedAt: 'now' })
    const previous = f.drafts.findById('draft')!
    const actors = mentions === 'none' ? [] : [other.id]
    const content = {
      ...createBuddyUserContent(),
      body: [{ type: 'paragraph' as const, content: [...actors.map(actorId => ({ type: 'actor_ref' as const, actorId, name: actorId === 'default' ? 'Lexora' : other.name })), { type: 'text' as const, text: 'New request' }] }],
    }
    const draft = f.drafts.save({ ...previous, expectedRevision: previous.revision, content, now: '2026-10-25T00:00:00.000Z' })
    await expect(f.actualTurns.prepareStart({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      requestId: 'misrouted',
      delivery: { mode: 'current', actorId: mentions === 'single' ? 'default' : other.id, target: null },
    })).rejects.toMatchObject({ code: 'INPUT_DELIVERY_INCOMPATIBLE' })
    expect(f.drafts.findById('draft')).toEqual(draft)
    expect(f.queue.list(f.scope)).toEqual([])
    expect(f.database.prepare('SELECT id FROM messages').all()).toEqual([{ id: 'initial' }])
  })

  it('promotes only the explicitly selected next input with atomic attachment ownership and the original replay receipt', async () => {
    const f = fixture()
    const delivery = { mode: 'next' as const, actorId: 'default', target: { rootRunId: 'run-initial', runId: 'run-initial' } }
    f.queue.enqueue({ ...f.input('first'), buddyId: 'default', delivery })
    const attachments = createAttachmentRepository(f.database)
    attachments.create({ id: 'queued-file', conversationId: null, draftId: 'draft', messageId: null, name: 'fixture.txt', mimeType: 'text/plain', sizeBytes: 1, storedPath: '/private/source.txt', createdAt: 'now' })
    const prepared = { ...f.input('selected'), buddyId: 'default', delivery }
    prepared.runInput.attachmentIds = ['queued-file']
    prepared.attachmentBindings = [{ id: 'queued-file', sourceAttachmentId: 'queued-file', sourceDraftId: 'draft', messageId: 'selected', storedPath: '/private/destination.txt', mimeType: 'text/plain', createdAt: prepared.createdAt }]
    const request = enqueueRequest(f, prepared)
    const receipt = await f.service.enqueue(request)
    f.queue.enqueue({ ...f.input('last'), buddyId: 'default', delivery })
    await f.service.drain()
    expect(await f.service.followUp('run-initial', f.controller.signal)).toBe(false)
    expect(f.delivered).toEqual([])
    expect(attachments.findById('queued-file')).toMatchObject({ draftId: 'selected', messageId: null })
    expect(await f.service.steer(f.target('selected'))).toBe('accepted')
    expect(f.delivered).toEqual(['steer:selected'])
    expect(f.queue.list(f.scope)).toEqual(['first', 'last'].map(id => expect.objectContaining({ id, state: 'waiting', delivery })))
    expect(attachments.findById('queued-file')).toMatchObject({ draftId: null, messageId: 'selected', conversationId: 'conversation' })
    const persisted = f.database.prepare('SELECT prepared_json FROM chat_queue WHERE id = ?').get('selected') as { prepared_json: string }
    expect(JSON.parse(persisted.prepared_json).delivery).toEqual({ ...delivery, mode: 'current' })
    expect(await f.service.steer(f.target('selected'))).toBe('unavailable')
    f.database.exec('UPDATE runs SET status = \'completed\'')
    expect(await f.service.enqueue(request)).toEqual(receipt)
    expect(f.delivered).toEqual(['steer:selected'])
    expect(f.database.prepare('SELECT id FROM messages ORDER BY rowid').all()).toEqual([{ id: 'initial' }, { id: 'selected' }])
  })

  it('keeps next intent and queue state when explicit steering is refused', async () => {
    const f = fixture()
    const delivery = { mode: 'next' as const, actorId: 'default', target: { rootRunId: 'run-initial', runId: 'run-initial' } }
    await f.service.enqueue(enqueueRequest(f, { ...f.input('next'), buddyId: 'default', delivery }))
    const before = f.queue.list(f.scope)
    f.runner.steer.mockReturnValueOnce(false)
    expect(await f.service.steer(f.target('next'))).toBe('unavailable')
    expect(f.queue.list(f.scope)).toEqual(before)
    expect(f.delivered).toEqual([])
    expect(f.launched).toEqual([])
    expect(f.database.prepare('SELECT id FROM messages').all()).toEqual([{ id: 'initial' }])
  })

  it('keeps next bound across leader changes and out of the current run until closure and owner release', async () => {
    const f = fixture()
    await f.enableDefinitions()
    const delivery = { mode: 'next' as const, actorId: 'default', target: { rootRunId: 'run-initial', runId: 'run-initial' } }
    const prepared = { ...f.input('next'), buddyId: 'default', delivery }
    await f.service.enqueue(enqueueRequest(f, prepared))
    await f.service.drain()
    const other = f.buddies.create({ name: 'Next leader' })
    f.conversations.addMember({ id: 'conversation', buddyId: other.id, updatedAt: 'now' })
    f.conversations.setBuddy({ id: 'conversation', buddyId: other.id, updatedAt: 'now' })
    expect(await f.service.followUp('run-initial', f.controller.signal)).toBe(false)
    expect(f.delivered).toEqual([])
    expect(f.database.prepare('SELECT id FROM messages').all()).toEqual([{ id: 'initial' }])
    expect(await f.service.reconcile(f.scope)).toBe(false)
    f.database.exec('UPDATE runs SET status = \'completed\'')
    expect(await f.service.reconcile(f.scope)).toBe(false)
    f.database.exec('UPDATE execution_state SET cleanup_state = \'clean\'')
    expect(await f.service.reconcile(f.scope)).toBe(false)
    f.releaseSlot()
    expect(await f.service.reconcile(f.scope)).toBe(true)
    expect(f.launched).toEqual(['run-next'])
    expect(f.runs.findById('run-next')).toMatchObject({ schedulingLane: 'actor', buddyId: 'default' })
    expect(f.delivered).toEqual([])
  })

  it('steers queued current input only to its exact older actor child after another actor has finished', async () => {
    const f = fixture()
    const actor = f.buddies.create({ name: 'Still working' })
    f.conversations.addMember({ id: 'conversation', buddyId: actor.id, updatedAt: 'now' })
    f.runs.create({ ...f.runs.findById('run-initial')!, id: 'actor-child', buddyId: actor.id, rootRunId: 'run-initial', parentRunId: 'run-initial', executionKind: 'actor_child', triggeringMessageId: 'private-child', status: 'running' })
    f.database.prepare('INSERT INTO run_inputs (run_id, prompt, attachment_ids_json, context_items_json, reasoning, service_tier, created_at) VALUES (?, ?, ?, ?, NULL, NULL, ?)').run('actor-child', 'Private child goal', '[]', '[]', 'now')
    f.runs.create({ ...f.runs.findById('run-initial')!, id: 'newer-root', rootRunId: 'newer-root', status: 'completed', triggeringMessageId: 'newer-input' })
    const delivery = { mode: 'current' as const, actorId: actor.id, target: { rootRunId: 'run-initial', runId: 'actor-child' } }
    const prepared = { ...f.input('supplement'), buddyId: actor.id, delivery }
    await f.service.enqueue(enqueueRequest(f, prepared))
    await f.service.drain()
    expect(f.delivered).toEqual(['steer:supplement'])
    expect(f.database.prepare('SELECT run_id FROM chat_queue WHERE id = ?').get('supplement')).toEqual({ run_id: 'actor-child' })
    expect(f.launched).toEqual([])
  })

  it('dispatches after the addressed actor child closes without waiting for the other actors in its root', async () => {
    const f = fixture()
    const actor = f.buddies.create({ name: 'Child actor' })
    f.conversations.addMember({ id: 'conversation', buddyId: actor.id, updatedAt: 'now' })
    f.runs.create({ ...f.runs.findById('run-initial')!, id: 'actor-child', buddyId: actor.id, rootRunId: 'run-initial', parentRunId: 'run-initial', executionKind: 'actor_child', triggeringMessageId: 'private-child', status: 'running' })
    const delivery = { mode: 'next' as const, actorId: actor.id, target: { rootRunId: 'run-initial', runId: 'actor-child' } }
    f.queue.enqueue({ ...f.input('after-child'), buddyId: actor.id, delivery })
    expect(await f.service.followUp('actor-child', f.controller.signal)).toBe(false)
    expect(await f.service.reconcile(f.scope)).toBe(false)
    f.database.prepare('UPDATE runs SET status = \'completed\' WHERE id = ?').run('actor-child')
    f.database.prepare('UPDATE execution_state SET cleanup_state = \'clean\' WHERE run_id = ?').run('actor-child')
    expect(await f.service.reconcile(f.scope)).toBe(true)
    expect(f.runs.findById('run-initial')?.status).toBe('running')
    expect(f.runs.findById('run-after-child')).toMatchObject({ buddyId: actor.id, schedulingLane: 'actor', rootRunId: 'run-after-child' })
    expect(f.delivered).toEqual([])
  })

  it('rejects unaccepted current input when its target is closed and retains the draft', async () => {
    const f = fixture()
    const delivery = { mode: 'current' as const, actorId: 'default', target: { rootRunId: 'run-initial', runId: 'run-initial' } }
    const prepared = { ...f.input('current'), buddyId: 'default', delivery }
    const request = enqueueRequest(f, prepared)
    const draft = f.drafts.findById('draft')
    f.database.exec('UPDATE runs SET status = \'completed\'')
    await expect(f.service.enqueue(request)).rejects.toMatchObject({ code: 'INPUT_DELIVERY_TARGET_UNAVAILABLE' })
    expect(f.drafts.findById('draft')).toEqual(draft)
    expect(f.queue.list(f.scope)).toEqual([])
    expect(f.delivered).toEqual([])
    expect(f.launched).toEqual([])
  })

  it('preserves a committed current queue item when the target closes during steering instead of opening a new run', async () => {
    const f = fixture()
    const delivery = { mode: 'current' as const, actorId: 'default', target: { rootRunId: 'run-initial', runId: 'run-initial' } }
    const prepared = { ...f.input('current'), buddyId: 'default', delivery }
    f.validate.mockImplementationOnce(async () => {
      f.database.exec('UPDATE runs SET status = \'completed\'; UPDATE execution_state SET cleanup_state = \'clean\'')
      f.releaseSlot()
    })
    const receipt = await f.service.enqueue(enqueueRequest(f, prepared))
    await f.service.drain()
    expect(receipt).toMatchObject({ id: 'current' })
    expect(f.queue.list(f.scope)).toEqual([expect.objectContaining({ id: 'current', state: 'paused', delivery })])
    expect(await f.service.reconcile(f.scope)).toBe(false)
    expect(f.launched).toEqual([])
    expect(f.delivered).toEqual([])
    expect(f.database.prepare('SELECT id FROM messages').all()).toEqual([{ id: 'initial' }])
    expect(f.drafts.findById('draft')?.revision).toBe(prepared.draft.expectedRevision + 1)
  })

  it('replays an accepted explicit current queue request after closure but rejects changed delivery intent', async () => {
    const f = fixture()
    const delivery = { mode: 'current' as const, actorId: 'default', target: { rootRunId: 'run-initial', runId: 'run-initial' } }
    const prepared = { ...f.input('current'), buddyId: 'default', delivery }
    const request = enqueueRequest(f, prepared)
    const receipt = await f.service.enqueue(request)
    await f.service.drain()
    expect(f.delivered).toEqual(['steer:current'])
    f.database.exec('UPDATE runs SET status = \'completed\'')
    const other = f.buddies.create({ name: 'Next leader' })
    f.conversations.addMember({ id: 'conversation', buddyId: other.id, updatedAt: 'now' })
    f.conversations.setBuddy({ id: 'conversation', buddyId: other.id, updatedAt: 'now' })
    f.turns.prepareStart = input => f.actualTurns.prepareStart(input)
    await expect(f.service.enqueue(request)).resolves.toEqual(receipt)
    await expect(f.service.enqueue({ ...request, delivery: { ...delivery, mode: 'next' } })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    expect(f.delivered).toEqual(['steer:current'])
    expect(f.database.prepare('SELECT id FROM messages ORDER BY rowid').all()).toEqual([{ id: 'initial' }, { id: 'current' }])
  })

  it('keeps each actor queue ordered without letting a busy actor block an idle peer', async () => {
    const f = fixture()
    const actor = f.buddies.create({ name: 'Available actor' })
    f.conversations.addMember({ id: 'conversation', buddyId: actor.id, updatedAt: '2026-10-25T00:00:00.000Z' })
    await f.enableDefinitions()
    f.queue.enqueue(f.input('busy'))
    for (const id of ['first', 'second']) {
      f.queue.enqueue({ ...f.input(id), buddyId: actor.id, actorIds: [actor.id], userMessageContent: {
        userContent: { ...createBuddyUserContent(), body: [{ type: 'paragraph', content: [{ type: 'actor_ref', actorId: actor.id, name: actor.name }, { type: 'text', text: id }] }] },
        resourceSnapshots: [],
      } })
    }
    expect(await f.service.reconcile(f.scope)).toBe(true)
    expect(f.launched).toEqual(['run-first'])
    expect(f.queue.list(f.scope).map(item => item.id)).toEqual(['busy', 'second'])
    expect(await f.service.reconcile(f.scope)).toBe(false)
    f.database.prepare('UPDATE runs SET status = \'completed\' WHERE id = ?').run('run-first')
    expect(await f.service.reconcile(f.scope)).toBe(true)
    expect(f.launched).toEqual(['run-first', 'run-second'])
    expect(f.runs.findById('run-initial')?.status).toBe('running')
    expect(f.runs.findActiveForConversation('conversation')?.id).toBe('run-initial')
  })

  it('keeps queued input undelivered in a quarantined conversation across steer, followup and dispatch', async () => {
    const failure = new RunEventCorruptionError('historical-run')
    const f = fixture(false, {
      assertConversationWritable: () => { throw failure },
      assertRunExecutable: () => { throw failure },
    })
    f.queue.enqueue(f.input('A'))
    await expect(f.service.steer(f.target('A'))).rejects.toBe(failure)
    expect(await f.service.followUp('run-initial', f.controller.signal)).toBe(false)
    f.database.exec('UPDATE runs SET status = \'completed\'')
    f.releaseSlot()
    expect(await f.service.reconcile(f.scope)).toBe(false)
    expect(f.delivered).toEqual([])
    expect(f.launched).toEqual([])
    expect(f.queue.list(f.scope).map(item => item.id)).toEqual(['A'])
    expect(f.database.prepare('SELECT id FROM messages').all()).toEqual([{ id: 'initial' }])
    expect(f.database.prepare('SELECT id FROM runs').all()).toEqual([{ id: 'run-initial' }])
  })

  it('dispatches ordinary queued input to the current actor with its latest member model without altering the running actor', async () => {
    const f = fixture()
    const other = f.buddies.create({ name: 'Other' })
    f.members.setModelSelection({ conversationId: 'conversation', actorId: 'default', modelSelection: { providerId: 'provider', modelId: 'actor-a-member', reasoning: 'low', serviceTier: null } })
    await f.enableDefinitions()
    const original = f.runs.findById('run-initial')!
    f.queue.enqueue({ ...f.input('A'), buddyId: 'default', actorSnapshot: original.actorSnapshot ?? undefined })
    f.conversations.addMember({ id: 'conversation', buddyId: other.id, updatedAt: '2026-10-11T10:00:01.000Z' })
    f.conversations.setBuddy({ id: 'conversation', buddyId: other.id, updatedAt: '2026-10-11T10:00:01.000Z' })
    f.members.setModelSelection({ conversationId: 'conversation', actorId: other.id, modelSelection: { providerId: 'provider', modelId: 'actor-b-member', reasoning: 'high', serviceTier: 'priority' } })
    expect(await f.service.followUp('run-initial', f.controller.signal)).toBe(false)
    expect(await f.service.steer(f.target('A'))).toBe('incompatible')
    expect(f.delivered).toEqual([])
    expect(f.queue.list(f.scope)[0]?.buddyId).toBe(other.id)
    expect(f.runs.findById('run-initial')).toEqual(original)
    f.database.exec('UPDATE runs SET status = \'completed\'')
    f.releaseSlot()
    expect(await f.service.reconcile(f.scope)).toBe(true)
    expect(f.runs.findById('run-A')).toMatchObject({ buddyId: other.id, model: 'actor-b-member', actorSnapshot: { id: other.id, modelSource: 'conversation' } })
    expect(f.runInputs.findByRunId('run-A')).toMatchObject({ reasoning: 'high', serviceTier: 'priority' })
    expect(f.members.find('conversation', 'default')?.modelSelection?.modelId).toBe('actor-a-member')
  })

  it('preserves the explicit actor and its queued model choice when the main actor changes', async () => {
    const f = fixture()
    const other = f.buddies.create({ name: 'Other' })
    await f.enableDefinitions()
    const modelOverride = { providerId: 'provider', modelId: 'explicit-input', reasoning: 'high' as const, serviceTier: 'priority' as const }
    f.queue.enqueue({ ...f.input('A'), actorIds: ['default'], modelOverride, userMessageContent: {
      userContent: { ...createBuddyUserContent(), body: [{ type: 'paragraph', content: [{ type: 'actor_ref', actorId: 'default', name: 'Lexora' }, { type: 'text', text: ' A' }] }] },
      resourceSnapshots: [],
    } })
    f.conversations.addMember({ id: 'conversation', buddyId: other.id, updatedAt: '2026-10-11T10:00:01.000Z' })
    f.conversations.setBuddy({ id: 'conversation', buddyId: other.id, updatedAt: '2026-10-11T10:00:01.000Z' })
    f.database.exec('UPDATE runs SET status = \'completed\'')
    f.releaseSlot()
    expect(await f.service.reconcile(f.scope)).toBe(true)
    expect(f.runs.findById('run-A')).toMatchObject({ buddyId: 'default', model: modelOverride.modelId, actorSnapshot: { modelSource: 'input', model: modelOverride } })
    expect(f.members.find('conversation', 'default')).toMatchObject({ modelSelection: modelOverride, modelSelectionSource: 'explicit' })
    expect(f.members.find('conversation', other.id)?.modelSelection).toBeNull()
  })

  it('pauses a queued explicit actor disabled before dispatch without changing its target or consuming its input', async () => {
    const f = fixture()
    const actor = f.buddies.create({ name: 'Fixed target' })
    await f.enableDefinitions()
    f.queue.enqueue({ ...f.input('A'), actorIds: [actor.id], userMessageContent: {
      userContent: { ...createBuddyUserContent(), body: [{ type: 'paragraph', content: [{ type: 'actor_ref', actorId: actor.id, name: actor.name }, { type: 'text', text: ' A' }] }] },
      resourceSnapshots: [],
    } })
    f.buddies.update({ buddyId: actor.id, expectedRevision: actor.revision, enabled: false })
    f.database.exec('UPDATE runs SET status = \'completed\'')
    f.releaseSlot()
    await expect(f.service.reconcile(f.scope)).rejects.toMatchObject({ code: 'BUDDY_DISABLED' })
    f.continuation.reconcile()
    await vi.waitFor(() => expect(f.queue.list(f.scope)[0]?.state).toBe('paused'))
    expect(f.runs.findById('run-A')).toBeNull()
    expect(f.queue.list(f.scope)).toEqual([expect.objectContaining({ id: 'A', state: 'paused', buddyId: actor.id })])
    expect(f.launched).toEqual([])
    expect(f.delivered).toEqual([])
    expect(f.database.prepare('SELECT count(*) AS count FROM messages WHERE id = ?').get('A')).toEqual({ count: 0 })
    expect(f.conversations.findById('conversation')?.buddyId).toBe('default')
  })

  it('keeps changed actor instructions and tool scope out of an existing run and captures them in a new run', async () => {
    const f = fixture()
    await f.enableDefinitions()
    const original = f.runs.findById('run-initial')!
    f.queue.enqueue(f.input('A'))
    const buddy = f.buddies.get('default')
    f.buddies.update({ buddyId: buddy.id, expectedRevision: buddy.revision, settings: buddySettingsSchema.parse({ ...buddy.settings, instructions: 'Updated instructions', tools: { mode: 'none' } }) })
    expect(await f.service.followUp('run-initial', f.controller.signal)).toBe(false)
    expect(await f.service.steer(f.target('A'))).toBe('incompatible')
    expect(f.runs.findById('run-initial')).toEqual(original)
    f.database.exec('UPDATE runs SET status = \'completed\'')
    f.releaseSlot()
    expect(await f.service.reconcile(f.scope)).toBe(true)
    expect(f.runs.findById('run-A')?.actorSnapshot?.settings).toMatchObject({ instructions: 'Updated instructions', tools: { mode: 'none' } })
  })

  it.each(['actor', 'definition'] as const)('retains queued input when %s changes during async dispatch validation', async (change) => {
    const f = fixture()
    await f.enableDefinitions()
    f.queue.enqueue(f.input('A'))
    f.database.exec('UPDATE runs SET status = \'completed\'')
    f.releaseSlot()
    const gate = Promise.withResolvers<void>()
    f.validate.mockImplementationOnce(() => gate.promise)
    const dispatch = f.service.reconcile(f.scope)
    try {
      await vi.waitFor(() => expect(f.validate).toHaveBeenCalledOnce())
      if (change === 'actor') {
        const other = f.buddies.create({ name: 'Other' })
        f.conversations.addMember({ id: 'conversation', buddyId: other.id, updatedAt: '2026-10-11T10:00:01.000Z' })
        f.conversations.setBuddy({ id: 'conversation', buddyId: other.id, updatedAt: '2026-10-11T10:00:01.000Z' })
      }
      else {
        const buddy = f.buddies.get('default')
        f.buddies.update({ buddyId: buddy.id, expectedRevision: buddy.revision, settings: buddySettingsSchema.parse({ ...buddy.settings, instructions: 'Updated during validation' }) })
      }
    }
    finally { gate.resolve() }
    expect(await dispatch).toBe(false)
    expect(f.queue.list(f.scope).map(item => item.id)).toEqual(['A'])
    expect(f.runs.findById('run-A')).toBeNull()
    expect(f.database.prepare('SELECT id FROM messages').all()).toEqual([{ id: 'initial' }])
    expect(await f.service.reconcile(f.scope)).toBe(true)
    expect(f.runs.findById('run-A')?.buddyId).toBe(f.conversations.findById('conversation')?.buddyId)
  })

  it('does not deliver a stale actor after switching during async definition resolution', async () => {
    const f = fixture()
    await f.enableDefinitions()
    f.queue.enqueue(f.input('A'))
    const gate = Promise.withResolvers<void>()
    f.resolveModel.mockImplementationOnce(async (input) => {
      await gate.promise
      return f.model(input.modelId, input.providerId)
    })
    const steering = f.service.steer(f.target('A'))
    const other = f.buddies.create({ name: 'Other' })
    try {
      await vi.waitFor(() => expect(f.resolveModel).toHaveBeenCalledTimes(2))
      f.conversations.addMember({ id: 'conversation', buddyId: other.id, updatedAt: '2026-10-11T10:00:01.000Z' })
      f.conversations.setBuddy({ id: 'conversation', buddyId: other.id, updatedAt: '2026-10-11T10:00:01.000Z' })
    }
    finally { gate.resolve() }
    expect(await steering).toBe('unavailable')
    expect(f.delivered).toEqual([])
    expect(f.queue.list(f.scope)[0]?.buddyId).toBe(other.id)
  })

  it('acknowledges Stop once and keeps queue protection through delayed cleanup', async () => {
    const f = fixture()
    const cleanup = Promise.withResolvers<void>()
    let calls = 0
    f.turns.cancel = async (runId, onAccepted) => {
      calls++
      onAccepted?.()
      await cleanup.promise
      return toPublicRun(f.runs.findById(runId)!, null)
    }
    try {
      const receipt = f.service.cancelRun('run-initial')
      expect(f.service.cancelRun('run-initial')).toBe(receipt)
      expect(await receipt).toMatchObject({ id: 'run-initial', status: 'running' })
      expect(calls).toBe(1)
      expect(f.service.hasPendingOperations).toBe(true)
      const prepared = f.input('B')
      f.turns.prepareStart = async () => ({ prepared, stagedAttachments: { validate: () => {}, bindings: [], commit: async () => {}, rollback: async () => {}, retain: async () => {} } })
      await f.service.enqueue({ draftId: 'draft', expectedRevision: prepared.draft.expectedRevision, requestId: prepared.requestId })
      expect(f.queue.list(f.scope)).toMatchObject([{ id: 'B', state: 'paused' }])
    }
    finally {
      cleanup.resolve()
      await f.service.drain()
    }
    expect(f.service.hasPendingOperations).toBe(false)
    expect(f.queue.list(f.scope)).toMatchObject([{ id: 'B', state: 'paused' }])
  })

  it('pauses old and new inputs before cancellation settles and requires explicit continuation', async () => {
    const f = fixture()
    f.queue.enqueue(f.input('A'))
    const cleanup = Promise.withResolvers<void>()
    f.turns.cancel = async (runId) => {
      expect(f.queue.list(f.scope).map(item => item.state)).toEqual(['paused'])
      f.database.prepare('UPDATE runs SET status = ? WHERE id = ?').run('cancelled', runId)
      await cleanup.promise
      return toPublicRun(f.runs.findById(runId)!, null)
    }
    const cancelling = f.service.cancelRun('run-initial')
    try {
      for (const id of ['B', 'C']) {
        const prepared = f.input(id)
        f.turns.prepareStart = async () => ({ prepared, stagedAttachments: { validate: () => {}, bindings: [], commit: async () => {}, rollback: async () => {}, retain: async () => {} } })
        await f.service.enqueue({ draftId: 'draft', expectedRevision: prepared.draft.expectedRevision, requestId: prepared.requestId })
      }
      f.releaseSlot()
      expect(await f.service.steer(f.target('B'))).toBe('unavailable')
      expect(await f.service.reconcile(f.scope)).toBe(false)
      expect(f.queue.list(f.scope).map(item => [item.id, item.state])).toEqual([['A', 'paused'], ['B', 'paused'], ['C', 'paused']])
      expect(f.launched).toEqual([])
      expect(f.delivered).toEqual([])
    }
    finally {
      cleanup.resolve()
      await cancelling
    }
    await f.continuation.start()
    expect(f.launched).toEqual([])
    expect(await f.service.steer(f.target('B'))).toBe('accepted')
    f.database.prepare('UPDATE runs SET status = ? WHERE id = ?').run('running', 'run-B')
    expect(await f.service.followUp('run-B', f.controller.signal)).toBe(false)
    expect(f.launched).toEqual(['run-B'])
    expect(f.queue.list(f.scope).map(item => [item.id, item.state])).toEqual([['A', 'paused'], ['C', 'paused']])
    expect(f.database.prepare('SELECT id FROM messages ORDER BY rowid').all()).toEqual([{ id: 'initial' }, { id: 'B' }])
  })

  it('does not pause a newer run queue when a stale stop arrives during its cleanup', async () => {
    const f = fixture()
    f.database.exec('UPDATE runs SET status = \'completed\'')
    f.requests.prepare(f.input('new'))
    f.database.exec('UPDATE runs SET status = \'completed\'')
    f.queue.enqueue(f.input('A'))
    await f.service.cancelRun('run-initial')
    expect(f.queue.list(f.scope).map(item => [item.id, item.state])).toEqual([['A', 'waiting']])
  })

  it('withdraws a steering input whose validation crosses the stop request', async () => {
    const f = fixture()
    f.queue.enqueue(f.input('A'))
    const validation = Promise.withResolvers<void>()
    const cleanup = Promise.withResolvers<void>()
    f.validate.mockImplementationOnce(() => validation.promise)
    f.turns.cancel = async (runId) => {
      await cleanup.promise
      return toPublicRun(f.runs.findById(runId)!, null)
    }
    const steering = f.service.steer(f.target('A'))
    await vi.waitFor(() => expect(f.validate).toHaveBeenCalledOnce())
    const cancelling = f.service.cancelRun('run-initial')
    try {
      validation.resolve()
      expect(await steering).toBe('unavailable')
      expect(f.delivered).toEqual([])
      expect(f.queue.list(f.scope)[0]?.state).toBe('paused')
    }
    finally {
      validation.resolve()
      cleanup.resolve()
      await cancelling
    }
  })

  it('preserves inputs after a cancellation failure and releases the continuation guard', async () => {
    const f = fixture()
    f.queue.enqueue(f.input('A'))
    f.turns.cancel = async () => {
      throw new Error('Cancellation failed')
    }
    await expect(f.service.cancelRun('run-initial')).rejects.toThrow('Cancellation failed')
    expect(f.queue.list(f.scope)[0]?.state).toBe('paused')
    expect(await f.service.followUp('run-initial', f.controller.signal)).toBe(false)
    expect(await f.service.steer(f.target('A'))).toBe('accepted')
    expect(f.delivered).toEqual(['steer:A'])
  })

  it('commits queue and message ownership separately and consumes a queued draft only once', async () => {
    const f = fixture()
    const attachments = createAttachmentRepository(f.database)
    attachments.create({ id: 'owned-attachment', conversationId: null, draftId: 'draft', messageId: null, name: 'fixture.txt', mimeType: 'text/plain', sizeBytes: 1, storedPath: '/private/source.txt', createdAt: '2026-09-15T00:00:00.000Z' })
    const prepared = f.input('A')
    prepared.runInput.attachmentIds = ['owned-attachment']
    const binding = { id: 'owned-attachment', sourceAttachmentId: 'owned-attachment', sourceDraftId: 'draft', messageId: prepared.userMessageId, storedPath: '/private/destination.txt', sourceStoredPath: '/private/source.txt', name: 'fixture.txt', sizeBytes: 1, mimeType: 'text/plain', createdAt: prepared.createdAt }
    prepared.attachmentBindings = [binding]
    f.turns.prepareStart = async () => ({ prepared, stagedAttachments: { validate: () => {}, bindings: [binding], commit: async () => {}, rollback: async () => {}, retain: async () => {} } })
    const events: ChatQueueChange[] = []
    f.service.onDidChange(event => events.push(event))
    const input = { requestId: prepared.requestId, draftId: 'draft', expectedRevision: prepared.draft.expectedRevision }
    await f.service.enqueue(input)
    await f.service.enqueue(input)
    expect(events).toHaveLength(1)
    expect(events[0]!.committed).toMatchObject({ attachmentOwnership: { kind: 'queue', attachmentIds: ['owned-attachment'] }, draftReceipt: { sourceRevision: input.expectedRevision } })
    expect(attachments.findById('owned-attachment')).toMatchObject({ draftId: 'A', messageId: null })
    expect(await f.service.followUp('run-initial', f.controller.signal)).toBe(true)
    expect(events[1]!.committed).toMatchObject({ messageId: 'A', attachmentOwnership: { kind: 'message', attachmentIds: ['owned-attachment'] } })
    expect(events[1]!.committed?.draftReceipt).toBeUndefined()
    expect(events[1]!.committed?.commitId).not.toBe(events[0]!.committed?.commitId)
    expect(attachments.findById('owned-attachment')).toMatchObject({ draftId: null, messageId: 'A', conversationId: 'conversation' })
  })

  it('delivers an addressed attachment to the live actor child once without consuming the caller input', async () => {
    const f = fixture()
    const caller = f.buddies.create({ name: 'Caller' })
    f.conversations.addMember({ id: 'conversation', buddyId: caller.id, updatedAt: '2026-10-25T00:00:00.000Z' })
    f.runs.create({ ...f.runs.findById('run-initial')!, id: 'caller', buddyId: caller.id, rootRunId: 'caller', threadId: createThreadBindingRepository(f.database).ensureActor('conversation', caller.id, '2026-10-25T00:00:00.000Z').id, schedulingLane: 'actor' })
    f.database.prepare('UPDATE runs SET execution_kind = \'actor_child\', parent_run_id = \'caller\', root_run_id = \'caller\' WHERE id = \'run-initial\'').run()
    const before = f.runs.findById('caller')
    const attachments = createAttachmentRepository(f.database)
    attachments.create({ id: 'directed-attachment', conversationId: null, draftId: 'draft', messageId: null, name: 'requirements.txt', mimeType: 'text/plain', sizeBytes: 12, storedPath: '/private/source.txt', createdAt: '2026-10-25T00:00:00.000Z' })
    const prepared = { ...f.input('directed-file'), buddyId: 'default', actorIds: ['default'] }
    prepared.runInput.attachmentIds = ['directed-attachment']
    prepared.userMessageContent = { userContent: { ...createBuddyUserContent(), body: [{ type: 'paragraph', content: [{ type: 'actor_ref', actorId: 'default', name: 'Lexora' }, { type: 'text', text: 'Use the attached requirements' }] }] }, resourceSnapshots: [] }
    const binding = { id: 'directed-attachment', sourceAttachmentId: 'directed-attachment', sourceDraftId: 'draft', messageId: prepared.userMessageId, storedPath: '/private/destination.txt', sourceStoredPath: '/private/source.txt', name: 'requirements.txt', sizeBytes: 12, mimeType: 'text/plain', createdAt: prepared.createdAt }
    prepared.attachmentBindings = [binding]
    f.turns.prepareStart = async () => ({ prepared, stagedAttachments: { validate: () => {}, bindings: [binding], commit: async () => {}, rollback: async () => {}, retain: async () => {} } })
    const executions = createExecutionRepository(f.database)
    expect(executions.listAttachments('run-initial')).toEqual([])
    const references: BuddyInputReferenceV1[] = []
    f.runner.steer.mockImplementation((runId, prepare) => {
      expect(runId).toBe('run-initial')
      references.push(prepare())
      return true
    })
    const request = { requestId: prepared.requestId, draftId: 'draft', expectedRevision: prepared.draft.expectedRevision }
    await f.service.enqueue(request)
    await vi.waitFor(() => expect(references).toHaveLength(1))
    await f.service.enqueue(request)
    expect(references).toMatchObject([{ attachmentIds: ['directed-attachment'], messageId: 'directed-file' }])
    expect(executions.listAttachments('run-initial')).toEqual(['directed-attachment'])
    expect(executions.listContext('run-initial').map(material => material.sourceId)).toContain('message:directed-file')
    expect(attachments.findById('directed-attachment')).toMatchObject({ draftId: null, messageId: 'directed-file', conversationId: 'conversation' })
    expect(f.database.prepare('SELECT run_id FROM chat_queue WHERE id = ?').get('directed-file')).toEqual({ run_id: 'run-initial' })
    expect(f.runs.findById('caller')).toEqual(before)
    expect(f.runs.findById('run-directed-file')).toBeNull()
    expect(f.queue.list(f.scope)).toEqual([])
  })

  it('keeps persisted waiting work paused when the owner restarts', async () => {
    const f = fixture(true)
    f.database.exec('UPDATE runs SET status = \'completed\'')
    f.releaseSlot()
    f.continuation.reconcile()
    await f.continuation.start()
    expect(f.queue.list(f.scope)[0]?.state).toBe('paused')
    expect(f.launched).toEqual([])
  })

  it('does not dispatch another branch after an unrelated branch settles', async () => {
    const f = fixture()
    f.queue.enqueue(f.input('A'))
    f.database.exec('UPDATE runs SET status = \'completed\'')
    f.releaseSlot()
    f.settled.fire({ runId: 'run-initial', conversationId: 'conversation', branchId: 'retired-branch', executionId: 'old-execution', cleanup: 'completed', stopping: false })
    await f.continuation.start()
    expect(f.launched).toEqual([])
    f.settle('run-initial')
    await vi.waitFor(() => expect(f.launched).toEqual(['run-A']))
    expect(f.runs.findById('run-A')?.branchId).toBe('branch')
  })

  it('waits for slot release then dispatches one turn batch without repeating draft consumption', async () => {
    const f = fixture()
    f.queue.enqueue(f.input('A'))
    f.database.exec('UPDATE runs SET status = \'completed\'')
    const events: TurnRequestCommit[] = []
    f.requests.onDidCommit(event => events.push(event))
    f.committed.fire({ runId: 'run-initial', type: 'run.completed', sequence: 1, createdAt: new Date().toISOString(), payload: {} })
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(f.launched).toEqual([])
    f.settle('run-initial')
    f.settle('run-initial')
    await vi.waitFor(() => expect(f.launched).toEqual(['run-A']))
    expect(f.database.prepare('SELECT id FROM messages WHERE id = ?').all('A')).toHaveLength(1)
    expect(events.map(event => event.facts.map(fact => fact.kind))).toEqual([['message.created', 'run.queued', 'queue.dispatched']])
  })

  it.each(['new text', 'required skill', 'missing directory'] as const)('checks the original input and the failed SQLite planning step for %s while another actor is running', async (source) => {
    const f = fixture(false, undefined, true)
    const actor = f.buddies.create({ name: 'Available' })
    if (source === 'required skill')
      f.buddies.update({ buddyId: actor.id, expectedRevision: actor.revision, settings: buddySettingsSchema.parse({ ...actor.settings, requiredSkills: ['required-writer'] }) })
    f.conversations.addMember({ id: 'conversation', buddyId: actor.id, updatedAt: '2026-10-25T00:00:00.000Z' })
    const delivery = { mode: 'current' as const, actorId: actor.id, target: null }
    const addressed = (text: string) => ({ ...createBuddyUserContent(), body: [{ type: 'paragraph', content: [{ type: 'actor_ref', actorId: actor.id, name: actor.name }, { type: 'text', text }] }] } as const)
    const eventLog = new SqliteRunEventLog({ database: f.database })
    const requests = new TurnRequestService(f.database, undefined, eventLog, eventLog.transactionWriter)
    const lifecycle = new RunLifecycleService({ repository: f.runs, eventLog })
    const executions = createTestExecutionCoordinator({ database: f.database, eventLog, lifecycle })
    const root = await mkdtemp(join(tmpdir(), 'lexora-queue-planner-'))
    try {
      const paths = new BuddyDataPaths(root)
      const spaces = createSpaceRepository(f.database)
      const skills = new SkillService({ paths, spaces, agentDirectory: join(root, 'agent'), repository: createSkillRepository(f.database) })
      const planner = new BuddyRunExecutionPlanner({
        definitions: f.definitions,
        attachments: { resolveInputReferences: async () => ({ images: [], documents: [] }) },
        commands: createCommandRequestRepository(f.database),
        conversations: f.conversations,
        models: f.providers.executionModels,
        runInputs: f.runInputs,
        runs: f.runs,
        sessions: new BuddySessionBlueprintService({ conversationGrants: { listActive: () => [] }, paths, skills, spaces }),
        skills,
      })
      const prior = await f.actualTurns.refreshQueuedInput({ ...f.input('stale'), delivery, buddyId: actor.id, actorIds: [actor.id], userMessageContent: { userContent: addressed('Stale Skill'), resourceSnapshots: [] } })
      prior.runInput.contextItems = [{ kind: 'skill', value: 'writer', skill: { id: 'writer', name: 'writer', revision: 'old' } }]
      requests.prepare(prior)
      const launcher = new BuddyTurnLauncher({
        executions,
        planner,
        runner: { startTurn: vi.fn(), startCompaction: vi.fn() },
      })
      const failed = await (await launcher.launch('run-stale')).completion
      expect(failed).toMatchObject({ status: 'failed', errorCode: source === 'required skill' ? 'SKILL_NOT_FOUND' : 'SKILL_CHANGED' })
      const events = await eventLog.read(failed.id)
      expect(events.map(event => event.type)).toEqual(['run.queued', 'run.failed'])
      if (source === 'required skill') {
        expect(events[1]!.payload).toEqual({ errorCode: 'SKILL_NOT_FOUND' })
        expect(f.queue.rejectedInput(failed.id)).toBeUndefined()
      }
      else {
        expect(f.queue.rejectedInput(failed.id)).toEqual({ completedAt: failed.completedAt, errorCode: 'SKILL_CHANGED' })
      }
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(Date.parse(failed.completedAt!) + 1000)
      const previous = f.drafts.findById('draft')!
      const text = addressed('New task')
      const content = source === 'missing directory'
        ? { ...text, body: [{ type: 'paragraph', content: [...text.body[0].content, { type: 'resource_ref', resourceId: 'directory' }] }] } as const
        : text
      if (source === 'missing directory')
        f.unavailableDirectoryIds.push('directory')
      const draft = f.drafts.save({ ...previous, expectedRevision: previous.revision, content, now: new Date().toISOString() })
      f.turns.prepareStart = input => f.actualTurns.prepareStart(input)
      f.turns.refreshQueuedInput = input => f.actualTurns.refreshQueuedInput(input)
      f.turns.validatePreparedInput = input => f.actualTurns.validatePreparedInput(input)
      const request = { draftId: draft.draftId, expectedRevision: draft.revision, delivery, requestId: 'fresh-request' }
      const receipt = await f.service.enqueue(request)
      const queued = f.queue.pending(receipt)!
      expect(queueReceiptSchema.parse(receipt)).toEqual(receipt)
      expect(chatQueueItemSchema.parse(f.service.list(f.scope)[0])).toMatchObject({ id: receipt.id })
      expect(f.drafts.findById('draft')!.content).toEqual(createBuddyUserContent())
      if (source === 'missing directory') {
        const [item] = f.queue.list(f.scope)
        expect(isExecutionTextInput(item!.content.userContent)).toBe(true)
        expect(item!.content.resourceSnapshots).toEqual([])
        expect(queued.runInput.prompt).toContain('[UNAVAILABLE#')
        expect(queued.verifiedTextAfterRunId).toBeUndefined()
      }
      if (source === 'new text') {
        expect(queued.verifiedTextAfterRunId).toBe(failed.id)
        const databasePath = join(root, 'reopened.sqlite')
        f.database.prepare('VACUUM INTO ?').run(databasePath)
        const reopened = openBuddySqliteDatabase({ databasePath })
        try {
          const restored = createChatQueueRepository(reopened)
          expect(restored.pending(receipt)).toEqual(queued)
          expect(chatQueueItemSchema.parse(restored.list(f.scope)[0])).toMatchObject({ id: receipt.id })
        }
        finally { reopened.close() }
      }
      await f.continuation.start()
      expect(await f.service.enqueue(request)).toEqual(receipt)
      await f.service.reconcile(f.scope)
      if (source !== 'new text') {
        expect(f.launched).toEqual([])
        expect(f.queue.list(f.scope)).toMatchObject([{ id: receipt.id, state: 'paused' }])
        expect(f.runs.findById(queued.runId)).toBeNull()
        return
      }
      expect(f.launched).toHaveLength(1)
      expect(f.runs.findById(f.launched[0]!)).toMatchObject({ buddyId: actor.id, triggeringMessageId: receipt.id, status: 'queued' })
      expect(f.runs.findById('run-initial')?.status).toBe('running')
      expect(f.runs.findById('run-stale')).toEqual(failed)
      expect(f.queue.list(f.scope)).toEqual([])
      expect(f.delivered).toEqual([])
    }
    finally {
      vi.useRealTimers()
      requests.dispose()
      await lifecycle.dispose()
      await eventLog.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('does not mistake a submitted snapshot for a verified original draft, even with a legacy resource draft ID', async () => {
    const f = commandFixture()
    recordFailure(f, 'SKILL_CHANGED')
    const draft = saveQueueText(f, 'Independent text')
    const drafts = new ComposerDraftService(f.drafts, async () => {})
    f.turns.prepareStart = input => f.actualTurns.prepareStart(input)
    const commands = new ChatInputCommandService({
      actorId: createLocalCommandPrincipal(f.database).actorId,
      database: f.database,
      admission: f.admission,
      drafts,
      turns: f.actualTurns,
      queue: f.service,
      preparedRuns: new PreparedRunCommandService({ database: f.database, sourceInstanceId: 'instance' }),
      compact: { prepare() { throw new Error('Unexpected compaction') } },
      onDispatchError: error => f.errors.push(error),
    })
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-09-15T00:00:01.000Z'))
    try {
      const command = f.command('snapshot', {
        operation: 'enqueue',
        delivery: { mode: 'current', actorId: 'default', target: null },
        input: { inputId: 'input', content: draft.content, scope: draft.scope, executionConfig: draft.executionConfig, modelSelection: draft.modelSelection, legacyResourceDraftId: draft.draftId },
      })
      const accepted = await commands.execute('chat.submitInput', command)
      await commands.waitForDispatches()
      expect(accepted.receipt.decision).toBe('accepted')
      expect(await commands.execute('chat.submitInput', command)).toEqual({ created: false, receipt: accepted.receipt })
      await f.continuation.start()
      expect(f.errors).toEqual([])
      expect(f.queue.list(f.scope)).toMatchObject([{ state: 'paused' }])
      const queued = f.queue.pending(f.queue.list(f.scope)[0]!)!
      expect(queued.draft).toBeNull()
      expect(queued.verifiedTextAfterRunId).toBeUndefined()
      expect(f.drafts.findById('draft')).toEqual(draft)
      expect(f.launched).toEqual([])
    }
    finally {
      vi.useRealTimers()
      await drafts.dispose()
    }
  })

  it.each(['legacy', 'bound', 'next', 'concurrent', 'skill', 'old draft', 'missing evidence', 'different failure'] as const)('keeps %s input paused after a failed plan, but not a new idle request behind it', async (kind) => {
    const f = fixture()
    const idle = { mode: 'current' as const, actorId: 'default', target: null }
    const bound = { mode: 'next' as const, actorId: 'default', target: { runId: 'run-initial', rootRunId: 'run-initial' } }
    recordFailure(f, 'SKILL_CHANGED')
    saveQueueText(f, 'first', kind === 'old draft' ? '2026-09-15T00:00:00.250Z' : undefined)
    const delivery = kind === 'legacy' ? undefined : kind === 'bound' ? bound : kind === 'next' ? { ...idle, mode: 'next' as const } : idle
    const first = { ...f.input('first'), buddyId: 'default', delivery, verifiedTextAfterRunId: 'run-initial' }
    if (kind === 'concurrent')
      first.createdAt = f.runs.findById('run-initial')!.completedAt!
    if (kind === 'skill')
      first.runInput.contextItems = [{ kind: 'skill', value: 'writer' }]
    const item = f.queue.enqueue(first)
    if (kind === 'old draft')
      expect(f.queue.pending(item)!.verifiedTextAfterRunId).toBeUndefined()
    if (kind === 'missing evidence')
      f.database.prepare(`UPDATE chat_queue SET prepared_json = json_remove(prepared_json, '$.verifiedTextAfterRunId') WHERE id = ?`).run(item.id)
    if (kind === 'different failure')
      f.database.prepare(`UPDATE chat_queue SET prepared_json = json_set(prepared_json, '$.verifiedTextAfterRunId', ?) WHERE id = ?`).run('other-run', item.id)
    saveQueueText(f, 'independent')
    await f.service.enqueue(enqueueRequest(f, { ...f.input('independent'), buddyId: 'default', delivery: idle }))
    await f.continuation.start()
    expect(f.queue.list(f.scope)).toMatchObject([{ id: 'first', state: 'paused' }, { id: 'independent', state: 'waiting' }])
    expect(f.launched).toEqual([])
    expect(f.service.cancel(f.target('first'))).toBe(true)
    await f.continuation.start()
    expect(f.launched).toEqual(['run-independent'])
    expect(f.runs.findById('run-first')).toBeNull()
  })

  it.each(['RUN_CANCELLED', 'COMMAND_RESULT_UNKNOWN', 'SESSION_STORAGE_UNAVAILABLE', 'APPROVAL_REQUIRED', 'DIRECTORY_NOT_AUTHORIZED', 'WORKSPACE_IDENTITY_CHANGED', 'WORKSPACE_DIRECTORY_UNAVAILABLE', 'AUTHENTICATION_REQUIRED', 'AGENT_RUN_FAILED', 'RUNTIME_RESTARTED', 'legacy', 'started', 'cleanup', 'stop', 'approval'])('does not auto-dispatch after %s even with a new idle intent', async (cause) => {
    const f = fixture()
    recordFailure(f, cause)
    saveQueueText(f, 'held')
    const delivery = { mode: 'current' as const, actorId: 'default', target: null }
    await f.service.enqueue(enqueueRequest(f, { ...f.input('held'), buddyId: 'default', delivery }))
    await f.continuation.start()
    await f.service.reconcile(f.scope)
    expect(f.queue.list(f.scope)).toMatchObject([{ id: 'held', state: 'paused' }])
    expect(f.launched).toEqual([])
    expect(f.runs.findById('run-held')).toBeNull()
  })

  it('rechecks the failed owner after validation and does not consume the queue if cleanup degrades', async () => {
    const f = fixture()
    recordFailure(f, 'SKILL_CHANGED')
    saveQueueText(f, 'idle')
    f.queue.enqueue({ ...f.input('idle'), buddyId: 'default', delivery: { mode: 'current', actorId: 'default', target: null } })
    f.validate.mockImplementationOnce(async () => {
      f.database.exec('UPDATE execution_state SET cleanup_state = \'degraded\'')
    })
    expect(await f.service.reconcile(f.scope)).toBe(false)
    expect(f.queue.list(f.scope)).toMatchObject([{ id: 'idle', state: 'paused' }])
    expect(f.launched).toEqual([])
  })

  it('does not relaunch a replayed turn receipt or wake the same pending item indefinitely', async () => {
    const f = fixture()
    f.database.exec('UPDATE runs SET status = \'completed\'')
    f.releaseSlot()
    const target = f.queue.enqueue({ ...f.input('collision'), requestId: 'request-initial', requestFingerprint: 'initial' })
    expect(await f.service.reconcile(f.scope)).toBe(false)
    expect(await f.service.reconcile(f.scope)).toBe(false)
    const prepared = await f.service.prepareContinue(target)
    expect(() => f.service.commitContinue(prepared)).toThrow(expect.objectContaining({ code: 'INPUT_DELIVERY_TARGET_UNAVAILABLE' }))
    expect(f.queue.list(f.scope)).toMatchObject([{ id: 'collision', state: 'paused' }])
    expect(f.launched).toEqual([])
    expect(f.runs.findById('run-collision')).toBeNull()
  })

  it('isolates a rejected queued Skill before commit without blocking a different actor or skipping the paused head', async () => {
    const f = fixture()
    const actor = f.buddies.create({ name: 'Available' })
    f.conversations.addMember({ id: 'conversation', buddyId: actor.id, updatedAt: '2026-10-25T00:00:00.000Z' })
    await f.enableDefinitions()
    f.database.exec('UPDATE runs SET status = \'completed\'')
    f.releaseSlot()
    f.queue.enqueue(f.input('stale'))
    f.queue.enqueue(f.input('tail'))
    f.queue.enqueue({ ...f.input('peer'), buddyId: actor.id, actorIds: [actor.id], userMessageContent: {
      userContent: { ...createBuddyUserContent(), body: [{ type: 'paragraph', content: [{ type: 'actor_ref', actorId: actor.id, name: actor.name }, { type: 'text', text: 'Peer task' }] }] },
      resourceSnapshots: [],
    } })
    f.validate.mockRejectedValueOnce(new SkillError('SKILL_CHANGED'))
    f.continuation.reconcile()
    await f.continuation.start()
    await f.service.reconcile(f.scope)
    expect(f.launched).toEqual(['run-peer'])
    expect(f.queue.list(f.scope)).toMatchObject([{ id: 'stale', state: 'paused' }, { id: 'tail', state: 'waiting' }])
    expect(f.runs.findById('run-stale')).toBeNull()
  })

  it('keeps completed work paused after degraded cleanup', async () => {
    const f = fixture()
    f.queue.enqueue(f.input('A'))
    f.database.exec('UPDATE runs SET status = \'completed\'')
    f.settle('run-initial', 'degraded')
    await vi.waitFor(() => expect(f.queue.list(f.scope)[0]?.state).toBe('paused'))
    f.continuation.reconcile()
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(f.launched).toEqual([])
  })

  it.each(['bound', 'legacy'])('pauses %s work after turn cleanup degradation, but allows a later clean source', async (kind) => {
    const f = fixture()
    const enqueue = (id: string, runId: string) => {
      const delivery = { mode: 'next' as const, actorId: 'default', target: { rootRunId: runId, runId } }
      f.queue.enqueue({ ...f.input(id), buddyId: 'default', delivery: kind === 'bound' ? delivery : undefined })
    }
    enqueue('A', 'run-initial')
    f.database.exec('UPDATE runs SET status = \'completed\'; UPDATE execution_state SET phase = \'closed\', cleanup_state = \'degraded\'')
    f.releaseSlot()
    await f.service.reconcile(f.scope)
    expect(f.queue.list(f.scope)).toMatchObject([{ id: 'A', state: 'paused' }])
    expect(f.launched).toEqual([])
    expect(f.queue.cancel(f.target('A'))).toBe(true)
    f.requests.prepare(f.input('new'))
    enqueue('B', 'run-new')
    f.database.exec('UPDATE runs SET status = \'completed\' WHERE id = \'run-new\'; UPDATE execution_state SET phase = \'closed\', cleanup_state = \'clean\' WHERE run_id = \'run-new\'')
    await f.service.reconcile(f.scope)
    expect(f.launched).toEqual(['run-B'])
    expect(f.database.prepare('SELECT cleanup_state FROM execution_state WHERE run_id = ?').get('run-initial')?.cleanup_state).toBe('degraded')
  })

  it('does not pause independent idle work behind a legacy item with degraded cleanup', async () => {
    const f = fixture()
    f.queue.enqueue(f.input('legacy'))
    f.database.exec('UPDATE runs SET status = \'completed\'; UPDATE execution_state SET phase = \'closed\', cleanup_state = \'degraded\'')
    f.releaseSlot()
    f.queue.enqueue({ ...f.input('idle'), buddyId: 'default', delivery: { mode: 'next', actorId: 'default', target: null } })
    await f.service.reconcile(f.scope)
    expect(f.queue.list(f.scope)).toMatchObject([{ id: 'legacy', state: 'paused' }, { id: 'idle', state: 'waiting' }])
    expect(f.launched).toEqual([])
    expect(f.queue.cancel(f.target('legacy'))).toBe(true)
    await f.service.reconcile(f.scope)
    expect(f.launched).toEqual(['run-idle'])
  })

  it('does not start a new run when disposed during continuation validation', async () => {
    const f = fixture()
    f.queue.enqueue(f.input('A'))
    f.database.exec('UPDATE runs SET status = \'completed\'')
    const gate = Promise.withResolvers<void>()
    f.validate.mockImplementationOnce(() => gate.promise)
    f.settle('run-initial')
    await vi.waitFor(() => expect(f.validate).toHaveBeenCalledOnce())
    const stopped = f.continuation.dispose()
    f.service.dispose()
    gate.resolve()
    await stopped
    expect(f.launched).toEqual([])
    expect(f.database.prepare('SELECT id FROM runs').all()).toEqual([{ id: 'run-initial' }])
  })

  it('rechecks durable storage health after asynchronous validation', async () => {
    const f = fixture()
    f.queue.enqueue(f.input('A'))
    f.database.exec('UPDATE runs SET status = \'completed\'')
    const gate = Promise.withResolvers<void>()
    f.validate.mockImplementationOnce(() => gate.promise)
    f.settle('run-initial')
    await vi.waitFor(() => expect(f.validate).toHaveBeenCalledOnce())
    f.eventLog.state = 'failed'
    gate.resolve()
    await f.service.drain()
    expect(f.launched).toEqual([])
    expect(f.database.prepare('SELECT id FROM runs').all()).toEqual([{ id: 'run-initial' }])
  })

  it('serializes in-flight steering B before following up A then C within the same run', async () => {
    const f = fixture()
    for (const id of ['A', 'B', 'C'])
      f.queue.enqueue(f.input(id))
    const gate = Promise.withResolvers<void>()
    f.validate.mockImplementationOnce(() => gate.promise)
    const steering = f.service.steer(f.target('B'))
    await vi.waitFor(() => expect(f.validate).toHaveBeenCalledOnce())
    const following = f.service.followUp('run-initial', f.controller.signal)
    gate.resolve()
    expect(await steering).toBe('accepted')
    expect(await following).toBe(true)
    expect(f.queue.list(f.scope).map(item => item.id)).toEqual(['C'])
    expect(await f.service.followUp('run-initial', f.controller.signal)).toBe(true)
    expect(await f.service.followUp('run-initial', f.controller.signal)).toBe(false)
    expect(f.delivered).toEqual(['steer:B', 'followUp:A', 'followUp:C'])
    expect(f.database.prepare('SELECT id FROM runs').all()).toEqual([{ id: 'run-initial' }])
    expect(f.database.prepare('SELECT id FROM messages ORDER BY rowid').all()).toEqual([
      { id: 'initial' },
      { id: 'B' },
      { id: 'A' },
      { id: 'C' },
    ])
  })

  it('preserves the settlement wake while a steering validation is in flight', async () => {
    const f = fixture()
    for (const id of ['A', 'B', 'C'])
      f.queue.enqueue(f.input(id))
    const gate = Promise.withResolvers<void>()
    f.validate.mockImplementationOnce(() => gate.promise)
    const steering = f.service.steer(f.target('B'))
    await vi.waitFor(() => expect(f.validate).toHaveBeenCalledOnce())
    f.database.exec('UPDATE runs SET status = \'completed\'')
    f.settle('run-initial')
    await new Promise(resolve => setTimeout(resolve, 10))
    gate.resolve()
    expect(await steering).toBe('unavailable')
    await vi.waitFor(() => expect(f.launched).toEqual(['run-A']))
    expect(f.delivered).toEqual([])
    expect(f.queue.list(f.scope).map(item => item.id)).toEqual(['B', 'C'])
  })

  it('does not consume an input after cancellation during async validation', async () => {
    const f = fixture()
    f.queue.enqueue(f.input('A'))
    const gate = Promise.withResolvers<void>()
    f.validate.mockImplementationOnce(() => gate.promise)
    const following = f.service.followUp('run-initial', f.controller.signal)
    await vi.waitFor(() => expect(f.validate).toHaveBeenCalledOnce())
    f.controller.abort()
    gate.resolve()
    expect(await following).toBe(false)
    expect(f.delivered).toEqual([])
    expect(f.database.prepare('SELECT id FROM messages').all()).toEqual([{ id: 'initial' }])
  })

  it.each([
    { from: 'read_only', to: 'full_access', mode: 'steer' },
    { from: 'full_access', to: 'read_only', mode: 'followUp' },
  ] as const)(
    'delivers $mode in the same run after switching permissions from $from to $to',
    async ({ from, to, mode }) => {
      const f = fixture()
      await f.enableDefinitions()
      const initial = resolveBuddyPermissionSettings(from)
      f.setPermissions(initial)
      f.database.prepare('UPDATE runs SET approval_policy = ?, execution_profile = ?').run(initial.approvalPolicy, initial.executionProfile)
      const original = f.runs.findById('run-initial')!
      if (mode === 'followUp')
        f.queue.enqueue(f.input('A'))
      f.setPermissions(resolveBuddyPermissionSettings(to))
      if (mode === 'steer')
        f.queue.enqueue(f.input('A'))
      expect(mode === 'steer' ? await f.service.steer(f.target('A')) : await f.service.followUp('run-initial', f.controller.signal)).toBe(mode === 'steer' ? 'accepted' : true)
      expect(f.delivered).toEqual([`${mode}:A`])
      expect(f.queue.list(f.scope)).toEqual([])
      expect(f.runInputs.findByMessageId('A')?.runId).toBe('run-initial')
      expect(f.runs.findById('run-initial')).toEqual(original)
      expect(f.database.prepare('SELECT id FROM runs').all()).toEqual([{ id: 'run-initial' }])
    },
  )

  it('retains input when permissions change during async steering and accepts a retry under current permissions', async () => {
    const f = fixture()
    await f.enableDefinitions()
    f.queue.enqueue(f.input('A'))
    const gate = Promise.withResolvers<void>()
    f.validate.mockImplementationOnce(() => gate.promise)
    const delivery = f.service.steer(f.target('A'))
    try {
      await vi.waitFor(() => expect(f.validate).toHaveBeenCalledOnce())
      f.setPermissions(resolveBuddyPermissionSettings('read_only'))
    }
    finally { gate.resolve() }
    expect(await delivery).toBe('unavailable')
    expect(f.queue.list(f.scope).map(item => item.id)).toEqual(['A'])
    expect(f.database.prepare('SELECT id FROM messages').all()).toEqual([{ id: 'initial' }])
    expect(await f.service.steer(f.target('A'))).toBe('accepted')
    expect(f.delivered).toEqual(['steer:A'])
    expect(f.runInputs.findByMessageId('A')?.runId).toBe('run-initial')
  })

  it('keeps a queued model change for a new run with its original settings', async () => {
    const f = fixture()
    const input = f.input('A')
    input.model = 'changed'
    f.database.prepare('UPDATE conversations SET approval_policy = ?, execution_profile = ?').run(input.approvalPolicy, input.executionProfile)
    const draft = f.drafts.findById('draft')!
    f.drafts.save({ ...draft, expectedRevision: draft.revision, executionConfig: { approvalPolicy: input.approvalPolicy, executionProfile: input.executionProfile }, now: input.createdAt })
    input.draft.expectedRevision = f.drafts.findById('draft')!.revision
    f.queue.enqueue(input)
    f.queue.enqueue(f.input('C'))
    expect(await f.service.followUp('run-initial', f.controller.signal)).toBe(false)
    expect(f.queue.list(f.scope).map(item => item.id)).toEqual(['A', 'C'])
    f.database.exec('UPDATE runs SET status = \'completed\'')
    f.settle('run-initial')
    await vi.waitFor(() => expect(f.launched).toEqual(['run-A']))
    expect(f.runInputs.findByRunId('run-A')).toMatchObject(input.runInput)
    expect(f.runs.findById('run-A')).toMatchObject({ model: input.model, provider: input.provider, executionProfile: input.executionProfile, approvalPolicy: input.approvalPolicy })
  })

  it.each([
    { mode: 'followUp', executionProfile: 'workspace_write' },
    { mode: 'steer', executionProfile: 'read_only' },
  ] as const)('keeps a review out of an ordinary $executionProfile run during $mode and starts it read-only afterward', async ({ mode, executionProfile }) => {
    const f = fixture()
    f.database.prepare('UPDATE runs SET execution_profile = ?').run(executionProfile)
    f.queue.enqueue({ ...f.input('review'), runExecutionProfile: 'read_only' })
    const accepted = mode === 'followUp'
      ? await f.service.followUp('run-initial', f.controller.signal)
      : await f.service.steer(f.target('review'))
    expect(accepted).toBe(mode === 'steer' ? 'incompatible' : false)
    expect(f.queue.pending(f.target('review'))?.runExecutionProfile).toBe('read_only')
    expect(f.database.prepare('SELECT id FROM messages').all()).toEqual([{ id: 'initial' }])
    f.database.exec('UPDATE runs SET status = \'completed\'')
    f.settle('run-initial')
    await vi.waitFor(() => expect(f.runs.findById('run-review')?.executionProfile).toBe('read_only'))
    expect(f.queue.list(f.scope)).toEqual([])
    expect(f.database.prepare('SELECT execution_profile FROM conversations').get()).toEqual({ execution_profile: 'workspace_write' })
  })

  it('continues reviews in a read-only run but keeps ordinary writable input for a new run', async () => {
    const f = fixture()
    f.database.exec('UPDATE runs SET execution_profile = \'read_only\'')
    f.database.prepare('UPDATE messages SET content_json = ? WHERE id = ?').run(JSON.stringify({ userContent: createBuddyUserContent('/review inspect'), resourceSnapshots: [] }), 'initial')
    f.queue.enqueue({ ...f.input('review'), runExecutionProfile: 'read_only' })
    f.queue.enqueue(f.input('ordinary'))
    expect(await f.service.followUp('run-initial', f.controller.signal)).toBe(true)
    expect(await f.service.followUp('run-initial', f.controller.signal)).toBe(false)
    expect(await f.service.steer(f.target('ordinary'))).toBe('incompatible')
    expect(f.queue.list(f.scope).map(item => item.id)).toEqual(['ordinary'])
    expect(f.database.prepare('SELECT id FROM messages ORDER BY rowid').all()).toEqual([{ id: 'initial' }, { id: 'review' }])
  })

  it.each([
    { fault: 'invalid content', path: '$.userMessageContent.resourceSnapshots', value: null },
    { fault: 'a missing actor ID', path: '$.queueRouting', value: { mode: 'actor' } },
    { fault: 'a non-string actor ID', path: '$.queueRouting', value: { mode: 'actor', actorId: [] } },
  ])('pauses rather than delivering a validated head when a paused tail has $fault', async ({ path, value }) => {
    const f = fixture()
    f.queue.enqueue(f.input('head'))
    f.queue.enqueue(f.input('tail'))
    f.queue.pauseItem(f.target('tail'))
    f.validate.mockImplementationOnce(async () => {
      f.database.prepare(`UPDATE chat_queue SET prepared_json = json_set(prepared_json, ?, json(?)) WHERE id = 'tail'`).run(path, JSON.stringify(value))
    })
    expect(await f.service.followUp('run-initial', f.controller.signal)).toBe(false)
    expect(f.database.prepare('SELECT state FROM chat_queue WHERE id = ?').get('head')).toEqual({ state: 'paused' })
    expect(f.database.prepare('SELECT id FROM messages').all()).toEqual([{ id: 'initial' }])
    expect(f.delivered).toEqual([])
  })

  it('rejects the first missing attachment before a later corrupt input without dispatching a valid head', async () => {
    const f = fixture()
    for (const id of ['head', 'missing', 'corrupt'])
      f.queue.enqueue(f.input(id))
    f.queue.pauseItem(f.target('missing'))
    f.database.exec(`
      UPDATE chat_queue SET prepared_json = json_set(prepared_json, '$.runInput.attachmentIds', json_array('lost')) WHERE id = 'missing';
      UPDATE chat_queue SET prepared_json = json_remove(prepared_json, '$.userMessageContent.userContent') WHERE id = 'corrupt';
      UPDATE runs SET status = 'completed'`)
    f.releaseSlot()
    await expect(f.service.reconcile(f.scope)).rejects.toThrow(TurnRequestAttachmentError)
    expect(f.launched).toEqual([])
    expect(f.database.prepare('SELECT id FROM runs').all()).toEqual([{ id: 'run-initial' }])
  })

  it('pauses validation failures and prevents a paused head from being skipped', async () => {
    const f = fixture()
    for (const id of ['A', 'B'])
      f.queue.enqueue(f.input(id))
    f.validate.mockRejectedValueOnce(new Error('ATTACHMENT_NOT_FOUND'))
    expect(await f.service.followUp('run-initial', f.controller.signal)).toBe(false)
    f.queue.enqueue(f.input('C'))
    expect(await f.service.followUp('run-initial', f.controller.signal)).toBe(false)
    expect(f.queue.list(f.scope).map(item => [item.id, item.state])).toEqual([
      ['A', 'paused'],
      ['B', 'paused'],
      ['C', 'waiting'],
    ])
    expect(await f.service.steer(f.target('B'))).toBe('accepted')
    expect(f.delivered).toEqual(['steer:B'])
  })

  it('retains a rejected native follow-up for a new run without duplicating its product message', async () => {
    const f = fixture()
    f.queue.enqueue(f.input('A'))
    f.runner.followUp.mockReturnValueOnce(false)
    expect(await f.service.followUp('run-initial', f.controller.signal)).toBe(false)
    expect(f.queue.pending(f.target('A'))).not.toBeNull()
    expect(f.database.prepare('SELECT id FROM messages').all()).toEqual([{ id: 'initial' }])
    f.database.exec('UPDATE runs SET status = \'completed\'')
    f.settle('run-initial')
    await vi.waitFor(() => expect(f.launched).toEqual(['run-A']))
    expect(f.database.prepare('SELECT id FROM messages ORDER BY rowid').all()).toEqual([{ id: 'initial' }, { id: 'A' }])
  })
})

describe('conditional queue and stop commands', () => {
  it('replays the committed unknown stop receipt after cleanup later succeeds', async () => {
    const f = commandFixture()
    f.database.exec('UPDATE runs SET status = \'completed\'; UPDATE execution_state SET phase = \'closed\', cleanup_state = \'degraded\'')
    const request = f.command('stop-degraded', { targetServiceInstanceId: 'instance', scope: 'stop_service' })
    const accepted = await f.commands.execute('runtime.stop', request)
    expect(accepted.receipt).toMatchObject({ decision: 'accepted', result: { runIds: [], executionResources: 'unknown' } })
    await f.commands.waitForEffects()
    f.database.exec('UPDATE execution_state SET cleanup_state = \'clean\'')
    expect(await f.commands.execute('runtime.stop', request)).toEqual({ created: false, receipt: accepted.receipt })
    expect(f.stopped).toEqual([[]])
  })

  it('commits a queue withdrawal ahead of a steering preparation and fixes the rejected receipt', async () => {
    const f = commandFixture()
    f.queue.enqueue(f.input('A'))
    const gate = Promise.withResolvers<void>()
    f.validate.mockImplementationOnce(() => gate.promise)
    const intent = { ...f.target('A'), expectedRevision: 0, targetRunId: 'run-initial', expectedRunGeneration: 0 }
    const steering = f.commands.execute('chat.queue.steer', f.command('steer', intent))
    await vi.waitFor(() => expect(f.validate).toHaveBeenCalled())
    const cancelled = await f.commands.execute('chat.queue.cancel', f.command('cancel', { ...f.target('A'), expectedRevision: 0 }))
    expect(cancelled.receipt.decision).toBe('accepted')
    gate.resolve()
    const rejected = await steering
    expect(rejected.receipt).toMatchObject({ decision: 'rejected', errorCode: 'QUEUE_CHANGED' })
    await f.commands.waitForEffects()
    expect(f.database.prepare('SELECT state, revision FROM chat_queue WHERE id = \'A\'').get()).toEqual({ state: 'cancelled', revision: 1 })
    expect(f.database.prepare('SELECT id FROM messages').all()).toEqual([{ id: 'initial' }])
    expect(await f.commands.execute('chat.queue.steer', f.command('steer', intent))).toEqual({ created: false, receipt: rejected.receipt })
    expect(f.launched).toEqual([])
  })

  it.each(['unavailable', 'unknown'] as const)('keeps committed input sent after Pi delivery is %s', async (stage) => {
    const f = commandFixture()
    f.queue.enqueue(f.input('A'))
    f.runner.steer.mockImplementationOnce(() => {
      if (stage === 'unknown')
        throw new Error('Pi delivery interrupted')
      return false
    })
    const request = f.command('steer', { ...f.target('A'), expectedRevision: 0, targetRunId: 'run-initial', expectedRunGeneration: 0 })
    const result = await f.commands.execute('chat.queue.steer', request)
    await f.commands.waitForEffects()
    expect(result.receipt).toMatchObject({ decision: 'accepted', target: { queueId: 'A', runId: 'run-initial' }, result: { deliveryStage: 'committed' } })
    expect(f.database.prepare('SELECT state, revision FROM chat_queue WHERE id = \'A\'').get()).toEqual({ state: 'sent', revision: 1 })
    expect(f.database.prepare('SELECT stage FROM chat_queue_deliveries WHERE queue_id = \'A\'').get()).toEqual({ stage })
    expect(f.database.prepare('SELECT id FROM messages ORDER BY rowid').all()).toEqual([{ id: 'initial' }, { id: 'A' }])
    expect(await f.commands.execute('chat.queue.steer', request)).toEqual({ created: false, receipt: result.receipt })
    expect(f.queue.list(f.scope)).toEqual([])
    expect(f.launched).toEqual([])
  })

  it('continues a paused idle queue once and publishes acceptance before launch', async () => {
    const f = commandFixture()
    f.queue.enqueue(f.input('A'))
    f.queue.pauseItem(f.target('A'))
    f.database.exec('UPDATE runs SET status = \'completed\' WHERE id = \'run-initial\'')
    f.settle('run-initial')
    const request = f.command('continue', { ...f.target('A'), expectedRevision: 1 })
    const result = await f.commands.execute('chat.queue.continue', request)
    await f.commands.waitForEffects()
    expect(result.receipt).toMatchObject({ decision: 'accepted', target: { queueId: 'A', runId: 'run-A' } })
    expect(f.database.prepare('SELECT state, run_id FROM chat_queue WHERE id = ?').get('A')).toEqual({ state: 'sent', run_id: 'run-A' })
    expect(f.launched).toEqual(['run-A'])
    expect(await f.commands.execute('chat.queue.continue', request)).toEqual({ created: false, receipt: result.receipt })
    expect(f.launched).toEqual(['run-A'])
  })

  it('rejects continue when an active run appears during preparation without redirecting to steer', async () => {
    const f = commandFixture()
    f.queue.enqueue(f.input('A'))
    f.queue.pauseItem(f.target('A'))
    f.database.exec('UPDATE runs SET status = \'completed\' WHERE id = \'run-initial\'')
    f.settle('run-initial')
    f.validate.mockImplementationOnce(async () => {
      f.database.exec('UPDATE runs SET status = \'running\' WHERE id = \'run-initial\'')
    })
    const result = await f.commands.execute('chat.queue.continue', f.command('continue', { ...f.target('A'), expectedRevision: 1 }))
    expect(result.receipt).toMatchObject({ decision: 'rejected', errorCode: 'INPUT_DELIVERY_TARGET_UNAVAILABLE' })
    expect(f.queue.pending(f.target('A'))).not.toBeNull()
    expect(f.launched).toEqual([])
    expect(f.delivered).toEqual([])
  })

  it('keeps internal follow-up from delivering a queue version changed during validation', async () => {
    const f = commandFixture()
    f.queue.enqueue(f.input('A'))
    f.validate.mockImplementationOnce(async () => {
      f.queue.pauseItem(f.target('A'))
    })
    expect(await f.service.followUp('run-initial', f.controller.signal)).toBe(false)
    expect(f.database.prepare('SELECT state, revision FROM chat_queue WHERE id = \'A\'').get()).toEqual({ state: 'paused', revision: 1 })
    expect(f.database.prepare('SELECT id FROM messages').all()).toEqual([{ id: 'initial' }])
  })

  it('persists the exact run cancellation before notifying its execution owner', async () => {
    const f = commandFixture()
    const request = f.command('cancel', { runId: 'run-initial', expectedRunGeneration: 0 })
    f.turns.cancel = async (runId) => {
      expect(f.database.isTransaction).toBe(false)
      expect(f.database.prepare('SELECT cancel_requested_at FROM execution_state WHERE run_id = ?').get(runId)?.cancel_requested_at).toBeTypeOf('string')
      expect(f.admission.lookup({ dataGeneration: request.dataGeneration, commandId: request.commandId }).lookup).toBe('decided')
      return toPublicRun(f.runs.findById(runId)!, null)
    }
    const result = await f.commands.execute('chat.cancel', request)
    await f.commands.waitForEffects()
    expect(result.receipt).toMatchObject({ decision: 'accepted', result: { cancelRequested: true, executionResources: 'occupied' } })
    expect(f.runs.findById('run-initial')).toMatchObject({ generation: 1, status: 'running' })
    expect(await f.commands.execute('chat.cancel', request)).toEqual({ created: false, receipt: result.receipt })
    const stale = await f.commands.execute('chat.cancel', { ...request, commandId: 'late-cancel' })
    expect(stale.receipt).toMatchObject({ decision: 'rejected', errorCode: 'SOURCE_CHANGED' })
  })

  it('keeps service-running requests open and persists an instance barrier for stop_service', async () => {
    const f = commandFixture()
    await f.commands.execute('runtime.stop', f.command('keep', { targetServiceInstanceId: 'instance', scope: 'keep_service' }))
    expect(f.database.prepare('SELECT count(*) AS count FROM service_admission_gates').get()).toEqual({ count: 0 })
    f.queue.enqueue(f.input('A'))
    const request = f.command('stop', { targetServiceInstanceId: 'instance', scope: 'stop_service' })
    const stopped = await f.commands.execute('runtime.stop', request)
    await f.commands.waitForEffects()
    expect(stopped.receipt).toMatchObject({ decision: 'accepted', result: { runIds: ['run-initial'], executionResources: 'occupied' } })
    expect(f.stopped).toEqual([['run-initial']])
    expect(f.queue.list(f.scope)).toMatchObject([{ id: 'A', state: 'paused' }])
    await expect(f.commands.execute('chat.queue.cancel', f.command('late-input', { ...f.target('A'), expectedRevision: 1 }))).rejects.toMatchObject({ code: 'SERVICE_STOPPING' })
    expect(await f.commands.execute('runtime.stop', request)).toEqual({ created: false, receipt: stopped.receipt })
    expect(() => f.control!.assertAccepting()).toThrow('SERVICE_STOPPING')
  })
})

describe('public queue control availability', () => {
  const read = async (f: ReturnType<typeof commandFixture>, extra: Record<string, unknown> = {}) => productQueueControlsPageSchema.parse(await new ProductQueueControls(f.database, 'instance', f.service).read(productQueueControlsInputSchema.parse({ ...f.scope, ...extra })))
  const delivery = (mode: 'current' | 'next') => ({ mode, actorId: 'default', target: { rootRunId: 'run-initial', runId: 'run-initial' } })
  const closeSource = (f: ReturnType<typeof commandFixture>) => {
    f.database.exec('UPDATE runs SET status = \'completed\'; UPDATE execution_state SET phase = \'closed\', cleanup_state = \'clean\'')
  }

  it('offers exact compatible live steering without mutating a next intent or accepting a command', async () => {
    const f = commandFixture()
    await f.enableDefinitions()
    f.queue.enqueue({ ...f.input('next'), buddyId: 'default', delivery: delivery('next') })
    const before = f.database.prepare('SELECT total_changes() AS count').get()!.count
    const page = await read(f)
    expect(page.items).toMatchObject([{ id: 'next', revision: '0', delivery: delivery('next'), allowedActions: ['cancel', 'steer'], steerTarget: { runId: 'run-initial', generation: '0' }, blockedReason: null }])
    expect(f.database.prepare('SELECT total_changes() AS count').get()!.count).toBe(before)
    expect(f.delivered).toEqual([])
    expect(f.launched).toEqual([])
    expect(f.database.prepare('SELECT count(*) AS count FROM command_receipts').get()!.count).toBe(0)
    expect(JSON.stringify(page)).not.toMatch(/prepared_json|runInput|attachmentBindings|actorSnapshot/)
  })

  it('allows next continuation only after the bound source closes cleanly and its runtime slot releases', async () => {
    const f = commandFixture()
    f.queue.enqueue({ ...f.input('next'), buddyId: 'default', delivery: delivery('next') })
    f.queue.pauseItem(f.target('next'))
    closeSource(f)
    expect((await read(f)).items[0]).toMatchObject({ allowedActions: ['cancel'], blockedReason: 'busy' })
    f.releaseSlot()
    expect((await read(f)).items[0]).toMatchObject({ allowedActions: ['cancel', 'continue'], steerTarget: null, blockedReason: null })
    f.database.exec('UPDATE execution_state SET cleanup_state = \'degraded\'')
    expect((await read(f)).items[0]?.allowedActions).toEqual(['cancel'])
    expect(f.launched).toEqual([])
  })

  it.each(['closed', 'missing'] as const)('never offers fixed-current continue or steer when its source is %s', async (state) => {
    const f = commandFixture()
    f.queue.enqueue({ ...f.input('current'), buddyId: 'default', delivery: delivery('current') })
    f.queue.pauseItem(f.target('current'))
    closeSource(f)
    f.releaseSlot()
    if (state === 'missing')
      f.database.exec('UPDATE chat_queue SET prepared_json = json_set(prepared_json, \'$.delivery.target.runId\', \'missing-run\') WHERE id = \'current\'')
    const item = (await read(f)).items[0]!
    expect(item).toMatchObject({ allowedActions: ['cancel'], steerTarget: null, blockedReason: 'target_unavailable' })
    const rejected = await f.commands.execute('chat.queue.continue', f.command('continue-invalid', { ...f.target('current'), expectedRevision: Number(item.revision) }))
    expect(rejected.receipt).toMatchObject({ decision: 'rejected', errorCode: 'INPUT_DELIVERY_TARGET_UNAVAILABLE' })
    expect(f.runs.findById('run-current')).toBeNull()
    expect(f.queue.list(f.scope)).toMatchObject([{ id: 'current', state: 'paused' }])
  })

  it('distinguishes a current idle intent from a fixed source and keeps archived tasks cancel-only', async () => {
    const f = commandFixture()
    closeSource(f)
    f.releaseSlot()
    f.queue.enqueue({ ...f.input('idle'), buddyId: 'default', delivery: { mode: 'current', actorId: 'default', target: null } })
    expect((await read(f)).items[0]).toMatchObject({ delivery: { target: null }, allowedActions: ['cancel', 'continue'] })
    f.database.prepare('UPDATE conversations SET archived_at = ? WHERE id = ?').run('2026-11-01T00:00:00.000Z', 'conversation')
    expect((await read(f)).items[0]).toMatchObject({ allowedActions: ['cancel'], blockedReason: 'archived' })
  })

  it('withholds private delivery identities and still allows cancelling an unusable pending input', async () => {
    const f = commandFixture()
    f.queue.enqueue({ ...f.input('invalid'), buddyId: 'default', delivery: delivery('current') })
    f.database.exec('UPDATE runs SET execution_kind = \'npc_child\' WHERE id = \'run-initial\'')
    expect((await read(f)).items[0]).toMatchObject({ delivery: null, allowedActions: ['cancel'], steerTarget: null, blockedReason: 'target_unavailable' })
    const rejectedScope = new ProductQueueControls(f.database, 'instance', f.service).read(productQueueControlsInputSchema.parse({ conversationId: 'conversation', branchId: 'not-owned' }))
    await expect(rejectedScope).rejects.toMatchObject({ code: 'OBJECT_DELETED' })
  })

  it('keeps cancel available when input execution is unavailable but command admission is still open', async () => {
    const f = commandFixture()
    f.queue.enqueue(f.input('cancel-only'))
    f.runner.isStopping = true
    expect((await read(f)).items[0]).toMatchObject({ allowedActions: ['cancel'], blockedReason: 'service_unavailable' })
  })

  it('rechecks run generation, service gates and queue revision after asynchronous input validation', async () => {
    const f = commandFixture()
    f.queue.enqueue({ ...f.input('next'), buddyId: 'default', delivery: delivery('next') })
    f.validate.mockImplementationOnce(async () => {
      f.database.exec('UPDATE runs SET generation = generation + 1 WHERE id = \'run-initial\'')
    })
    expect((await read(f)).items[0]).toMatchObject({ allowedActions: ['cancel'], steerTarget: null, blockedReason: 'target_unavailable' })
    f.validate.mockImplementationOnce(async () => {
      f.queue.cancel(f.target('next'))
    })
    await expect(read(f)).rejects.toMatchObject({ code: 'QUEUE_CHANGED' })
    f.queue.enqueue({ ...f.input('stopped'), buddyId: 'default', delivery: delivery('next') })
    f.database.exec('INSERT INTO service_admission_gates(source_instance_id, stopped_at, command_id) VALUES (\'instance\',\'2026-11-01T00:00:00.000Z\',\'stop\')')
    expect((await read(f)).items[0]).toMatchObject({ allowedActions: [], blockedReason: 'service_unavailable' })
  })

  it('keeps control pagination independent and exposes the read handler to readers without write authority', async () => {
    const f = commandFixture()
    f.queue.enqueue({ ...f.input('first'), buddyId: 'default', delivery: delivery('next') })
    f.queue.enqueue({ ...f.input('second'), buddyId: 'default', delivery: delivery('next') })
    const first = await read(f, { limit: 1 })
    expect(first.items.map(item => item.id)).toEqual(['first'])
    expect(first.nextCursor).toBeTypeOf('string')
    expect((await read(f, { limit: 1, cursor: first.nextCursor })).items.map(item => item.id)).toEqual(['second'])
    const frames: Array<{ result?: unknown, error?: { code: string } }> = []
    const unexpectedDependency = (): never => {
      throw new Error('Queue control reads must not access unrelated command dependencies')
    }
    const commands: BuddyServiceCommands = {
      identity: { dataGeneration: String(f.database.prepare('SELECT data_generation FROM storage_profile').get()!.data_generation), serviceInstanceId: 'instance' },
      admission: f.admission,
      control: f.commands,
      queueControls: new ProductQueueControls(f.database, 'instance', f.service),
      get desktop() { return unexpectedDependency() },
      get input() { return unexpectedDependency() },
      get drafts() { return unexpectedDependency() },
      get metadata() { return unexpectedDependency() },
      get uploads() { return unexpectedDependency() },
      get approvals() { return unexpectedDependency() },
      get questions() { return unexpectedDependency() },
    }
    const handlers = createProductCommandHandlers({ commands, assertOwner: () => {
      throw new Error('Unexpected owner-only access')
    }, allowedActions: new Set(), resolveQuote: () => {
      throw new Error('Unexpected quote')
    } })
    const connection = new ProductConnection({ context: { serviceId: 'service', profileId: 'profile', dataGeneration: 'generation', serviceInstanceId: 'instance', connectionId: 'reader', clientSessionId: 'session', deviceId: 'device', ownerPrincipalId: 'owner', credentialId: 'credential', grantGeneration: '1', role: 'reader' }, assertCurrent: () => {}, phase: () => 'ready', handlers, send: (frame) => {
      frames.push(JSON.parse(frame))
      return true
    }, close: () => {} })
    try {
      await connection.receive(JSON.stringify({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocol: { major: 1, minMinor: 1, maxMinor: 1 }, client: { kind: 'mobile', version: '1' }, supportedContentKinds: [], supportedReviewKinds: [] } }))
      await connection.receive(JSON.stringify({ jsonrpc: '2.0', id: 'controls', method: 'conversations.getQueueControls', params: f.scope }))
      expect(frames.at(-1)?.result).toMatchObject({ items: [{ id: 'first' }, { id: 'second' }] })
      await connection.receive(JSON.stringify({ jsonrpc: '2.0', id: 'cancel', method: 'chat.queue.cancel', params: {} }))
      expect(frames.at(-1)?.error?.code).toBe('NOT_AUTHORIZED')
    }
    finally { connection.close() }
  })
})

function saveQueueText(f: ReturnType<typeof fixture>, text: string, now = '2026-09-15T00:00:00.750Z') {
  const current = f.drafts.findById('draft')!
  return f.drafts.save({ ...current, expectedRevision: current.revision, content: createBuddyUserContent(text), now })
}

function recordFailure(f: ReturnType<typeof fixture>, cause: string) {
  const now = '2026-09-15T00:00:00.500Z'
  const code = ['legacy', 'started', 'cleanup', 'stop', 'approval'].includes(cause) ? 'SKILL_CHANGED' : cause
  const status = cause === 'RUN_CANCELLED' ? 'cancelled' : 'failed'
  f.database.prepare('UPDATE runs SET status = ?, error_code = ?, started_at = ?, completed_at = ? WHERE id = ?').run(status, code, '2026-09-15T00:00:00.000Z', now, 'run-initial')
  f.database.prepare('UPDATE execution_state SET cleanup_state = ?, cancel_requested_at = ? WHERE run_id = ?').run(cause === 'cleanup' ? 'degraded' : 'clean', cause === 'stop' ? now : null, 'run-initial')
  const append = f.database.prepare('INSERT INTO run_events (run_id, sequence, event_type, payload_json, created_at) VALUES (?, ?, ?, ?, ?)')
  if (cause === 'started')
    append.run('run-initial', 1, 'run.started', '{}', now)
  append.run('run-initial', cause === 'started' ? 2 : 1, `run.${status}`, JSON.stringify({ errorCode: code, ...(cause !== 'legacy' ? { failureStage: 'input_validation' } : {}) }), now)
  if (cause === 'approval') {
    f.database.prepare(`INSERT INTO approvals (id, run_id, tool_call_id, kind, status, summary, payload_json, created_at)
      VALUES ('approval', 'run-initial', 'tool', 'command', 'pending', 'Review', '{}', ?)`).run(now)
  }
  f.releaseSlot()
}

function commandFixture() {
  const f = fixture(false, undefined, true)
  f.database.exec('UPDATE execution_state SET phase = \'working\'')
  const admission = new CommandAdmissionService({ database: f.database, principal: createLocalCommandPrincipal(f.database), sourceInstanceId: 'instance' })
  const errors: unknown[] = []
  const stopped: Array<readonly string[]> = []
  const commands = new ChatControlCommandService({ database: f.database, admission, repository: f.control!, queue: f.service, onDispatchError: error => errors.push(error), onServiceStop: (runIds) => {
    stopped.push(runIds)
  } })
  const command = (commandId: string, intent: unknown) => ({ commandId, intent, expectedServiceInstanceId: 'instance', dataGeneration: String(f.database.prepare('SELECT data_generation FROM storage_profile').get()!.data_generation) })
  return { ...f, command, commands, admission, errors, stopped }
}

async function setLiveModel(f: ReturnType<typeof fixture>, selection: ConversationModelSelection, runId?: string) {
  const metadata = new ConversationMetadataService({
    runs: f.runs,
    runInputs: f.runInputs,
    repository: f.conversations,
    resolveModelSelection: value => resolveInteractiveModelSelection(f.providers, value),
    sessions: { invalidateConversation: async () => ({ pending: 0, degraded: 0 }) },
  })
  try {
    await metadata.setModelSelection({ id: 'conversation', actorId: 'default', ...(runId ? { runId } : {}), modelSelection: selection })
  }
  finally {
    await metadata.dispose()
  }
}

function prepareCurrentInput(f: ReturnType<typeof fixture>, id: string, selection: ConversationModelSelection) {
  return f.actualTurns.refreshQueuedInput({
    ...f.input(id),
    buddyId: 'default',
    modelOverride: selection,
    queueRouting: { mode: 'actor', actorId: 'default' },
    delivery: { mode: 'current', actorId: 'default', target: { rootRunId: f.runs.findById('run-initial')!.rootRunId, runId: 'run-initial' } },
  })
}

function enqueueRequest(f: ReturnType<typeof fixture>, prepared: PrepareTurnRequestInput, duringPreparation?: () => Promise<void>) {
  if (!prepared.draft)
    throw new Error('Expected a draft-backed fixture')
  f.turns.prepareStart = async () => {
    await duringPreparation?.()
    return { prepared, stagedAttachments: { validate: () => {}, bindings: [], commit: async () => {}, rollback: async () => {}, retain: async () => {} } }
  }
  return { draftId: prepared.draft.draftId, expectedRevision: prepared.draft.expectedRevision, requestId: prepared.requestId, ...(prepared.delivery ? { delivery: prepared.delivery } : {}) }
}

function fixture(queuedOnStartup = false, availability?: ChatQueueServiceOptions['availability'], candidate = false) {
  const database = (candidate ? openBuddyMigrationCandidate : openBuddyDatabase)({ databasePath: ':memory:' })
  if (candidate)
    database.exec('UPDATE storage_profile SET authority = \'sqlite\', migration_state = \'ready\'')
  const control = candidate ? new ChatControlCommandRepository(database, 'instance') : undefined
  const drafts = createComposerDraftRepository(database)
  drafts.open({ draftId: 'draft', scope: { kind: 'global' }, initialContent: createBuddyUserContent('initial'), initialModelSelection: null, initialExecutionConfig: { approvalPolicy: 'policy', executionProfile: 'workspace_write' }, now: '2026-09-15T00:00:00.000Z' })
  const input = (id: string): PrepareTurnRequestInput & { draft: NonNullable<PrepareTurnRequestInput['draft']> } => ({
    ...drafts.findById('draft')!.executionConfig,
    attachmentBindings: [],
    branchId: 'branch',
    conversationId: 'conversation',
    createdAt: '2026-09-15T00:00:01.000Z',
    draft: { draftId: 'draft', expectedRevision: drafts.findById('draft')!.revision },
    model: 'model',
    provider: 'provider',
    requestId: `request-${id}`,
    requestFingerprint: id,
    runInput: { attachmentIds: [], contextItems: [], prompt: id, reasoning: null, serviceTier: null },
    runId: `run-${id}`,
    spaceId: null,
    title: 'queue',
    userMessageContent: { userContent: createBuddyUserContent(id), resourceSnapshots: [] },
    userMessageId: id,
  })
  const requests = new TurnRequestService(database)
  requests.prepare(input('initial'))
  database.exec('UPDATE runs SET status = \'running\'')
  const queue = createChatQueueRepository(database)
  const runInputs = createRunInputRepository(database)
  const runs = createRunRepository(database)
  const conversations = createConversationRepository(database)
  const setPermissions = (settings: BuddyPermissionSettings) => {
    conversations.setPermissionSettings({ id: 'conversation', ...settings, updatedAt: '2026-10-12T00:00:00.000Z' })
    const draft = drafts.findById('draft')!
    drafts.save({ ...draft, expectedRevision: draft.revision, executionConfig: settings, now: '2026-10-12T00:00:00.000Z' })
  }
  const buddies = createBuddyRepository(database)
  const members = createConversationMemberRepository(database)
  if (queuedOnStartup)
    queue.enqueue(input('A'))
  const delivered: string[] = []
  const deliver = (mode: string) => (_runId: string, prepare: () => BuddyInputReferenceV1) => {
    delivered.push(`${mode}:${prepare().messageId}`)
    return true
  }
  const settled = new Emitter<ExecutionSettled>(() => {})
  let occupied = true
  let cleanupDegraded = false
  const runner = { onDidSettle: settled.event, hasActiveExecution: (_conversationId?: string, actorId?: string) => occupied && (!actorId || actorId === 'default'), hasDegradedCleanup: () => cleanupDegraded, isStopping: false, steer: vi.fn(deliver('steer')), followUp: vi.fn(deliver('followUp')) }
  const validate = vi.fn(async (_input: PrepareTurnRequestInput) => {})
  const launched: string[] = []
  const committed = new Emitter<BuddyRunEvent>(() => {})
  const eventLog: { onDidCommit: RunEventObservation['onDidCommit'], state: RunEventObservation['state'] } = { onDidCommit: committed.event, state: 'open' }
  const turns: ChatQueueServiceOptions['turns'] = {
    cancel: async runId => toPublicRun(runs.findById(runId)!, null),
    prepareStart: async () => {
      throw new Error('Use the persisted fixture')
    },
    validatePreparedInput: validate,
    refreshQueuedInput: async input => input,
  }
  const service = new ChatQueueService({
    control,
    availability,
    getRunPermissionCeiling: (runId) => {
      const run = runs.findById(runId)
      return run?.triggeringMessageId && isReviewUserMessage(conversations.findMessageById(run.triggeringMessageId)?.content) ? 'read_only' : undefined
    },
    queue,
    eventLog,
    requests,
    runs,
    runInputs,
    runner,
    turns,
    launcher: { launch: async (runId) => {
      launched.push(runId)
      return { runId, completion: new Promise<never>(() => {}) }
    } },
  })
  const continuation = new QueueContinuation({ queue: service, runner, runs, eventLog })
  const model = (id: string, provider: string): Model<Api> => ({ api: 'openai-completions', baseUrl: 'https://models.example.test', id, provider, name: id, input: ['text'], reasoning: true, contextWindow: 32000, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })
  const resolveModel = vi.fn(async (input: { modelId: string, providerId: string }) => model(input.modelId, input.providerId))
  const providers: RuntimeModelProvider = { getDefaultModel: async () => ({ modelId: 'model', providerId: 'provider', reasoning: null, serviceTier: null }), executionModels: { resolveAvailable: resolveModel, getServiceTiers: () => [{ id: 'priority', displayName: 'Priority' }] } }
  const definitions = new BuddyDefinitionResolver({ buddies, members, providers })
  const noMaterials = { validate: () => {}, commit: async () => {}, rollback: async () => {}, retain: async () => {} }
  const unavailableDirectoryIds: string[] = []
  const projector = new InputMaterialProjector({ get: vi.fn(), read: vi.fn(), inspect: vi.fn() })
  const actualTurns = new ChatTurnService({
    definitions,
    composerResources: { resolveInput: async () => ({ ...noMaterials, inputs: [], unavailableDirectoryIds }) },
    getDefaultBuddyId: () => 'default',
    conversations,
    conversationLifecycle: { isDeleting: () => false },
    drafts,
    providers,
    runInputs,
    runs,
    spaces: { findById: () => null },
    runner: { cancel: async () => false },
    skills: { materializeForSpace: async () => [] },
    inputValidation: { validate: async () => {} },
    attachments: {
      getInputMetadata: () => [],
      prepareMessageAttachments: async () => ({ ...noMaterials, bindings: [] }),
      preparePrompt: projector.preparePrompt.bind(projector),
    },
    turnLauncher: { launch: async () => { throw new Error('Unused') } },
    turnRequests: createTurnRequestRepository(database),
  })
  const enableDefinitions = async () => {
    const resolved = await definitions.resolve({ buddyId: 'default', kind: 'actor', conversationId: 'conversation' })
    database.prepare('UPDATE runs SET actor_snapshot_json = ?, model = ?, provider = ?, context_window = ?, max_tokens = ? WHERE id = ?').run(JSON.stringify(resolved.definition), resolved.selection.modelId, resolved.selection.providerId, resolved.selection.contextWindow, resolved.selection.maxTokens, 'run-initial')
    turns.refreshQueuedInput = input => actualTurns.refreshQueuedInput(input)
  }
  const settle = (runId: string, cleanup: ExecutionSettled['cleanup'] = 'completed') => {
    occupied = false
    cleanupDegraded = cleanup === 'degraded'
    settled.fire({ runId, conversationId: 'conversation', branchId: 'branch', executionId: runId, cleanup, stopping: false })
  }
  fixtures.push({ database, service, continuation })
  const scope = { conversationId: 'conversation', branchId: 'branch' }
  return { database, control, drafts, queue, input, service, actualTurns, definitions, unavailableDirectoryIds, providers, continuation, settled, settle, committed, eventLog, buddies, members, conversations, setPermissions, enableDefinitions, resolveModel, model, releaseSlot: (cleanup: ExecutionSettled['cleanup'] = 'completed') => {
    occupied = false
    cleanupDegraded = cleanup === 'degraded'
  }, scope, target: (id: string) => ({ ...scope, id }), controller: new AbortController(), validate, delivered, launched, runInputs, runs, runner, requests, turns }
}
