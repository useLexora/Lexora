import type { ProductIdentity } from '../../../../shared/productProtocol/identity'
import type { ProductRecoveryItem } from '../../../../shared/runtime/productRecovery'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProductConnection } from '../../../../service/src/productProtocol/ProductConnection'
import { createBuddyUserContent } from '../../../../shared/conversation/buddyUserContent'
import { productRecoveryItemSchema } from '../../../../shared/runtime/productRecovery'
import { DesktopNotificationInbox } from '../../notifications/DesktopNotificationInbox'
import { DesktopProductCommands } from '../DesktopProductCommands'
import { ProductDesktopGateway } from '../ProductDesktopGateway'
import { ProductOutboxStore } from '../ProductOutboxStore'
import { ProductRecoveryNotifications } from '../ProductRecoveryNotifications'
import { reviewProductRecoveries } from '../ProductRecoveryReview'

const identity: ProductIdentity = { serviceId: 'service', profileId: 'profile', dataGeneration: 'data', serviceInstanceId: 'instance', connectionId: 'connection', clientSessionId: 'session', deviceId: 'owner' }
const scope = { kind: 'message_edit' as const, userMessageId: 'user', conversationId: 'task', branchId: 'parent' }
const recovery = { draftId: 'draft', scope, editSequence: '2', content: createBuddyUserContent('edited'), executionConfig: { approvalPolicy: 'policy' as const, executionProfile: 'workspace_write' as const }, modelSelection: null }
const command = { method: 'chat.editUserMessage' as const, commandId: 'command', intent: { conversationId: 'task', userMessageId: 'user', draftId: 'draft', expectedRevision: '2' }, recovery }
const timestamp = '2026-11-07T00:00:00.000Z'
const roots: string[] = []
async function directory() {
  const root = await mkdtemp(join(tmpdir(), 'lexora-edit-recovery-'))
  roots.push(root)
  return root
}
afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('edit command recovery', () => {
  it.each(['accepted', 'rejected', 'not_accepted'] as const)('recovers %s without re-sending and exposes only the matching action', async (decision) => {
    const outbox = new ProductOutboxStore(await directory())
    const client = new DesktopProductCommands(outbox)
    const sent: string[] = []
    const detach = client.attach({ identity, async request(method) {
      sent.push(method)
      if (method === 'commands.get')
        return { lookup: 'pending' }
      throw new Error('reply lost')
    } })
    const first = await client.execute(command)
    expect(first.state).toBe('unknown')
    expect(sent).toEqual(['chat.editUserMessage', 'commands.get'])
    detach()
    const acceptedTarget = { conversationId: 'task', branchId: 'child' }
    const receipt = { dataGeneration: 'data', commandId: 'command', method: command.method, decision, target: decision === 'accepted' ? { ...acceptedTarget, runId: 'run' } : {}, result: decision === 'accepted' ? { draftReceipt: { draftId: 'draft', committedRevision: '3' } } : {}, decidedAt: timestamp, ...(decision === 'rejected' ? { errorCode: 'SOURCE_CHANGED' } : {}) }
    const draft = { draftId: 'draft', scope, revision: '2', ownerDeviceId: 'owner', writable: true, executionConfig: recovery.executionConfig, modelSelection: null, content: { kind: 'editable', content: recovery.content }, resources: [], updatedAt: timestamp }
    const connection = { identity: { ...identity, serviceInstanceId: 'replacement' }, async request(method: string) {
      sent.push(method)
      if (method === 'commands.get')
        return decision === 'not_accepted' ? { lookup: 'not_found' } : { lookup: 'decided', receipt }
      if (method === 'composerDrafts.get')
        return draft
      if (method === 'conversations.get')
        return { id: 'task', title: 'Task' }
      throw new Error(`Unexpected dispatch: ${method}`)
    } }
    const restarted = new DesktopProductCommands(outbox)
    restarted.attach(connection)
    const review = async () => {
      const [entry] = await reviewProductRecoveries({ outcomes: await restarted.recover(), connection, outbox, readLocalDraft: async () => null, assertCurrent() {} })
      return productRecoveryItemSchema.parse(entry?.item)
    }
    const item = await review()
    expect(item).toMatchObject({ commandId: 'command', state: decision, branchId: 'parent', canRestore: decision !== 'accepted' })
    expect(item.acceptedTarget).toEqual(decision === 'accepted' ? acceptedTarget : undefined)
    expect(item.draftReceipt).toEqual(decision === 'accepted' ? { draftId: 'draft', sourceRevision: 2, committedRevision: 3 } : undefined)
    draft.revision = '3'
    expect(await review()).toMatchObject({ state: decision, content: recovery.content, draftInput: { scope, expectedRevision: '2' } })
    await restarted.execute(command)
    expect(sent.filter(method => method === command.method)).toHaveLength(1)
    expect(sent.filter(method => method === 'commands.get')).toHaveLength(2)
    const foreign = { ...connection, identity: { ...identity, deviceId: 'another-device' } }
    restarted.attach(foreign)
    const [redacted] = await reviewProductRecoveries({ outcomes: await restarted.recover(), connection: foreign, outbox, readLocalDraft: async () => null, assertCurrent() {} })
    expect(redacted?.item).toMatchObject({ state: 'trust_changed', commandId: '', method: '', conversationId: null, content: null, canRestore: false })
    expect(redacted?.item.draftOwner).toBeUndefined()
    expect(redacted?.item.draftReceipt).toBeUndefined()
    expect(redacted?.item.acceptedTarget).toBeUndefined()
  })

  it('atomically admits only one command for a draft even when a competing recovery snapshot is already loading', async () => {
    const outbox = new ProductOutboxStore(await directory())
    const client = new DesktopProductCommands(outbox)
    const reading = Promise.withResolvers<void>()
    const finishRead = Promise.withResolvers<void>()
    const dispatched = Promise.withResolvers<void>()
    const reply = Promise.withResolvers<unknown>()
    const writes: string[] = []
    client.attach({ identity, async request(method) {
      writes.push(method)
      dispatched.resolve()
      return reply.promise
    } })
    const competing = client.execute({ method: 'chat.queue.enqueue', commandId: 'enqueue', intent: { draftId: 'draft', expectedRevision: '3' }, recovery: async () => {
      reading.resolve()
      await finishRead.promise
      throw new Error('draft already consumed')
    } })
    await reading.promise
    const winner = client.execute(command)
    await dispatched.promise
    finishRead.resolve()
    expect(await competing).toMatchObject({ state: 'blocked', record: { commandId: command.commandId, state: 'uncertain', recovery } })
    reply.resolve({ receipt: { dataGeneration: 'data', commandId: command.commandId, method: command.method, decision: 'accepted', target: { conversationId: 'task', branchId: 'child' }, result: {}, decidedAt: timestamp } })
    const accepted = await winner
    expect(accepted.state).toBe('decided')
    expect(writes).toEqual([command.method])
    expect(await outbox.read(accepted.record.owner, 'enqueue')).toBeNull()
  })

  it('blocks a late edit after a same-instance timeout and reconnect, then releases its draft only after delivery', async () => {
    const root = await directory()
    const client = new DesktopProductCommands(new ProductOutboxStore(root))
    const sent: string[] = []
    client.attach({ identity, async request(method) {
      sent.push(method)
      if (method === 'commands.get')
        return { lookup: 'not_found' }
      throw new Error('transport timed out')
    } })
    expect((await client.execute(command)).state).toBe('unknown')
    const restarted = new DesktopProductCommands(new ProductOutboxStore(root))
    const receipt = { commandId: command.commandId, method: command.method, dataGeneration: 'data', decision: 'accepted', target: { conversationId: 'task', branchId: 'child' }, result: {}, decidedAt: timestamp }
    let visible = false
    const connection = { identity: { ...identity, connectionId: 'new-connection' }, async request(method: string, params: unknown) {
      sent.push(method)
      if (method === 'commands.get')
        return visible ? { lookup: 'decided', receipt } : { lookup: 'not_found' }
      return { receipt: { ...receipt, method, commandId: (params as { commandId: string }).commandId } }
    } }
    restarted.attach(connection)
    const next = { ...command, commandId: 'retry' }
    const consumed = async () => {
      throw new Error('draft no longer exists')
    }
    expect(await restarted.execute({ ...next, recovery: consumed })).toMatchObject({ state: 'blocked', record: { commandId: command.commandId } })
    expect((await restarted.recover())[0]?.state).toBe('unknown')
    visible = true
    const blocked = await restarted.execute({ ...next, recovery: consumed })
    expect(blocked).toMatchObject({ state: 'blocked', record: { commandId: command.commandId, receipt } })
    expect(await restarted.execute({ ...command, recovery: consumed })).toMatchObject({ state: 'decided', record: { receipt } })
    await expect(restarted.execute({ ...command, intent: { ...command.intent, expectedRevision: '3' }, recovery: consumed })).rejects.toThrow('OUTBOX_COMMAND_ID_REUSED')
    expect(sent.filter(method => method === command.method)).toHaveLength(1)
    restarted.attach({ ...connection, identity: { ...identity, deviceId: 'another-device' } })
    expect(await restarted.execute(command)).toMatchObject({ state: 'decided', record: { owner: { deviceId: 'another-device' } } })
    restarted.attach(connection)
    const save = { method: 'composerDrafts.save' as const, commandId: 'save', intent: { draftId: recovery.draftId, expectedRevision: recovery.editSequence, content: recovery.content, executionConfig: recovery.executionConfig, modelSelection: recovery.modelSelection } }
    expect((await restarted.execute(save)).state).toBe('decided')
    await restarted.outbox.archive(blocked.record)
    expect(await restarted.execute(next)).toMatchObject({ state: 'decided', record: { commandId: next.commandId, owner: { deviceId: identity.deviceId } } })
    expect(sent.filter(method => method === command.method)).toHaveLength(3)
  })

  it.each(['not_found', 'rejected'] as const)('rechecks an observed pending submission and admits a new ID after %s', async (decision) => {
    const outbox = new ProductOutboxStore(await directory())
    const client = new DesktopProductCommands(outbox)
    client.attach({ identity, async request(method) {
      if (method === 'commands.get')
        return { lookup: 'pending' }
      throw new Error('lost response')
    } })
    const first = await client.execute(command)
    expect(first.state).toBe('unknown')
    const restarted = new DesktopProductCommands(new ProductOutboxStore(outbox.directory))
    const calls: string[] = []
    restarted.attach({ identity, async request(method) {
      calls.push(method)
      const receipt = { dataGeneration: 'data', target: {}, result: {}, decidedAt: timestamp }
      if (method === 'commands.get')
        return decision === 'not_found' ? { lookup: decision } : { lookup: 'decided', receipt: { ...receipt, method: command.method, commandId: command.commandId, decision, errorCode: 'DRAFT_CONFLICT' } }
      return { receipt: { ...receipt, method, commandId: 'new', decision: 'accepted' } }
    } })
    const next = await restarted.execute({ ...command, commandId: 'new' })
    expect(next).toMatchObject({ state: 'decided', record: { commandId: 'new', receipt: { decision: 'accepted' } } })
    expect((await restarted.execute(command)).state).toBe(decision === 'not_found' ? 'not_accepted' : 'decided')
    expect(calls).toEqual(['commands.get', command.method])
  })

  it('hands off the verified receipt after reconnect and a failed handshake without publishing a notification or re-sending', async () => {
    const root = await directory()
    const inbox = new DesktopNotificationInbox(join(root, 'attention.json'), () => {})
    const changed = vi.fn()
    inbox.onChanged(changed)
    const frames = new Set<(notification: { method: string, params: unknown }) => void>()
    const states = new Set<(state: unknown) => void>()
    const sends: string[] = []
    const acceptedTarget = { conversationId: scope.conversationId, branchId: 'child' }
    let decided = false
    let failHandshake = false
    const server = () => new ProductConnection({
      context: { ...identity, ownerPrincipalId: 'owner', credentialId: 'credential', grantGeneration: '1', role: 'owner' },
      assertCurrent() {},
      phase: () => 'ready',
      handlers: {
        'chat.editUserMessage': { handle() { throw new Error('reply lost') } },
        'commands.get': { handle: () => decided ? { lookup: 'decided', receipt: { commandId: command.commandId, method: command.method, dataGeneration: 'data', decision: 'accepted', target: { ...acceptedTarget, runId: 'run' }, result: { draftReceipt: { draftId: recovery.draftId, committedRevision: '3' } }, decidedAt: timestamp } } : { lookup: 'pending' } },
      },
      send(frame) {
        for (const listener of frames) listener({ method: 'product.frame', params: { frame } })
        return true
      },
      close() {},
    })
    let current = server()
    const gateway = new ProductDesktopGateway({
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
      async request(method, params) {
        if (method === 'composerDrafts.get')
          return { draftId: recovery.draftId, revision: 2, scope, content: recovery.content, executionConfig: recovery.executionConfig, modelSelection: null, updatedAt: timestamp }
        if (method !== 'product.exchange')
          throw new Error(`Unexpected runtime request: ${method}`)
        const { frame } = params as { frame: string }
        const name = JSON.parse(frame).method as string
        sends.push(name)
        if (name === 'initialize' && failHandshake) {
          failHandshake = false
          throw new Error('transport unavailable')
        }
        return current.receive(frame)
      },
    }, join(root, 'outbox'), 'test', inbox, () => {})
    try {
      const input = { ...command.intent, expectedRevision: 2, requestId: command.commandId }
      const failure = await gateway.request(command.method, input).catch((error: unknown) => error)
      expect(failure).toMatchObject({ code: 'COMMAND_RESULT_UNKNOWN', recoveryId: expect.stringMatching(/^[a-f0-9]{64}$/) })
      const { recoveryId } = failure as { recoveryId: string }
      await expect.poll(() => changed.mock.calls).toEqual([['recovery']])
      expect(await inbox.markAllSeen()).toEqual([])
      await expect(gateway.acknowledgeRecovery(recoveryId)).rejects.toThrow('COMMAND_RESULT_UNKNOWN')
      expect(await gateway.recover(recoveryId)).toMatchObject([{ state: 'unknown' }])
      expect(changed).toHaveBeenCalledOnce()
      for (const listener of states) listener({ status: 'offline' })
      current.close()
      expect(await inbox.list()).toEqual([])
      expect(frames.size).toBe(0)
      current = server()
      decided = true
      failHandshake = true
      for (const listener of states) listener({ status: 'ready' })
      await expect.poll(() => changed.mock.calls, { timeout: 5000 }).toEqual([['recovery'], ['recovery']])
      expect(await inbox.list()).toEqual([])
      await expect(gateway.acknowledgeRecovery(recoveryId)).rejects.toThrow('COMMAND_RESULT_UNKNOWN')
      expect(await gateway.recover(recoveryId)).toMatchObject([{ state: 'accepted', acceptedTarget, branchId: 'parent', canRestore: false, draftReceipt: { draftId: 'draft', sourceRevision: 2, committedRevision: 3 }, draftInput: { scope, expectedRevision: '2' } }])
      expect(changed).toHaveBeenCalledTimes(2)
      expect(sends.filter(name => name === command.method)).toHaveLength(1)
      expect(sends.filter(name => name === 'initialize')).toHaveLength(3)
      await gateway.acknowledgeRecovery(recoveryId)
      expect(await gateway.recover()).toEqual([])
      expect(changed).toHaveBeenCalledTimes(3)
      expect(await inbox.list()).toEqual([])
    }
    finally {
      gateway.dispose()
      inbox.dispose()
      current.close()
      expect(frames.size).toBe(0)
      expect(states.size).toBe(0)
    }
  })

  it('limits an inconclusive series of lookups until an explicit check or the next connection', async () => {
    vi.useFakeTimers()
    const inbox = new DesktopNotificationInbox(join(await directory(), 'attention.json'), () => {})
    const item: ProductRecoveryItem = { id: 'a'.repeat(64), method: command.method, commandId: 'command', state: 'unknown', createdAt: timestamp, conversationId: null, content: null, canRestore: false }
    const read = vi.fn(async () => [{ item }])
    vi.spyOn(inbox, 'reconcileReadState').mockResolvedValue()
    const notifications = new ProductRecoveryNotifications(inbox, read, () => {})
    try {
      await notifications.resume()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(read).toHaveBeenCalledTimes(6)
      expect(vi.getTimerCount()).toBe(0)
      expect(await inbox.list()).toEqual([])
      await notifications.reconcile()
      expect(read).toHaveBeenCalledTimes(7)
      notifications.reset()
      await notifications.resume()
      await vi.advanceTimersByTimeAsync(1000)
      expect(read).toHaveBeenCalledTimes(9)
    }
    finally {
      notifications.dispose()
      inbox.dispose()
    }
  })

  it('backs off after failed checks, pauses on disconnect, and ignores late results after reset or disposal', async () => {
    vi.useFakeTimers()
    const inbox = new DesktopNotificationInbox(join(await directory(), 'attention.json'), () => {})
    const unknown: ProductRecoveryItem = { id: 'a'.repeat(64), method: command.method, commandId: 'command', state: 'unknown', createdAt: timestamp, conversationId: null, content: null, canRestore: false }
    const accepted: ProductRecoveryItem = { ...unknown, state: 'accepted', acceptedTarget: { conversationId: 'task', branchId: 'child' } }
    const changed = vi.fn()
    inbox.onChanged(changed)
    const read = vi.fn<() => Promise<{ item: ProductRecoveryItem }[]>>().mockResolvedValue([{ item: unknown }])
    const onError = vi.fn()
    const notifications = new ProductRecoveryNotifications(inbox, read, onError)
    try {
      await notifications.reconcile()
      expect(await inbox.markAllSeen()).toEqual([])
      expect(changed.mock.calls).toEqual([['recovery']])
      read.mockRejectedValueOnce(new Error('temporarily unavailable'))
      await vi.advanceTimersByTimeAsync(1000)
      expect(onError).toHaveBeenCalledOnce()
      expect(await inbox.list()).toEqual([])
      await vi.advanceTimersByTimeAsync(1999)
      expect(read).toHaveBeenCalledTimes(2)
      const inFlight = Promise.withResolvers<{ item: ProductRecoveryItem }[]>()
      read.mockReturnValueOnce(inFlight.promise)
      await vi.advanceTimersByTimeAsync(1)
      expect(read).toHaveBeenCalledTimes(3)
      notifications.reset()
      inFlight.resolve([{ item: accepted }])
      await vi.advanceTimersByTimeAsync(120_000)
      expect(await inbox.list()).toEqual([])
      expect(read).toHaveBeenCalledTimes(3)
      expect(changed).toHaveBeenCalledOnce()
      read.mockResolvedValueOnce([{ item: accepted }])
      await notifications.resume()
      expect(changed).toHaveBeenCalledTimes(2)
      expect(await inbox.list()).toEqual([])
      await vi.advanceTimersByTimeAsync(120_000)
      expect(read).toHaveBeenCalledTimes(4)
      const last = Promise.withResolvers<{ item: ProductRecoveryItem }[]>()
      read.mockReturnValueOnce(last.promise)
      const pending = notifications.reconcile()
      notifications.dispose()
      last.resolve([{ item: unknown }])
      await pending
      expect(vi.getTimerCount()).toBe(0)
      expect(changed).toHaveBeenCalledTimes(2)
      expect(await inbox.list()).toEqual([])
    }
    finally {
      notifications.dispose()
      inbox.dispose()
    }
  })
})
