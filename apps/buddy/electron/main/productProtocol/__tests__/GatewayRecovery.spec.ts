import type { ProductConnectionOptions } from '../../../../service/src/productProtocol/ProductConnection'
import type { BuddyComposerDraft } from '../../../../shared/conversation/composerDraft'
import type { ProductOutboxEnvelope } from '../ProductOutboxStore'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { ProductConnection } from '../../../../service/src/productProtocol/ProductConnection'
import { createBuddyUserContent } from '../../../../shared/conversation/buddyUserContent'
import { turnStartSchema } from '../../../../shared/conversation/chatApi'
import { ProductProtocolError } from '../../../../shared/productProtocol/errors'
import { productRecoveryListSchema } from '../../../../shared/runtime/productRecovery'
import { DesktopNotificationInbox } from '../../notifications/DesktopNotificationInbox'
import { ProductDesktopGateway } from '../ProductDesktopGateway'
import { ProductOutboxStore } from '../ProductOutboxStore'
import { RendererDraftStore } from '../RendererDraftStore'

const owner = { serviceId: 'service', profileId: 'profile', dataGeneration: 'data', deviceId: 'desktop' }
const identity = { ...owner, serviceInstanceId: 'instance', connectionId: 'connection', clientSessionId: 'session' }
const method = 'chat.startTurn'
const timestamp = '2026-11-07T00:00:00.000Z'
const original = { draftId: 'draft', requestId: 'first', expectedRevision: 2 }
const branch = { conversationId: 'task', branchId: 'branch' }
const config = { executionProfile: 'workspace_write' as const, approvalPolicy: 'policy' as const }
const draft: BuddyComposerDraft = { draftId: 'draft', scope: { kind: 'conversation_branch', ...branch }, revision: 2, content: createBuddyUserContent('the only input'), modelSelection: null, executionConfig: config, updatedAt: timestamp }
const run = { ...branch, ...config, id: 'run', buddyId: 'buddy', modelId: 'model', providerId: 'provider', purpose: 'chat', reasoningLevel: null, status: 'failed', startedAt: timestamp, completedAt: timestamp, errorCode: 'MODEL_UNAVAILABLE', triggeringMessageId: 'message' }
const detail = { nextCursor: null, changeSets: [], outputs: [], runs: [], runEvents: [], items: [{ ...branch, kind: 'message', role: 'user', id: run.triggeringMessageId, runId: 'run', attachments: [], content: draft.content, createdAt: timestamp }] }
function accepted(commandId = 'first', committedRevision = '3') {
  return { method, commandId, dataGeneration: owner.dataGeneration, decision: 'accepted' as const, target: { ...branch, runId: run.id, messageId: run.triggeringMessageId }, result: { draftReceipt: { draftId: draft.draftId, committedRevision } }, decidedAt: timestamp }
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'lexora-gateway-recovery-'))
  const outbox = new ProductOutboxStore(join(root, 'outbox'))
  const inbox = new DesktopNotificationInbox(join(root, 'attention.json'), () => {})
  const changes = vi.fn()
  inbox.onChanged(changes)
  const states = new Set<(state: unknown) => void>()
  const frames = new Set<(notification: { method: string, params: unknown }) => void>()
  const start = vi.fn<(input: ProductOutboxEnvelope) => unknown>(({ commandId, intent }) => ({ receipt: accepted(commandId, String(Number((intent as { expectedRevision: string }).expectedRevision) + 1)) }))
  const approval = vi.fn<(input: ProductOutboxEnvelope) => unknown>(({ commandId }) => ({ receipt: { ...accepted(commandId), method: 'approvals.resolve', target: {}, result: {}, decision: 'rejected', errorCode: 'APPROVAL_ALREADY_RESOLVED' } }))
  const lookup = vi.fn<(input: unknown) => unknown>(() => ({ lookup: 'pending' }))
  const localDraft = vi.fn<() => BuddyComposerDraft | null>(() => draft)
  const enqueue = vi.fn(({ commandId }: ProductOutboxEnvelope) => {
    localDraft.mockReturnValue({ ...draft, revision: 3, content: createBuddyUserContent() })
    return { receipt: { ...accepted(commandId), method: 'chat.queue.enqueue', target: { ...branch, queueId: 'queue' } } }
  })
  const getRun = vi.fn<(params: unknown) => Promise<unknown>>().mockResolvedValue(run)
  const getMessage = vi.fn<(params: unknown) => Promise<unknown>>().mockResolvedValue(detail)
  const handlers: ProductConnectionOptions['handlers'] = {
    'chat.startTurn': { handle: input => start(input as ProductOutboxEnvelope) },
    'chat.queue.enqueue': { handle: input => enqueue(input as ProductOutboxEnvelope) },
    'chat.executeCommand': { handle: () => ({ receipt: { ...accepted(), method: 'chat.executeCommand' } }) },
    'chat.editUserMessage': { handle: () => ({ receipt: { ...accepted(), method: 'chat.editUserMessage' } }) },
    'conversations.rename': { handle: () => ({ receipt: { ...accepted(), method: 'conversations.rename', decision: 'rejected', target: {}, result: {}, errorCode: 'SOURCE_CHANGED' } }) },
    'approvals.resolve': { handle: input => approval(input as ProductOutboxEnvelope) },
    'commands.get': { handle: input => lookup(input) },
    'composerDrafts.get': { handle() {
      const value = localDraft()
      return value && { ...value, content: { kind: 'editable', content: value.content }, revision: String(value.revision), resources: [], writable: true, ownerDeviceId: owner.deviceId }
    } },
  }
  function server(changes: Partial<typeof identity> = {}) {
    return new ProductConnection({
      context: { ...identity, ...changes, ownerPrincipalId: 'owner', credentialId: 'credential', grantGeneration: '1', role: 'owner' },
      assertCurrent() {},
      phase: () => 'ready',
      handlers,
      send(frame) {
        for (const listener of frames)
          listener({ method: 'product.frame', params: { frame } })
        return true
      },
      close() {},
    })
  }
  let connection = server()
  const create = () => new ProductDesktopGateway({
    state: { status: 'ready' },
    onNotification(listener) {
      frames.add(listener)
      return () => frames.delete(listener)
    },
    onStateChange(listener) {
      states.add(listener)
      return () => states.delete(listener)
    },
    restart: async () => {},
    async request(name, params) {
      if (name === 'product.exchange')
        return connection.receive((params as { frame: string }).frame)
      if (name === 'composerDrafts.get')
        return localDraft()
      if (name === 'runs.get')
        return getRun(params)
      if (name === 'conversations.getNodeDetail')
        return getMessage(params)
      throw new Error(`Unexpected runtime request: ${name}`)
    },
  }, outbox.directory, 'test', inbox, () => {})
  let gateway = create()
  onTestFinished(async () => {
    gateway.dispose()
    connection.close()
    // Queue behind any read-state cleanup triggered by withdrawing a notification.
    await inbox.list()
    inbox.dispose()
    await rm(root, { recursive: true, force: true })
  })
  function restart() {
    gateway.dispose()
    connection.close()
    connection = server({ serviceInstanceId: 'restarted' })
    gateway = create()
    return gateway
  }
  function reconnect(changes: Partial<typeof identity>) {
    for (const state of states) state({ status: 'offline' })
    connection.close()
    connection = server(changes)
    for (const state of states) state({ status: 'ready' })
  }
  return { gateway, outbox, inbox, changes, start, enqueue, approval, lookup, localDraft, getRun, getMessage, restart, reconnect, journal: join(root, 'journal') }
}

describe('desktop command recovery through product RPC and the durable outbox', () => {
  it.each(['run', 'message'])('repairs a temporary %s read failure with the original result, not another dispatch or a synthetic success', async (projection) => {
    const { gateway, outbox, inbox, start, lookup, getRun, getMessage } = await fixture()
    const read = projection === 'run' ? getRun : getMessage
    read.mockRejectedValueOnce(new Error('read unavailable'))
    const { recoveryId, ...projectionResult } = await gateway.request(method, original) as { recoveryId: string }
    expect(recoveryId).toMatch(/^[a-f0-9]{64}$/)
    const result = turnStartSchema.parse(projectionResult)
    expect(result).toMatchObject({ ...branch, runId: 'run', run: { status: 'failed', errorCode: run.errorCode }, userMessage: { id: 'message' }, draftReceipt: { draftId: 'draft', sourceRevision: 2, committedRevision: 3 } })
    expect(getRun.mock.calls).toEqual([[{ runId: 'run' }], [{ runId: 'run' }]])
    expect(getMessage).toHaveBeenCalledWith({ ...branch, messageId: 'message', kind: 'question' })
    expect(await gateway.recover()).toEqual([])
    expect(await inbox.list()).toEqual([])
    expect((await outbox.list())[0]?.recovery?.content).toEqual(draft.content)
    await gateway.acknowledgeRecovery(recoveryId)
    expect(await outbox.list()).toEqual([])
    expect(await outbox.read(owner, 'first')).toMatchObject({ envelope: null, recovery: null, receipt: accepted(), fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect(await gateway.request(method, original)).toEqual(result)
    await expect(gateway.request(method, { ...original, expectedRevision: 4 })).rejects.toThrow('OUTBOX_COMMAND_ID_REUSED')
    expect(start).toHaveBeenCalledOnce()
    expect(lookup).not.toHaveBeenCalled()
  })

  it('restores an accepted handoff after restart, fences stale input and lets a distinct persisted draft through before acknowledgement', async () => {
    const { gateway, outbox, inbox, changes, start, localDraft, getRun, restart } = await fixture()
    getRun.mockRejectedValue(new Error('details unavailable'))
    const error = await gateway.request(method, original).catch((error: unknown) => error)
    expect(error).toMatchObject({ code: 'COMMAND_RESULT_UNKNOWN', disposition: 'indeterminate', recoveryId: expect.any(String) })
    const { recoveryId } = error as { recoveryId: string }
    const first = (await gateway.recover(recoveryId))[0]!
    expect(first).toMatchObject({ state: 'accepted', draftOwner: owner, draftInput: { executionConfig: config, modelSelection: null, scope: draft.scope, expectedRevision: '2' }, content: draft.content, acceptedTarget: branch })
    expect(await inbox.markAllSeen()).toEqual([])
    expect(await outbox.list()).toHaveLength(1)
    changes.mockClear()
    const resumed = restart()
    await expect.poll(() => changes.mock.calls).toEqual([['recovery']])
    const items = productRecoveryListSchema.parse(await resumed.recover())
    expect(items).toMatchObject([{ ...first, draftReceipt: { draftId: 'draft', sourceRevision: 2, committedRevision: 3 } }])
    expect(changes).toHaveBeenCalledOnce()
    const next = { ...original, requestId: 'next', expectedRevision: 4 }
    await expect(resumed.request(method, next)).rejects.toMatchObject({ recoveryId })
    localDraft.mockReturnValue({ ...draft, revision: 4 })
    await expect(resumed.request(method, next)).rejects.toMatchObject({ recoveryId })
    expect(start).toHaveBeenCalledOnce()
    localDraft.mockReturnValue({ ...draft, revision: 4, content: createBuddyUserContent('new input') })
    getRun.mockResolvedValue(run)
    const later = await resumed.request(method, next) as { recoveryId: string }
    expect(later).toMatchObject({ draftReceipt: { sourceRevision: 4, committedRevision: 5 } })
    expect(start.mock.calls.map(([request]) => request.commandId)).toEqual(['first', 'next'])
    expect((await resumed.recover())[0]?.content).toEqual(draft.content)
    await resumed.acknowledgeRecovery(recoveryId)
    expect(await outbox.list()).toMatchObject([{ commandId: 'next' }])
    await resumed.acknowledgeRecovery(later.recoveryId)
    expect(await outbox.list()).toEqual([])
    expect(await outbox.read(owner, 'first')).toMatchObject({ receipt: accepted(), recovery: null, envelope: null })
    expect(await resumed.request(method, original)).toMatchObject({ runId: 'run', draftReceipt: { sourceRevision: 2 } })
    expect(start).toHaveBeenCalledTimes(2)
    expect(await inbox.list()).toEqual([])
  })

  it.each(['chat.startTurn', 'chat.executeCommand', 'chat.editUserMessage', 'chat.queue.enqueue'])('keeps %s active until direct acknowledgement without a list scan or change event', async (operation) => {
    const { gateway, outbox, changes, localDraft, lookup } = await fixture()
    await gateway.recover()
    const scans = vi.spyOn(ProductOutboxStore.prototype, 'list')
    onTestFinished(() => scans.mockRestore())
    const edit = operation === 'chat.editUserMessage'
    if (edit)
      localDraft.mockReturnValue({ ...draft, scope: { kind: 'message_edit', conversationId: 'task', branchId: 'parent', userMessageId: 'edited' } })
    const input = edit ? { ...original, conversationId: 'task', userMessageId: 'edited' } : original
    const response = await gateway.request(operation, input) as { recoveryId: string }
    expect(response.recoveryId).toMatch(/^[a-f0-9]{64}$/)
    expect(await outbox.read(owner, 'first')).toMatchObject({ recovery: { content: draft.content }, receipt: { method: operation, decision: 'accepted' } })
    await gateway.acknowledgeRecovery(response.recoveryId)
    expect(await outbox.read(owner, 'first')).toMatchObject({ recovery: null, envelope: null, receipt: { decision: 'accepted' } })
    expect(changes).not.toHaveBeenCalled()
    expect(lookup).not.toHaveBeenCalled()
    expect(scans).not.toHaveBeenCalled()
  })

  it('keeps queue consumption evidence through a lost IPC reply and restart until the local journal is settled', async () => {
    const { gateway, outbox, journal, localDraft, enqueue, restart } = await fixture()
    const key = 'conversation:task:branch'
    const session = randomUUID()
    await new RendererDraftStore(journal).write({
      owner,
      sequence: 1,
      snapshot: { ...config, targetKey: key, draftId: draft.draftId, editorSessionId: session, editVersion: 1, revision: 2, confirmedSnapshot: 'original', content: draft.content, modelSelection: null },
    })
    await gateway.request('chat.queue.enqueue', original)
    expect(localDraft()).toMatchObject({ revision: 3, content: createBuddyUserContent() })
    const resumed = restart()
    const [item] = await resumed.recover()
    expect(item).toMatchObject({ commandId: 'first', state: 'accepted', content: draft.content, draftOwner: owner, draftReceipt: { draftId: 'draft', sourceRevision: 2, committedRevision: 3 } })
    const reopened = new RendererDraftStore(journal)
    expect((await reopened.load(key))[0]?.snapshot.content).toEqual(item!.content)
    expect(await outbox.list()).toHaveLength(1)
    await reopened.remove(owner, session, 2)
    await resumed.acknowledgeRecovery(item!.id)
    expect(await reopened.load(key)).toEqual([])
    expect(await outbox.list()).toEqual([])
    expect(enqueue).toHaveBeenCalledOnce()
  })

  it('suppresses competing delivery, then wakes recovery once if the live renderer failed to acknowledge', async () => {
    vi.useFakeTimers()
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const { gateway, inbox, changes, enqueue, outbox } = await fixture()
    const response = await gateway.request('chat.queue.enqueue', original) as { recoveryId: string }
    expect(await gateway.recover()).toEqual([])
    expect(changes).not.toHaveBeenCalled()
    const overdue = Promise.withResolvers<void>()
    inbox.onChanged(change => change === 'recovery' && overdue.resolve())
    await vi.advanceTimersByTimeAsync(5000)
    await overdue.promise
    expect(await gateway.recover()).toMatchObject([{ id: response.recoveryId, content: draft.content, state: 'accepted' }])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(changes.mock.calls).toEqual([['recovery']])
    expect(await inbox.list()).toEqual([])
    await gateway.acknowledgeRecovery(response.recoveryId)
    expect(await outbox.list()).toEqual([])
    expect(enqueue).toHaveBeenCalledOnce()
  })

  it('rejects a late direct acknowledgement after a client switch or an on-disk snapshot change', async () => {
    const { gateway, outbox, reconnect } = await fixture()
    const { recoveryId } = await gateway.request('chat.queue.enqueue', original) as { recoveryId: string }
    const [record] = await outbox.list()
    const [name] = await readdir(outbox.directory)
    const changed = { ...record!, recovery: { ...record!.recovery!, content: createBuddyUserContent('changed after delivery') } }
    await writeFile(join(outbox.directory, name!), JSON.stringify(changed))
    await expect(gateway.acknowledgeRecovery(recoveryId)).rejects.toThrow('OUTBOX_RECORD_CHANGED')
    expect(await outbox.list()).toEqual([changed])
    reconnect({ profileId: 'other' })
    await expect(gateway.acknowledgeRecovery(recoveryId)).rejects.toThrow('COMMAND_RESULT_UNKNOWN')
    expect(await outbox.list()).toEqual([changed])
  })

  it('keeps incomplete acceptance read-only and identifies the previous task when an identical new revision is blocked', async () => {
    const { gateway, start, localDraft, outbox } = await fixture()
    start.mockReturnValue({ receipt: { ...accepted(), result: {} } })
    await expect(gateway.request(method, original)).rejects.toMatchObject({ disposition: 'indeterminate' })
    const [item] = await gateway.recover()
    expect(item).toMatchObject({ state: 'accepted', acceptedTarget: branch, draftOwner: owner, draftInput: { scope: draft.scope, expectedRevision: '2' }, content: draft.content, canRestore: false })
    expect(item?.draftReceipt).toBeUndefined()
    localDraft.mockReturnValue({ ...draft, revision: 4 })
    await expect(gateway.request(method, { ...original, expectedRevision: 4, requestId: 'duplicate' })).rejects.toMatchObject({ recoveryId: item!.id })
    await expect(gateway.acknowledgeRecovery(item!.id)).rejects.toThrow('COMMAND_RESULT_UNKNOWN')
    await expect(gateway.restoreRecovery(item!.id)).rejects.toThrow('COMMAND_RESULT_UNKNOWN')
    expect(await outbox.list()).toHaveLength(1)
    expect(start).toHaveBeenCalledOnce()
  })

  it('archives a rejected rename without retaining it in the active composer outbox', async () => {
    const { gateway, outbox, inbox } = await fixture()
    await expect(gateway.request('conversations.rename', { conversationId: 'task', title: 'new title', expectedTitleRevision: 2 }, { requestId: 'first' })).rejects.toMatchObject({ code: 'SOURCE_CHANGED', disposition: 'not_applied', recoveryId: undefined })
    expect(await outbox.list()).toEqual([])
    expect(await outbox.read(owner, 'first')).toMatchObject({ receipt: { decision: 'rejected', errorCode: 'SOURCE_CHANGED' }, envelope: null, recovery: null })
    expect(await inbox.list()).toEqual([])
  })

  it('rechecks only the original identity when a new submission meets an unknown predecessor, never executing an old command', async () => {
    const { gateway, start, lookup, localDraft, inbox } = await fixture()
    start.mockImplementationOnce(() => {
      throw new Error('reply lost')
    })
    const failure = await gateway.request(method, original).catch((error: unknown) => error) as { recoveryId: string }
    expect(await gateway.recover()).toMatchObject([{ state: 'unknown', id: failure.recoveryId }])
    expect(await inbox.markAllSeen()).toEqual([])
    const next = { ...original, requestId: 'new', expectedRevision: 4 }
    localDraft.mockReturnValue({ ...draft, revision: 4, content: createBuddyUserContent('next input') })
    await expect(gateway.request(method, next)).rejects.toMatchObject({ recoveryId: failure.recoveryId })
    expect(start).toHaveBeenCalledOnce()
    lookup.mockReturnValue({ lookup: 'decided', receipt: accepted() })
    expect(await gateway.request(method, next)).toMatchObject({ draftReceipt: { sourceRevision: 4 } })
    expect(start.mock.calls.map(([request]) => request.commandId)).toEqual(['first', 'new'])
    for (const [request] of lookup.mock.calls)
      expect(request).toEqual({ dataGeneration: 'data', commandId: 'first' })
    expect(await gateway.recover(failure.recoveryId)).toMatchObject([{ state: 'accepted', draftOwner: owner, draftReceipt: { sourceRevision: 2 } }])
  })

  it('does not let a stale acknowledgement of an unknown command discard a newly discovered rejected input', async () => {
    const { gateway, start, lookup, localDraft, outbox, inbox } = await fixture()
    start.mockImplementationOnce(() => {
      throw new Error('reply lost')
    })
    await expect(gateway.request(method, original)).rejects.toMatchObject({ disposition: 'indeterminate' })
    const [unknown] = await gateway.recover()
    expect(unknown?.state).toBe('unknown')
    localDraft.mockReturnValue(null)
    lookup.mockReturnValue({ lookup: 'decided', receipt: { ...accepted(), decision: 'rejected', errorCode: 'DRAFT_CONFLICT', target: {}, result: {} } })
    await expect(gateway.acknowledgeRecovery(unknown!.id)).rejects.toThrow('COMMAND_RESULT_UNKNOWN')
    expect((await outbox.list())[0]?.recovery?.content).toEqual(draft.content)
    const [rejected] = await gateway.recover()
    expect(rejected).toMatchObject({ state: 'rejected', id: unknown!.id, canRestore: true, content: draft.content })
    expect(await inbox.markAllSeen()).toHaveLength(1)
    expect(await outbox.list()).toHaveLength(1)
    await gateway.acknowledgeRecovery(rejected!.id)
    expect(await outbox.list()).toEqual([])
    expect(start).toHaveBeenCalledOnce()
  })

  it('retires only the matching committed save when restarting with old snapshots without a source scope', async () => {
    const { gateway, outbox, inbox, restart } = await fixture()
    await gateway.recover()
    const input = { draftId: draft.draftId, content: draft.content, modelSelection: null, executionConfig: config }
    const { record } = await outbox.create({
      identity,
      method: 'composerDrafts.save',
      envelope: { dataGeneration: owner.dataGeneration, commandId: 'legacy', expectedServiceInstanceId: identity.serviceInstanceId, intent: { ...input, expectedRevision: '2' } },
      recovery: { ...input, editSequence: '2' },
    })
    const legacy = await outbox.confirmAbsent(record)
    const { record: saved } = await outbox.create({
      identity,
      method: 'composerDrafts.save',
      envelope: { ...record.envelope!, commandId: 'saved' },
      recovery: record.recovery!,
    })
    const receipt = { ...accepted('saved'), method: saved.method, target: { draftId: draft.draftId }, result: { draftId: draft.draftId, revision: '3' } }
    await outbox.decide(saved, receipt)
    const resumed = restart()
    expect(await resumed.recover()).toEqual([])
    expect(await inbox.list()).toEqual([])
    expect(await outbox.list()).toEqual([legacy])
    expect(await outbox.read(owner, 'saved')).toMatchObject({ envelope: null, recovery: null, fingerprint: saved.fingerprint, receipt })
  })

  it('does not treat a missing or contradictory target as evidence to consume local input', async () => {
    const { gateway, start, outbox, inbox, getRun } = await fixture()
    start.mockReturnValue({ receipt: { ...accepted(), target: { ...branch, branchId: 'other', runId: 'run' } } })
    await expect(gateway.request(method, original)).rejects.toMatchObject({ disposition: 'indeterminate' })
    const [legacy] = await gateway.recover()
    expect(legacy?.state).toBe('accepted')
    expect(legacy?.draftReceipt).toBeUndefined()
    expect(legacy?.acceptedTarget).toBeUndefined()
    await expect(gateway.acknowledgeRecovery(legacy!.id)).rejects.toThrow('COMMAND_RESULT_UNKNOWN')
    expect((await outbox.list())[0]?.recovery?.content).toEqual(draft.content)
    expect(getRun).not.toHaveBeenCalled()
    expect(await inbox.list()).toEqual([])
  })

  it('fences a late run read and redacts the previous owner until the original profile returns', async () => {
    const { gateway, start, outbox, inbox, getRun, getMessage, reconnect } = await fixture()
    const pending = Promise.withResolvers<unknown>()
    const reading = Promise.withResolvers<void>()
    getRun.mockImplementationOnce(() => {
      reading.resolve()
      return pending.promise
    })
    const request = gateway.request(method, original)
    await reading.promise
    reconnect({ profileId: 'other' })
    pending.resolve(run)
    await expect(request).rejects.toMatchObject({ code: 'COMMAND_RESULT_UNKNOWN', disposition: 'indeterminate', recoveryId: undefined })
    expect(getMessage).not.toHaveBeenCalled()
    const [foreign] = await gateway.recover()
    expect(foreign).toMatchObject({ state: 'trust_changed', content: null, method: '', commandId: '', conversationId: null, canRestore: false })
    expect(foreign?.draftOwner).toBeUndefined()
    expect(await inbox.list()).toEqual([])
    await expect(gateway.acknowledgeRecovery(foreign!.id)).rejects.toThrow('COMMAND_RESULT_UNKNOWN')
    expect((await outbox.list())[0]?.recovery?.content).toEqual(draft.content)
    reconnect(owner)
    expect(await gateway.recover()).toMatchObject([{ state: 'accepted', content: draft.content, draftOwner: owner }])
    expect(start).toHaveBeenCalledOnce()
  })

  it.each([true, false])('returns the business error and only retains a rejected input when it is not already safe: original available = %s', async (unchanged) => {
    const { gateway, outbox, start, localDraft, inbox } = await fixture()
    start.mockImplementation(() => {
      if (!unchanged)
        localDraft.mockReturnValue({ ...draft, content: createBuddyUserContent('different input') })
      return { receipt: { ...accepted(), decision: 'rejected', errorCode: 'DRAFT_CONFLICT', target: {}, result: {} } }
    })
    const error = await gateway.request(method, original).catch((error: unknown) => error)
    expect(error).toMatchObject({ code: 'DRAFT_CONFLICT', disposition: 'not_applied', recoveryId: unchanged ? undefined : expect.any(String) })
    const items = await gateway.recover()
    if (unchanged) {
      expect(items).toEqual([])
      expect(await inbox.list()).toEqual([])
      expect(await outbox.list()).toEqual([])
    }
    else {
      expect(items).toMatchObject([{ content: draft.content, state: 'rejected', canRestore: true }])
      expect(await inbox.markAllSeen()).toMatchObject([{ attention: 'seen', presentation: { preview: 'the only input' } }])
      expect((await outbox.list())[0]?.recovery?.content).toEqual(draft.content)
      expect(await gateway.recover()).toEqual(items)
    }
  })

  it('archives rejected and explicitly unsent approvals without changing their errors or prompting the user', async () => {
    const { gateway, outbox, approval, inbox } = await fixture()
    const input = { approvalId: 'approval', scope: 'once', conditions: { runId: 'run', reviewVersion: 'a'.repeat(64) } }
    await expect(gateway.request('approvals.approve', input, { requestId: 'answered' })).rejects.toMatchObject({ code: 'APPROVAL_ALREADY_RESOLVED', disposition: 'not_applied', recoveryId: undefined })
    approval.mockImplementationOnce(() => {
      throw new ProductProtocolError('REVIEW_CHANGED')
    })
    await expect(gateway.request('approvals.approve', input, { requestId: 'expired' })).rejects.toMatchObject({ code: 'REVIEW_CHANGED', disposition: 'not_applied', recoveryId: undefined })
    expect(await gateway.recover()).toEqual([])
    expect(await outbox.list()).toEqual([])
    expect(await outbox.read(owner, 'answered')).toMatchObject({ envelope: null, receipt: { decision: 'rejected', errorCode: 'APPROVAL_ALREADY_RESOLVED' } })
    expect(await outbox.read(owner, 'expired')).toMatchObject({ envelope: null, state: 'not_accepted', absenceCheckSafe: true })
    expect(await inbox.list()).toEqual([])
    expect(approval).toHaveBeenCalledTimes(2)
  })
})
