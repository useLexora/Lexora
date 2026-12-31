import type { ProductIdentity } from '../../../../shared/productProtocol/identity'
import type { DesktopProductConnection } from '../DesktopProductCommands'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createBuddyUserContent } from '../../../../shared/conversation/buddyUserContent'
import { DesktopNotificationInbox } from '../../notifications/DesktopNotificationInbox'
import { DesktopProductCommands } from '../DesktopProductCommands'
import { ProductOutboxStore } from '../ProductOutboxStore'
import { ProductRecoveryNotifications } from '../ProductRecoveryNotifications'
import { reviewProductRecoveries } from '../ProductRecoveryReview'
import { ProductRequestNotSentError } from '../ProductRpcClient'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})
const identity: ProductIdentity = { serviceId: 'service', profileId: 'profile', dataGeneration: 'data', serviceInstanceId: 'instance', connectionId: 'connection', clientSessionId: 'session', deviceId: 'desktop-owner' }
const command = { method: 'chat.startTurn' as const, commandId: 'command', intent: { draftId: 'draft', expectedRevision: '2' } }
const receipt = { dataGeneration: 'data', commandId: 'command', method: 'chat.startTurn', decision: 'accepted' as const, decidedAt: '2026-11-07T00:00:00.000Z', target: { runId: 'run', draftId: 'draft' }, result: { draftReceipt: { draftId: 'draft', committedRevision: '3' } } }
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'lexora-product-outbox-'))
  roots.push(root)
  const store = new ProductOutboxStore(join(root, 'outbox'))
  return { root, store, client: new DesktopProductCommands(store) }
}

function connection(request: DesktopProductConnection['request'], changes: Partial<ProductIdentity> = {}): DesktopProductConnection {
  return { identity: { ...identity, ...changes }, request }
}

describe('desktop durable command delivery', () => {
  it('persists before dispatch, reconciles a lost response after restart and retains deduplication after archival', async () => {
    const { root, store, client } = await fixture()
    const requests: string[] = []
    client.attach(connection(async (method) => {
      requests.push(method)
      if (method === 'commands.get')
        return { lookup: 'not_found' }
      const [persisted] = await new ProductOutboxStore(join(root, 'outbox')).list()
      expect(persisted).toMatchObject({ state: 'uncertain', envelope: { commandId: 'command', intent: command.intent } })
      throw new Error('transport lost after commit')
    }))
    const first = await client.execute(command)
    expect(first.state).toBe('unknown')
    expect(requests).toEqual([command.method, 'commands.get'])
    const restarted = new DesktopProductCommands(new ProductOutboxStore(store.directory))
    const calls: string[] = []
    restarted.attach(connection(async (method) => {
      calls.push(method)
      return { lookup: 'decided', receipt }
    }, { serviceInstanceId: 'instance-2' }))
    const [recovered] = await restarted.recover()
    expect(recovered).toMatchObject({ state: 'decided', record: { receipt } })
    expect(calls).toEqual(['commands.get'])
    const archived = await store.archive(recovered!.record)
    expect(archived.envelope).toBeNull()
    expect(archived.fingerprint).toMatch(/^[a-f0-9]{64}$/)
    expect((await restarted.execute(command)).state).toBe('decided')
    expect(calls).toEqual(['commands.get'])
    await expect(restarted.execute({ ...command, intent: { ...command.intent, expectedRevision: '3' } })).rejects.toThrow('OUTBOX_COMMAND_ID_REUSED')
  })

  it('does not assume a newer revision is different when an accepted legacy submission has no comparable source', async () => {
    const { client, store } = await fixture()
    const calls: string[] = []
    client.attach(connection(async (method) => {
      calls.push(method)
      return { receipt }
    }))
    const previous = await client.execute(command)
    const result = await client.execute({
      ...command,
      commandId: 'retry',
      intent: { draftId: 'draft', expectedRevision: '4' },
      recovery: async () => ({ draftId: 'draft', editSequence: '4', content: createBuddyUserContent('possibly identical') }),
    })
    expect(result).toEqual({ state: 'blocked', record: previous.record })
    expect(await store.list()).toEqual([previous.record])
    expect(calls).toEqual([command.method])
  })

  it('keeps a lost draft save recoverable across a same-instance retry without advancing its revision', async () => {
    const { client, store } = await fixture()
    const content = createBuddyUserContent('pending input')
    const executionConfig = { approvalPolicy: 'policy', executionProfile: 'workspace_write' } as const
    const recovery = { draftId: 'draft', editSequence: '2', scope: { kind: 'conversation_branch', conversationId: 'task', branchId: 'branch' } as const, content, executionConfig, modelSelection: null }
    const save = { method: 'composerDrafts.save' as const, commandId: 'save', intent: { ...command.intent, content, executionConfig, modelSelection: null }, recovery: async () => recovery }
    const writes: string[] = []
    const reopened = new ProductOutboxStore(store.directory)
    const transport = connection(async (method) => {
      if (method === 'commands.get')
        return { lookup: 'not_found' }
      writes.push(method)
      throw new Error('lost reply')
    })
    client.attach(transport)
    expect((await client.execute(save)).state).toBe('unknown')
    const restarted = new DesktopProductCommands(reopened)
    restarted.attach(transport)
    expect(await restarted.execute(save)).toMatchObject({ state: 'unknown', record: { state: 'uncertain', recovery, envelope: { intent: save.intent } } })
    await expect(restarted.execute({ ...save, intent: { ...save.intent, expectedRevision: '3' } })).rejects.toThrow('OUTBOX_COMMAND_ID_REUSED')
    expect(writes).toEqual([save.method])
    restarted.attach(connection(async () => ({ lookup: 'not_found' }), { serviceInstanceId: 'replacement' }))
    expect(await restarted.recover()).toMatchObject([{ state: 'not_accepted', record: { recovery, absenceCheckSafe: true } }])
  })

  it('releases a start that lost its connection during snapshot capture without dispatching it', async () => {
    const { client, store } = await fixture()
    const sent: string[] = []
    const transport = connection(async (method) => {
      sent.push(method)
      return { receipt }
    })
    const detach = client.attach(transport)
    const recovery = { draftId: 'draft', editSequence: '2', content: createBuddyUserContent('original') }
    const result = await client.execute({ ...command, recovery: async () => {
      detach()
      return recovery
    } })
    expect(result.state).toBe('connection_replaced')
    expect(await store.list()).toMatchObject([{ state: 'not_accepted', absenceCheckSafe: true, recovery }])
    client.attach(transport)
    expect((await client.execute(command)).state).toBe('not_accepted')
    expect(sent).toEqual([])
  })

  it.each(['taskMarks.setRead', 'taskMarks.acknowledgeRunResult'] as const)('retires a confirmed stale %s without prompting on restart', async (method) => {
    const { client, store } = await fixture()
    const read = { method, commandId: 'read', intent: { conversationId: 'task', resultRunId: 'run', readRevision: '0', ...(method === 'taskMarks.setRead' ? { read: true } : {}) } }
    const rejected = { ...receipt, commandId: read.commandId, method: read.method, decision: 'rejected', target: {}, result: {}, errorCode: 'SOURCE_CHANGED' }
    client.attach(connection(async () => ({ receipt: rejected })))
    const { record } = await client.execute(read)
    expect(record.receipt).toEqual(rejected)
    const restarted = new DesktopProductCommands(store)
    restarted.attach(connection(async () => {
      throw new Error('unexpected dispatch')
    }))
    expect(await restarted.recover()).toEqual([])
    expect(await store.list()).toEqual([])
    expect((await store.read(record.owner, read.commandId))?.receipt).toEqual(rejected)
  })

  it('tracks attention for the reviewed result revision and keeps the pending input when attention is damaged', async () => {
    const { store, client } = await fixture()
    const attentionPath = join(store.directory, 'notification-attention.json')
    const inbox = new DesktopNotificationInbox(attentionPath, () => {})
    let current = connection(async () => {
      throw new Error('disconnected')
    })
    const notifications = new ProductRecoveryNotifications(inbox, async () => reviewProductRecoveries({ outcomes: await client.recover(), connection: current, assertCurrent() {}, readLocalDraft: async () => null, outbox: store }), (error) => {
      throw error
    })
    try {
      client.attach(current)
      const recovery = { draftId: 'draft', scope: { kind: 'global' as const }, editSequence: '2', content: createBuddyUserContent('unique input'), executionConfig: { approvalPolicy: 'policy' as const, executionProfile: 'workspace_write' as const }, modelSelection: null }
      const { record } = await client.execute({ ...command, recovery })
      await notifications.reconcile()
      expect(await inbox.markAllSeen()).toEqual([])
      current = connection(async method => method === 'commands.get' ? { lookup: 'not_found' } : null, { serviceInstanceId: 'replacement' })
      client.attach(current)
      await notifications.reconcile()
      const [missing] = await inbox.list()
      expect(missing).toMatchObject({ revision: 'not_accepted', attention: 'unseen' })
      const stale = { notificationId: missing!.id, revision: 'unknown' }
      expect(await inbox.markSeen(stale)).toMatchObject([{ id: missing!.id, revision: 'not_accepted', attention: 'unseen' }])
      await writeFile(attentionPath, '{broken')
      expect(await inbox.list()).toMatchObject([{ attention: 'unseen' }])
      expect(await inbox.markAllSeen()).toMatchObject([{ attention: 'seen' }])
      expect((await store.list())[0]?.envelope).toEqual(record.envelope)
    }
    finally {
      notifications.dispose()
      inbox.dispose()
    }
  })

  it('does not send when durable preparation fails', async () => {
    const { root } = await fixture()
    const directory = join(root, 'not-a-directory')
    await writeFile(directory, 'keep')
    const client = new DesktopProductCommands(new ProductOutboxStore(directory))
    let dispatched = 0
    client.attach(connection(async () => {
      dispatched += 1
    }))
    await expect(client.execute(command)).rejects.toThrow()
    expect(dispatched).toBe(0)
    expect(await readFile(directory, 'utf8')).toBe('keep')
  })

  it('returns absent commands as recoverable input and never changes identity or resends automatically', async () => {
    const { store, client } = await fixture()
    const record = await store.create({ identity, method: command.method, envelope: { dataGeneration: identity.dataGeneration, commandId: command.commandId, expectedServiceInstanceId: identity.serviceInstanceId, intent: command.intent } })
    const calls: string[] = []
    client.attach(connection(async (method) => {
      calls.push(method)
      return { lookup: 'not_found' }
    }))
    expect(record.record.state).toBe('prepared')
    expect((await client.execute(command)).state).toBe('not_accepted')
    expect((await store.list())[0]!.envelope?.intent).toEqual(command.intent)
    client.attach(connection(async (method) => {
      calls.push(method)
    }, { dataGeneration: 'restored-data' }))
    expect((await client.recover())[0]!.state).toBe('trust_changed')
    expect(calls).toEqual(['commands.get'])
    expect((await store.list())[0]!.owner.dataGeneration).toBe('data')
  })

  it('does not trust an active legacy not_accepted based only on a same-instance lookup', async () => {
    const { store, client } = await fixture()
    const { record } = await store.create({ identity, method: command.method, envelope: { dataGeneration: identity.dataGeneration, commandId: command.commandId, expectedServiceInstanceId: identity.serviceInstanceId, intent: command.intent } })
    const [name] = await readdir(store.directory)
    await writeFile(join(store.directory, name!), JSON.stringify({ ...record, state: 'not_accepted' }))
    client.attach(connection(async () => ({ lookup: 'not_found' })))
    const [unfenced] = await client.recover()
    expect(unfenced?.state).toBe('unknown')
    await expect(store.archive(unfenced!.record)).rejects.toThrow('OUTBOX_NOT_RECONCILED')
    const next = { ...command, commandId: 'next' }
    expect(await client.execute(next)).toMatchObject({ state: 'blocked', record: { commandId: command.commandId } })
    client.attach(connection(async method => method === 'commands.get' ? { lookup: 'not_found' } : { receipt: { ...receipt, commandId: next.commandId } }, { serviceInstanceId: 'replacement' }))
    expect(await client.execute(next)).toMatchObject({ state: 'decided', record: { commandId: next.commandId } })
    const absent = await client.execute(command)
    expect(absent.state).toBe('not_accepted')
    expect(await store.archive(absent.record)).toMatchObject({ absenceCheckSafe: true, envelope: null, recovery: null })
    client.attach(connection(async () => {
      throw new Error('service unavailable')
    }))
    expect((await client.execute(command)).state).toBe('not_accepted')
  })

  it('repairs an unproven legacy archive by its exact receipt without reviving or redispatching the command', async () => {
    const { store, client } = await fixture()
    const { record } = await store.create({ identity, method: command.method, envelope: { dataGeneration: identity.dataGeneration, commandId: command.commandId, expectedServiceInstanceId: identity.serviceInstanceId, intent: command.intent } })
    const { absenceCheckSafe: _, ...legacy } = await store.archive(await store.confirmAbsent(record))
    const directory = join(store.directory, 'archive')
    const [name] = await readdir(directory)
    await writeFile(join(directory, name!), JSON.stringify(legacy))
    const calls: string[] = []
    let lookup: unknown
    client.attach(connection(async (method) => {
      calls.push(method)
      return lookup
    }, { serviceInstanceId: 'replacement' }))
    for (const unavailable of [
      { lookup: 'not_found' },
      { lookup: 'pending' },
      ...[{ commandId: 'wrong' }, { method: 'chat.cancel' }, { dataGeneration: 'wrong' }].map(change => ({ lookup: 'decided', receipt: { ...receipt, ...change } })),
    ]) {
      lookup = unavailable
      expect((await client.execute(command)).state).toBe('unknown')
      expect(await store.read(record.owner, record.commandId)).toEqual(legacy)
    }
    lookup = { lookup: 'decided', receipt }
    const repaired = await client.execute(command)
    expect(repaired).toMatchObject({ state: 'decided', record: { receipt, envelope: null, recovery: null } })
    expect(JSON.parse(await readFile(join(directory, name!), 'utf8'))).toEqual(repaired.record)
    expect(await store.list()).toEqual([])
    expect(calls).toEqual(Array.from({ length: 6 }).fill('commands.get'))
    client.attach(connection(async () => {
      throw new Error('service unavailable')
    }))
    expect(await client.execute(command)).toEqual(repaired)
  })

  it('releases the draft after an explicitly unsent request, without mistaking an ordinary dropped connection for non-acceptance', async () => {
    const { client } = await fixture()
    client.attach(connection(async () => {
      throw new ProductRequestNotSentError('PRODUCT_REQUEST_LIMIT')
    }))
    expect((await client.execute(command)).state).toBe('not_accepted')
    client.attach(connection(async (method) => {
      if (method === 'commands.get')
        return { lookup: 'not_found' }
      throw new Error('PRODUCT_CONNECTION_CLOSED')
    }))
    const next = { ...command, commandId: 'next' }
    expect(await client.execute(next)).toMatchObject({ state: 'unknown', record: { commandId: next.commandId } })
    expect(await client.execute({ ...command, commandId: 'third' })).toMatchObject({ state: 'blocked', record: { commandId: next.commandId } })
  })

  it('keeps unknown results and corrupted records without silently reconstructing an empty outbox', async () => {
    const { store, client } = await fixture()
    client.attach(connection(async () => ({ receipt: { ...receipt, commandId: 'another-command' } })))
    expect((await client.execute(command)).state).toBe('unknown')
    client.attach(connection(async () => {
      throw new Error('storage unavailable')
    }))
    expect((await client.recover())[0]!.state).toBe('unknown')
    const [name] = await readdir(store.directory)
    await writeFile(join(store.directory, name!), '{broken')
    await expect(client.recover()).rejects.toThrow()
    expect(await readFile(join(store.directory, name!), 'utf8')).toBe('{broken')
  })

  it('archives the original receipt but fences a late response from the replaced window connection', async () => {
    const { client, store } = await fixture()
    let respond!: (result: unknown) => void
    let sent!: () => void
    const dispatched = new Promise<void>((resolve) => {
      sent = resolve
    })
    const detach = client.attach(connection(async () => {
      sent()
      return new Promise((resolve) => {
        respond = resolve
      })
    }))
    const sending = client.execute(command)
    await dispatched
    client.attach(connection(async () => ({ lookup: 'decided', receipt }), { connectionId: 'new-window', clientSessionId: 'new-session' }))
    detach()
    respond({ receipt })
    expect((await sending).state).toBe('connection_replaced')
    expect((await store.list())[0]!.receipt).toEqual(receipt)
    expect((await client.recover())[0]!.state).toBe('decided')
  })

  it('serializes concurrent retries of one identity without returning an early not-found result', async () => {
    const { client } = await fixture()
    let dispatched = 0
    client.attach(connection(async (method) => {
      if (method === 'commands.get')
        return { lookup: 'not_found' }
      dispatched += 1
      return { receipt }
    }))
    const results = await Promise.all([client.execute(command), client.execute(command)])
    expect(results.map(result => result.state)).toEqual(['decided', 'decided'])
    expect(dispatched).toBe(1)
  })
})
