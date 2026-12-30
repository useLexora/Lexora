import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import type { DeliveryRule } from '../../../shared/delivery/deliveryApi'
import type { MessageChannelConnection, MessageChannelManagement } from '../../../shared/messageChannels/messageChannelApi'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { registerDeliveryRpc } from '../../../service/src/delivery/registerDeliveryRpc'
import { createServiceConnection } from '../../../service/src/rpc/__tests__/serviceConnectionHarness'
import { deliveryChanged, deliveryRpc } from '../../../shared/delivery/deliveryApi'
import { messageChannelHostRpc } from '../../../shared/messageChannels/messageChannelApi'
import { createLocalChatApi } from '../../preload/localChatApi'
import { LOCAL_CHAT_IPC_CHANNELS } from '../../shared/localChatApi'
import { registerLocalChatIpc } from '../localChatIpc'

const bridge = vi.hoisted(() => ({
  handlers: new Map<string, (event: IpcMainInvokeEvent, input: unknown) => Promise<unknown>>(),
  listeners: new Map<string, (event: unknown, data: unknown) => void>(),
  event: {} as IpcMainInvokeEvent,
}))
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: IpcMainInvokeEvent, input: unknown) => Promise<unknown>) => bridge.handlers.set(channel, handler),
    removeHandler: (channel: string) => bridge.handlers.delete(channel),
  },
  ipcRenderer: {
    invoke: (channel: string, input: unknown) => bridge.handlers.get(channel)!(bridge.event, input),
    on: (channel: string, handler: (event: unknown, data: unknown) => void) => bridge.listeners.set(channel, handler),
    off: (channel: string) => bridge.listeners.delete(channel),
  },
}))

const target = { targetId: 'room', bindingId: 'bound' }
const connection: MessageChannelConnection = { connectionId: 'conn', providerId: 'provider', protocol: 'telegram-bot', name: 'Test', enabled: true, status: 'ready' }
const session = { sessionId: 'session', status: 'need_verifycode', expiresAt: '2026-11-03T10:00:00.000Z' } as const

function setup(overrides: Partial<MessageChannelManagement> = {}) {
  const peer = createServiceConnection()
  const rules: DeliveryRule[] = []
  registerDeliveryRpc(peer.server, {
    listRules: () => rules,
    saveRule({ ruleId, expectedRevision, ...input }) {
      const rule = { ...input, ruleId: ruleId ?? 'created', revision: (expectedRevision ?? 0) + 1 }
      rules.push(rule)
      return rule
    },
    removeRule: () => false,
    listDeliveries: () => ({ items: [], nextCursor: null }),
    retry: () => { throw new Error('Unexpected retry') },
  })
  const webContents = {
    mainFrame: {},
    isDestroyed: () => false,
    send: (channel: string, data: unknown) => bridge.listeners.get(channel)?.({ privileged: true }, data),
  }
  bridge.event = { sender: webContents, senderFrame: webContents.mainFrame } as unknown as IpcMainInvokeEvent
  const calls: unknown[] = []
  const listeners = new Set<() => void>()
  const dispose = registerLocalChatIpc({
    getLanguage: () => 'zh-CN',
    getWindow: () => ({ webContents, isDestroyed: () => false }) as unknown as BrowserWindow,
    openModelSnapshotDirectory: async () => {},
    readWebCredential: async () => null,
    recordDiagnostic: event => calls.push(event),
    messageChannels: {
      list: async () => ({ connections: [connection], providers: [], targets: [] }),
      saveConnection: async () => connection,
      removeConnection: async () => true,
      setEnabled: async input => ({ ...connection, enabled: input.enabled }),
      saveTarget: async () => ({ ...target, connectionId: 'conn', name: 'Test' }),
      removeTarget: async () => true,
      test: async () => ({ status: 'accepted' }),
      beginLogin: async () => session,
      pollLogin: async () => session,
      cancelLogin: async () => true,
      subscribeChanged(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      ...overrides,
    },
    runtime: {
      state: {},
      onNotification: listener => peer.client.onNotification((method, params) => listener({ method, params })),
      onStateChange: () => () => {},
      restart: async () => {},
      request: (method, params) => {
        calls.push({ method, params })
        return peer.client.request(method, params)
      },
    },
  })
  onTestFinished(() => {
    dispose()
    peer.close()
    bridge.listeners.clear()
  })
  return { ...createLocalChatApi(), calls, peer, listeners, dispose }
}

describe('trusted local channel management and delivery bridge', () => {
  it('keeps setup secrets local to the trusted main frame and rejects arbitrary test content', async () => {
    const setupInput = { protocol: 'telegram-bot', providerId: 'provider', name: 'Test', token: 'fixture-token' } as const
    const writes: unknown[] = []
    const { calls, messageChannels } = setup({
      async saveConnection(input) {
        writes.push(input)
        return connection
      },
      async pollLogin(input) {
        writes.push(input)
        return session
      },
    })
    const foreign = { ...bridge.event, senderFrame: {} } as IpcMainInvokeEvent
    await expect(bridge.handlers.get(LOCAL_CHAT_IPC_CHANNELS.messageChannelsSaveConnection)!(foreign, setupInput)).rejects.toThrow()
    expect(await messageChannels.saveConnection(setupInput)).toEqual(connection)
    const verification = { sessionId: 'session', verifyCode: '0123' }
    expect(await messageChannels.pollLogin(verification)).toEqual(session)
    await expect(messageChannels.pollLogin({ ...verification, verifyCode: 'wrong' })).rejects.toThrow('VALIDATION_FAILED')
    expect(writes).toEqual([setupInput, verification])
    const test = bridge.handlers.get(LOCAL_CHAT_IPC_CHANNELS.messageChannelsTest)!
    await expect(test(bridge.event, { ...target, text: 'arbitrary' })).rejects.toThrow('VALIDATION_FAILED')
    expect(await messageChannels.test(target)).toEqual({ status: 'accepted' })
    expect(bridge.handlers.has(messageChannelHostRpc.send.method)).toBe(false)
    expect(calls).toEqual([])
  })

  it('accepts an exact signed Telegram chat ID, never a mutable username or lossy integer', async () => {
    const { messageChannels } = setup()
    const input = { connectionId: connection.connectionId, name: 'Test' }
    expect(await messageChannels.saveTarget({ ...input, chatId: '-1001234567890' })).toMatchObject(target)
    for (const chatId of ['@test', '0', '01', '9007199254740992', '1e6'])
      await expect(messageChannels.saveTarget({ ...input, chatId })).rejects.toThrow('VALIDATION_FAILED')
  })

  it('rejects unprojected host responses and replaces sensitive errors with stable codes', async () => {
    const { messageChannels, calls } = setup({
      list: async () => ({ connections: [{ ...connection, token: 'fixture-token' }], providers: [], targets: [] }),
      pollLogin: async () => { throw new Error('fixture-token') },
    })
    await expect(messageChannels.list()).rejects.toThrow(/^LEXORA_LOCAL_CHAT_ERROR:VALIDATION_FAILED:0$/)
    await expect(messageChannels.pollLogin({ sessionId: 'session' })).rejects.toThrow(/^LEXORA_LOCAL_CHAT_ERROR:LOCAL_CHAT_OPERATION_FAILED:0$/)
    expect(calls).toEqual([])
  })

  it('validates consent scope and CAS on both sides and filters history by occurrence', async () => {
    const { delivery, peer, calls } = setup()
    const save = bridge.handlers.get(LOCAL_CHAT_IPC_CHANNELS.deliverySaveRule)!
    const rule = { expectedRevision: null, targets: [target], trigger: 'completed', content: 'result', enabled: true, scope: 'automation', automationRevision: 7, automationId: 'daily' } as const
    for (const bad of [
      { ...rule, trigger: 'approval' },
      { ...rule, automationRevision: undefined },
      { ...rule, expectedRevision: 7 },
      { ...rule, ruleId: 'existing' },
      { ...rule, targets: [target, target] },
      { ...rule, targets: [{ targetId: 'missing-binding' }] },
      { ...rule, text: 'unreviewed content' },
      { scope: 'global', enabled: true, targets: [target], content: 'preview', trigger: 'failed', expectedRevision: null },
    ]) {
      await expect(save(bridge.event, bad)).rejects.toThrow('VALIDATION_FAILED')
      await expect(peer.client.request(deliveryRpc.saveRule.method, bad)).rejects.toMatchObject({ data: { code: 'VALIDATION_FAILED' } })
    }
    expect(await delivery.listRules()).toEqual([])
    const saved = await delivery.saveRule({ ...rule, targets: [target] })
    expect(saved).toMatchObject({ automationId: 'daily', automationRevision: 7, ruleId: 'created', revision: 1 })
    expect(await delivery.listRules()).toEqual([saved])
    await delivery.listDeliveries({ occurrenceId: 'occurrence' })
    expect(calls).toContainEqual({ method: deliveryRpc.listDeliveries.method, params: { occurrenceId: 'occurrence' } })
  })

  it('delivers invalidations without private payloads and releases subscriptions and handlers', async () => {
    const { delivery, messageChannels, peer, listeners, dispose } = setup()
    const updates: unknown[] = []
    const stopChannels = messageChannels.onChanged((...args) => updates.push(['channels', ...args]))
    const stopDelivery = delivery.onChanged((...args) => updates.push(['delivery', ...args]))
    for (const listener of listeners) listener()
    peer.server.notify(deliveryChanged.method, { kind: 'rules', text: 'private' })
    peer.server.notify(deliveryChanged.method, {})
    peer.server.notify(deliveryChanged.method, { kind: 'invalid' })
    peer.server.notify(deliveryChanged.method, { kind: 'rules' })
    peer.server.notify(deliveryChanged.method, { kind: 'records' })
    await Promise.resolve()
    stopChannels()
    stopDelivery()
    for (const listener of listeners) listener()
    peer.server.notify(deliveryChanged.method, { kind: 'rules' })
    await Promise.resolve()
    expect(updates).toEqual([['channels'], ['delivery', 'rules'], ['delivery', 'records']])
    dispose()
    expect(listeners.size).toBe(0)
    expect(bridge.handlers.size).toBe(0)
  })
})
