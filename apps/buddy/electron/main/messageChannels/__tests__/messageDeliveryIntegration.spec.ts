import type { JsonValue } from '../../../../shared/workbench/workbenchState'
import type { DesktopNetwork } from '../../network/DesktopNetwork'
import { Buffer } from 'node:buffer'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { backup } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createStore, manifest, reviewPackage } from '../../../../platform/extensions/__tests__/fixtures'
import { ExtensionService } from '../../../../platform/extensions/ExtensionService'
import { AutomationService } from '../../../../service/src/automations/AutomationService'
import { AutomationTurnService } from '../../../../service/src/automations/AutomationTurnService'
import { TurnRequestService } from '../../../../service/src/chat/TurnRequestService'
import { ConversationArchiveService } from '../../../../service/src/conversations/ConversationArchiveService'
import { ConversationLifecycleService } from '../../../../service/src/conversations/ConversationLifecycleService'
import { ConversationMetadataService } from '../../../../service/src/conversations/ConversationMetadataService'
import { ConversationMutationGuard } from '../../../../service/src/conversations/ConversationMutationGuard'
import { startDeliveryService } from '../../../../service/src/delivery/startDeliveryService'
import { SqliteRunEventLog } from '../../../../service/src/events/SqliteRunEventLog'
import { createMessageChannelPort } from '../../../../service/src/platform/createMessageChannelPort'
import { createServiceConnection } from '../../../../service/src/rpc/__tests__/serviceConnectionHarness'
import { RunLifecycleService } from '../../../../service/src/runs/RunLifecycleService'
import { sqliteRunFixtureTime as now, seedSqliteRun } from '../../../../service/src/storage/__tests__/sqliteRunFixture'
import { createAutomationRepositories } from '../../../../service/src/storage/automationRepository'
import { createAutomationTurnRepository } from '../../../../service/src/storage/automationTurnRepository'
import { createConversationArchiveRepository } from '../../../../service/src/storage/conversationArchiveRepository'
import { createConversationDeletionRepository } from '../../../../service/src/storage/conversationDeletionRepository'
import { createConversationRepository } from '../../../../service/src/storage/conversationRepository'
import { openBuddySqliteDatabase } from '../../../../service/src/storage/database'
import { createRunRepository } from '../../../../service/src/storage/runRepository'
import { Temporal } from '../../../../shared/automation/temporal'
import { ServiceHost } from '../../../../shared/lifecycle/ServiceHost'
import { messageChannelHostRpc, messageChannelsChanged } from '../../../../shared/messageChannels/messageChannelApi'
import { registerMessageChannelHostRpc } from '../../extensions/registerMessageChannelHostRpc'
import { createCredentialVault } from '../../secrets/CredentialVault'
import { MessageChannelHost } from '../MessageChannelHost'
import { createMessageChannelTransport } from '../MessageChannelTransport'

vi.mock('electron', () => ({ app: { getAppPath: () => '', isPackaged: false } }))

const webhook = { providerId: 'tests.delivery:feishu', protocol: 'feishu-webhook', name: 'Team', webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/fixture', secret: 'fixture-key' } as const
const rule = { enabled: true, trigger: 'completed', expectedRevision: null } as const
const entry = `export function formatMessage({ protocol, text }) {
  return { protocol, body: protocol === 'feishu-webhook'
    ? { msg_type: 'text', content: { text } }
    : { item_list: [{ type: 1, text_item: { text } }] } }
}`

async function desktop(beforeFormat?: (signal?: AbortSignal) => Promise<void>) {
  const { root, store } = await createStore()
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'buddy')
  const extensions = new ExtensionService(store, {
    createHost: pkg => ({
      async call(method, params, signal) {
        if (method !== 'channel.format')
          return null
        // Replace the Electron worker only; execute the verified entry of this test's own package.
        const source = Buffer.from(await store.asset(pkg, pkg.manifest.entry!)).toString()
        if (source !== entry)
          throw new Error('Unexpected formatter')
        const module = await import(/* @vite-ignore */ `data:text/javascript,${encodeURIComponent(source)}`) as { formatMessage: (input: JsonValue) => JsonValue }
        if (!params || typeof params !== 'object' || Array.isArray(params))
          throw new Error('Invalid formatter input')
        await beforeFormat?.(signal)
        return module.formatMessage({ protocol: params.protocol, text: params.text })
      },
      devtools: () => {},
      dispose: async () => {},
    }),
    createView: () => { throw new Error('Unexpected view') },
    get: async () => { throw new Error('Unexpected network access') },
    readText: async () => { throw new Error('Unexpected file access') },
    workbench: async event => event.requestId,
  })
  onTestFinished(() => extensions.dispose())
  const request = vi.fn<DesktopNetwork['request']>(async () => Response.json({ code: 0 }))
  const vault = createCredentialVault({ buddyHome: home, cipher: {
    available: () => true,
    encrypt: text => Buffer.from(text).reverse(),
    decrypt: bytes => Buffer.from(bytes).reverse().toString(),
  } })
  const channels = new MessageChannelHost({ home, vault, extensions, transport: createMessageChannelTransport({ request }), isDesktopVisible: () => true })
  onTestFinished(() => channels.dispose())
  const pkg = manifest({
    id: 'tests.delivery',
    apiVersion: 5,
    executionScope: 'service',
    permissions: { messageChannels: ['feishu-webhook', 'weixin-ilink'] },
    contributes: { messageChannels: [{ id: 'feishu', protocol: 'feishu-webhook', name: 'Team' }, { id: 'weixin', protocol: 'weixin-ilink', name: 'Personal' }] },
  })
  const review = await reviewPackage(root, store, pkg, { 'extension.js': entry })
  await extensions.install(review.token)
  const targets = async () => (await channels.list()).targets.map(({ targetId, bindingId }) => ({ targetId, bindingId }))
  const wire = () => request.mock.calls.map(([url, { method, body }]) => ({ url, method, body: body && JSON.parse(new TextDecoder().decode(body)) as unknown }))
  return { home, channels, request, targets, wire }
}

async function core({ home, channels }: Awaited<ReturnType<typeof desktop>>, databasePath = join(home, 'buddy.sqlite3')) {
  const database = openBuddySqliteDatabase({ databasePath })
  const host = new ServiceHost()
  const eventLog = new SqliteRunEventLog({ database })
  const runs = new RunLifecycleService({ eventLog, repository: createRunRepository(database) })
  const automations = new AutomationService({ clock: { now: () => Temporal.Instant.from(now) }, repositories: createAutomationRepositories(database) })
  const turns = new AutomationTurnService(createAutomationTurnRepository(database))
  const peer = createServiceConnection()
  const unregister = registerMessageChannelHostRpc(peer.client, () => channels)
  const unsubscribe = channels.subscribeChanged(() => peer.client.notify(messageChannelsChanged.method, {}))
  async function stop() {
    if (!database.isOpen)
      return
    await host.stop()
    unsubscribe()
    unregister()
    peer.close()
    turns.dispose()
    automations.dispose()
    await runs.dispose()
    await eventLog.close()
    database.close()
  }
  onTestFinished(stop)
  const service = await startDeliveryService(host, {
    database,
    eventLog,
    runLifecycleService: runs,
    automationService: automations,
    automationTurns: turns,
    messageChannels: createMessageChannelPort(peer.server),
    notifyChanged: () => {},
    record: () => {},
  })
  async function complete(runId: string, text: string, occurrenceId?: string) {
    if (occurrenceId) {
      const [leased] = automations.leaseQueued({ now, owner: 'scheduler', limit: 1, leaseExpiresAt: Temporal.Instant.from(now).add({ minutes: 1 }).toString() })
      expect(leased?.id).toBe(occurrenceId)
      expect(turns.bind({
        runId,
        occurrenceId,
        branchId: `branch-${runId}`,
        conversationId: `task-${runId}`,
        messageId: `input-${runId}`,
        leaseOwner: 'scheduler',
        boundAt: now,
        provider: 'fixture',
        model: 'fixture',
        spaceId: null,
        reasoning: null,
        executionContext: null,
        contextWindow: null,
        maxTokens: null,
      }).kind).toBe('bound')
    }
    await runs.start({ runId, startedAt: now, expectedPurposes: [occurrenceId ? 'automation' : 'chat'], payload: {} })
    const messageId = `answer-${runId}`
    const result = await runs.finalize({
      runId,
      status: 'completed',
      errorCode: null,
      completedAt: now,
      precedingEvents: [
        { runId, type: 'message.started', payload: { role: 'assistant', messageId }, createdAt: now },
        { runId, type: 'message.block.completed', payload: { kind: 'reasoning', messageId, content: 'Private thinking', contentIndex: 0 }, createdAt: now },
        { runId, type: 'message.completed', payload: { role: 'assistant', messageId, phase: 'final_answer', content: { text }, stopReason: 'completed' }, createdAt: now },
      ],
    })
    expect(result.status).toBe('completed')
  }
  const rows = async () => (await service.listDeliveries({})).items
  const settled = (count: number) => vi.waitFor(async () => {
    const items = await rows()
    expect(items).toHaveLength(count)
    expect(items.some(item => item.status === 'queued' || item.status === 'sending')).toBe(false)
    return items
  }, { interval: 10, timeout: 3000 })
  return { service, database, automations, complete, rows, settled, stop, frames: peer.received }
}

it.each(['delete', 'archive', 'branch'])('aborts a consumed run inside the formatter on task %s, before transport', async (change) => {
  const release = Promise.withResolvers<void>()
  const formatter = vi.fn((_signal?: AbortSignal) => release.promise)
  const d = await desktop(formatter)
  await d.channels.saveConnection(webhook)
  const hostSend = vi.spyOn(d.channels, 'send')
  const f = await core(d)
  const database = f.database
  const conversations = createConversationRepository(database)
  const sessions = { invalidateConversation: async () => ({ pending: 0, degraded: 0 }) }
  const lifecycle = new ConversationLifecycleService({
    conversations,
    deletion: createConversationDeletionRepository(database),
    sessions,
    runner: { cancelAndWaitForConversation: async () => 0 },
    cancelQueuedRuns: async () => {},
  })
  const archive = new ConversationArchiveService({ database, conversations, lifecycle, repository: createConversationArchiveRepository(database), mutations: new ConversationMutationGuard(), onError: () => {} })
  const metadata = new ConversationMetadataService({ database, repository: conversations, sessions, resolveModelSelection: async selection => selection })
  const turns = new TurnRequestService(database)
  onTestFinished(async () => {
    turns.dispose()
    await metadata.dispose()
    await archive.dispose()
    await lifecycle.dispose()
  })
  f.service.resume({ lifecycle, archive, metadata, turns })
  const conversationId = 'task-delayed'
  seedSqliteRun(database, 'delayed', { conversationId })
  await f.service.saveRule({ ...rule, targets: await d.targets(), scope: 'run', runId: 'delayed', content: 'result' })
  await f.complete('delayed', 'Pending reply')
  try {
    await vi.waitFor(() => expect(formatter).toHaveBeenCalledOnce(), { interval: 5 })
    expect(await f.service.listRules({})).toEqual([])
    expect(await f.rows()).toMatchObject([{ status: 'sending' }])
    if (change === 'delete') {
      await lifecycle.delete(conversationId)
    }
    else if (change === 'archive') {
      await archive.archive({ conversationId, expectedRevision: conversations.findById(conversationId)!.metadataRevision! })
    }
    else {
      database.prepare('INSERT INTO conversation_branches(id, conversation_id, created_at) VALUES (?, ?, ?)').run('new-branch', conversationId, now)
      metadata.activateBranch({ conversationId, branchId: 'new-branch' })
    }
    await vi.waitFor(() => expect(formatter.mock.calls[0]![0]?.aborted).toBe(true), { interval: 5 })
  }
  finally { release.resolve() }
  await expect(hostSend.mock.results[0]!.value).resolves.toMatchObject({ status: 'blocked', code: 'CANCELLED' })
  // The cancelled RPC caller cannot prove it beat submission, even though this
  // test can independently observe the local host's final transport decision.
  expect(await f.settled(1)).toMatchObject([{ status: 'unknown', retryable: false }])
  expect(d.wire()).toEqual([])
})

it('sends a signed Feishu root result and recovers a lost receipt without replaying the request', async () => {
  const d = await desktop()
  await d.channels.saveConnection(webhook)
  const first = await core(d)
  first.service.resume()
  const targets = await d.targets()
  await first.service.saveRule({ ...rule, targets, scope: 'global', content: 'status' })
  seedSqliteRun(first.database, 'report', { conversationId: 'task-report' })
  await first.service.saveRule({ ...rule, targets, scope: 'run', runId: 'report', content: 'result' })
  const snapshot = join(d.home, 'interrupted.sqlite3')
  d.request.mockImplementationOnce(async () => {
    // Save the durable state after the wire request, before its receipt can reach Core.
    await backup(first.database, snapshot)
    return Response.json({ code: 0 })
  })
  await first.complete('report', 'Public report')
  const [sent] = await first.settled(1)
  expect(sent).toMatchObject({ status: 'accepted', scope: 'run', attempt: 1 })
  expect(d.wire()).toEqual([{ url: webhook.webhook, method: 'POST', body: { msg_type: 'text', content: { text: 'Public report' }, timestamp: expect.any(String), sign: expect.any(String) } }])
  expect(JSON.stringify(first.frames)).not.toMatch(/Private thinking|Fixture input|fixture-key|open\.feishu\.cn/)
  await first.stop()
  const restarted = await core(d, snapshot)
  expect(await restarted.rows()).toMatchObject([{ deliveryId: sent!.deliveryId, status: 'sending' }])
  restarted.service.resume()
  seedSqliteRun(restarted.database, 'next')
  await restarted.complete('next', 'Not authorized for global rules')
  const rows = await restarted.settled(2)
  expect(rows.find(item => item.deliveryId === sent!.deliveryId)).toMatchObject({ status: 'unknown', code: 'DELIVERY_INTERRUPTED', attempt: 1 })
  expect(rows.find(item => item.runId === 'next')).toMatchObject({ status: 'accepted', scope: 'global' })
  expect(d.wire()).toHaveLength(2)
  expect(d.wire()[1]?.body).toMatchObject({ content: { text: '任务已完成。' } })
})

it('delivers only the scheduled final answer to the paired Weixin context, never a manual result or private input', async () => {
  const d = await desktop()
  const api = 'https://ilinkai.weixin.qq.com/ilink/bot/'
  const reply = (data: unknown) => d.request.mockResolvedValueOnce(Response.json(data))
  reply({ qrcode: 'fixture', qrcode_img_content: 'weixin://display-only' })
  reply({ status: 'confirmed', baseurl: 'https://ilinkai.weixin.qq.com/', ilink_bot_id: 'bot', ilink_user_id: 'owner', bot_token: 'fixture-token' })
  const { sessionId } = await d.channels.beginLogin({ providerId: 'tests.delivery:weixin', name: 'Personal' })
  const { pairingCode } = await d.channels.pollLogin({ sessionId })
  reply({ ret: 0, get_updates_buf: 'cursor', msgs: [{ message_type: 1, message_state: 2, from_user_id: 'owner', to_user_id: 'bot', context_token: 'fixture-context', item_list: [{ type: 1, text_item: { text: pairingCode } }] }] })
  expect(await d.channels.pollLogin({ sessionId })).toMatchObject({ status: 'connected' })
  reply({ ret: 0 })
  const f = await core(d)
  f.service.resume()
  const a = f.automations.create({
    requestId: 'create-daily',
    draft: { name: 'Daily', prompt: 'Private prompt', spaceId: null, executionProfile: 'workspace_write', model: { mode: 'default' }, timing: { activeFrom: null, activeUntil: null, schedule: { cadence: 'daily', kind: 'calendar', localTime: '09:30' }, timezone: 'UTC' } },
  })
  const targets = await d.targets()
  await f.service.saveRule({ ...rule, targets, scope: 'global', content: 'status' })
  await f.service.saveRule({ ...rule, targets, scope: 'automation', automationId: a.id, automationRevision: a.revision, content: 'result' })
  const definition = { automationId: a.id, expectedRevision: a.revision }
  const scheduled = f.automations.claimScheduled({ ...definition, scheduledFor: a.nextRunAt!, coalescedMissedCount: 0 })!
  await f.complete('scheduled', 'Daily result', scheduled.id)
  const manual = f.automations.runNow({ ...definition, requestId: 'manual' }).occurrence
  await f.complete('manual', 'Private manual result', manual.id)
  expect(await f.settled(1)).toMatchObject([{ status: 'accepted', scope: 'automation', occurrenceId: scheduled.id }])
  expect(d.wire().map(r => r.url)).toEqual(['get_bot_qrcode?bot_type=3', 'get_qrcode_status?qrcode=fixture', 'getupdates', 'sendmessage'].map(path => api + path))
  expect(d.wire().at(-1)).toEqual({ url: `${api}sendmessage`, method: 'POST', body: {
    msg: { from_user_id: '', to_user_id: 'owner', client_id: expect.any(String), message_type: 2, message_state: 2, context_token: 'fixture-context', item_list: [{ type: 1, text_item: { text: 'Daily result' } }] },
    base_info: { channel_version: expect.any(String), bot_agent: 'Lexora' },
  } })
  expect(JSON.stringify(f.frames)).not.toMatch(/Private|fixture-token|fixture-context/)
})

it('blocks both revoked and rebound webhook targets while queued, before formatting or network dispatch', async () => {
  const d = await desktop()
  const removed = await d.channels.saveConnection(webhook)
  const changed = await d.channels.saveConnection({ ...webhook, name: 'Second', webhook: `${webhook.webhook}-second` })
  const f = await core(d)
  const targets = await d.targets()
  await f.service.saveRule({ ...rule, targets, scope: 'global', content: 'status' })
  seedSqliteRun(f.database, 'pending')
  await f.complete('pending', 'Private result')
  expect(await f.rows()).toMatchObject([{ status: 'queued' }, { status: 'queued' }])
  await d.channels.removeConnection(removed)
  await d.channels.saveConnection({ ...webhook, connectionId: changed.connectionId, webhook: `${webhook.webhook}-replacement` })
  const [replacement] = await d.targets()
  expect(targets.some(old => old.targetId === replacement?.targetId && old.bindingId !== replacement.bindingId)).toBe(true)
  f.service.resume()
  const rows = await f.settled(2)
  expect(rows.map(item => item.target)).toEqual(expect.arrayContaining(targets))
  expect(rows.every(item => item.status === 'blocked' && item.code === 'TARGET_UNAVAILABLE')).toBe(true)
  expect(f.frames.some(frame => 'method' in frame && frame.method === messageChannelHostRpc.send.method)).toBe(false)
  expect(d.wire()).toEqual([])
})
