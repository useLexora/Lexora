import type { LexoraDesktopApi } from '@buddy-electron/shared/desktopApi'
import type { BuddyUserMessageContentV1 } from '@buddy-shared/conversation/buddyUserContent'
import type { LocalStartTurnRequest } from '@buddy-shared/conversation/chatApi'
import type { LocalChatQueueItem } from '@buddy-shared/conversation/chatQueueApi'
import type { LocalComposerDraft } from '@buddy-shared/conversation/composerApi'
import type { BuddyComposerResourceAccept } from '@buddy-shared/conversation/composerResource'
import type { LocalConversation, LocalConversationSummary } from '@buddy-shared/conversation/conversationApi'
import type { ConversationHistoryQuery } from '@buddy-shared/conversation/conversationHistoryApi'
import type { LocalExecution } from '@buddy-shared/executions/executionPresentationApi'

import type { UseTaskCapabilityOptions } from '../useTaskCapability'
import { actorThreadId } from '@buddy-shared/conversation/actorThread'
import { ServiceHost } from '@buddy-shared/lifecycle/ServiceHost'
import { formatLocalChatPublicError } from '@buddy-shared/runtime/localChatError'
import { deferred } from '@buddy-tests/deferred'
import { describe, expect, it, vi } from 'vitest'
import { computed, effectScope } from 'vue'
import { createBuddyUserContent } from '../../../../../shared/conversation/buddyUserContent'

import { useDesktopAppState } from '../../../../app/bootstrap/useDesktopAppState'
import { useTaskIndex } from '../task-index/useTaskIndex'
import { useTaskCapability } from '../useTaskCapability'

describe('useTaskCapability', () => {
  it('removes a committed paused input from the queue as soon as history arrives, including after a stale queue refresh', async () => {
    const state = 'paused' as const
    const api = createBranchingDesktopApi()
    const content = { userContent: createBuddyUserContent('Same input'), resourceSnapshots: [] }
    const queued: LocalChatQueueItem[] = ['delivered', 'waiting', 'paused'].map(id => ({
      id,
      buddyId: 'default',
      conversationId: 'conversation-1',
      branchId: 'branch-root',
      state: id === 'delivered' ? state : id === 'paused' ? 'paused' : 'waiting',
      content,
      attachments: [],
      createdAt: '2026-08-20T00:00:00.000Z',
    }))
    api.localChat.chat.listQueue = vi.fn(async () => [...queued])
    api.localChat.chat.steerQueued = vi.fn(async () => 'unavailable' as const)
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const scope = effectScope()
    const chat = scope.run(() => createTestTask(api, { conversationId: 'conversation-1', branchId: 'branch-root', spaceId: null }))!
    try {
      await chat.initialize()
      await vi.waitFor(() => expect(itemIds(chat.workspace.execution.queuedMessages.value)).toEqual(['delivered', 'waiting', 'paused']))
      const timeline = await api.localChat.conversations.listTimeline({ conversationId: 'conversation-1', branchId: 'branch-root' })
      vi.mocked(api.localChat.conversations.listTimeline).mockResolvedValue({
        ...timeline,
        items: [...timeline.items, { ...message('delivered', 'user', 'branch-root'), kind: 'message', content, createdAt: queued[0]!.createdAt }],
      })
      for (const [listener] of vi.mocked(api.localChat.conversations.onTimelineChanged).mock.calls)
        listener({ sourceId: '00000000-0000-4000-8000-000000000001', revision: 1, conversationId: 'conversation-1', branchId: 'branch-root' })
      const messageIds = () => {
        const messages: readonly { id: string }[] = chat.workspace.transcript.messages.value
        return messages.map(message => message.id)
      }
      await vi.waitFor(() => expect(messageIds().filter(id => id === 'delivered')).toHaveLength(1))
      expect(itemIds(chat.workspace.execution.queuedMessages.value)).toEqual(['waiting', 'paused'])
      await chat.workspace.execution.steerQueuedMessage('waiting')
      expect(itemIds(chat.workspace.execution.queuedMessages.value)).toEqual(['waiting', 'paused'])
      expect(messageIds()).not.toContain('waiting')
      expect(messageIds()).not.toContain('paused')
    }
    finally {
      chat.dispose()
      scope.stop()
    }
  })

  it('binds current actor-child context to the execution instead of the actors public history', async () => {
    const api = createBranchingDesktopApi()
    const publicRun = { ...queuedRun(), id: 'public-run', branchId: 'branch-root', status: 'completed' as const }
    const timeline = await api.localChat.conversations.listTimeline({ conversationId: 'conversation-1', branchId: 'branch-root' })
    vi.mocked(api.localChat.conversations.listTimeline).mockResolvedValue({
      ...timeline,
      runs: [publicRun],
      runEvents: [{
        runId: publicRun.id,
        sequence: 1,
        type: 'context.usage.updated',
        createdAt: '2026-08-19T00:00:00.000Z',
        payload: { model: 'model-1', provider: 'provider-1', totalTokens: 900, messageTokens: 900, mcpTokens: 0, skillTokens: 0, systemPromptTokens: 0, toolTokens: 0 },
      }],
    })
    const models = await api.localChat.providers.listModels()
    vi.mocked(api.localChat.providers.listModels).mockResolvedValue(models.map(model => ({ ...model, type: 'chat', sourceType: 'chat', typeOverride: null })))
    const actors = installActorChild(api)
    let ready = false
    vi.mocked(api.localChat.context.getUsageSnapshot).mockImplementation(async (input) => {
      const identity = { modelId: 'model-1', providerId: 'provider-1', contextWindow: 4096, createdAt: '2026-08-20T00:00:00.000Z' }
      if (input.runId && !ready)
        return { ...identity, status: 'pending' as const, reason: 'unavailable' as const }
      const tokens = input.runId ? 200 : 900
      return { ...identity, status: 'ready' as const, totalTokens: tokens, messageTokens: tokens, mcpTokens: 0, skillTokens: 0, systemPromptTokens: 0, toolTokens: 0 }
    })
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const scope = effectScope()
    const chat = scope.run(() => createTestTask(api, { conversationId: 'conversation-1', branchId: 'branch-root', spaceId: null }))!
    try {
      await chat.initialize()
      await vi.waitFor(() => expect(chat.workspace.execution.inputExecution.value?.runId).toBe(actors.child.runId))
      await vi.waitFor(() => expect(chat.workspace.composer.contextUsage.value).toMatchObject({ status: 'pending', totalTokens: null }))
      await vi.waitUntil(() => vi.mocked(api.localChat.context.getUsageSnapshot).mock.calls.length > 0)
      expect(vi.mocked(api.localChat.context.getUsageSnapshot).mock.calls.at(-1)?.[0]).toMatchObject({
        actorId: 'default',
        runId: actors.child.runId,
        conversationId: 'conversation-1',
        branchId: 'branch-root',
      })
      ready = true
      actors.child = { ...actors.child, updatedAt: '2026-08-21T00:00:00.000Z' }
      await chat.workspace.executionTree.refresh()
      await vi.waitFor(() => expect(chat.workspace.composer.contextUsage.value).toMatchObject({ status: 'ready', totalTokens: 200 }))
    }
    finally {
      chat.dispose()
      scope.stop()
    }
  })

  it.each(['ancestor', 'isolated', 'legacy', 'current'] as const)('scopes idle context events to the active branch and actor thread: %s', async (source) => {
    const api = createBranchingDesktopApi()
    const branches = await api.localChat.conversations.listBranches('conversation-1')
    vi.mocked(api.localChat.conversations.listBranches).mockResolvedValue([...branches, branch('branch-edited', 'branch-root', 'assistant-1', '2026-08-15T00:00:00.000Z')])
    await api.localChat.conversations.activateBranch({ conversationId: 'conversation-1', branchId: 'branch-edited' })
    const models = await api.localChat.providers.listModels()
    vi.mocked(api.localChat.providers.listModels).mockResolvedValue(models.map(model => ({ ...model, type: 'chat', sourceType: 'chat', typeOverride: null })))
    const run = { ...queuedRun(), id: 'run-assistant-1', branchId: source === 'ancestor' ? 'branch-root' : 'branch-edited', status: 'completed' as const, completedAt: '2026-08-19T00:00:03.000Z' }
    const execution: LocalExecution = {
      runId: run.id,
      threadId: source === 'isolated' ? 'isolated-thread' : actorThreadId(run.conversationId, run.buddyId, source === 'legacy' ? undefined : run.branchId),
      rootRunId: run.id,
      parentRunId: null,
      buddyId: run.buddyId,
      buddyName: 'Actor',
      ordinal: null,
      kind: 'root',
      phase: 'closed',
      status: run.status,
      startedAt: run.startedAt,
      completedAt: run.completedAt,
      updatedAt: run.completedAt,
      progress: null,
      toolCount: 0,
      usage: null,
      stopping: false,
      task: 'Earlier work',
      waitingFor: null,
      activeChildren: 0,
      canCancel: false,
      canSend: false,
      canAnswer: false,
      cleanup: 'clean',
      errorCode: null,
      affectedResources: [],
      questions: [],
    }
    api.localChat.executions.list = async () => [execution]
    api.localChat.executions.inputs = async () => ({ inputs: [], nextOffset: null })
    vi.mocked(api.localChat.context.getUsageSnapshot).mockResolvedValue({ modelId: 'model-1', providerId: 'provider-1', contextWindow: 4096, createdAt: '2026-08-20T00:00:00.000Z', status: 'ready', totalTokens: 100, messageTokens: 100, mcpTokens: 0, skillTokens: 0, systemPromptTokens: 0, toolTokens: 0 })
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const scope = effectScope()
    const chat = scope.run(() => createTestTask(api, { conversationId: 'conversation-1', branchId: 'branch-edited', spaceId: null }))!
    try {
      await chat.initialize()
      await vi.waitFor(() => {
        expect(chat.workspace.executionTree.records.value).toHaveLength(1)
        expect(chat.workspace.composer.contextUsage.value).toMatchObject({ status: 'ready', totalTokens: 100 })
      })
      const timeline = await api.localChat.conversations.listTimeline({ conversationId: 'conversation-1', branchId: 'branch-edited' })
      vi.mocked(api.localChat.conversations.listTimeline).mockResolvedValue({
        ...timeline,
        runs: [run],
        runEvents: [
          { runId: run.id, sequence: 1, type: 'context.compaction.completed', createdAt: '2026-08-19T00:00:01.000Z', payload: {} },
          { runId: run.id, sequence: 2, type: 'context.usage.updated', createdAt: '2026-08-19T00:00:02.000Z', payload: { model: 'model-1', provider: 'provider-1', totalTokens: 900, messageTokens: 900, mcpTokens: 0, skillTokens: 0, systemPromptTokens: 0, toolTokens: 0 } },
        ],
      })
      for (const [listener] of vi.mocked(api.localChat.conversations.onTimelineChanged).mock.calls)
        listener({ sourceId: '00000000-0000-4000-8000-000000000001', revision: 1, conversationId: 'conversation-1', branchId: 'branch-edited' })
      await vi.waitFor(() => expect(chat.workspace.transcript.runSignalEvents.value).toHaveLength(2))
      expect(chat.workspace.composer.contextUsage.value).toMatchObject({ status: 'ready', totalTokens: source === 'current' ? 900 : 100 })
      if (source === 'legacy') {
        await chat.refreshRuntimeDependentState()
        expect(chat.workspace.session.activeBranchId.value).toBe('branch-edited')
        expect(chat.workspace.executionTree.records.value).toContainEqual(expect.objectContaining({ runId: run.id, threadId: actorThreadId(run.conversationId, run.buddyId) }))
        expect(chat.workspace.transcript.runs.value).toContainEqual(expect.objectContaining({ id: run.id, status: 'completed' }))
        expect(itemIds(chat.workspace.transcript.messages.value)).toEqual(itemIds(timeline.items.filter(item => item.kind === 'message')))
        expect(vi.mocked(api.localChat.context.getUsageSnapshot).mock.lastCall?.[0]).toMatchObject({ conversationId: run.conversationId, branchId: 'branch-edited' })
        expect(chat.workspace.composer.contextUsage.value).toMatchObject({ status: 'ready', totalTokens: 100 })
      }
    }
    finally {
      chat.dispose()
      scope.stop()
    }
  })

  it('invalidates idle context when maintenance compacts its thread', async () => {
    const api = createBranchingDesktopApi()
    const timeline = await api.localChat.conversations.listTimeline({ conversationId: 'conversation-1', branchId: 'branch-root' })
    const models = await api.localChat.providers.listModels()
    vi.mocked(api.localChat.providers.listModels).mockResolvedValue(models.map(model => ({ ...model, type: 'chat', sourceType: 'chat', typeOverride: null })))
    let compacted = false
    vi.mocked(api.localChat.conversations.listTimeline).mockImplementation(async () => ({
      ...timeline,
      runs: compacted ? [{ ...queuedRun(), id: 'maintenance', branchId: 'branch-root', purpose: 'conversation.compaction', status: 'completed', completedAt: '2026-08-20T00:00:00.000Z' }] : [],
      runEvents: compacted ? [{ runId: 'maintenance', sequence: 2, type: 'context.compaction.completed', createdAt: '2026-08-20T00:00:00.000Z', payload: {} }] : [],
    }))
    vi.mocked(api.localChat.context.getUsageSnapshot).mockImplementation(async () => {
      const identity = { modelId: 'model-1', providerId: 'provider-1', contextWindow: 4096, createdAt: '2026-08-20T00:00:01.000Z' }
      return compacted
        ? { ...identity, status: 'pending', reason: 'compaction' }
        : { ...identity, status: 'ready', totalTokens: 100, messageTokens: 100, mcpTokens: 0, skillTokens: 0, systemPromptTokens: 0, toolTokens: 0 }
    })
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const scope = effectScope()
    const chat = scope.run(() => createTestTask(api, { conversationId: 'conversation-1', branchId: 'branch-root', spaceId: null }))!
    try {
      await chat.initialize()
      await vi.waitFor(() => expect(chat.workspace.composer.contextUsage.value).toMatchObject({ status: 'ready', totalTokens: 100 }))
      compacted = true
      for (const [listener] of vi.mocked(api.localChat.conversations.onTimelineChanged).mock.calls)
        listener({ sourceId: '00000000-0000-4000-8000-000000000001', revision: 1, conversationId: 'conversation-1', branchId: 'branch-root' })
      await vi.waitFor(() => expect(chat.workspace.composer.contextUsage.value).toMatchObject({ status: 'pending', totalTokens: null }))
    }
    finally {
      chat.dispose()
      scope.stop()
    }
  })

  it('binds composer stopping to the chosen actor while other active actors keep branch mutation disabled', async () => {
    const api = createBranchingDesktopApi()
    const main = { ...queuedRun(), id: 'main-active', branchId: 'branch-root' }
    const peer = { ...main, id: 'peer-active', buddyId: 'peer' }
    const timeline = await api.localChat.conversations.listTimeline({ conversationId: 'conversation-1', branchId: 'branch-root' })
    vi.mocked(api.localChat.conversations.listTimeline).mockResolvedValue({ ...timeline, runs: [peer, main] })
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const scope = effectScope()
    const chat = scope.run(() => createTestTask(api, { conversationId: 'conversation-1', branchId: 'branch-root', spaceId: null }))!
    await chat.initialize()
    expect(chat.workspace.execution.activeRun.value?.id).toBe(main.id)
    const current = chat.session.activeTask.value!
    const listeners = vi.mocked(api.localChat.conversations.onChanged).mock.calls.map(call => call[0])
    for (const listener of listeners) listener({ ...current, buddyId: 'peer' })
    expect(chat.workspace.execution.activeRun.value?.id).toBe(peer.id)
    vi.mocked(api.localChat.chat.cancel).mockResolvedValue({ ...peer, status: 'cancelled' })
    await chat.workspace.execution.cancelActiveRun()
    expect(api.localChat.chat.cancel).toHaveBeenCalledWith(peer.id)
    expect(chat.workspace.execution.activeRun.value).toBeNull()
    expect(chat.workspace.execution.canMutateBranch.value).toBe(false)
    chat.dispose()
    scope.stop()
  })

  it.each(['current', 'closing', 'navigated'] as const)('keeps a pending stop bound to one actor child and scopes late cancellation failures: %s', async (state) => {
    const api = createBranchingDesktopApi()
    const { child } = installActorChild(api)
    const pending = deferred<{ cancelled: boolean }>()
    api.localChat.executions.cancel = vi.fn(() => pending.promise)
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const scope = effectScope()
    const chat = scope.run(() => createTestTask(api, { conversationId: 'conversation-1', branchId: 'branch-root', spaceId: null }))!
    try {
      await chat.initialize()
      const { execution, status } = chat.workspace
      await vi.waitUntil(() => execution.inputExecution.value?.runId === child.runId)
      const stop = execution.cancelActiveRun()
      const repeated = execution.cancelActiveRun()
      expect(execution.stoppingRunId.value).toBe(child.runId)
      expect(vi.mocked(api.localChat.executions.cancel).mock.calls).toEqual([[
        { conversationId: 'conversation-1', branchId: 'branch-root', rootRunId: child.rootRunId, runId: child.runId },
      ]])
      if (state === 'closing')
        expect(await chat.prepareClose()).toBe(true)
      if (state === 'navigated') {
        await chat.session.startTask(null)
        expect(execution.stoppingRunId.value).toBeNull()
      }
      status.dismissError()
      pending.reject(new Error('STOP_FAILED'))
      await Promise.all([stop, repeated])
      expect(execution.stoppingRunId.value).toBeNull()
      expect(Boolean(status.errorMessage.value)).toBe(state === 'current')
    }
    finally {
      chat.dispose()
      scope.stop()
    }
  })

  it('updates the loaded conversation scope after a move without replacing its composer draft', async () => {
    const api = createBranchingDesktopApi()
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const chat = createTestTask(api, { conversationId: 'conversation-1', branchId: 'branch-root', spaceId: null })
    await chat.initialize()
    chat.workspace.composer.updateComposerContent('Unsent work', { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Unsent work' }] }] })
    await chat.flushDrafts()
    const draftId = chat.workspace.composer.draftId.value
    const current = chat.session.activeTask.value!
    const listeners = vi.mocked(api.localChat.conversations.onChanged).mock.calls.map(call => call[0])
    for (const listener of listeners)
      listener({ ...current, spaceId: 'target-space' })
    expect(chat.session.spaceId.value).toBe('target-space')
    expect(chat.session.activeTask.value?.spaceId).toBe('target-space')
    expect(chat.workspace.composer.draftId.value).toBe(draftId)
    expect(JSON.stringify(chat.workspace.composer.composerContent.value)).toContain('Unsent work')
    chat.dispose()
  })

  it('loads conversation content while input restores even when branch loading fails', async () => {
    const api = createBranchingDesktopApi()
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const gate = deferred<void>()
    const open = vi.mocked(api.localChat.composerDrafts.open).getMockImplementation()!
    vi.mocked(api.localChat.composerDrafts.open).mockImplementation(async (input) => {
      await gate.promise
      return open(input)
    })
    vi.mocked(api.localChat.conversations.listBranches).mockRejectedValue(new Error('BRANCH_READ_FAILED'))
    const scope = effectScope()
    const chat = scope.run(() => createTestTask(api, { conversationId: 'conversation-1', branchId: 'branch-root', spaceId: null }))!
    let completed = false
    const initialization = chat.initialize('reading').then(() => {
      completed = true
    })
    try {
      await vi.waitFor(() => {
        const messages: readonly { id: string }[] = chat.workspace.transcript.messages.value
        expect(messages.map(message => message.id)).toEqual(['user-1', 'assistant-1', 'user-2', 'assistant-2'])
      })
      expect(chat.workspace.restoration.state.value).toBe('restoring')
      expect(completed).toBe(true)
      expect(chat.workspace.status.isLoading.value).toBe(false)
      chat.workspace.composer.updateComposerContent('pending', null)
      expect(chat.workspace.composer.hasUnsentContent.value).toBe(false)
    }
    finally {
      gate.resolve()
      await initialization
      chat.dispose()
      scope.stop()
    }
  })

  it('reloads the transcript across a runtime restart even when the draft still fails to restore', async () => {
    const api = createBranchingDesktopApi()
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    vi.mocked(api.localChat.composerDrafts.open).mockRejectedValue(new Error('DRAFT_UNAVAILABLE'))
    const scope = effectScope()
    const chat = scope.run(() => createTestTask(api, { conversationId: 'conversation-1', branchId: 'branch-root', spaceId: null }))!
    try {
      await chat.initialize()
      expect(chat.workspace.restoration.state.value).toBe('failed')
      await chat.refreshRuntimeDependentState(true)
      expect(chat.workspace.restoration.state.value).toBe('failed')
      expect(chat.workspace.status.isLoading.value).toBe(false)
      expect(chat.workspace.status.conversationLoadFailed.value).toBe(false)
      expect(itemIds(chat.workspace.transcript.messages.value)).toEqual(['user-1', 'assistant-1', 'user-2', 'assistant-2'])
    }
    finally {
      chat.dispose()
      scope.stop()
    }
  })

  it('does not let an earlier runtime reload block or fail the next generation of the same task', async () => {
    const api = createBranchingDesktopApi()
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const scope = effectScope()
    const chat = scope.run(() => createTestTask(api, { conversationId: 'conversation-1', branchId: 'branch-root', spaceId: null }))!
    const gate = deferred<void>()
    try {
      await chat.initialize()
      vi.mocked(api.localChat.conversations.listTimeline).mockImplementationOnce(async () => {
        await gate.promise
        throw new Error('OLD_RUNTIME_OFFLINE')
      })
      const previous = chat.refreshRuntimeDependentState(true)
      expect(chat.workspace.status.isLoading.value).toBe(true)
      await chat.refreshRuntimeDependentState(true)
      expect(chat.workspace.status.isLoading.value).toBe(false)
      gate.resolve()
      await previous
      expect(chat.workspace.status.conversationLoadFailed.value).toBe(false)
      expect(chat.workspace.status.errorMessage.value).toBeNull()
      expect(itemIds(chat.workspace.transcript.messages.value)).toEqual(['user-1', 'assistant-1', 'user-2', 'assistant-2'])
    }
    finally {
      gate.resolve()
      chat.dispose()
      scope.stop()
    }
  })

  it('offers a local retry after restart fails to read the first page without losing unsent input', async () => {
    const api = createBranchingDesktopApi()
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const scope = effectScope()
    const chat = scope.run(() => createTestTask(api, { conversationId: 'conversation-1', branchId: 'branch-root', spaceId: null }))!
    const { status, composer, transcript } = chat.workspace
    try {
      await chat.initialize()
      composer.updateComposerContent('local input', null)
      vi.mocked(api.localChat.conversations.listTimeline).mockRejectedValueOnce(new Error('TIMELINE_UNAVAILABLE'))
      await chat.refreshRuntimeDependentState(true)
      expect(status.isLoading.value).toBe(false)
      expect(status.conversationLoadFailed.value).toBe(true)
      expect(transcript.messages.value).toEqual([])
      await status.retryConversation()
      expect(status.conversationLoadFailed.value).toBe(false)
      expect(status.isLoading.value).toBe(false)
      expect(itemIds(transcript.messages.value)).toEqual(['user-1', 'assistant-1', 'user-2', 'assistant-2'])
      expect(composer.draft.value).toBe('local input')
    }
    finally {
      chat.dispose()
      scope.stop()
    }
  })

  it('restores saved attachments when the new-task pane keeps the same draft identity', async () => {
    const api = createDesktopApi()
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const draftId = 'stable-new-task'
    const resource = { draftId, resourceId: 'saved-resource', state: 'ready' as const, kind: 'text' as const, attachmentId: 'saved-attachment', name: 'notes.txt', mimeType: 'text/plain', sizeBytes: 10, previewUrl: null }
    await api.localChat.composerDrafts.open({ draftId, scope: { kind: 'task', draftId, spaceId: null }, initialContent: { ...createBuddyUserContent('Saved input'), panelResourceIds: [resource.resourceId] }, initialExecutionConfig: { approvalPolicy: 'policy', executionProfile: 'workspace_write' }, initialModelSelection: null })
    vi.mocked(api.localChat.composerResources.list).mockResolvedValue([resource])
    const chat = createTestTask(api, { draftKey: draftId, conversationId: null, branchId: null, spaceId: null })
    await chat.initialize()
    expect(chat.workspace.composer.draftId.value).toBe(draftId)
    await vi.waitFor(() => expect(chat.workspace.composer.resources.value.map(entry => entry.resource)).toEqual([resource]))
    expect(await chat.flushDrafts()).toBe(true)
    expect((await api.localChat.composerDrafts.get(draftId)).content.panelResourceIds).toEqual([resource.resourceId])
    chat.dispose()
  })

  it('waits for the first submission receipt before closing and unlocks input when closing is cancelled', async () => {
    const api = createDesktopApi()
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const chat = createTestTask(api)
    await chat.initialize()
    chat.workspace.composer.updateComposerContent('Keep this input', null)
    const original = api.localChat.chat.startTurn.getMockImplementation() as LexoraDesktopApi['localChat']['chat']['startTurn']
    const gate = deferred<void>()
    vi.mocked(api.localChat.chat.startTurn).mockImplementation(async (input) => {
      await gate.promise
      return original(input)
    })
    const sending = chat.workspace.execution.send('Keep this input')
    await vi.waitFor(() => expect(chat.workspace.execution.isSending.value).toBe(true))
    const closing = chat.prepareClose()
    expect(chat.workspace.status.isClosing.value).toBe(true)
    expect(chat.workspace.execution.canSend.value).toBe(false)
    gate.resolve()
    expect(await sending).toBe(true)
    expect(await closing).toBe(true)
    expect(chat.workspace.session.activeConversationId.value).toBe('conversation-1')
    expect(chat.workspace.execution.activeRun.value?.id).toBe('run-1')
    expect(chat.workspace.composer.draft.value).toBe('')
    chat.cancelClose()
    chat.workspace.composer.updateComposerContent('Input after cancellation', null)
    expect(chat.workspace.status.isClosing.value).toBe(false)
    expect(await chat.flushDrafts()).toBe(true)
    expect((await api.localChat.composerDrafts.get(chat.workspace.composer.draftId.value)).content).toEqual(createBuddyUserContent('Input after cancellation'))
    chat.dispose()
  })

  it('unlocks after a failed save and rechecks pending edit recovery across close and cancellation', async () => {
    const api = createBranchingDesktopApi()
    const drafts = api.localChat.composerDrafts
    const branch = { conversationId: 'conversation-1', branchId: 'branch-root' }
    const target = { ...branch, userMessageId: 'user-2', draftId: 'saved-edit', revision: '0' }
    const edit = await drafts.open({
      draftId: target.draftId,
      scope: { ...branch, kind: 'message_edit', userMessageId: target.userMessageId },
      initialContent: createBuddyUserContent('Recovered edit'),
      initialExecutionConfig: { approvalPolicy: 'policy', executionProfile: 'workspace_write' },
      initialModelSelection: null,
    })
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const scope = effectScope()
    const chat = scope.run(() => createTestTask(api, { ...branch, spaceId: null }))!
    try {
      await chat.initialize()
      const { composer, execution, restoration, status } = chat.workspace
      const draftId = composer.draftId.value
      composer.updateComposerContent('Unconfirmed', null)
      vi.mocked(drafts.save).mockRejectedValueOnce(new Error('SAVE_FAILED'))
      expect(await chat.prepareClose()).toBe(false)
      expect(status.isClosing.value).toBe(false)
      expect(composer.draft.value).toBe('Unconfirmed')
      expect(execution.canSend.value).toBe(true)
      composer.updateComposerContent('Revised after failure', null)
      const read = deferred<LocalComposerDraft>()
      vi.mocked(drafts.get).mockReturnValueOnce(read.promise)
      const opening = restoration.openSavedEdit(target, () => true)
      await vi.waitUntil(() => vi.mocked(drafts.get).mock.calls.some(([id]) => id === target.draftId))
      expect(await chat.prepareClose()).toBe(true)
      read.resolve(edit)
      expect(await opening).toBe(false)
      expect(execution.canSend.value).toBe(false)
      expect(composer.draftId.value).toBe(draftId)
      expect((await drafts.get(draftId)).content).toEqual(createBuddyUserContent('Revised after failure'))
      chat.cancelClose()
      expect(await restoration.openSavedEdit(target, () => true)).toBe(true)
      expect(composer.draft.value).toBe('Recovered edit')
    }
    finally {
      chat.dispose()
      scope.stop()
    }
  })

  it('keeps concurrent closes pending through file selection, draft save and import, then releases resource notices', async () => {
    const api = createDesktopApi()
    const resources = api.localChat.composerResources
    const listeners = new Set<Parameters<typeof resources.onChanged>[0]>()
    resources.onChanged = (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
    const picked = deferred<Awaited<ReturnType<typeof resources.selectFiles>>>()
    vi.mocked(resources.selectFiles).mockReturnValueOnce(picked.promise)
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const scope = effectScope()
    const chat = scope.run(() => createTestTask(api))!
    try {
      await chat.initialize()
      const { composer, status } = chat.workspace
      const draftId = composer.draftId.value
      const selecting = composer.selectAttachments()
      await vi.waitUntil(() => composer.isSelectingFiles.value)
      const results: boolean[] = []
      const closes = [chat.prepareClose(), chat.prepareClose()].map(close => close.then(saved => results.push(saved)))
      expect(status.isClosing.value).toBe(true)
      composer.updateComposerContent('Ignored while closing', null)
      const resource = { draftId, resourceId: 'selected', kind: 'text' as const, name: 'notes.txt', mimeType: 'text/plain', sizeBytes: 8 }
      picked.resolve([{ ...resource, state: 'importing' }])
      await selecting
      await vi.waitFor(async () => {
        const saved = await api.localChat.composerDrafts.get(draftId)
        expect(saved.content).toEqual({ ...createBuddyUserContent(), panelResourceIds: ['selected'] })
      })
      expect(results).toEqual([])
      vi.mocked(resources.list).mockResolvedValue([{ ...resource, state: 'ready', attachmentId: 'notes', previewUrl: null }])
      for (const listener of listeners)
        listener({ draftIds: [draftId], revision: 1 })
      await Promise.all(closes)
      expect(results).toEqual([true, true])
      expect(composer.resources.value[0]?.resource.state).toBe('ready')
      expect(status.isClosing.value).toBe(true)
    }
    finally {
      chat.dispose()
      scope.stop()
    }
    expect(listeners.size).toBe(0)
  })

  it('displays the first available model without persisting an inherited Draft selection', async () => {
    const api = createDesktopApi()
    const models = await api.localChat.providers.listModels()
    vi.mocked(api.localChat.providers.listModels).mockReset().mockResolvedValueOnce([]).mockResolvedValue(models)
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const appState = useDesktopAppState({ api })
    const chat = createTaskCapability(api, appState)
    await appState.initialize()
    await appState.refreshRuntimeDependentState(new ServiceHost())
    await chat.initialize()
    const draftId = chat.workspace.composer.draftId.value
    expect((await api.localChat.composerDrafts.get(draftId)).modelSelection).toBeNull()
    expect(chat.workspace.composer.selectedModelId.value).toBeNull()

    await appState.stores.modelProviders.loadModelCatalog(true)

    expect(chat.workspace.composer.selectedModelId.value).toBe('provider-1:model-1')
    expect(await chat.flushDrafts()).toBe(true)
    expect((await api.localChat.composerDrafts.get(draftId)).modelSelection).toBeNull()
  })

  it.each([
    { modelId: 'model-2', reasoning: 'xhigh' as const, serviceTier: null },
    { modelId: 'removed-model', reasoning: 'medium' as const, serviceTier: null },
  ])('preserves unavailable saved model parameters and waits for an explicit supported selection: %j', async (selection) => {
    const api = createDesktopApi()
    const modelSelection = { providerId: 'provider-1', ...selection }
    const remote = await api.localChat.composerDrafts.open({
      draftId: 'saved-global-draft',
      initialContent: createBuddyUserContent('saved input'),
      initialExecutionConfig: { approvalPolicy: 'policy', executionProfile: 'workspace_write' },
      initialModelSelection: modelSelection,
      scope: { kind: 'global' },
    })
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const chat = createTestTask(api)
    await chat.initialize()

    expect(chat.workspace.composer.selectedModelId.value).toBe(`provider-1:${selection.modelId}`)
    expect(chat.workspace.composer.selectedEffort.value).toBe(selection.reasoning)
    expect(chat.workspace.composer.selectedServiceTier.value).toBe(selection.serviceTier)
    expect(chat.workspace.execution.canSend.value).toBe(false)
    expect(await chat.flushDrafts()).toBe(true)
    expect(await chat.workspace.execution.send('saved input')).toBe(false)
    expect((await api.localChat.composerDrafts.get(remote.draftId)).modelSelection).toEqual(modelSelection)
    expect(api.localChat.providers.setDefaultModel).not.toHaveBeenCalled()

    await chat.workspace.composer.selectModel('provider-1:model-1')
    expect(chat.workspace.execution.canSend.value).toBe(true)
    expect(await chat.workspace.execution.send('saved input')).toBe(true)
  })

  it.each(['wsl', 'ssh'] as const)('uses the desktop picker for %s, keeps generated copies separate and rejects arbitrary host paths', async (kind) => {
    const api = createDesktopApi()
    const timestamp = '2026-09-08T00:00:00.000Z'
    const account = { uid: 1000, user: 'dev', home: '/home/dev' }
    const workspace = kind === 'ssh'
      ? { ssh: { ...account, alias: 'build', identity: 'a'.repeat(64) } }
      : { wsl: { ...account, distributionId: crypto.randomUUID(), distributionName: 'Development' } }
    vi.mocked(api.localChat.spaces.list).mockResolvedValue([{
      ...workspace,
      id: 'remote',
      name: 'Remote',
      icon: 'folder',
      iconColor: 'default',
      activeRunCount: 0,
      additionalDirectories: [],
      memoryScope: 'space_only',
      primaryDirectory: null,
      revokedAt: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    }])
    const path = kind === 'wsl' ? 'C:\\Host\\sample.zip' : '/host/sample.zip'
    const localReference = { kind: 'file' as const, name: 'sample.zip', path, sizeBytes: Math.round(1.88 * 1024 ** 3), mimeType: 'application/zip' }
    vi.mocked(api.localChat.composerResources.selectFiles).mockImplementation(async draftId => [{
      name: localReference.name,
      sizeBytes: localReference.sizeBytes,
      mimeType: localReference.mimeType,
      sourcePath: localReference.path,
      kind: 'binary',
      draftId,
      localReference,
      source: { localReference },
      resourceId: 'selected-file',
      previewUrl: null,
      state: 'ready',
    }])
    const received: string[] = []
    vi.mocked(api.localChat.composerResources.complete).mockImplementation(async ({ bytes, draftId, resourceId }) => {
      received.push(new TextDecoder().decode(bytes))
      return { draftId, resourceId, attachmentId: 'snapshot', kind: 'text', mimeType: 'text/plain', name: 'sample.txt', sizeBytes: bytes.length, state: 'ready', previewUrl: null }
    })
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: { ...api, clipboard: { getFilePath: () => '/host/sample.txt' } } }))
    const scope = effectScope()
    const chat = scope.run(() => createTestTask(api, { draftKey: 'desktop-files', conversationId: null, branchId: null, spaceId: 'remote' }))!
    try {
      await chat.index.refresh()
      await chat.initialize()
      const { composer, status } = chat.workspace
      expect(composer.isLinuxWorkspace.value).toBe(true)
      await composer.selectAttachments()
      expect(composer.content.value.panelResourceIds).toEqual(['selected-file'])
      expect(composer.resources.value[0]?.resource.localReference).toEqual(localReference)
      expect(chat.workspace.execution.canSend.value).toBe(true)
      expect(await composer.selectSource({ localPath: '/home/dev/only.txt' })).toBeNull()
      expect(status.errorMessage.value).toBeTruthy()
      const id = await composer.importFileSnapshot(new File(['original'], 'sample.txt', { type: 'text/plain' }))
      expect(id).toBeTruthy()
      expect(received).toEqual(['original'])
      const metadata = vi.mocked(api.localChat.composerResources.accept).mock.calls[0]![0].resources[0]
      expect(metadata).toMatchObject({ storage: 'snapshot', name: 'sample.txt', resourceId: id })
      expect(metadata).not.toHaveProperty('sourcePath')
    }
    finally {
      chat.dispose()
      scope.stop()
    }
  })

  it('returns a late file selection to the originating draft without changing the newly opened conversation', async () => {
    const api = createDesktopApi()
    const selected = deferred<Awaited<ReturnType<typeof api.localChat.composerResources.selectFiles>>>()
    vi.mocked(api.localChat.conversations.list).mockReset().mockResolvedValue([conversationSummary('idle')])
    vi.mocked(api.localChat.composerResources.selectFiles).mockImplementation(() => selected.promise)
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const chat = createTestTask(api)
    await chat.initialize()
    chat.workspace.composer.updateComposerContent('source draft', null)
    const sourceDraftId = chat.workspace.composer.draftId.value

    const selecting = chat.workspace.composer.selectAttachments()
    await vi.waitUntil(() => chat.workspace.composer.isSelectingFiles.value)
    await chat.session.openTask('conversation-background')
    chat.workspace.composer.updateComposerContent('destination draft', null)
    const attachment = {
      ...inputAttachment('selected-image'),
      draftId: sourceDraftId,
      kind: 'image' as const,
      resourceId: 'resource-selected',
      state: 'ready' as const,
    }
    selected.resolve([attachment])
    await selecting

    expect(chat.workspace.composer.draft.value).toBe('destination draft')
    await chat.session.startTask(null)
    expect(chat.workspace.composer.draft.value).toBe('source draft')
    expect(chat.workspace.composer.resources.value.map(entry => entry.resource)).toEqual([attachment])
    expect(chat.workspace.composer.composerContent.value).toMatchObject({ attrs: { panelResourceIds: ['resource-selected'] } })
  })

  it('surfaces an actionable message when Pi session storage is unavailable', async () => {
    const api = createDesktopApi()
    vi.mocked(api.localChat.chat.startTurn).mockImplementation(async input => ({
      branchId: 'branch-1',
      conversationId: 'conversation-1',
      draftReceipt: {
        committedRevision: input.expectedRevision + 1,
        draftId: input.draftId,
        sourceRevision: input.expectedRevision,
      },
      run: {
        ...queuedRun(),
        completedAt: '2026-08-17T00:00:01.000Z',
        errorCode: 'SESSION_STORAGE_UNAVAILABLE',
        id: 'run-session-storage-failed',
        status: 'failed',
      },
      runId: 'run-session-storage-failed',
    }))
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const chat = createTestTask(api)
    await chat.initialize()
    chat.workspace.composer.updateComposerContent('already accepted input', null)
    const sourceDraftId = chat.workspace.composer.draftId.value

    await expect(chat.workspace.execution.send('already accepted input')).resolves.toBe(true)
    expect(chat.workspace.composer.draft.value).toBe('')
    expect(chat.workspace.composer.draftId.value).toBe(sourceDraftId)
    expect(chat.workspace.status.errorMessage.value).toBe('无法读取 Buddy 任务存储，请检查本地数据目录权限后重试')
  })

  it('submits edits made during save confirmation and preserves edits made before the receipt returns', async () => {
    const api = createDesktopApi()
    const saving = deferred<void>()
    const accepting = deferred<void>()
    const saveDraft = vi.mocked(api.localChat.composerDrafts.save).getMockImplementation()!
    vi.mocked(api.localChat.composerDrafts.save).mockImplementation(async (...args) => {
      await saving.promise
      return saveDraft(...args)
    })
    const startTurn = vi.mocked<LexoraDesktopApi['localChat']['chat']['startTurn']>(api.localChat.chat.startTurn).getMockImplementation()!
    let submitted: LocalComposerDraft | null = null
    vi.mocked(api.localChat.chat.startTurn).mockImplementation(async (input) => {
      submitted = await api.localChat.composerDrafts.get(input.draftId)
      const result = await startTurn(input)
      await accepting.promise
      return result
    })
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const chat = createTestTask(api, { draftKey: 'editing-during-send', conversationId: null, branchId: null, spaceId: null })
    await chat.initialize()
    chat.workspace.composer.updateComposerContent('before save', null)
    const sourceDraftId = chat.workspace.composer.draftId.value

    const sending = chat.workspace.execution.send('before save')
    await vi.waitUntil(() => vi.mocked(api.localChat.composerDrafts.save).mock.calls.length > 0)
    chat.workspace.composer.updateComposerContent('newer edit', null)
    saving.resolve()
    await vi.waitFor(() => expect(submitted).toMatchObject({ content: createBuddyUserContent('newer edit') }))
    chat.workspace.composer.updateComposerContent('newer unsent input', null)
    accepting.resolve()

    await expect(sending).resolves.toBe(true)
    expect(chat.workspace.composer.draftId.value).toBe(sourceDraftId)
    expect(chat.workspace.composer.draft.value).toBe('newer unsent input')
  })

  it('does not append a late picker result after the same draft has been sent and cleared', async () => {
    const api = createDesktopApi()
    const selected = deferred<Awaited<ReturnType<typeof api.localChat.composerResources.selectFiles>>>()
    vi.mocked(api.localChat.composerResources.selectFiles).mockImplementation(() => selected.promise)
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const chat = createTestTask(api)
    await chat.initialize()
    chat.workspace.composer.updateComposerContent('sent before the picker closed', null)
    const sourceDraftId = chat.workspace.composer.draftId.value
    const selecting = chat.workspace.composer.selectAttachments()
    await vi.waitUntil(() => chat.workspace.composer.isSelectingFiles.value)

    await expect(chat.workspace.execution.send('sent before the picker closed')).resolves.toBe(true)
    expect(chat.workspace.composer.draftId.value).toBe(sourceDraftId)
    chat.workspace.composer.updateComposerContent('next input', null)
    selected.resolve([{
      ...inputAttachment('late-file'),
      draftId: sourceDraftId,
      kind: 'image',
      resourceId: 'late-resource',
      state: 'ready',
    }])
    await selecting

    expect(chat.workspace.composer.draft.value).toBe('next input')
    expect(chat.workspace.composer.composerContent.value).toMatchObject({
      attrs: { panelResourceIds: [] },
      content: [{ content: [{ text: 'next input', type: 'text' }] }],
    })
  })

  it.each(['accepted', 'failed'] as const)('keeps the current task when a previous send is %s after navigation', async (outcome) => {
    const api = createDesktopApi()
    const pendingTurn = deferred<Awaited<ReturnType<typeof api.localChat.chat.startTurn>>>()
    const conversationB = {
      ...conversationSummary('idle'),
      activeBranchId: 'branch-b',
      id: 'conversation-b',
      spaceId: 'space-b',
      title: 'Conversation B',
    }
    vi.mocked(api.localChat.conversations.list).mockReset().mockResolvedValue([conversationB])
    vi.mocked(api.localChat.spaces.list).mockResolvedValue([{
      icon: 'folder',
      iconColor: 'default',
      activeRunCount: 0,
      additionalDirectories: [],
      createdAt: '2026-08-14T00:00:00.000Z',
      id: 'space-b',
      memoryScope: 'personal_and_space',
      name: 'Space B',
      primaryDirectory: null,
      revokedAt: null,
      updatedAt: '2026-08-14T00:00:00.000Z',
    }])
    api.localChat.chat.startTurn.mockImplementation(() => pendingTurn.promise)
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const chat = createTestTask(api)
    await chat.initialize()
    chat.workspace.composer.updateComposerContent('hello from A', null)

    const sending = chat.workspace.execution.send('hello from A')
    await vi.waitUntil(() => api.localChat.chat.startTurn.mock.calls.length === 1)
    expect(chat.workspace.composer.canUpdatePermissionSettings.value).toBe(false)
    await expect(chat.workspace.composer.setPermissionMode('full_access')).resolves.toBe(false)
    await chat.session.openTask('conversation-b')
    const request = api.localChat.chat.startTurn.mock.calls[0]![0]
    if (outcome === 'failed') {
      pendingTurn.reject(new Error('conversation A failed'))
    }
    else {
      pendingTurn.resolve({
        branchId: 'branch-a',
        conversationId: 'conversation-a',
        draftReceipt: {
          committedRevision: request.expectedRevision + 1,
          draftId: request.draftId,
          sourceRevision: request.expectedRevision,
        },
        run: {
          ...queuedRun(),
          branchId: 'branch-a',
          conversationId: 'conversation-a',
          id: 'run-a',
          triggeringMessageId: 'message-a',
          approvalPolicy: 'policy',
          executionProfile: 'workspace_write',
          purpose: 'chat',
        },
        runId: 'run-a',
      })
    }

    await expect(sending).resolves.toBe(outcome === 'accepted')
    expect(chat.session.activeTaskId.value).toBe('conversation-b')
    expect(chat.session.spaceId.value).toBe('space-b')
    expect(chat.workspace.status.errorMessage.value).toBeNull()
  })

  it('edits a visible user input on a new sibling branch at the preceding public message', async () => {
    const api = createBranchingDesktopApi()
    const timeline = branchTimeline('branch-root')
    vi.mocked(api.localChat.conversations.listTimeline).mockResolvedValueOnce({
      changeSets: [],
      items: [...timeline.slice(0, 2), { ...timeline[1]!, id: 'tool-result', role: 'tool' }, ...timeline.slice(2)],
      nextCursor: null,
      outputs: [],
      runEvents: [],
      runs: [],
    })
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const chat = createTestTask(api, { conversationId: 'conversation-1', branchId: 'branch-root', spaceId: null })
    await chat.initialize()
    chat.workspace.composer.updateComposerContent('ordinary pending input', null)
    const ordinaryDraftId = chat.workspace.composer.draftId.value

    await expect(chat.workspace.execution.editUserMessage('user-2')).resolves.toBe(true)

    expect(chat.workspace.execution.editingMessageId.value).toBe('user-2')
    expect(chat.workspace.composer.draft.value).toBe('user-2')
    expect(api.localChat.chat.editUserMessage).not.toHaveBeenCalled()
    expect(chat.workspace.execution.cancelEditUserMessage()).toBe(true)
    expect(chat.workspace.execution.editingMessageId.value).toBeNull()
    expect(chat.workspace.composer.draftId.value).toBe(ordinaryDraftId)
    expect(chat.workspace.composer.draft.value).toBe('ordinary pending input')

    await expect(chat.workspace.execution.editUserMessage('user-2')).resolves.toBe(true)

    const payload = {
      content: 'edited follow-up',
      userContent: createBuddyUserContent('edited follow-up'),
    }
    expect(itemIds(chat.workspace.transcript.messages.value)).toContain('tool-result')
    const branches = deferred<Awaited<ReturnType<typeof api.localChat.conversations.listBranches>>>()
    vi.mocked(api.localChat.conversations.listBranches).mockReturnValueOnce(branches.promise)
    const submitting = chat.workspace.execution.submitEditedMessage(payload)
    await expect(chat.workspace.execution.submitEditedMessage(payload)).resolves.toBe(false)
    await expect(submitting).resolves.toBe(true)

    expect(api.localChat.chat.editUserMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      conversationId: 'conversation-1',
      userMessageId: 'user-2',
    }))
    expect(chat.workspace.session.activeBranchId.value).toBe('branch-edited')
    expect(chat.workspace.transcript.branches.value.find(branch => branch.id === 'branch-edited')?.forkedFromMessageId).toBe('assistant-1')
    expect(itemIds(chat.workspace.transcript.messages.value)).toEqual(['user-1', 'assistant-1'])
    branches.resolve(await api.localChat.conversations.listBranches('conversation-1'))
    await vi.waitFor(() => expect(itemIds(chat.workspace.transcript.branches.value)).toEqual(['branch-root', 'branch-edited']))
  })

  it('allocates a new ID only on explicit retry after a definitive edit failure', async () => {
    const api = createBranchingDesktopApi()
    const edit = vi.mocked<LexoraDesktopApi['localChat']['chat']['editUserMessage']>(api.localChat.chat.editUserMessage)
    const recoveryId = 'a'.repeat(64)
    edit.mockRejectedValueOnce(new Error(formatLocalChatPublicError({ code: 'DRAFT_CONFLICT', retryable: false, disposition: 'indeterminate' })))
      .mockRejectedValueOnce(new Error(formatLocalChatPublicError({ code: 'DRAFT_CONFLICT', retryable: false, disposition: 'indeterminate', recoveryId })))
      .mockRejectedValueOnce(new Error(formatLocalChatPublicError({ code: 'COMMAND_NOT_ACCEPTED', retryable: true, disposition: 'not_applied', recoveryId })))
      .mockRejectedValueOnce(new Error(formatLocalChatPublicError({ code: 'DRAFT_CONFLICT', retryable: false, disposition: 'not_applied' })))
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const scope = effectScope()
    const chat = scope.run(() => createTestTask(api, { conversationId: 'conversation-1', branchId: 'branch-root', spaceId: null }))!
    try {
      await chat.initialize()
      chat.workspace.composer.updateComposerContent('ordinary input', null)
      const ordinaryId = chat.workspace.composer.draftId.value
      expect(await chat.workspace.execution.editUserMessage('user-2')).toBe(true)
      const editId = chat.workspace.composer.draftId.value
      const submit = () => chat.workspace.execution.submitEditedMessage({ content: 'edited input' })
      expect(await submit()).toBe(false)
      expect(chat.workspace.status.errorMessage.value).toContain('正在自动核对这次编辑')
      expect(chat.workspace.execution.editRecovery.value).toBeNull()
      expect(await submit()).toBe(false)
      expect(chat.workspace.execution.editRecovery.value).toMatchObject({ recoveryId, message: expect.stringContaining('正在自动核对这次编辑') })
      expect(await submit()).toBe(false)
      expect(chat.workspace.execution.editRecovery.value).toMatchObject({ recoveryId, message: expect.stringContaining('未被受理') })
      expect(chat.workspace.status.errorMessage.value).toBeNull()
      expect(new Set(edit.mock.calls.map(([request]) => request.requestId)).size).toBe(1)
      expect(await submit()).toBe(false)
      expect(chat.workspace.execution.editRecovery.value).toBeNull()
      expect(chat.workspace.status.errorMessage.value).toBeTruthy()
      expect(chat.workspace.execution.editingMessageId.value).toBe('user-2')
      expect(chat.workspace.composer.draftId.value).toBe(editId)
      expect(chat.workspace.composer.draft.value).toBe('edited input')
      expect((await api.localChat.composerDrafts.get(ordinaryId)).content).toEqual(createBuddyUserContent('ordinary input'))
      expect(await submit()).toBe(true)
      const requests = edit.mock.calls.map(([request]) => request)
      expect(requests).toHaveLength(5)
      expect(new Set(requests.map(request => request.requestId)).size).toBe(3)
      expect(requests.every(({ requestId, ...intent }) => requestId && intent.draftId === editId && intent.expectedRevision === requests[0]!.expectedRevision)).toBe(true)
    }
    finally {
      chat.dispose()
      scope.stop()
    }
  })

  it('submits the changed revision to IPC and shows its recovery only on the source draft', async () => {
    const api = createBranchingDesktopApi()
    const recoveryId = 'e'.repeat(64)
    const edit = vi.mocked(api.localChat.chat.editUserMessage)
    edit.mockRejectedValue(new Error(formatLocalChatPublicError({ code: 'COMMAND_RESULT_UNKNOWN', retryable: false, disposition: 'indeterminate', recoveryId })))
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const scope = effectScope()
    const chat = scope.run(() => createTestTask(api, { conversationId: 'conversation-1', branchId: 'branch-root', spaceId: null }))!
    try {
      await chat.initialize()
      expect(await chat.workspace.execution.editUserMessage('user-2')).toBe(true)
      expect(await chat.workspace.execution.submitEditedMessage({ content: 'first edit' })).toBe(false)
      expect(await chat.workspace.execution.submitEditedMessage({ content: 'changed input' })).toBe(false)
      const [first, changed] = edit.mock.calls.map(([request]) => request)
      expect(changed!.draftId).toBe(first!.draftId)
      expect(changed!.expectedRevision).toBeGreaterThan(first!.expectedRevision)
      expect(changed!.requestId).not.toBe(first!.requestId)
      expect(chat.workspace.composer.draft.value).toBe('changed input')
      expect(chat.workspace.execution.editRecovery.value?.recoveryId).toBe(recoveryId)
      expect(chat.workspace.execution.cancelEditUserMessage()).toBe(true)
      expect(chat.workspace.execution.editRecovery.value).toBeNull()
      expect(await chat.workspace.execution.editUserMessage('user-1')).toBe(true)
      expect(chat.workspace.execution.editRecovery.value).toBeNull()
    }
    finally {
      chat.dispose()
      scope.stop()
    }
  })

  it.each(['regenerateAssistant', 'executeCommand'] as const)('reuses the %s identity until IPC confirms it was not applied', async (method) => {
    const api = createBranchingDesktopApi()
    const command = vi.mocked(api.localChat.chat[method])
    command.mockRejectedValueOnce(new Error(formatLocalChatPublicError({ code: 'DRAFT_CONFLICT', retryable: false, disposition: 'indeterminate' })))
      .mockRejectedValue(new Error(formatLocalChatPublicError({ code: 'SOURCE_CHANGED', retryable: false, disposition: 'not_applied' })))
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const scope = effectScope()
    const chat = scope.run(() => createTestTask(api, { conversationId: 'conversation-1', branchId: 'branch-root', spaceId: null }))!
    try {
      await chat.initialize()
      chat.workspace.composer.updateComposerContent('/compact', null)
      const submit = () => method === 'executeCommand' ? chat.workspace.execution.send('/compact') : chat.workspace.execution.regenerateAssistant('run-2')
      expect(await submit()).toBe(false)
      expect(await submit()).toBe(false)
      expect(await submit()).toBe(false)
      const [first, second, third] = command.mock.calls.map(([request]) => request)
      expect(second).toEqual(first)
      expect(third).toEqual({ ...first, requestId: expect.any(String) })
      expect(third!.requestId).not.toBe(first!.requestId)
    }
    finally {
      chat.dispose()
      scope.stop()
    }
  })

  it('keeps a new task when an earlier local branch selection is superseded', async () => {
    const api = createBranchingDesktopApi()
    vi.mocked(api.localChat.conversations.listBranches).mockResolvedValue([
      branch('branch-root', null, null, '2026-08-14T00:00:00.000Z'),
      branch('branch-fork', 'branch-root', 'assistant-1', '2026-08-15T00:00:00.000Z'),
    ])
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const chat = createTestTask(api, { conversationId: 'conversation-1', branchId: 'branch-root', spaceId: null })
    await chat.initialize()

    const activating = chat.workspace.transcript.activateBranch('branch-fork')
    await chat.session.startTask(null)
    chat.workspace.composer.updateComposerContent('new task input', null)
    const currentDraftId = chat.workspace.composer.draftId.value
    await expect(activating).resolves.toBe(false)

    expect(chat.session.activeTaskId.value).toBeNull()
    expect(chat.workspace.session.activeBranchId.value).toBeNull()
    expect(chat.workspace.transcript.messages.value).toEqual([])
    expect(chat.workspace.composer.draftId.value).toBe(currentDraftId)
    expect(chat.workspace.composer.draft.value).toBe('new task input')
    expect(chat.workspace.execution.isMutatingBranch.value).toBe(false)
  })

  it('keeps delayed message-edit resources in their owning Draft after navigation', async () => {
    const api = createBranchingDesktopApi()
    const sourceContent: BuddyUserMessageContentV1 = {
      resourceSnapshots: [{ attachmentId: 'source-file', resourceId: 'source-resource' }],
      userContent: {
        body: [{ content: [
          { text: 'source input ', type: 'text' },
          { resourceId: 'source-resource', type: 'resource_ref' },
        ], type: 'paragraph' }],
        panelResourceIds: [],
        version: 1,
      },
    }
    vi.mocked(api.localChat.conversations.listTimeline).mockResolvedValue({
      changeSets: [],
      items: branchTimeline('branch-root').map(item => item.id === 'user-2'
        ? { ...item, content: sourceContent }
        : item),
      nextCursor: null,
      outputs: [],
      runEvents: [],
      runs: [],
    })
    const selected = deferred<Awaited<ReturnType<typeof api.localChat.composerResources.selectSource>>>()
    vi.mocked(api.localChat.composerResources.selectSource).mockReturnValue(selected.promise)
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const chat = createTestTask(api, { conversationId: 'conversation-1', branchId: 'branch-root', spaceId: null })
    await chat.initialize()
    chat.workspace.composer.updateComposerContent('ordinary pending input', null)
    const ordinaryDraftId = chat.workspace.composer.draftId.value
    const editing = chat.workspace.execution.editUserMessage('user-2')
    await vi.waitUntil(() => vi.mocked(api.localChat.composerResources.selectSource).mock.calls.length === 1)
    const editDraftId = chat.workspace.composer.draftId.value
    expect(editDraftId).not.toBe(ordinaryDraftId)
    expect((await api.localChat.composerDrafts.get(editDraftId)).content).toEqual(createBuddyUserContent('source input '))
    await chat.session.startTask(null)
    chat.workspace.composer.updateComposerContent('new task input', null)
    const currentDraftId = chat.workspace.composer.draftId.value
    selected.resolve({
      ...inputAttachment('copied-file'),
      draftId: editDraftId,
      resourceId: 'copied-resource',
      state: 'ready',
    })
    await expect(editing).resolves.toBe(false)

    expect(chat.session.activeTaskId.value).toBeNull()
    expect(chat.workspace.composer.draftId.value).toBe(currentDraftId)
    expect(chat.workspace.composer.draft.value).toBe('new task input')
    expect(chat.workspace.composer.composerContent.value.attrs?.panelResourceIds).toEqual([])
    expect(chat.workspace.execution.editingMessageId.value).toBeNull()
    expect(chat.workspace.execution.isMutatingBranch.value).toBe(false)
    expect((await api.localChat.composerDrafts.get(ordinaryDraftId)).content).toEqual(createBuddyUserContent('ordinary pending input'))
  })

  it('waits for the pending model and submits a regenerated-branch draft with its inherited permissions', async () => {
    const permissions = { approvalPolicy: 'policy', executionProfile: 'read_only' } as const
    const api = createBranchingDesktopApi(permissions)
    const regenerate = vi.mocked(api.localChat.chat.regenerateAssistant).getMockImplementation()!
    vi.mocked(api.localChat.chat.regenerateAssistant).mockImplementation(async (input) => {
      const result = await regenerate(input)
      return { ...result, run: { ...result.run, ...permissions, status: 'completed', completedAt: '2026-08-15T00:00:01.000Z' } }
    })
    const startTurn = vi.mocked<LexoraDesktopApi['localChat']['chat']['startTurn']>(api.localChat.chat.startTurn).getMockImplementation()!
    let submitted: LocalComposerDraft | null = null
    vi.mocked(api.localChat.chat.startTurn).mockImplementation(async (input) => {
      submitted = await api.localChat.composerDrafts.get(input.draftId)
      return startTurn(input)
    })
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const chat = createTestTask(api, { conversationId: 'conversation-1', branchId: 'branch-root', spaceId: null })
    await chat.initialize()

    expect(await chat.workspace.execution.regenerateAssistant('run-2')).toBe(true)
    expect(chat.workspace.session.activeBranchId.value).toBe('branch-regenerated')
    expect(itemIds(chat.workspace.transcript.messages.value)).toEqual(['user-1', 'assistant-1', 'user-2'])
    const modelSave = deferred<LocalConversation>()
    const modelSelection = { providerId: 'provider-1', modelId: 'model-2', reasoning: 'medium' as const, serviceTier: null }
    vi.mocked(api.localChat.conversations.setModelSelection).mockImplementation(() => modelSave.promise)
    const selecting = chat.workspace.composer.selectModel('provider-1:model-2')
    const content = { ...createBuddyUserContent(), body: [{ type: 'paragraph' as const, content: [{ type: 'prompt_directive' as const, commandMode: 'prompt' as const, directive: 'slash_command' as const, value: '/review' }, { type: 'text' as const, text: ' inspect the current task' }] }] }
    const sending = chat.workspace.execution.send({ content: '/review inspect the current task', userContent: content })
    expect(await chat.flushDrafts()).toBe(true)
    expect((await api.localChat.composerDrafts.get(chat.workspace.composer.draftId.value)).executionConfig).toEqual(permissions)
    modelSave.resolve({ ...chat.session.activeTask.value!, modelSelection })
    await selecting
    expect(await sending).toBe(true)
    expect(submitted).toMatchObject({
      content,
      executionConfig: permissions,
      modelSelection,
      scope: { kind: 'conversation_branch', conversationId: 'conversation-1', branchId: 'branch-regenerated' },
    })
    expect(chat.workspace.composer.draft.value).toBe('')
    expect(chat.workspace.status.errorMessage.value).toBeNull()
    chat.dispose()
  })

  it('does not start a turn while permission settings are being committed', async () => {
    const api = createBranchingDesktopApi()
    const pendingPermissionSettings = deferred<Awaited<ReturnType<
      typeof api.localChat.conversations.setPermissionSettings
    >>>()
    const setPermissionSettings = vi.mocked(api.localChat.conversations.setPermissionSettings)
    setPermissionSettings.mockImplementation(() => pendingPermissionSettings.promise)
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const chat = createTestTask(api, { conversationId: 'conversation-1', branchId: 'branch-root', spaceId: null })
    await chat.initialize()
    const pendingDraftSave = deferred<void>()
    const saveDraft = api.localChat.composerDrafts.save
    api.localChat.composerDrafts.save = vi.fn<typeof saveDraft>(async (...args) => {
      await pendingDraftSave.promise
      return saveDraft(...args)
    })

    const updating = chat.workspace.composer.setPermissionMode('full_access')
    await vi.waitUntil(() => setPermissionSettings.mock.calls.length === 1)
    expect(chat.workspace.execution.canSend.value).toBe(false)
    await expect(chat.workspace.execution.send('must wait')).resolves.toBe(false)

    pendingPermissionSettings.resolve({ ...chat.session.activeTask.value!, executionProfile: 'full_access' })
    await vi.waitUntil(() => vi.mocked(api.localChat.composerDrafts.save).mock.calls.length > 0)
    expect(chat.workspace.execution.canSend.value).toBe(false)
    await expect(chat.workspace.execution.send('must wait for Draft')).resolves.toBe(false)
    pendingDraftSave.resolve()
    await expect(updating).resolves.toBe(true)
    expect(chat.workspace.execution.canSend.value).toBe(true)
    const draft = await api.localChat.composerDrafts.get(chat.workspace.composer.draftId.value)
    expect(draft.executionConfig).toEqual({ approvalPolicy: 'policy', executionProfile: 'full_access' })
  })

  it('allows workbench branch navigation to close the source view after saving its input', async () => {
    const api = createBranchingDesktopApi()
    const branches = await api.localChat.conversations.listBranches('conversation-1')
    vi.mocked(api.localChat.conversations.listBranches).mockResolvedValue([...branches, branch('branch-fork', 'branch-root', 'assistant-1', '2026-08-15T00:00:00.000Z')])
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    let closed = false
    const scope = effectScope()
    const chat: ReturnType<typeof createTestTask> = scope.run(() => createTestTask(api, { conversationId: 'conversation-1', branchId: 'branch-root', spaceId: null }, async () => {
      closed = await chat.prepareClose()
      return closed
    }))!
    try {
      await chat.initialize()
      chat.workspace.composer.updateComposerContent('Source branch input before navigation', null)
      const opening = chat.workspace.transcript.activateBranch('branch-fork')
      await vi.waitFor(() => expect(closed).toBe(true))
      await expect(opening).resolves.toBe(true)
      expect(chat.workspace.composer.draft.value).toBe('Source branch input before navigation')
      expect(chat.workspace.session.activeBranchId.value).toBe('branch-root')
      expect((await api.localChat.conversations.list())[0]?.activeBranchId).toBe('branch-root')
    }
    finally {
      chat.dispose()
      scope.stop()
    }
  })

  it('keeps local branch selection and its input across refresh while another view browses the same task', async () => {
    const api = createBranchingDesktopApi()
    vi.mocked(api.localChat.conversations.listBranches).mockResolvedValue([
      branch('branch-root', null, null, '2026-08-14T00:00:00.000Z'),
      branch('branch-fork', 'branch-root', 'assistant-1', '2026-08-15T00:00:00.000Z'),
    ])
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const first = createTestTask(api, { conversationId: 'conversation-1', branchId: 'branch-root', spaceId: null })
    const second = createTestTask(api, { conversationId: 'conversation-1', branchId: 'branch-fork', spaceId: null })
    await first.initialize()
    await second.initialize()
    first.workspace.composer.updateComposerContent('root input', null)
    second.workspace.composer.updateComposerContent('fork input', null)
    await first.flushDrafts()
    await second.flushDrafts()
    expect(first.workspace.session.activeBranchId.value).toBe('branch-root')
    expect(second.workspace.session.activeBranchId.value).toBe('branch-fork')
    await second.refreshRuntimeDependentState()
    expect(second.workspace.session.activeBranchId.value).toBe('branch-fork')
    expect(second.workspace.composer.draft.value).toBe('fork input')
    await expect(second.workspace.transcript.activateBranch('branch-root')).resolves.toBe(true)
    expect(first.workspace.session.activeBranchId.value).toBe('branch-root')
    expect(first.workspace.composer.draft.value).toBe('root input')
    await expect(second.workspace.transcript.activateBranch('branch-fork')).resolves.toBe(true)
    expect(second.workspace.composer.draft.value).toBe('fork input')
    expect((await api.localChat.conversations.list())[0]?.activeBranchId).toBe('branch-root')
  })

  it('clears the previous branch projection while an activated branch is loading', async () => {
    const api = createBranchingDesktopApi()
    vi.mocked(api.localChat.conversations.listBranches).mockResolvedValue([
      branch('branch-root', null, null, '2026-08-14T00:00:00.000Z'),
      branch('branch-fork', 'branch-root', 'assistant-1', '2026-08-15T00:00:00.000Z'),
    ])
    const pendingTimeline = deferred<Awaited<ReturnType<
      typeof api.localChat.conversations.listTimeline
    >>>()
    vi.mocked(api.localChat.conversations.listTimeline).mockImplementation(async ({ branchId }) => {
      if (branchId === 'branch-fork')
        return pendingTimeline.promise
      return { changeSets: [], items: branchTimeline('branch-root'), nextCursor: null, outputs: [], runEvents: [], runs: [] }
    })
    vi.stubGlobal('window', Object.assign(globalThis, { lexoraDesktop: api }))
    const chat = createTestTask(api, { conversationId: 'conversation-1', branchId: 'branch-root', spaceId: null })
    await chat.initialize()

    const activating = chat.workspace.transcript.activateBranch('branch-fork')
    await vi.waitUntil(() => vi.mocked(api.localChat.conversations.listTimeline).mock.calls.some(
      ([input]) => input.branchId === 'branch-fork',
    ))
    expect(chat.workspace.session.activeBranchId.value).toBe('branch-fork')
    expect(chat.workspace.transcript.messages.value).toEqual([])
    pendingTimeline.resolve({ changeSets: [], items: branchTimeline('branch-fork'), nextCursor: null, outputs: [], runEvents: [], runs: [] })
    await expect(activating).resolves.toBe(true)

    expect(itemIds(chat.workspace.transcript.messages.value)).toEqual(['user-1', 'assistant-1'])
  })
})

function createTestTask(api: ReturnType<typeof createDesktopApi>, initialTarget?: UseTaskCapabilityOptions['initialTarget'], openBranch?: UseTaskCapabilityOptions['openBranch']) {
  const appState = useDesktopAppState({ api })
  const chat = createTaskCapability(api, appState, initialTarget, openBranch)

  return {
    ...chat,
    async initialize(mode?: 'reading' | 'interactive') {
      await appState.initialize()
      await appState.refreshRuntimeDependentState(new ServiceHost())
      await chat.initialize(mode)
    },
  }
}

function createTaskCapability(
  api: ReturnType<typeof createDesktopApi>,
  appState: ReturnType<typeof useDesktopAppState>,
  initialTarget: UseTaskCapabilityOptions['initialTarget'] = { conversationId: null, branchId: null, spaceId: null },
  openBranch?: UseTaskCapabilityOptions['openBranch'],
) {
  const index = useTaskIndex({ api: api.localChat, applicationSettings: appState.stores.applicationSettings, ready: computed(() => appState.stores.runtimeSupervisor.runtimeState.value.status === 'ready') })
  return useTaskCapability({
    api,
    index,
    initialTarget,
    openBranch,
    applicationSettings: appState.stores.applicationSettings,
    modelProviders: appState.stores.modelProviders,
    runtimeSupervisor: appState.stores.runtimeSupervisor,
  })
}

function createBranchingDesktopApi(permissions: Pick<LocalConversation, 'approvalPolicy' | 'executionProfile'> = { approvalPolicy: 'policy', executionProfile: 'workspace_write' }) {
  const api = createDesktopApi()
  let activeBranchId = 'branch-root'
  const conversation = () => ({
    buddyId: 'default',
    activeBranchId,
    activity: 'idle' as const,
    automationOccurrence: null,
    createdAt: '2026-08-14T00:00:00.000Z',
    deletedAt: null,
    ...permissions,
    id: 'conversation-1',
    modelSelection: null,
    spaceId: null,
    title: 'Conversation 1',
    lastActivityAt: '2026-08-14T00:00:00.000Z',
    updatedAt: '2026-08-14T00:00:00.000Z',
  })
  const branches = [branch('branch-root', null, null, '2026-08-14T00:00:00.000Z')]
  vi.mocked(api.localChat.conversations.list).mockReset().mockImplementation(async () => [conversation()])
  vi.mocked(api.localChat.conversations.listTimeline).mockImplementation(async ({ branchId }) => (
    { changeSets: [], items: branchTimeline(branchId ?? activeBranchId), nextCursor: null, outputs: [], runEvents: [], runs: [] }
  ))
  vi.mocked(api.localChat.runs.list).mockResolvedValue([])
  api.localChat.conversations.listBranches = vi.fn(async () => branches)
  api.localChat.conversations.activateBranch = vi.fn(async ({ branchId }) => {
    activeBranchId = branchId
    return conversation()
  })
  api.localChat.chat.editUserMessage = vi.fn(async (input) => {
    activeBranchId = 'branch-edited'
    branches.push(branch(
      'branch-edited',
      'branch-root',
      'assistant-1',
      '2026-08-15T00:00:00.000Z',
    ))
    const editedRun = {
      ...queuedRun(),
      branchId: 'branch-edited',
      id: 'run-edited',
      triggeringMessageId: 'user-2-edited',
    }
    return {
      branchId: 'branch-edited',
      conversationId: 'conversation-1',
      draftReceipt: {
        committedRevision: input.expectedRevision + 1,
        draftId: input.draftId,
        sourceRevision: input.expectedRevision,
      },
      userMessage: null,
      run: editedRun,
      runId: editedRun.id,
    }
  })
  api.localChat.chat.regenerateAssistant = vi.fn(async () => {
    activeBranchId = 'branch-regenerated'
    branches.push(branch(
      'branch-regenerated',
      'branch-root',
      'user-2',
      '2026-08-15T00:00:00.000Z',
    ))
    const regeneratedRun = {
      ...queuedRun(),
      branchId: 'branch-regenerated',
      id: 'run-regenerated',
      triggeringMessageId: 'user-2',
    }
    return {
      branchId: 'branch-regenerated',
      conversationId: 'conversation-1',
      draftReceipt: null,
      userMessage: null,
      run: regeneratedRun,
      runId: regeneratedRun.id,
    }
  })
  return api
}

function installActorChild(api: LexoraDesktopApi) {
  const child: LocalExecution = {
    runId: 'isolated-child',
    threadId: 'isolated-thread',
    rootRunId: 'root',
    parentRunId: 'root',
    buddyId: 'default',
    buddyName: 'Actor',
    ordinal: 1,
    kind: 'actor_child',
    phase: 'working',
    status: 'running',
    startedAt: '2026-08-19T00:00:00.000Z',
    completedAt: null,
    updatedAt: '2026-08-19T00:00:00.000Z',
    progress: null,
    toolCount: 0,
    usage: null,
    stopping: false,
    task: 'Private task',
    waitingFor: null,
    activeChildren: 0,
    canCancel: true,
    canSend: true,
    canAnswer: false,
    cleanup: 'pending',
    errorCode: null,
    affectedResources: [],
    questions: [],
  }
  const root: LocalExecution = { ...child, runId: 'root', rootRunId: 'root', parentRunId: null, kind: 'root', buddyId: 'caller' }
  const actors = { root, child }
  api.localChat.executions.list = async () => [{ ...actors.root }, { ...actors.child }]
  api.localChat.executions.inputs = async () => ({ inputs: [], nextOffset: null })
  return actors
}

function conversationSummary(activity: 'idle' | 'running' | 'awaiting_approval') {
  return {
    buddyId: 'default',
    activeBranchId: 'branch-background',
    activity,
    automationOccurrence: null,
    createdAt: '2026-08-19T00:00:00.000Z',
    deletedAt: null,
    approvalPolicy: 'policy' as const,
    executionProfile: 'workspace_write' as const,
    id: 'conversation-background',
    modelSelection: null,
    spaceId: null,
    title: 'Background conversation',
    lastActivityAt: '2026-08-19T00:00:00.000Z',
    updatedAt: '2026-08-19T00:00:00.000Z',
  }
}

function inputAttachment(id: string) {
  return {
    attachmentId: id,
    kind: 'image' as const,
    mimeType: 'image/png',
    name: `${id}.png`,
    previewUrl: null,
    sizeBytes: 8,
  }
}

function branch(
  id: string,
  parentBranchId: string | null,
  forkedFromMessageId: string | null,
  createdAt: string,
) {
  return {
    conversationId: 'conversation-1',
    createdAt,
    forkedFromMessageId,
    id,
    parentBranchId,
  }
}

function branchMessages(branchId: string) {
  const all = [
    message('user-1', 'user', 'branch-root'),
    message('assistant-1', 'assistant', 'branch-root'),
    message('user-2', 'user', 'branch-root'),
    message('assistant-2', 'assistant', 'branch-root'),
  ]
  return branchId === 'branch-root' ? all : all.slice(0, 2)
}

function branchTimeline(branchId: string) {
  return branchMessages(branchId).map(item => ({ ...item, kind: 'message' as const }))
}

function message(id: string, role: 'assistant' | 'user', branchId: string) {
  return {
    attachments: [],
    branchId,
    content: { text: id },
    conversationId: 'conversation-1',
    createdAt: '2026-08-14T00:00:00.000Z',
    id,
    role,
    runId: role === 'assistant' ? `run-${id}` : null,
  }
}

function queuedRun() {
  return {
    buddyId: 'default',
    branchId: 'branch-1',
    completedAt: null,
    conversationId: 'conversation-1',
    errorCode: null,
    approvalPolicy: 'policy' as const,
    executionProfile: 'workspace_write' as const,
    id: 'run-1',
    modelId: 'model-1',
    providerId: 'provider-1',
    purpose: 'chat',
    reasoningLevel: null,
    startedAt: '2026-08-14T00:00:00.000Z',
    status: 'queued' as const,
    triggeringMessageId: 'message-1',
  }
}

function createDesktopApi() {
  const run = queuedRun()
  const draftsById = new Map<string, LocalComposerDraft>()
  const draftsByScope = new Map<string, LocalComposerDraft>()
  const conversationsList = vi.fn<() => Promise<LocalConversationSummary[]>>()
    .mockResolvedValueOnce([])
    .mockRejectedValue(new Error('collection refresh failed'))
  return {
    storage: { onProgress: () => () => {} },
    sync: { onChanged: () => () => {} },
    app: {
      getInfo: vi.fn(),
      updates: { onChanged: () => () => {}, getState: async () => ({ revision: 0, enabled: true, checking: false, lastCheckedAt: null, ignoredVersion: null, result: null, notification: null, reminderDueAt: null }) },
    },
    lifecycle: { quit: vi.fn() },
    localChat: {
      questions: { list: async () => [], onChanged: () => () => {} },
      executions: { activity: async () => ({ hasBlockingAnswer: false }), list: async () => [], onChanged: () => () => {} },
      buddies: { list: vi.fn(async () => ({ revision: 1, defaultBuddyId: 'default', buddies: [] })) },
      taskMarks: { list: async () => [], states: async () => [] },
      composerDrafts: {
        lookupBranch: async ({ conversationId, branchId }: { conversationId: string, branchId: string }) => structuredClone([...draftsById.values()].find(({ scope }) => scope.kind === 'conversation_branch' && scope.conversationId === conversationId && scope.branchId === branchId) ?? null),
        get: vi.fn(async (draftId: string) => {
          const draft = draftsById.get(draftId)
          if (!draft)
            throw new Error('Draft not found')
          return structuredClone(draft)
        }),
        open: vi.fn(async (input) => {
          const key = JSON.stringify(input.scope)
          const existing = draftsByScope.get(key)
          if (existing)
            return structuredClone(existing)
          const draft: LocalComposerDraft = {
            content: structuredClone(input.initialContent),
            draftId: input.draftId,
            executionConfig: structuredClone(input.initialExecutionConfig),
            modelSelection: structuredClone(input.initialModelSelection),
            revision: 0,
            scope: structuredClone(input.scope),
            updatedAt: '2026-09-06T00:00:00.000Z',
          }
          draftsById.set(draft.draftId, draft)
          draftsByScope.set(key, draft)
          return structuredClone(draft)
        }),
        save: vi.fn(async (input) => {
          const current = draftsById.get(input.draftId)
          if (!current || current.revision !== input.expectedRevision)
            throw new Error('Draft conflict')
          const draft: LocalComposerDraft = {
            ...current,
            content: structuredClone(input.content),
            executionConfig: structuredClone(input.executionConfig),
            modelSelection: structuredClone(input.modelSelection),
            revision: current.revision + 1,
            updatedAt: '2026-09-06T00:00:01.000Z',
          }
          draftsById.set(draft.draftId, draft)
          draftsByScope.set(JSON.stringify(draft.scope), draft)
          return structuredClone(draft)
        }),
      },
      composerResources: {
        onChanged: () => () => {},
        accept: vi.fn(async (input: BuddyComposerResourceAccept) => input.resources.map(resource => ({ ...resource, draftId: input.draftId, kind: 'image', state: 'importing' }))),
        complete: vi.fn(),
        fail: vi.fn(),
        list: vi.fn<LexoraDesktopApi['localChat']['composerResources']['list']>(async () => []),
        listSources: vi.fn(async () => ({ files: [] })),
        retry: vi.fn(),
        selectFiles: vi.fn(async () => []),
        selectSource: vi.fn(),
        selectSources: vi.fn(),
      },
      artifacts: {
        onChanged: vi.fn(() => () => {}),
        readText: vi.fn(),
      },
      automations: {
        onChanged: vi.fn(() => () => {}),
      },
      approvals: {
        approve: vi.fn(),
        deny: vi.fn(),
        list: vi.fn(async () => []),
      },
      chat: {
        cancel: vi.fn(),
        editUserMessage: vi.fn(),
        executeCommand: vi.fn(),
        onRunEvent: vi.fn(() => () => {}),
        regenerateAssistant: vi.fn(),
        startTurn: vi.fn(async (input: LocalStartTurnRequest) => {
          const draft = draftsById.get(input.draftId)
          if (!draft || draft.revision !== input.expectedRevision)
            throw new Error('Draft conflict')
          const committed: LocalComposerDraft = {
            ...draft,
            content: createBuddyUserContent(),
            revision: draft.revision + 1,
            scope: {
              branchId: 'branch-1',
              conversationId: 'conversation-1',
              kind: 'conversation_branch',
            },
            updatedAt: '2026-09-06T00:00:02.000Z',
          }
          draftsById.set(committed.draftId, committed)
          draftsByScope.delete(JSON.stringify(draft.scope))
          draftsByScope.set(JSON.stringify(committed.scope), committed)
          return {
            branchId: 'branch-1',
            conversationId: 'conversation-1',
            draftReceipt: {
              committedRevision: committed.revision,
              draftId: committed.draftId,
              sourceRevision: draft.revision,
            },
            run,
            runId: 'run-1',
          }
        }),
      },
      changes: {
        onChanged: vi.fn(() => () => {}),
        get: vi.fn(),
      },
      connectors: { list: vi.fn(async () => []) },
      context: {
        getUsageSnapshot: vi.fn(async () => ({
          contextWindow: 4096,
          createdAt: '2026-08-19T00:00:00.000Z',
          mcpTokens: 0,
          messageTokens: 0,
          modelId: 'model-1',
          providerId: 'provider-1',
          skillTokens: 0,
          systemPromptTokens: 20,
          toolTokens: 30,
          totalTokens: 50,
        })),
      },
      notifications: {
        onChanged: () => () => {},
        list: vi.fn(async () => ({ items: [], unseenCount: 0 })),
        markAllSeen: vi.fn(async () => ({ items: [], unseenCount: 0 })),
        markSeen: vi.fn(async () => ({ items: [], unseenCount: 0 })),
      },
      conversations: {
        onHistoryChanged: vi.fn(() => () => {}),
        onTimelineChanged: vi.fn(() => () => {}),
        onChanged: vi.fn(() => () => {}),
        activateBranch: vi.fn(),
        delete: vi.fn(),
        list: conversationsList,
        get: vi.fn(async (id: string) => (await conversationsList()).find(task => task.id === id) ?? null),
        listHistory: vi.fn(async (query: ConversationHistoryQuery) => ({
          items: query.kind === 'attention'
            ? []
            : (await conversationsList())
                .filter(task => query.kind !== 'ordinary' || task.spaceId === query.spaceId)
                .map(conversation => ({
                  conversation,
                  markState: { conversationId: conversation.id, markId: null, unread: false, resultRunId: null, readRevision: 0 },
                })),
          nextCursor: null,
        })),
        getHistoryEntries: vi.fn(async () => []),
        listBranches: vi.fn(async () => []),
        listMessages: vi.fn(async () => ({ items: [], nextCursor: null })),
        listTimeline: vi.fn(async () => ({ changeSets: [], items: [], nextCursor: null, outputs: [], runEvents: [], runs: [] })),
        setPermissionSettings: vi.fn(),
        setModelSelection: vi.fn(),
        getModelControls: vi.fn(async () => ({ current: null, next: { actorId: 'default', isMember: true, modelSelection: null } })),
      },
      spaces: {
        onChanged: () => () => {},
        create: vi.fn(),
        delete: vi.fn(),
        list: vi.fn(async () => []),
        searchFiles: vi.fn(async () => []),
        selectDirectory: vi.fn(async () => null),
        update: vi.fn(),
      },
      providers: {
        onChanged: () => () => {},
        listBuiltinPresets: vi.fn(async () => []),
        getDefaultModel: vi.fn(async () => ({ modelId: 'model-1', providerId: 'provider-1' })),
        list: vi.fn(async () => [{
          activeRunCount: 0,
          added: true,
          api: null,
          authTypes: ['api_key'],
          baseUrl: null,
          canSyncModels: true,
          custom: false,
          displayName: 'Provider',
          enabled: true,
          enabledModelCount: 1,
          id: 'provider-1',
          modelCount: 1,
          setupComplete: true,
          status: 'available',
          storedCredentialType: 'api_key',
          syncUnavailableReason: null,
        }]),
        listModels: vi.fn(async () => ['model-1', 'model-2'].map(modelId => ({
          available: true,
          catalogMatch: 'not_applicable',
          catalog: { source: null, selection: null, candidates: [] },
          metadataKnown: true,
          capabilityOverrides: null,
          fileInputMimeTypes: [],
          sourceCapabilities: { image: false, reasoningOptions: ['off', 'low', 'medium', 'high'] },
          api: 'openai-completions',
          capabilities: modelId === 'model-1' ? ['text'] : ['text', 'reasoning'],
          contextWindow: 4096,
          displayName: modelId === 'model-1' ? 'Model' : 'Model 2',
          enabled: true,
          hasParameterOverride: false,
          lastSeenAt: '2026-08-19T00:00:00.000Z',
          maxTokens: 1024,
          modelId,
          overrideContextWindow: null,
          overrideMaxTokens: null,
          providerId: 'provider-1',
          reasoningOptions: ['off', 'low', 'medium', 'high'],
          serviceTiers: [],
          source: 'builtin',
          sourceContextWindow: 4096,
          sourceMaxTokens: 1024,
          sourceParametersUpdated: false,
        }))),
        onAuthChallenge: vi.fn(() => () => {}),
        setDefaultModel: vi.fn(async value => value),
      },
      runs: {
        get: vi.fn(async () => run),
        list: vi.fn(async () => [run]),
        listEvents: vi.fn(async () => []),
      },
      runtime: {
        getStatus: vi.fn(async () => ({
          lastError: null,
          pid: 1,
          restartAttempt: 0,
          status: 'ready',
        })),
        onStateChanged: vi.fn(() => () => {}),
      },
      skills: { list: vi.fn(async () => ({ diagnostics: [], skills: [] })) },
      taskFiles: { resolve: vi.fn<LexoraDesktopApi['localChat']['taskFiles']['resolve']>() },
      usage: { getSnapshot: vi.fn() },
      workspaceState: {
        read: vi.fn(async () => null),
        write: vi.fn(async value => ({
          key: 'buddy.chat.workspace.v2',
          updatedAt: '2026-08-14T00:00:00.000Z',
          value,
        })),
      },
    },
    settings: {
      get: vi.fn(async () => Promise.reject(new Error('settings unavailable'))),
      update: vi.fn(),
    },
    window: {},
  } as unknown as LexoraDesktopApi & {
    localChat: LexoraDesktopApi['localChat'] & {
      chat: LexoraDesktopApi['localChat']['chat'] & { startTurn: ReturnType<typeof vi.fn> }
    }
  }
}

function itemIds(items: readonly { id: string }[]): string[] {
  return items.map(item => item.id)
}
