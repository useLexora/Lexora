import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ProductConnection } from '../../../service/src/productProtocol/ProductConnection'
import { createBuddyUserContent } from '../../../shared/conversation/buddyUserContent'
import { conversationsRpc } from '../../../shared/conversation/conversationApi'
import { conversationArchiveRpc } from '../../../shared/conversation/conversationArchiveApi'
import { parseLocalChatPublicError } from '../../../shared/runtime/localChatError'
import { createConversationApi } from '../../preload/local-chat/conversation'
import { createRuntimeApi } from '../../preload/local-chat/runtime'
import { LOCAL_CHAT_IPC_CHANNELS } from '../../shared/localChatApi'
import { registerConversationIpc } from '../local-chat/conversation'
import { createLocalChatIpcContext } from '../local-chat/registrar'
import { registerRuntimeIpc } from '../local-chat/runtime'
import { DesktopNotificationInbox } from '../notifications/DesktopNotificationInbox'
import { ProductDesktopGateway } from '../productProtocol/ProductDesktopGateway'
import { ProductOutboxStore } from '../productProtocol/ProductOutboxStore'

const electron = vi.hoisted(() => {
  const handlers = new Map<string, (event: IpcMainInvokeEvent, input: unknown) => Promise<unknown>>()
  const webContents = { mainFrame: {} }
  return {
    handlers,
    webContents,
    invoke: async (channel: string, input: unknown) => {
      const handler = handlers.get(channel)
      if (!handler)
        throw new Error('IPC handler is missing')
      return handler({ sender: webContents, senderFrame: webContents.mainFrame } as unknown as IpcMainInvokeEvent, input)
    },
  }
})

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: IpcMainInvokeEvent, input: unknown) => Promise<unknown>) => electron.handlers.set(channel, handler),
    removeHandler: (channel: string) => electron.handlers.delete(channel),
  },
  ipcRenderer: { invoke: electron.invoke },
}))

it('reconciles edits without redispatch, preserves draft recovery, and reports archived absence and rejection through IPC', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lexora-edit-recovery-'))
  const input = { conversationId: 'task', draftId: 'draft', expectedRevision: 3, userMessageId: 'user', requestId: 'first' }
  const draft = { draftId: 'draft', revision: 3, content: createBuddyUserContent('edited input'), executionConfig: { approvalPolicy: 'policy', executionProfile: 'workspace_write' }, modelSelection: null, scope: { kind: 'message_edit', conversationId: 'task', branchId: 'branch', userMessageId: 'user' }, updatedAt: new Date().toISOString() }
  const dispatched: string[] = []
  let lookup = 'pending'
  const listeners = new Set<(notification: { method: string, params: unknown }) => void>()
  const connection = new ProductConnection({
    context: { serviceId: 'service', profileId: 'profile', dataGeneration: 'data', serviceInstanceId: 'instance', connectionId: 'connection', clientSessionId: 'session', deviceId: 'desktop', ownerPrincipalId: 'owner', credentialId: 'credential', grantGeneration: '1', role: 'owner' },
    assertCurrent() {},
    phase: () => 'ready',
    handlers: {
      'chat.editUserMessage': { handle(params) {
        const { commandId } = params as { commandId: string }
        dispatched.push(commandId)
        if (commandId !== 'rejected')
          throw new Error('admission interrupted')
        return { receipt: { commandId, method: 'chat.editUserMessage', dataGeneration: 'data', decision: 'rejected', errorCode: 'DRAFT_CONFLICT', target: {}, result: {}, decidedAt: draft.updatedAt } }
      } },
      'chat.regenerateAssistant': { handle(params) {
        const { commandId } = params as { commandId: string }
        dispatched.push(commandId)
        return { receipt: { commandId, method: 'chat.regenerateAssistant', dataGeneration: 'data', decision: 'rejected', errorCode: 'SOURCE_CHANGED', target: {}, result: {}, decidedAt: draft.updatedAt } }
      } },
      'chat.queue.enqueue': { handle(params) {
        const { commandId } = params as { commandId: string }
        dispatched.push(commandId)
        return { receipt: { commandId, method: 'chat.queue.enqueue', dataGeneration: 'data', decision: 'accepted', target: { conversationId: 'task', branchId: 'branch', queueId: 'queued' }, result: { draftReceipt: { draftId: 'draft', committedRevision: '4' } }, decidedAt: draft.updatedAt } }
      } },
      'commands.get': { handle: () => ({ lookup }) },
    },
    send(frame) {
      listeners.forEach(listener => listener({ method: 'product.frame', params: { frame } }))
      return true
    },
    close() {},
  })
  const inbox = new DesktopNotificationInbox(join(directory, 'attention.json'), () => {})
  const getDraft = vi.fn<() => unknown>(() => draft)
  const gateway = new ProductDesktopGateway({
    state: { status: 'ready' },
    onNotification(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    onStateChange: () => () => {},
    restart: async () => {},
    request: async (method, params) => {
      if (method === 'product.exchange')
        return connection.receive((params as { frame: string }).frame)
      if (method === 'composerDrafts.get')
        return getDraft()
      throw new Error(`Unexpected runtime request: ${method}`)
    },
  }, join(directory, 'outbox'), 'test', inbox, () => {})
  const context = createLocalChatIpcContext({ runtime: gateway, getLanguage: () => 'zh-CN', getWindow: () => ({ webContents: electron.webContents } as unknown as BrowserWindow), openModelSnapshotDirectory: async () => {}, readWebCredential: async () => null })
  registerConversationIpc(context)
  registerRuntimeIpc(context)
  const edit = createConversationApi().chat.editUserMessage
  try {
    const failure = (request: typeof input) => edit(request).catch((error: Error) => parseLocalChatPublicError(error.message))
    const first = await failure(input)
    expect(first).toMatchObject({ code: 'COMMAND_RESULT_UNKNOWN', disposition: 'indeterminate', recoveryId: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect(await failure(input)).toEqual(first)
    expect(await failure({ ...input, requestId: 'changed', expectedRevision: 4 })).toEqual(first)
    expect(await gateway.recover()).toMatchObject([{ state: 'unknown', canRestore: false }])
    lookup = 'not_found'
    const [item] = await gateway.recover()
    expect(item).toMatchObject({ state: 'not_accepted', canRestore: true, content: draft.content, draftId: 'draft' })
    await gateway.acknowledgeRecovery(item!.id)
    expect(await failure(input)).toEqual({ code: 'COMMAND_NOT_ACCEPTED', disposition: 'not_applied', retryable: true })
    expect(getDraft).toHaveBeenCalledTimes(1)
    expect(await gateway.recover()).toEqual([])
    expect(dispatched).toEqual(['first'])
    const regenerate = createConversationApi().chat.regenerateAssistant
    const changed = { conversationId: 'task', sourceRunId: 'previous', requestId: 'expired' }
    for (let attempt = 0; attempt < 2; attempt++) {
      const error = await regenerate(changed).catch((error: Error) => parseLocalChatPublicError(error.message))
      expect(error).toEqual({ code: 'SOURCE_CHANGED', disposition: 'not_applied', retryable: false })
    }
    expect(await gateway.recover()).toEqual([])
    expect(await inbox.list()).toEqual([])
    getDraft.mockReturnValueOnce({ ...draft, scope: { kind: 'conversation_branch', conversationId: 'task', branchId: 'branch' } })
    const queue = await createConversationApi().chat.enqueue({ draftId: 'draft', requestId: 'queue', expectedRevision: 3 })
    expect(queue).toMatchObject({ id: 'queued', recoveryId: expect.stringMatching(/^[a-f0-9]{64}$/), draftReceipt: { sourceRevision: 3, committedRevision: 4 } })
    const outbox = new ProductOutboxStore(join(directory, 'outbox'))
    expect(await outbox.list()).toMatchObject([{ commandId: 'queue', recovery: { content: draft.content } }])
    const { runtime } = createRuntimeApi()
    expect(await runtime.listRecovery()).toEqual([])
    await runtime.acknowledgeRecovery(queue.recoveryId!)
    expect(await outbox.list()).toEqual([])
    await expect(edit({ ...input, requestId: 'absent' })).rejects.toThrow('COMMAND_NOT_ACCEPTED')
    expect(await failure({ ...input, requestId: 'rejected' })).toMatchObject({ code: 'DRAFT_CONFLICT', disposition: 'not_applied', retryable: false })
    expect(dispatched).toEqual(['first', 'expired', 'queue', 'absent', 'rejected'])
    await gateway.recover()
  }
  finally {
    context.dispose()
    gateway.dispose()
    inbox.dispose()
    connection.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('rejects an invalid desktop handoff ID instead of passing an unverified queue response through preload', async () => {
  const context = createLocalChatIpcContext({
    getLanguage: () => 'zh-CN',
    getWindow: () => ({ webContents: electron.webContents } as unknown as BrowserWindow),
    openModelSnapshotDirectory: async () => {},
    readWebCredential: async () => null,
    runtime: {
      state: {},
      onNotification: () => () => {},
      onStateChange: () => () => {},
      restart: async () => {},
      request: async () => ({ id: 'queued', conversationId: 'task', branchId: 'branch', draftReceipt: { draftId: 'draft', sourceRevision: 2, committedRevision: 3 }, recoveryId: 'not-a-recovery-id' }),
    },
  })
  registerConversationIpc(context)
  try {
    await expect(createConversationApi().chat.enqueue({ draftId: 'draft', requestId: 'queue', expectedRevision: 2 })).rejects.toThrow('RUNTIME_PROTOCOL_ERROR')
  }
  finally { context.dispose() }
})

describe('conversation archive IPC contract', () => {
  it.each([
    ['archive', LOCAL_CHAT_IPC_CHANNELS.conversationsArchive],
    ['restoreArchive', LOCAL_CHAT_IPC_CHANNELS.conversationsRestoreArchive],
    ['deleteArchived', LOCAL_CHAT_IPC_CHANNELS.conversationsDeleteArchived],
  ] as const)('preserves the fixed revision and refuses missing CAS for %s', async (method, channel) => {
    const received: unknown[] = []
    const context = createLocalChatIpcContext({
      getLanguage: () => 'zh-CN',
      getWindow: () => ({ webContents: electron.webContents } as unknown as BrowserWindow),
      openModelSnapshotDirectory: async () => {},
      readWebCredential: async () => null,
      runtime: {
        state: {},
        onNotification: () => () => {},
        onStateChange: () => () => {},
        restart: async () => {},
        request: async (name, input) => {
          expect(name).toBe(conversationArchiveRpc[method].method)
          received.push(conversationArchiveRpc[method].input.parse(input))
          return true
        },
      },
    })
    registerConversationIpc(context)
    const api = createConversationApi()
    try {
      await expect(api.conversations[method]('task-1', 0)).resolves.toBe(true)
      await expect(api.conversations[method]('task-1', 7)).resolves.toBe(true)
      for (const expectedRevision of [undefined, -1, 1.5, '7', Number.MAX_SAFE_INTEGER + 1]) {
        await expect(electron.invoke(channel, { conversationId: 'task-1', expectedRevision })).rejects.toThrow('VALIDATION_FAILED')
      }
      expect(received).toEqual([
        { conversationId: 'task-1', expectedRevision: 0 },
        { conversationId: 'task-1', expectedRevision: 7 },
      ])
    }
    finally { context.dispose() }
  })
})

describe('conversation deletion IPC contract', () => {
  it('preserves the preload revision condition through strict main validation', async () => {
    const received: unknown[] = []
    const context = createLocalChatIpcContext({
      getLanguage: () => 'zh-CN',
      getWindow: () => ({ webContents: electron.webContents } as unknown as BrowserWindow),
      openModelSnapshotDirectory: async () => {},
      readWebCredential: async () => null,
      runtime: {
        state: {},
        onNotification: () => () => {},
        onStateChange: () => () => {},
        restart: async () => {},
        request: async (method, input) => {
          expect(method).toBe(conversationsRpc.delete.method)
          received.push(conversationsRpc.delete.input.parse(input))
          return true
        },
      },
    })
    registerConversationIpc(context)
    const api = createConversationApi()
    try {
      await expect(api.conversations.delete('task-1', 0)).resolves.toBe(true)
      await expect(api.conversations.delete('task-1', 7)).resolves.toBe(true)
      await expect(api.conversations.delete('task-1')).resolves.toBe(true)
      expect(received).toEqual([
        { conversationId: 'task-1', expectedRevision: 0 },
        { conversationId: 'task-1', expectedRevision: 7 },
        { conversationId: 'task-1' },
      ])

      for (const revision of [-1, 1.5, '7']) {
        await expect(electron.invoke(LOCAL_CHAT_IPC_CHANNELS.conversationsDelete, {
          conversationId: 'task-1',
          expectedRevision: revision,
        })).rejects.toThrow('VALIDATION_FAILED')
      }
      await expect(electron.invoke(LOCAL_CHAT_IPC_CHANNELS.conversationsDelete, {
        conversationId: 'task-1',
        expectedRevision: 7,
        unexpected: true,
      })).rejects.toThrow('VALIDATION_FAILED')
      expect(received).toHaveLength(3)
    }
    finally {
      context.dispose()
    }
  })
})
