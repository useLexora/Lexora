import type { ToolCall } from '@earendil-works/pi-ai'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { DatabaseSync } from 'node:sqlite'
import type { BuddyPermissionSettings } from '../../../../../shared/permissions/permissionMode'
import type { BuddyExtensionRunContext } from '../../extensions/BuddyExtensionRunContext'
import process from 'node:process'
import { validateToolArguments } from '@earendil-works/pi-ai'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buddySettingsSchema } from '../../../../../shared/buddies/buddySettings'
import { EXECUTION_MAILBOX_ENTRY_TYPE, executionMailboxMessageSchema } from '../../../../../shared/executions/executionApi'
import { managedBuddyFixture } from '../../../buddies/__tests__/managedBuddyFixture'
import { BuddyDefinitionResolver } from '../../../buddies/BuddyDefinitionResolver'
import { createExecutionStorageFixture } from '../../../storage/__tests__/executionFixture'
import { createSpaceTurnFixture } from '../../../storage/__tests__/turnExecutionContextFixture'
import { createConversationMemberRepository } from '../../../storage/conversationMemberRepository'
import { openBuddySqliteDatabase } from '../../../storage/database'
import { createMailboxRepository, hashExecutionMailboxMessage } from '../../../storage/mailboxRepository'
import { createDelegationCapability } from '../../extensions/delegationCapability'
import { getPiShellToolName } from '../../extensions/piBuiltinTools'
import { delegationInputSchema, ExecutionDelegationService } from '../ExecutionDelegationService'
import { renderMailboxMessage } from '../executionMailboxEntries'

const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).reverse().forEach(cleanup => cleanup()))

function fixture(database?: DatabaseSync) {
  const f = createExecutionStorageFixture(undefined, database)
  cleanups.push(() => f.database.close())
  const members = createConversationMemberRepository(f.database)
  const definitions = new BuddyDefinitionResolver({ buddies: f.buddies, members, providers: { getDefaultModel: async () => null, executionModels: { resolveAvailable: async () => {
    throw new Error('Preflight must follow durable admission')
  }, getServiceTiers: () => [] } } })
  const readResult = vi.fn(async () => 'Completed report')
  const send = vi.fn()
  const wait = vi.fn()
  const service = new ExecutionDelegationService({
    readResult,
    readToolOptions: async () => ['read', 'write', getPiShellToolName(process.platform)].map(name => ({ name, id: JSON.stringify(['builtin', 'core', name]), title: name, source: { kind: 'builtin', id: 'core', title: 'Core' } })),
    buddies: f.buddies,
    members,
    definitions,
    executions: f.executions,
    mailbox: createMailboxRepository(f.database),
    coordinator: {
      assertShellExecutionAllowed: () => {},
      admitChild: async input => f.executions.admitChild(input).execution,
      send,
      forward: vi.fn(),
      wait,
      answerQuestion: vi.fn(),
      cancel: async () => false,
    },
    stopExecution: async () => false,
  })
  const controller = new AbortController()
  const identity = definitions.resolveSnapshotIdentity(f.snapshot('default'))
  const run: BuddyExtensionRunContext = { actorIdentity: { id: identity.id, name: identity.name, description: identity.description, kind: identity.kind }, runId: 'root', signal: controller.signal, requestModel: { providerId: 'current-provider', modelId: 'M1', reasoning: 'high', serviceTier: null }, flushProjectedEvents: async () => {}, onToolExecutionAuthorized: async () => {} }
  let permissions: BuddyPermissionSettings = { approvalPolicy: 'policy', executionProfile: 'workspace_write' }
  const caller = { run, getPermissions: () => permissions }
  return { ...f, caller, controller, service, send, wait, readResult, setPermissions: (value: BuddyPermissionSettings) => {
    permissions = value
  } }
}

function delegationTool(f: ReturnType<typeof fixture>, actorKind: 'actor' | 'npc' = 'actor') {
  let tool: ToolDefinition | undefined
  createDelegationCapability({ service: f.service, runContext: { current: f.caller.run }, getPermissions: f.caller.getPermissions, actorKind }).extension.factory({
    registerTool: (registered: ToolDefinition) => { tool = registered },
  } as never)
  if (!tool)
    throw new Error('Missing collaboration tool')
  return tool
}

function validateInput(tool: ToolDefinition, input: ToolCall['arguments']) {
  return validateToolArguments(tool, { type: 'toolCall', id: 'call', name: tool.name, arguments: input })
}

describe('execution delegation boundary', () => {
  it('reports only direct children and caller peers in admission order with one shared root budget', () => {
    const f = fixture()
    f.executions.admitChild(f.child('z-actor', f.actor.id))
    f.executions.claimWorking(f.fence('z-actor'))
    f.executions.admitChild(f.child('nested', f.npc.id, 'z-actor'))
    f.executions.admitChild(f.child('a-peer'))
    const status = f.service.status('z-actor', 'z-actor')
    expect(status.children).toMatchObject([{ runId: 'nested', actorId: f.npc.id }])
    expect(status.peers).toMatchObject([{ runId: 'a-peer', questions: [] }])
    expect(status.budget.remaining).toBe(status.budget.childAttempts - 3)
    expect(f.service.status('z-actor', 'root').children.map(child => child.runId)).toEqual(['z-actor', 'a-peer'])
    expect(() => f.service.status('a-peer', 'nested')).toThrow(expect.objectContaining({ code: 'unauthorized' }))
  })

  it.each([undefined, null, '', 'unused', 'source-from-another-run'])('accepts an irrelevant inputSourceId=%s without changing discovery', async (inputSourceId) => {
    const f = fixture()
    const tool = delegationTool(f)
    const value = Object.freeze({ operation: 'list', ...inputSourceId === undefined ? {} : { inputSourceId } })
    const expected = await f.service.execute(f.caller, 'plain-list', { operation: 'list' }, f.controller.signal)
    await expect(f.service.execute(f.caller, 'list', validateInput(tool, value), f.controller.signal)).resolves.toEqual(expected)
    expect(value).toEqual({ operation: 'list', ...inputSourceId === undefined ? {} : { inputSourceId } })
    expect(f.executions.listTree('root')).toHaveLength(1)
  })

  it('keeps delegation idempotent when an unused source placeholder changes', async () => {
    const f = fixture()
    const tool = delegationTool(f)
    const input = { operation: 'delegate', targetId: f.npc.id, text: 'Inspect the assigned inputs', inputSourceId: 'unused' }
    const result = await f.service.execute(f.caller, 'assignment', validateInput(tool, input), f.controller.signal)
    await expect(f.service.execute(f.caller, 'assignment', validateInput(tool, { ...input, inputSourceId: 'another-placeholder' }), f.controller.signal)).resolves.toEqual(result)
    expect(f.executions.listTree('root')).toHaveLength(2)
  })

  it.each(['actor', 'npc'] as const)('accepts unused source fields for %s status without changing execution visibility', async (kind) => {
    const f = fixture()
    const tool = delegationTool(f, kind)
    f.executions.admitChild(f.child('child'))
    const caller = kind === 'actor' ? f.caller : { ...f.caller, run: { ...f.caller.run, runId: 'child' } }
    const expected = await f.service.execute(caller, 'plain-status', { operation: 'status' }, f.controller.signal)
    await expect(f.service.execute(caller, 'status', validateInput(tool, { operation: 'status', inputSourceId: 'unused' }), f.controller.signal)).resolves.toEqual(expected)
  })

  it.each([
    null,
    [],
    { operation: 'list', inputSourceId: 7 },
    { operation: 'list', inputSourceId: {} },
    { operation: 'list', inputSourceId: [] },
    { operation: 'list', unknown: 'unused' },
    { operation: 'unknown', inputSourceId: 'unused' },
    { operation: 'delegate', targetId: '', text: 'Inspect', inputSourceId: 'unused' },
    { operation: 'delegate', targetId: 'x'.repeat(257), text: 'Inspect', inputSourceId: 'unused' },
    { operation: 'delegate', targetId: 'npc', text: '  ', inputSourceId: 'unused' },
    { operation: 'send', runId: '', text: 'Supplement', inputSourceId: 'unused' },
    { operation: 'answer', questionId: 'x'.repeat(129), text: 'Answer', inputSourceId: 'unused' },
    { operation: 'delegate', contextSourceIds: [''], inputSourceId: 'unused' },
    { operation: 'delegate', attachmentIds: ['x'.repeat(257)], inputSourceId: 'unused' },
    { operation: 'wait', timeoutMs: 0, inputSourceId: 'unused' },
    { operation: 'result', offset: -1, inputSourceId: 'unused' },
    { operation: 'forward', runId: 'child' },
    { operation: 'forward', runId: 'child', inputSourceId: '' },
    { operation: 'forward', runId: 'child', inputSourceId: 'x'.repeat(257) },
    { operation: 'forward', inputSourceId: 'source' },
    { operation: 'forward', runId: '', inputSourceId: 'source' },
    { operation: 'forward', runId: 'child', inputSourceId: 'source', text: 'replacement' },
    { operation: 'forward', runId: 'child', inputSourceId: 'source', attachmentIds: [] },
    { operation: 'forward', runId: 'child', inputSourceId: 'source', contextSourceIds: [] },
  ])('rejects malformed input and forward overrides: %j', async (input) => {
    const f = fixture()
    await expect(f.service.execute(f.caller, 'invalid', input, f.controller.signal)).rejects.toThrow()
    expect(f.executions.listTree('root')).toHaveLength(1)
  })

  it('retains required forward IDs after public tool validation and rejects unknown fields in both layers', () => {
    const f = fixture()
    const tool = delegationTool(f)
    const forward = { operation: 'forward', runId: 'child', inputSourceId: 'source' }
    expect(delegationInputSchema.parse(validateInput(tool, forward))).toEqual(forward)
    expect(() => validateInput(tool, { operation: 'list', unknown: 'unused' })).toThrow()
    expect(() => delegationInputSchema.parse(validateInput(tool, { ...forward, inputSourceId: null }))).toThrow()
    expect(() => validateInput(delegationTool(f, 'npc'), forward)).toThrow()
  })

  it('returns a recoverable tool error for a forward override and accepts the next ordinary call', async () => {
    const f = fixture()
    const tool = delegationTool(f)
    const context = { sessionManager: { getBranch: () => [] } } as never
    const rejected = await tool.execute('invalid-forward', validateInput(tool, { operation: 'forward', runId: 'child', inputSourceId: 'source', text: 'replacement' }), f.controller.signal, undefined, context)
    expect(rejected).toMatchObject({ isError: true, details: { code: 'invalid_request' } })
    const accepted = await tool.execute('list-after-error', validateInput(tool, { operation: 'list', inputSourceId: 'unused' }), f.controller.signal, undefined, context)
    expect(accepted.details).toMatchObject({ self: { id: 'default' }, npcs: [{ id: f.npc.id }] })
    expect(f.executions.listTree('root')).toHaveLength(1)
  })

  it('does not grant access to another execution tree through an unused source ID', async () => {
    const f = fixture()
    f.runs.create({ ...f.runs.findById('root')!, id: 'other-root', rootRunId: 'other-root', buddyId: f.actor.id, actorSnapshot: f.snapshot(f.actor.id) })
    await expect(f.service.execute(f.caller, 'cross-root', { operation: 'send', runId: 'other-root', text: 'Supplement', inputSourceId: 'unused' }, f.controller.signal)).rejects.toMatchObject({ code: 'unauthorized' })
    expect(f.executions.listTree('other-root')).toHaveLength(1)
  })

  it.each(['disabled', 'removed', 'unavailable', 'dependency'] as const)('hides %s managed NPCs and rejects stale target IDs without blocking actor partners', async (reason) => {
    const f = fixture()
    const managed = managedBuddyFixture(f.database)
    const npc = f.buddies.upsertManagedNpc(managed.input)
    const actor = f.buddies.get('default')
    f.buddies.update({ buddyId: actor.id, expectedRevision: actor.revision, settings: buddySettingsSchema.parse({ ...actor.settings, npcIds: [npc.id] }) })
    f.runs.create({ ...f.runs.findById('root')!, id: 'managed-root', rootRunId: 'managed-root', actorSnapshot: f.snapshot('default') })
    const caller = { ...f.caller, run: { ...f.caller.run, runId: 'managed-root' } }
    await expect(f.service.execute(caller, 'before', { operation: 'list' }, f.controller.signal)).resolves.toMatchObject({ npcs: [{ id: npc.id }] })
    if (reason === 'dependency')
      managed.sources.setUnavailableReason(npc.id, 'dependency_unavailable')
    else
      managed.sources.setState(npc.id, reason)
    await expect(f.service.execute(caller, 'after', { operation: 'list' }, f.controller.signal)).resolves.toMatchObject({ actors: [{ id: f.actor.id }], npcs: [] })
    await expect(f.service.execute(caller, 'stale', { operation: 'delegate', targetId: npc.id, text: 'Inspect' }, f.controller.signal)).rejects.toMatchObject({ code: 'unauthorized' })
    expect(f.runs.findById('managed-root')?.actorSnapshot?.settings.npcIds).toEqual([npc.id])
  })

  it('identifies an accepted partner separately from the other delegation targets after profile changes', async () => {
    const f = fixture()
    const actor = f.buddies.get(f.actor.id)
    f.buddies.update({ buddyId: actor.id, expectedRevision: actor.revision, settings: buddySettingsSchema.parse({ ...actor.settings, model: f.caller.run.requestModel }) })
    const accepted = await f.service.execute(f.caller, 'delegate-partner', { operation: 'delegate', targetId: f.actor.id, text: 'The user assigned the review to Reviewer.' }, f.controller.signal) as { runId: string }
    const profile = f.buddies.get(f.actor.id)
    f.buddies.update({ buddyId: profile.id, expectedRevision: profile.revision, name: 'Renamed partner', description: 'Updated background' })
    const child = { ...f.caller, run: { ...f.caller.run, runId: accepted.runId, actorIdentity: { id: profile.id, name: profile.name, description: profile.description, kind: profile.kind } } }
    const catalog = await f.service.execute(child, 'partner-list', { operation: 'list' }, f.controller.signal) as { self: unknown, actors: { id: string }[], npcs: { id: string }[] }
    expect(catalog.self).toEqual({ id: profile.id, name: profile.name, description: profile.description, kind: 'actor', executionKind: 'actor_child' })
    expect(catalog.actors.map(actor => actor.id)).toContain('default')
    expect([...catalog.actors, ...catalog.npcs].map(actor => actor.id)).not.toContain(profile.id)
  })

  it('keeps a legacy execution identity stable after profile changes even with no eligible targets', async () => {
    const f = fixture()
    const profile = f.buddies.get('default')
    const stored = f.runs.findById('root')!.actorSnapshot
    f.conversations.removeMember({ id: 'conversation', buddyId: f.actor.id, updatedAt: '2026-10-26T00:00:00.000Z' })
    f.buddies.update({ buddyId: profile.id, expectedRevision: profile.revision, name: 'New profile name', description: 'New profile background', settings: buddySettingsSchema.parse({ ...profile.settings, npcTeamEnabled: false }) })
    const catalog = await f.service.execute(f.caller, 'legacy-list', { operation: 'list' }, f.controller.signal)
    expect(catalog).toEqual({ self: { id: profile.id, name: profile.name, description: profile.description, kind: profile.kind, executionKind: 'root' }, actors: [], npcs: [] })
    expect(f.runs.findById('root')!.actorSnapshot).toEqual(stored)
  })

  it('revokes and restores NPC targets for an already accepted caller without removing actor partners or bindings', async () => {
    const f = fixture()
    const before = f.buddies.get('default').settings
    const setEnabled = (npcTeamEnabled: boolean) => {
      const actor = f.buddies.get('default')
      f.buddies.update({ buddyId: actor.id, expectedRevision: actor.revision, settings: buddySettingsSchema.parse({ ...actor.settings, npcTeamEnabled }) })
    }
    setEnabled(false)
    await expect(f.service.execute(f.caller, 'off-list', { operation: 'list' }, f.controller.signal)).resolves.toMatchObject({ actors: [{ id: f.actor.id }], npcs: [] })
    await expect(f.service.execute(f.caller, 'off-delegate', { operation: 'delegate', targetId: f.npc.id, text: 'Inspect' }, f.controller.signal)).rejects.toMatchObject({ code: 'unauthorized' })
    expect(f.executions.listTree('root')).toHaveLength(1)
    expect(f.buddies.get('default').settings).toEqual({ ...before, npcTeamEnabled: false })
    setEnabled(true)
    await expect(f.service.execute(f.caller, 'on-list', { operation: 'list' }, f.controller.signal)).resolves.toMatchObject({ npcs: [{ id: f.npc.id }] })
    const accepted = await f.service.execute(f.caller, 'on-delegate', { operation: 'delegate', targetId: f.npc.id, text: 'Inspect' }, f.controller.signal) as { runId: string }
    setEnabled(false)
    expect(f.executions.find(accepted.runId)?.phase).toBe('queued')
    expect(f.buddies.get('default').settings.npcIds).toEqual(before.npcIds)
  })

  it('routes child progress only to its caller and preserves separate inspection permissions', async () => {
    const f = fixture()
    f.executions.admitChild(f.child('child'))
    f.executions.claimWorking(f.fence('child'))
    const child = { ...f.caller, run: { ...f.caller.run, runId: 'child' } }
    const report = { operation: 'report', text: 'Validated the first boundary; continuing the task' }
    await expect(f.service.execute(child, 'progress', report, f.controller.signal)).resolves.toEqual({ runId: 'root', status: 'queued' })
    expect(f.send.mock.calls[0]).toEqual(['child', expect.objectContaining({ kind: 'supplement', purpose: 'progress', targetRunId: 'root', text: report.text })])
    await expect(f.service.execute(child, 'inspect-parent', { operation: 'status', runId: 'root' }, f.controller.signal)).resolves.toMatchObject({ runId: 'root', questions: [] })
    await expect(f.service.execute(child, 'override', { ...report, runId: 'root' }, f.controller.signal)).rejects.toMatchObject({ code: 'unauthorized' })
    await expect(f.service.execute(f.caller, 'root-report', report, f.controller.signal)).rejects.toMatchObject({ code: 'unauthorized' })
    f.executions.admitChild(f.child('sibling'))
    await expect(f.service.execute(child, 'sibling', { operation: 'send', runId: 'sibling', text: 'Relevant finding' }, f.controller.signal)).resolves.toMatchObject({ runId: 'sibling', status: 'accepted' })
  })

  it.each(['result', 'cancel', 'wait'])('does not grant sibling %s authority while allowing focused peer messages', async (operation) => {
    const f = fixture()
    f.executions.admitChild(f.child('child'))
    f.executions.admitChild(f.child('sibling'))
    f.executions.claimWorking(f.fence('child'))
    const caller = { ...f.caller, run: { ...f.caller.run, runId: 'child' } }
    await expect(f.service.execute(caller, 'peer', { operation, runId: 'sibling' }, f.controller.signal)).rejects.toMatchObject({ code: 'unauthorized' })
    expect(f.executions.find('sibling')?.phase).toBe('queued')
  })

  it('returns unresolved caller questions already delivered in the journal instead of waiting for the blocked child', async () => {
    const f = fixture()
    f.executions.admitChild(f.child('child'))
    f.executions.claimWorking(f.fence('child'))
    const payload = { messageId: 'question', questionId: 'question', sourceRunId: 'child', sourceSequence: 1, targetRunId: 'root', targetGeneration: 0, kind: 'question' as const, audience: 'caller' as const, text: 'Which scope should I use?' }
    const message = executionMailboxMessageSchema.parse({ ...payload, payloadHash: hashExecutionMailboxMessage(payload) })
    const mailbox = createMailboxRepository(f.database)
    const now = '2026-10-26T00:00:00.000Z'
    mailbox.project({ runId: 'child', sequence: 1, createdAt: now, type: 'execution.mailbox.sent', payload: message })
    const manager = SessionManager.inMemory()
    manager.appendCustomEntry('lexora.conversation.checkpoint.v1', { runId: 'root', branchId: 'branch', position: 'before' })
    const entryId = manager.appendCustomMessageEntry(EXECUTION_MAILBOX_ENTRY_TYPE, renderMailboxMessage(message), false, message)
    mailbox.project({ runId: 'root', sequence: 1, createdAt: now, type: 'execution.mailbox.accepted', payload: { sourceRunId: 'child', messageId: 'question', payloadHash: message.payloadHash, contextEntryId: entryId } })
    f.wait.mockImplementation(() => new Promise(() => {}))
    const answer = await Promise.race([
      f.service.execute(f.caller, 'wait', { operation: 'wait', runId: 'child' }, f.controller.signal, manager.getBranch()),
      new Promise(resolve => setTimeout(resolve, 50, 'blocked')),
    ])
    expect(answer).toMatchObject({ runId: 'child', waitStatus: 'needs_answer', questionsForCaller: [{ runId: 'child', questionId: 'question', text: payload.text }], updates: [] })
    expect(mailbox.find('question')?.state).toBe('accepted')
    expect(f.executions.find('child')?.phase).toBe('working')
  })

  it('includes a message received while a wait is timing out', async () => {
    const f = fixture()
    f.executions.admitChild(f.child('child'))
    f.wait.mockResolvedValue('timedout')
    const waiting = f.service.execute(f.caller, 'wait', { operation: 'wait' }, f.controller.signal)
    const payload = { messageId: 'late', sourceRunId: 'child', sourceSequence: 1, targetRunId: 'root', targetGeneration: 0, kind: 'supplement' as const, text: 'New finding' }
    const message = executionMailboxMessageSchema.parse({ ...payload, payloadHash: hashExecutionMailboxMessage(payload) })
    createMailboxRepository(f.database).project({ runId: 'child', sequence: 1, createdAt: '2026-10-26T00:00:00.000Z', type: 'execution.mailbox.sent', payload: message })
    await expect(waiting).resolves.toMatchObject({ waitStatus: 'timedout', updates: [message] })
  })

  it('rejects a supplement with no explicit receiver or with a self receiver', async () => {
    const f = fixture()
    for (const runId of [undefined, 'root'])
      await expect(f.service.execute(f.caller, 'loop', { operation: 'send', runId, text: 'Acknowledged' }, f.controller.signal)).rejects.toThrow()
  })

  it('reads completed reports in pages without reopening the child or reading siblings', async () => {
    const f = fixture()
    f.executions.admitChild(f.child('child'))
    await expect(f.service.execute(f.caller, 'pending-result', { operation: 'result', runId: 'child' }, f.controller.signal)).resolves.toMatchObject({ result: null })
    f.executions.beginClosing(f.fence('child'), 'failure')
    f.executions.finishClosing(f.fence('child'), 'failed', '2026-10-12T00:01:00.000Z', 'MODEL_UNAVAILABLE')
    f.readResult.mockResolvedValue('A'.repeat(32000).concat('Complete remaining findings'))
    const first = await f.service.execute(f.caller, 'result', { operation: 'result', runId: 'child' }, f.controller.signal) as { result: string, nextOffset: number | null }
    expect(first).toMatchObject({ status: 'failed' })
    const remaining = first.nextOffset === null ? '' : (await f.service.execute(f.caller, 'remaining', { operation: 'result', runId: 'child', offset: first.nextOffset }, f.controller.signal) as { result: string }).result
    expect(first.result + remaining).toBe('A'.repeat(32000).concat('Complete remaining findings'))
    expect(f.executions.find('child')?.phase).toBe('closed')
  })

  it('accepts an isolated child before capability preflight and captures the actual request model', async () => {
    const f = fixture()
    const request = { operation: 'delegate', targetId: f.npc.id, text: 'Inspect only the named file' }
    const first = await f.service.execute(f.caller, 'first-call', request, f.controller.signal) as { runId: string }
    const original = f.executions.find(first.runId)!
    expect(original).toMatchObject({ phase: 'queued', run: { parentRunId: 'root', model: 'M1', provider: 'current-provider', actorSnapshot: { modelSource: 'caller', model: { reasoning: 'high' } } }, initialInput: { prompt: request.text, attachmentIds: [], contextItems: [] } })
    const duplicate = await f.service.execute(f.caller, 'first-call', request, f.controller.signal)
    expect(duplicate).toMatchObject({ runId: first.runId })
    f.caller.run.requestModel = { providerId: 'next-provider', modelId: 'M2', reasoning: 'medium', serviceTier: 'priority' }
    const second = await f.service.execute(f.caller, 'second-call', request, f.controller.signal) as { runId: string }
    expect(f.executions.find(second.runId)?.run.actorSnapshot?.model).toEqual(f.caller.run.requestModel)
    expect(f.executions.find(first.runId)?.run.model).toBe('M1')
    expect(f.executions.find(second.runId)?.run.threadId).not.toBe(original.run.threadId)
    expect(f.database.prepare('SELECT count(*) AS count FROM messages').get()?.count).toBe(0)
  })

  it('uses the Linux tool catalogue and freezes the same bound target and file ceiling for child work', async () => {
    const f = fixture(openBuddySqliteDatabase({ databasePath: ':memory:' }))
    const chat = createSpaceTurnFixture(f.database, { ssh: { alias: 'worker', identity: 'b'.repeat(64), uid: 1000, user: 'dev', home: '/home/dev' } })
    const initial = f.buddies.get(f.npc.id)
    f.buddies.update({ buddyId: initial.id, expectedRevision: initial.revision, settings: { ...buddySettingsSchema.parse(initial.settings), tools: { mode: 'all' } } })
    const getLinuxToolOptions = () => ['read', 'write', 'lexora_web_fetch', 'lexora_host_shell', 'lexora_desktop_shell', 'lexora_result_copy', 'lexora_workspace_preview'].map(name => ({
      name,
      title: name,
      id: JSON.stringify(['builtin', 'core', name]),
      source: { kind: 'builtin' as const, id: 'core', title: 'Fixture' },
    }))
    const input = { operation: 'delegate', targetId: f.npc.id, text: 'Check the selected workspace' }
    await expect(f.service.execute({ ...f.caller, getLinuxToolOptions }, 'unbound', input, f.controller.signal)).rejects.toMatchObject({ code: 'stale' })
    const root = chat.turns.prepare(await chat.prepare('start'))
    chat.runs.markRunning(root.runId, chat.now)
    const caller = { ...f.caller, run: { ...f.caller.run, runId: root.runId }, getLinuxToolOptions }
    const executionContext = { additionalDirectoryBindings: [{ id: 'shared', revision: 1 }], primaryDirectoryBinding: { id: 'project', revision: 1 }, spaceId: chat.space.id }
    expect(f.runs.findById(root.runId)?.executionContext).toEqual(executionContext)
    await expect(f.service.execute(caller, 'dual-shell', { operation: 'list' }, f.controller.signal)).resolves.toMatchObject({
      npcs: [{
        id: f.npc.id,
        shell: { tool: 'lexora_host_shell', target: 'linux', dialect: 'bash' },
        ...process.platform !== 'darwin' ? { desktopShell: { tool: 'lexora_desktop_shell', target: 'desktop', dialect: getPiShellToolName(process.platform) } } : {},
      }],
    })
    f.executions.setFileAccessCeiling(root.runId)
    await expect(f.service.execute(caller, 'catalog', { operation: 'list' }, f.controller.signal)).resolves.toMatchObject({
      npcs: [{ id: f.npc.id, tools: ['read', 'lexora_web_fetch'], shell: null, fileAccessLimit: 'read_only' }],
    })
    const { runId } = await f.service.execute(caller, 'bound', input, f.controller.signal) as { runId: string }
    expect(f.executions.find(runId)).toMatchObject({ fileAccessCeiling: 'read_only', run: { executionContext } })
    const close = (id: string) => {
      f.runs.reconcileTerminal(id, 'completed', chat.now, null)
      f.database.prepare('UPDATE execution_state SET cleanup_state = \'clean\' WHERE run_id = ?').run(id)
    }
    close(runId)
    const resumed = await f.service.execute(caller, 'continue', { operation: 'resume', runId, text: 'Continue on the same target' }, f.controller.signal) as { runId: string }
    expect(f.executions.find(resumed.runId)).toMatchObject({ fileAccessCeiling: 'read_only', work: { previousRunId: runId }, run: { executionContext } })
    const npc = f.buddies.get(f.npc.id)
    const unavailable = JSON.stringify(['plugin', 'desktop', 'write'])
    const tools = { mode: 'selected' as const, ids: [JSON.stringify(['builtin', 'core', 'read']), unavailable] }
    f.buddies.update({ buddyId: npc.id, expectedRevision: npc.revision, settings: { ...buddySettingsSchema.parse(npc.settings), tools, skills: { mode: 'all' }, requiredSkills: ['team-skill'] } })
    await expect(f.service.execute(caller, 'limited', { operation: 'list' }, f.controller.signal)).resolves.toMatchObject({
      npcs: [{ id: npc.id, tools: ['read'], unavailableToolIds: [unavailable], fileAccessLimit: 'read_only' }],
    })
    const limited = await f.service.execute(caller, 'selected', input, f.controller.signal) as { runId: string }
    expect(f.executions.find(limited.runId)).toMatchObject({ fileAccessCeiling: 'read_only', run: { executionContext, actorSnapshot: { settings: { tools, requiredSkills: ['team-skill'] } } } })

    f.database.prepare('UPDATE space_directory_bindings SET revision = revision + 1 WHERE id = ?').run('project')
    await expect(f.service.execute(caller, 'changed', input, f.controller.signal)).rejects.toMatchObject({ code: 'stale' })
    expect(f.executions.listTree(root.runId)).toHaveLength(4)
    close(resumed.runId)
    close(limited.runId)
    close(root.runId)
    const next = chat.turns.prepare(await chat.prepare('next', root))
    chat.runs.markRunning(next.runId, chat.now)
    const nextCaller = { ...caller, run: { ...caller.run, runId: next.runId } }
    expect(chat.runs.findById(next.runId)?.executionContext?.primaryDirectoryBinding?.revision).toBe(2)
    await expect(f.service.execute(nextCaller, 'resume', { operation: 'resume', runId: resumed.runId, text: 'Do not cross targets' }, f.controller.signal)).rejects.toMatchObject({ code: 'stale' })
    await expect(f.service.execute(nextCaller, 'history', { operation: 'history' }, f.controller.signal)).resolves.toMatchObject({ work: [{ resumable: false }, { resumable: false }] })
    expect(f.executions.listTree(next.runId)).toHaveLength(1)
  })

  it('uses current caller authorization while enforcing inherited file limits', async () => {
    const f = fixture()
    f.executions.setFileAccessCeiling('root')
    f.setPermissions({ approvalPolicy: 'manual', executionProfile: 'full_access' })
    const result = await f.service.execute(f.caller, 'readonly', { operation: 'delegate', targetId: f.npc.id, text: 'Inspect' }, f.controller.signal) as { runId: string }
    expect(f.executions.find(result.runId)).toMatchObject({ fileAccessCeiling: 'read_only', run: { executionProfile: 'full_access', approvalPolicy: 'manual' } })
  })

  it('describes selected tools and inherited read-only sandbox access without granting missing tools', async () => {
    const f = fixture()
    const shell = getPiShellToolName(process.platform)
    const missing = JSON.stringify(['plugin', 'removed', 'missing'])
    const npc = f.buddies.get(f.npc.id)
    f.buddies.update({ buddyId: npc.id, expectedRevision: npc.revision, settings: { ...buddySettingsSchema.parse(npc.settings), tools: { mode: 'selected', ids: ['read', 'write', shell].map(name => JSON.stringify(['builtin', 'core', name])).concat(missing) } } })
    f.executions.setFileAccessCeiling('root')
    f.setPermissions({ approvalPolicy: 'policy', executionProfile: 'full_access' })
    const catalog = await f.service.execute(f.caller, 'catalog', { operation: 'list' }, f.controller.signal)
    expect(catalog).toMatchObject({ npcs: [{
      id: npc.id,
      tools: process.platform === 'darwin' ? ['read'] : ['read', shell],
      unavailableToolIds: [missing],
      executionProfile: 'full_access',
      fileAccessLimit: 'read_only',
      shell: process.platform === 'darwin' ? null : { tool: shell, boundary: 'sandbox', readOnly: true },
    }] })
  })

  it('rejects unbound targets, NPC spawning, and unrelated execution inspection', async () => {
    const f = fixture()
    const foreign = f.buddies.create({ name: 'Unbound', kind: 'npc' })
    await expect(f.service.execute(f.caller, 'unbound', { operation: 'delegate', targetId: foreign.id, text: 'Inspect' }, f.controller.signal)).rejects.toMatchObject({ code: 'unauthorized' })
    const result = await f.service.execute(f.caller, 'first', { operation: 'delegate', targetId: f.npc.id, text: 'Inspect' }, f.controller.signal) as { runId: string }
    const child = f.executions.find(result.runId)!
    f.executions.claimWorking({ runId: child.run.id, generation: 0, phaseVersion: child.phaseVersion, rootGeneration: 0 })
    const npcCaller = { ...f.caller, run: { ...f.caller.run, runId: child.run.id } }
    await expect(f.service.execute(npcCaller, 'nested', { operation: 'delegate', targetId: f.npc.id, text: 'Inspect' }, f.controller.signal)).rejects.toMatchObject({ code: 'unauthorized' })
    expect(f.service.status(child.run.id, 'root')).toMatchObject({ runId: 'root', questions: [] })
    await expect(f.service.execute(npcCaller, 'parent-private-result', { operation: 'result', runId: 'root' }, f.controller.signal)).rejects.toMatchObject({ code: 'unauthorized' })
  })
})
