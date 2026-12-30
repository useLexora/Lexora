import type { DesktopOpenResult } from '../../../../shared/service/localServiceProtocol'
import type { RuntimePlatform } from '../../platform/RuntimePlatform'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { artifactQuote } from '../../../../shared/artifacts/__tests__/artifactSelectionFixture'
import { buddySettingsSchema } from '../../../../shared/buddies/buddySettings'
import { createBuddyUserContent } from '../../../../shared/conversation/buddyUserContent'
import { composerDraftsRpc } from '../../../../shared/conversation/composerApi'
import { deliveryChanged, deliveryRpc } from '../../../../shared/delivery/deliveryApi'
import { messageChannelHostRpc } from '../../../../shared/messageChannels/messageChannelApi'
import { DEFAULT_NETWORK_PERMISSIONS } from '../../../../shared/permissions/networkPermissions'
import { DEFAULT_RUNTIME_PREFERENCES, runtimePreferencesRpc } from '../../../../shared/runtime/runtimePreferences'
import { terminalLaunchRpc } from '../../../../shared/terminal/terminalLaunch'
import { startBuddyService } from '../../BuddyService'
import { createRunEventLog } from '../../events/createRunEventLog'
import { SqliteRunEventLog } from '../../events/SqliteRunEventLog'
import { seedAutomationResult } from '../../notifications/__tests__/automationResultFixture'
import { createRpcRuntimePlatform } from '../../platform/createRpcRuntimePlatform'
import { createServiceConnection } from '../../rpc/__tests__/serviceConnectionHarness'
import { seedSqliteRun } from '../../storage/__tests__/sqliteRunFixture'
import { createBuddyRepository } from '../../storage/buddyRepository'
import { createComposerDraftRepository } from '../../storage/composerDraftRepository'
import { createConversationRepository } from '../../storage/conversationRepository'
import { openBuddyDatabase, openBuddyMigrationCandidate } from '../../storage/database'
import { createDraftOwnershipRepository } from '../../storage/draftOwnershipRepository'

describe('product service transport ownership', () => {
  it('keeps delivery management and target authorization off product and mobile connections', async () => {
    const f = await fixture()
    const management = createServiceConnection()
    try {
      const target = { targetId: 'test-group', bindingId: 'first-binding' }
      f.peer.client.onRequest(messageChannelHostRpc.resolveTargets.method, () => [{ ...target, connectionId: 'account', name: 'Test group' }])
      f.service.connectClient('product', f.peer.server)
      f.service.connectClient('management', management.server)
      const mobile = await f.connect('test-phone')
      for (const { method } of [...Object.values(deliveryRpc), ...Object.values(messageChannelHostRpc)]) {
        await expect(f.peer.client.request(method, {})).rejects.toMatchObject({ code: -32601 })
        await mobile.send(method, {})
        expect(mobile.error()).toMatchObject({ code: 'METHOD_NOT_AVAILABLE' })
      }
      await expect(management.client.request(messageChannelHostRpc.send.method, {})).rejects.toMatchObject({ code: -32601 })
      const rule = { scope: 'global', trigger: 'approval', expectedRevision: null, enabled: true, targets: [target] }
      await expect(management.client.request(deliveryRpc.saveRule.method, { ...rule, content: 'result' })).rejects.toMatchObject({ data: { code: 'VALIDATION_FAILED' } })
      expect(await management.client.request(deliveryRpc.listRules.method, {})).toEqual([])
      const saved = await management.client.request(deliveryRpc.saveRule.method, { ...rule, content: 'status' })
      expect(await management.client.request(deliveryRpc.listRules.method, {})).toEqual([saved])
      expect(management.received).toContainEqual({ jsonrpc: '2.0', method: deliveryChanged.method, params: { kind: 'rules' } })
      expect(f.peer.received).not.toContainEqual(expect.objectContaining({ method: deliveryChanged.method }))
    }
    finally {
      management.close()
      await f.close()
    }
  })

  it('keeps legacy reads while requiring product admission for SQLite writes', async () => {
    const { service, peer, close } = await fixture()
    try {
      service.connectClient('product', peer.server)
      service.connectClient('management', peer.server)
      expect(await peer.client.request('conversations.list', {})).toEqual([])
      expect(await peer.client.request('composerResources.list', { draftId: 'missing' })).toEqual([])
      for (const method of ['composerDrafts.save', 'chat.startTurn', 'conversations.rename', 'approvals.resolve', 'approvals.approve', 'questions.answer', 'questions.cancel', 'questions.retry'])
        await expect(peer.client.request(method, {})).rejects.toMatchObject({ data: { code: 'METHOD_NOT_AVAILABLE' } })
      expect(await peer.client.request('questions.list', { conversationId: 'missing', branchId: 'missing' })).toEqual([])
      const frames: unknown[] = []
      peer.client.onNotification((method, params) => {
        if (method === 'product.frame')
          frames.push(JSON.parse((params as { frame: string }).frame))
      })
      await peer.client.request('product.exchange', { frame: JSON.stringify({ jsonrpc: '2.0', id: 'initialize', method: 'initialize', params: { protocol: { major: 1, minMinor: 1, maxMinor: 1 }, client: { kind: 'desktop', version: 'test' }, supportedContentKinds: [], supportedReviewKinds: [] } }) })
      expect(frames).toMatchObject([{ result: { profileId: 'test-profile', capabilities: expect.arrayContaining(['chat.getNewTaskDefaults']) } }])
      await peer.client.request('product.exchange', { frame: JSON.stringify({ jsonrpc: '2.0', id: 'info', method: 'service.info', params: {} }) })
      expect(Object.keys((frames.at(-1) as { result: object }).result)).toEqual(['name'])
    }
    finally {
      await close()
    }
  })
  it('accepts an exact mobile result receipt only for owners, without clearing another run or a later manual unread', async () => {
    const f = await fixture()
    try {
      const conversationId = 'task-1'
      const method = 'taskMarks.acknowledgeRunResult'
      const { resultRunId } = seedAutomationResult(f.database, conversationId)
      seedSqliteRun(f.database, 'latest', { conversationId })
      f.database.prepare('UPDATE runs SET status = ?, completed_at = ? WHERE id = ?').run('completed', new Date().toISOString(), 'latest')
      f.service.connectClient('product', f.peer.server)
      const desktopInbox = () => f.peer.client.request('notifications.list', {})
      expect(await desktopInbox()).toMatchObject({ unseenCount: 1, items: [{ attention: 'unseen' }] })
      const changes: unknown[] = []
      f.peer.client.onNotification((method, params) => {
        if (method === 'notifications.changed')
          changes.push(params)
      })
      const { dataGeneration, serviceInstanceId: expectedServiceInstanceId } = f.service.commands!.identity
      const envelope = (commandId: string, intent: Record<string, unknown>) => ({ commandId, dataGeneration, expectedServiceInstanceId, intent: { conversationId, ...intent } })
      const reader = await f.connect('reader', 'reader')
      expect(reader.result()).toMatchObject({ capabilities: expect.not.arrayContaining([method]) })
      const historical = envelope('historical', { resultRunId, readRevision: '0' })
      await reader.send(method, historical)
      expect(reader.error()).toMatchObject({ code: 'NOT_AUTHORIZED' })

      const actor = 'paired-phone'
      f.database.prepare('INSERT INTO storage_actors VALUES (?, ?, ?, ?)').run(actor, 'device', 'active', new Date().toISOString())
      const owner = await f.connect(actor)
      expect(owner.result()).toMatchObject({ capabilities: expect.arrayContaining([method]) })
      await owner.send(method, historical)
      expect(owner.result()).toMatchObject({ receipt: { decision: 'accepted', target: { conversationId, runId: resultRunId } } })
      expect(changes).toHaveLength(1)
      expect(await desktopInbox()).toMatchObject({ unseenCount: 0, items: [{ attention: 'seen', action: { runId: resultRunId } }] })
      await owner.send('taskMarks.states', { conversationIds: [conversationId] })
      expect(owner.result()).toMatchObject([{ resultRunId: 'latest', unread: true, readRevision: '0' }])
      await owner.send('attention.list', { conversationId })
      expect(owner.result()).toMatchObject({ items: [{ kind: 'result', resultRunId: 'latest' }] })
      const latest = envelope('read-latest', { resultRunId: 'latest', readRevision: '0' })
      await owner.send(method, latest)
      expect(owner.result()).toMatchObject({ receipt: { decision: 'accepted', target: { runId: 'latest' } } })
      await owner.send('taskMarks.setRead', envelope('mark-unread', { resultRunId: 'latest', readRevision: '1', read: false }))
      expect(owner.result()).toMatchObject({ receipt: { decision: 'accepted' } })

      const reconnected = await f.connect(actor)
      await reconnected.send(method, latest)
      expect(reconnected.result()).toMatchObject({ receipt: { commandId: 'read-latest', decision: 'accepted' } })
      await reconnected.send(method, { ...latest, commandId: 'stale-callback' })
      expect(reconnected.result()).toMatchObject({ receipt: { decision: 'rejected', errorCode: 'SOURCE_CHANGED' } })
      await reconnected.send('taskMarks.states', { conversationIds: [conversationId] })
      expect(reconnected.result()).toMatchObject([{ resultRunId: 'latest', unread: true, readRevision: '2' }])
      await reconnected.send('attention.list', { conversationId })
      expect(reconnected.result()).toMatchObject({ items: [] })
    }
    finally {
      await f.close()
    }
  })

  it.each(['sqlite', 'legacy_jsonl'] as const)('looks up only the current editable branch draft on trusted Desktop (%s)', async (authority) => {
    const f = await fixture(undefined, authority)
    const { method, response } = composerDraftsRpc.lookupBranch
    const target = { conversationId: 'task-1', branchId: 'branch-1' }
    const scope = { kind: 'conversation_branch' as const, ...target }
    const now = '2026-11-07T00:00:00.000Z'
    const initial = {
      draftId: 'local-draft',
      scope,
      now,
      initialContent: createBuddyUserContent('Initial'),
      initialModelSelection: null,
      initialExecutionConfig: { approvalPolicy: 'manual' as const, executionProfile: 'read_only' as const },
    }
    try {
      createConversationRepository(f.database).create({ id: target.conversationId, branchId: target.branchId, title: 'Branch lookup', spaceId: null, createdAt: now, ...initial.initialExecutionConfig })
      f.service.connectClient('product', f.peer.server)
      await expect(f.peer.client.request(method, target)).rejects.toMatchObject({ code: -32601 })
      if (authority === 'sqlite') {
        f.database.prepare('INSERT INTO storage_actors VALUES (?, ?, ?, ?)').run('phone', 'device', 'active', now)
        createComposerDraftRepository(f.database, 'phone').open({ ...initial, draftId: 'phone-draft' })
        const mobile = await f.connect('phone')
        await mobile.send(method, target)
        expect(mobile.error()).toMatchObject({ code: 'METHOD_NOT_AVAILABLE' })
      }
      f.service.connectClient('management', f.peer.server)
      const lookup = async (params = target) => response.parse(await f.peer.client.request(method, params))
      const writes = () => f.database.prepare('SELECT total_changes() AS changes').get()!.changes
      const beforeMiss = writes()
      expect(await lookup()).toBeNull()
      await expect(f.peer.client.request(method, { ...target, ownerActorId: 'phone' })).rejects.toMatchObject({ data: { code: 'VALIDATION_FAILED' } })
      expect(writes()).toBe(beforeMiss)

      const local = createComposerDraftRepository(f.database)
      const opened = local.open(initial)
      const saved = local.save({ ...opened, expectedRevision: opened.revision, now, participants: { leaderId: 'default', actorIds: ['default'] }, content: { ...createBuddyUserContent('Updated'), resourceQuotes: [artifactQuote] } })
      const beforeRead = writes()
      expect(await lookup()).toEqual(saved)
      expect(saved.revision).toBe(1)
      expect(saved.slotRevision).toBe(authority === 'sqlite' ? 1 : undefined)
      expect(await lookup({ ...target, branchId: 'other' })).toBeNull()
      expect(await lookup({ ...target, conversationId: 'other' })).toBeNull()
      expect(writes()).toBe(beforeRead)
      if (authority === 'sqlite') {
        const owner = String(f.database.prepare('SELECT local_actor_id FROM storage_profile').get()!.local_actor_id)
        const slots = createDraftOwnershipRepository(f.database, owner)
        const detached = slots.select(scope, null, saved.slotRevision!)
        expect(await lookup()).toBeNull()
        slots.select(scope, saved.draftId, detached.slotRevision)
        expect(await lookup()).toEqual({ ...saved, revision: 1, slotRevision: 3 })
      }
    }
    finally {
      await f.close()
    }
  })

  it('keeps the terminal launch query on the local management connection', async () => {
    const f = await fixture()
    try {
      const target = { kind: 'directory' }
      f.service.connectClient('product', f.peer.server)
      await expect(f.peer.client.request(terminalLaunchRpc.method, target)).rejects.toMatchObject({ code: -32601 })
      const mobile = await f.connect('remote-owner')
      await mobile.send(terminalLaunchRpc.method, target)
      expect(mobile.error()).toMatchObject({ code: 'METHOD_NOT_AVAILABLE' })
      f.service.connectClient('management', f.peer.server)
      expect(await f.peer.client.request(terminalLaunchRpc.method, target)).toBeNull()
      await expect(f.peer.client.request(terminalLaunchRpc.method, { ...target, cwd: '/untrusted' })).rejects.toMatchObject({ data: { code: 'VALIDATION_FAILED' } })
    }
    finally {
      await f.close()
    }
  })

  it('reads current Desktop task defaults without granting the reader write access', async () => {
    const f = await fixture()
    try {
      let hostMode: string = 'read_only'
      f.peer.client.onRequest(runtimePreferencesRpc.getDefaultPermissionMode, () => hostMode)
      const reader = await f.connect('remote-reader', 'reader')
      expect(reader.result()).toMatchObject({ protocol: { major: 1, minor: 1 }, capabilities: expect.arrayContaining(['chat.getNewTaskDefaults', 'conversations.getRecentWindow', 'conversations.getTurnWindow', 'conversations.listActivitySteps', 'conversations.listOrderedActivitySteps', 'conversations.readLiveText']) })
      await reader.send('conversations.getTurnWindow', { conversationId: 'missing', branchId: 'missing' })
      expect(reader.error()).toMatchObject({ code: 'OBJECT_DELETED' })
      for (const [mode, executionProfile, approvalPolicy] of [
        ['read_only', 'read_only', 'policy'],
        ['manual_approval', 'workspace_write', 'manual'],
        ['policy_approval', 'workspace_write', 'policy'],
        ['full_access', 'full_access', 'policy'],
      ] as const) {
        hostMode = mode
        await reader.send('chat.getNewTaskDefaults', {})
        expect(reader.result()).toEqual({ executionConfig: { executionProfile, approvalPolicy }, modelSelection: null, modelDisplayName: null })
      }
      await reader.send('conversations.setPermissionSettings', {})
      expect(reader.error()).toMatchObject({ code: 'NOT_AUTHORIZED' })
      await reader.send('chat.getNewTaskDefaults', { conversationId: 'existing' })
      expect(reader.error()).toMatchObject({ code: 'INVALID_PARAMS' })
      hostMode = 'invalid'
      await reader.send('chat.getNewTaskDefaults', {})
      expect(reader.error()).toMatchObject({ code: 'INTERNAL_ERROR', acceptance: 'not_accepted' })
    }
    finally {
      await f.close()
    }
  })

  it('returns the concrete name for the same buddy or application default as getInputSelection', async () => {
    const f = await fixture({ getDefaultPermissionMode: async () => 'manual_approval' })
    try {
      f.service.connectClient('management', f.peer.server)
      const modelId = 'shared-model'
      for (const [id, name] of [['application', 'Application model'], ['actor', 'Actor model']]) {
        await f.peer.client.request('providers.createCustom', { id, displayName: `${id} provider`, api: 'openai-completions', authentication: 'none', baseUrl: 'https://example.test/v1', enabled: true, models: [{ id: modelId, name }] })
      }
      const reader = await f.connect('remote-reader', 'reader')
      const executionConfig = { executionProfile: 'workspace_write', approvalPolicy: 'manual' }
      const application = { modelId, providerId: 'application', reasoning: null }
      await f.peer.client.request('providers.setDefaultModel', { model: application })
      await reader.send('chat.getNewTaskDefaults', {})
      expect(reader.result()).toEqual({ executionConfig, modelSelection: { ...application, serviceTier: null }, modelDisplayName: 'Application model' })

      const buddies = createBuddyRepository(f.database)
      const buddy = buddies.get(buddies.state().defaultBuddyId)
      const modelSelection = { modelId, providerId: 'actor', reasoning: 'high', serviceTier: 'priority' } as const
      const updated = buddies.update({ buddyId: buddy.id, expectedRevision: buddy.revision, settings: buddySettingsSchema.parse({ ...buddy.settings, model: modelSelection }) })
      await reader.send('chat.getNewTaskDefaults', {})
      expect(reader.result()).toEqual({ executionConfig, modelSelection, modelDisplayName: 'Actor model' })
      await reader.send('providers.getInputSelection', {})
      expect(reader.result()).toEqual({ modelSelection })

      const missing = { ...modelSelection, providerId: 'removed-provider' }
      buddies.update({ buddyId: buddy.id, expectedRevision: updated.revision, settings: buddySettingsSchema.parse({ ...updated.settings, model: missing }) })
      await reader.send('chat.getNewTaskDefaults', {})
      expect(reader.result()).toEqual({ executionConfig, modelSelection: missing, modelDisplayName: null })
    }
    finally {
      await f.close()
    }
  })

  it('omits the optional query when the platform cannot supply Desktop defaults', async () => {
    const f = await fixture({ getDefaultPermissionMode: undefined })
    try {
      const reader = await f.connect('remote-reader', 'reader')
      expect(reader.result()).toMatchObject({ capabilities: expect.not.arrayContaining(['chat.getNewTaskDefaults']) })
      await reader.send('chat.getNewTaskDefaults', {})
      expect(reader.error()).toMatchObject({ code: 'METHOD_NOT_AVAILABLE' })
    }
    finally {
      await f.close()
    }
  })

  it('shares actor admission across connections and drains every actor before stopping', async () => {
    const opened: Array<ReturnType<typeof Promise.withResolvers<DesktopOpenResult>> & { signal?: AbortSignal }> = []
    const visible = { accepted: true, uiReady: true, targetVisible: true, visible: true, focused: true }
    const f = await fixture({ openDesktop: async (_intent, signal) => {
      const request = { ...Promise.withResolvers<DesktopOpenResult>(), signal }
      opened.push(request)
      return request.promise
    } })
    try {
      const identity = f.service.commands!.identity
      const owner = String(f.database.prepare('SELECT local_actor_id FROM storage_profile').get()!.local_actor_id)
      f.database.exec('INSERT INTO storage_actors VALUES (\'remote-test\', \'device\', \'active\', \'2026-11-14T00:00:00.000Z\')')
      const first = await f.connect(owner)
      const second = await f.connect(owner)
      const remote = await f.connect('remote-test')
      const envelope = { dataGeneration: identity.dataGeneration, expectedServiceInstanceId: identity.serviceInstanceId, commandId: 'shared-command', intent: { kind: 'settings' } }
      const lookup = { dataGeneration: identity.dataGeneration, commandId: envelope.commandId }
      const pending = first.send('desktop.open', envelope)
      await expect.poll(() => opened.length).toBe(1)
      await second.send('commands.get', lookup)
      expect(second.result()).toEqual({ lookup: 'pending' })
      await remote.send('commands.get', lookup)
      expect(remote.result()).toEqual({ lookup: 'not_found' })
      first.connection.close()
      const reconnected = await f.connect(owner)
      await reconnected.send('commands.get', lookup)
      expect(reconnected.result()).toEqual({ lookup: 'pending' })
      const duplicate = reconnected.send('desktop.open', envelope)
      opened[0]!.resolve(visible)
      await Promise.all([pending, duplicate])
      expect(opened).toHaveLength(1)
      await second.send('commands.get', lookup)
      expect(second.result()).toMatchObject({ lookup: 'decided', receipt: { decision: 'accepted', result: { desktop: visible } } })
      const separate = remote.send('desktop.open', envelope)
      await expect.poll(() => opened.length).toBe(2)
      opened[1]!.resolve(visible)
      await separate
      expect(f.database.prepare('SELECT actor_id FROM command_receipts WHERE command_id = ? ORDER BY actor_id').all(envelope.commandId)).toEqual([{ actor_id: owner }, { actor_id: 'remote-test' }].sort((a, b) => a.actor_id.localeCompare(b.actor_id)))
      const interrupted = remote.send('desktop.open', { ...envelope, commandId: 'shutdown-command' })
      await expect.poll(() => opened.length).toBe(3)
      expect(f.service.prepareIdleShutdown()).toBe(false)
      let stopped = false
      const stopping = f.service.dispose().then(() => {
        stopped = true
      })
      expect(opened[2]!.signal?.aborted).toBe(true)
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(stopped).toBe(false)
      opened[2]!.resolve(visible)
      await Promise.all([interrupted, stopping])
      expect(f.database.prepare('SELECT command_id FROM command_receipts WHERE command_id = ?').all('shutdown-command')).toEqual([])
    }
    finally {
      for (const request of opened) request.resolve(visible)
      await f.close()
    }
  })
})

async function fixture(platform?: Partial<RuntimePlatform>, authority: 'sqlite' | 'legacy_jsonl' = 'sqlite') {
  const root = await mkdtemp(join(tmpdir(), 'lexora-product-peers-'))
  const buddyHome = join(root, 'buddy')
  const open = authority === 'sqlite' ? openBuddyMigrationCandidate : openBuddyDatabase
  const database = open({ databasePath: join(buddyHome, 'buddy.sqlite3') })
  if (authority === 'sqlite')
    database.exec('UPDATE storage_profile SET authority = \'sqlite\', migration_state = \'ready\'')
  const events = authority === 'sqlite' ? new SqliteRunEventLog({ database }) : createRunEventLog({ database, conversationsDirectory: join(buddyHome, 'conversations') })
  const peer = createServiceConnection()
  for (const method of ['extensions.agent.list', 'extensions.skills.list', 'host.extensions.shells.list'])
    peer.client.onRequest(method, () => [])
  peer.client.onRequest('host.networkPermissions.get', () => structuredClone(DEFAULT_NETWORK_PERMISSIONS))
  peer.client.onRequest('host.images.preferences', () => ({}))
  peer.client.onRequest('host.runtimePreferences.get', () => ({ ...DEFAULT_RUNTIME_PREFERENCES, cacheWarming: 'off', codemode: 'off' }))
  peer.client.onRequest('host.credentials.list', () => ({ ok: true, providers: [] }))
  peer.client.onRequest('host.credentials.read', () => ({ ok: true, value: null }))
  const service = await startBuddyService({ buddyHome, database, eventLog: events, platform: { ...createRpcRuntimePlatform(peer.server), ...platform }, builtinSkillsDirectories: [], productIdentity: { serviceId: 'test-service', profileId: 'test-profile' } })
  return {
    database,
    peer,
    service,
    async connect(actorId: string, role: 'reader' | 'owner' = 'owner') {
      const owner = String(database.prepare('SELECT local_actor_id FROM storage_profile').get()!.local_actor_id)
      const frames: Array<{ result?: unknown, error?: unknown }> = []
      const connection = service.createProductConnection({
        context: { ...service.commands!.identity, serviceId: 'test-service', profileId: 'test-profile', connectionId: randomUUID(), clientSessionId: randomUUID(), deviceId: actorId, ownerPrincipalId: owner, credentialId: actorId, grantGeneration: '0', role },
        trustedPrincipal: { actorId, assertAuthenticated() {} },
        assertCurrent() {},
        send: (frame) => {
          frames.push(JSON.parse(frame))
          return true
        },
        close() {},
      })
      let requestId = 0
      const send = (method: string, params: unknown) => connection.receive(JSON.stringify({ jsonrpc: '2.0', id: String(++requestId), method, params }))
      await send('initialize', { protocol: { major: 1, minMinor: 1, maxMinor: 1 }, client: { kind: 'mobile', version: 'test' }, supportedContentKinds: [], supportedReviewKinds: [] })
      return { send, connection, result: () => frames.at(-1)?.result, error: () => frames.at(-1)?.error }
    },
    async close() {
      await service.dispose()
      await events.close()
      peer.close()
      database.close()
      await rm(root, { recursive: true, force: true })
    },
  }
}
