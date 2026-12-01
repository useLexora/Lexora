import type { ExtensionAgentDescriptor } from '../../../../shared/extensions/extensionAgent'
import type { TurnRequestCommit } from '../../chat/TurnRequestService'
import type { ConversationMetadataCommit } from '../../conversations/ConversationMetadataService'
import type { ExtensionAgentRuntime } from '../ExtensionAgentRuntime'
import { deferred } from '@buddy-tests/deferred'
import { expect, it, vi } from 'vitest'
import { Emitter } from '../../../../shared/events/Emitter'
import { createConversationRepository } from '../../storage/conversationRepository'
import { openBuddyDatabase } from '../../storage/database'
import { createExtensionInvocationRepository } from '../../storage/extensionInvocationRepository'
import { bindExtensionActions } from '../bindExtensionActions'
import { ExtensionActionService } from '../ExtensionActionService'

function branchFixture() {
  const database = openBuddyDatabase({ databasePath: ':memory:' })
  const tasks = createConversationRepository(database)
  const createdAt = new Date().toISOString()
  const task = tasks.create({ id: 'task', branchId: 'initial', title: null, spaceId: null, approvalPolicy: 'policy', executionProfile: 'workspace_write', createdAt })
  tasks.createBranch({ id: 'sibling', conversationId: task.id, parentBranchId: null, forkedFromMessageId: null, createdAt, activate: false })
  const manual = { conversationId: task.id, extensionId: 'tests.actions', actionId: 'tests.actions.work' }
  const plugin: ExtensionAgentDescriptor = { id: manual.extensionId, name: 'Actions', revision: 'package', configurationRevision: 'config', agent: { instructions: '', tools: [], actions: [{ id: manual.actionId, title: 'Work', triggers: ['user', 'task:input:committed', 'task:reply:started'] }] } }
  const calls = new Map<string, { signal: AbortSignal, release: () => void }>()
  const service = new ExtensionActionService({
    runtime: { descriptors: async () => [plugin], invoke: async (_plugin, request, _scope, signal) => {
      if (!('action' in request))
        throw new Error('Expected action')
      const { cause } = request
      const gate = deferred<void>()
      calls.set(cause.type === 'user' ? 'user' : `${cause.type}/${cause.data.runId}`, { signal, release: gate.resolve })
      await gate.promise
      signal.throwIfAborted()
      return { status: 'completed' }
    } },
    repository: createExtensionInvocationRepository(database),
    capture: (_id, cause) => ({ branchId: cause.type === 'user' ? 'initial' : cause.data.branchId, sourceMessageId: null }),
  })
  const turns = new Emitter<TurnRequestCommit>(() => {})
  const metadata = new Emitter<ConversationMetadataCommit>(() => {})
  const unused = () => ({ dispose() {} })
  const binding = bindExtensionActions(service, { turns: { onDidCommit: turns.event }, metadata: { onDidCommit: metadata.event }, events: { onDidCommit: unused }, deletions: { onDidCommit: unused }, execution: { onDidSettle: unused }, runs: { findById: () => null } })
  return {
    calls,
    service,
    manual,
    task,
    turns,
    metadata,
    input: (branchId: string, runId: string) => service.dispatch({ type: 'task:input:committed', data: { conversationId: task.id, branchId, runId, messageId: `message-${runId}`, commitId: `commit-${runId}` } }),
    async entered(key: string) {
      await vi.waitFor(() => expect(calls.has(key)).toBe(true))
      return calls.get(key)!
    },
    async dispose() {
      binding.dispose()
      service.cancel()
      for (const call of calls.values()) call.release()
      await service.dispose()
      database.close()
    },
  }
}

it('keeps sibling actions concurrent and their reply hooks live while replacing only the same branch input', async () => {
  const f = branchFixture()
  try {
    f.input('initial', 'first')
    const first = await f.entered('task:input:committed/first')
    f.input('sibling', 'old')
    const old = await f.entered('task:input:committed/old')
    f.turns.fire({ conversationId: f.task.id, branchId: 'sibling', runId: 'regenerated', commitId: 'legacy', requestId: 'request', facts: [{ kind: 'branch.created', parentBranchId: 'initial' }, { kind: 'task.branch_activated' }, { kind: 'run.queued' }] })
    expect(first.signal.aborted).toBe(false)
    expect(old.signal.aborted).toBe(false)

    f.service.replyStarted('first')
    f.input('sibling', 'new')
    f.service.replyStarted('old')
    expect(old.signal.aborted).toBe(true)
    expect(first.signal.aborted).toBe(false)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(f.calls.has('task:input:committed/new')).toBe(false)
    old.release()
    const replacement = await f.entered('task:input:committed/new')
    first.release()
    const reply = await f.entered('task:reply:started/first')
    expect(f.calls.has('task:reply:started/old')).toBe(false)
    expect(replacement.signal.aborted).toBe(false)
    expect(reply.signal.aborted).toBe(false)

    f.metadata.fire({ commitId: 'rename', kind: 'title', titleSource: 'manual', conversation: f.task })
    expect(replacement.signal.aborted).toBe(true)
    expect(reply.signal.aborted).toBe(true)
  }
  finally { await f.dispose() }
})

it('pins a menu action to the host branch, supersedes its same-key work, and drains it with all task branches', async () => {
  const f = branchFixture()
  try {
    f.input('initial', 'first')
    f.input('sibling', 'other')
    const first = await f.entered('task:input:committed/first')
    const other = await f.entered('task:input:committed/other')
    const manual = f.service.invoke(f.manual)
    await vi.waitFor(() => expect(first.signal.aborted).toBe(true))
    expect(other.signal.aborted).toBe(false)
    first.release()
    const active = await f.entered('user')
    f.input('sibling', 'next')
    expect(other.signal.aborted).toBe(true)
    expect(active.signal.aborted).toBe(false)
    other.release()
    const next = await f.entered('task:input:committed/next')

    let drained = false
    const cancelling = f.service.cancelAndWait(f.task.id).then(() => {
      drained = true
    })
    expect(active.signal.aborted).toBe(true)
    expect(next.signal.aborted).toBe(true)
    active.release()
    await expect(manual).rejects.toMatchObject({ name: 'AbortError' })
    expect(drained).toBe(false)
    next.release()
    await cancelling
    expect(drained).toBe(true)
  }
  finally { await f.dispose() }
})

it('drains cancelled task actions before deletion without waiting for unrelated tasks', async () => {
  const database = openBuddyDatabase({ databasePath: ':memory:' })
  const conversations = createConversationRepository(database)
  for (const id of ['one', 'two'])
    conversations.create({ id, branchId: `branch-${id}`, title: null, spaceId: null, approvalPolicy: 'policy', executionProfile: 'workspace_write', createdAt: new Date().toISOString() })
  const plugin: ExtensionAgentDescriptor = { id: 'tests.drain', name: 'Drain', revision: 'package', configurationRevision: 'config', agent: { instructions: '', tools: [], actions: [{ id: 'tests.drain.manual', title: 'Manual', triggers: ['user'] }] } }
  const gates = new Map(['one', 'two'].map(id => [id, deferred<void>()]))
  const signals = new Map<string, AbortSignal>()
  const entered = deferred<void>()
  const runtime: Pick<ExtensionAgentRuntime, 'descriptors' | 'invoke'> = {
    descriptors: async () => [plugin],
    invoke: async (_plugin, _request, scope, signal) => {
      signals.set(scope.conversationId, signal)
      if (signals.size === 2)
        entered.resolve()
      await gates.get(scope.conversationId)!.promise
      return { status: 'completed' }
    },
  }
  const service = new ExtensionActionService({ runtime, repository: createExtensionInvocationRepository(database), capture: conversationId => ({ branchId: `branch-${conversationId}`, sourceMessageId: null }) })
  try {
    const actions = ['one', 'two'].map(conversationId => service.invoke({ conversationId, extensionId: plugin.id, actionId: 'tests.drain.manual' }))
    await entered.promise
    let drained = false
    const draining = service.cancelAndWait('one').then(() => {
      drained = true
    })
    await Promise.resolve()
    expect(signals.get('one')!.aborted).toBe(true)
    expect(signals.get('two')!.aborted).toBe(false)
    expect(drained).toBe(false)
    gates.get('one')!.resolve()
    await draining
    expect(database.prepare('SELECT conversation_id, status FROM extension_invocations ORDER BY conversation_id').all()).toEqual([
      { conversation_id: 'one', status: 'cancelled' },
      { conversation_id: 'two', status: 'running' },
    ])
    gates.get('two')!.resolve()
    await Promise.all(actions)
  }
  finally {
    for (const gate of gates.values()) gate.resolve()
    await service.dispose()
    database.close()
  }
})
