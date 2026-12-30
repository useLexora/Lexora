import type { ExtensionHost } from '../../../../platform/extensions/ExtensionService'
import type { MessageChannelProtocol } from '../../../../shared/extensions/extensionMessageChannels'
import type { MessageChannelTarget, MessageSend, MessageSendReceipt } from '../../../../shared/messageChannels/messageChannelApi'
import type { JsonValue } from '../../../../shared/workbench/workbenchState'
import type { SecretCipher } from '../../secrets/CredentialVault'
import type { LoginHandle, MessageChannelTransport } from '../MessageChannelTransport'
import { Buffer } from 'node:buffer'
import { access, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { deferred } from '@buddy-tests/deferred'
import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createStore, manifest, reviewPackage } from '../../../../platform/extensions/__tests__/fixtures'
import { ExtensionService } from '../../../../platform/extensions/ExtensionService'
import { messageChannelProtocolSchema } from '../../../../shared/extensions/extensionMessageChannels'
import { messageChannelSnapshotSchema } from '../../../../shared/messageChannels/messageChannelApi'
import { backupPathAllowed, backupScopes } from '../../../../shared/storage/backupScope'
import { createCredentialVault } from '../../secrets/CredentialVault'
import { exportBackupCredentials } from '../../storage/backupCredentials'
import { MessageChannelHost } from '../MessageChannelHost'
import { createMessageChannelTransport } from '../MessageChannelTransport'

const cipher: SecretCipher = {
  available: () => true,
  encrypt: text => Buffer.from(Buffer.from(text).map(byte => byte ^ 0xA5)),
  decrypt: bytes => Buffer.from(bytes.map(byte => byte ^ 0xA5)).toString(),
}
vi.mock('electron', () => ({
  safeStorage: { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'fixture', decryptString: (bytes: Buffer) => cipher.decrypt(bytes) },
}))
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

const extensionId = 'tests.channel'
const providerId = `${extensionId}:outbound`
const webhook = { providerId, name: 'Team', protocol: 'feishu-webhook', webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-credential', secret: 'fixture-signing-secret' } as const
const telegram = { providerId, name: 'Team bot', protocol: 'telegram-bot', token: '123456:fixture-telegram-token' } as const
const login = { providerId, name: 'My Weixin' }
const weixin = { protocol: 'weixin-ilink', token: 'fixture-weixin-token', botId: 'fixture-bot', userId: 'fixture-user', contextToken: 'fixture-context', cursor: 'fixture-cursor' } as const
const connected = { status: 'connected', credential: weixin } as const
function ref({ targetId, bindingId }: MessageChannelTarget) {
  return { targetId, bindingId }
}
function message(target: MessageChannelTarget): MessageSend {
  return { target: ref(target), title: 'Report', text: 'Done', deliveryId: 'private-delivery', createdAt: '2026-06-01T00:00:00.000Z', attempt: 1 }
}
function handle(poll: LoginHandle['poll']): LoginHandle {
  return { qrCode: 'fixture-qr', expiresAt: new Date(Date.now() + 60_000).toISOString(), poll }
}
function plan(params: JsonValue): JsonValue {
  const { protocol, text } = z.object({ protocol: messageChannelProtocolSchema, text: z.string() }).parse(params)
  switch (protocol) {
    case 'telegram-bot': return { protocol, body: { text } }
    case 'weixin-ilink': return { protocol, body: { item_list: [{ type: 1, text_item: { text } }] } }
    case 'feishu-webhook': return { protocol, body: { msg_type: 'text', content: { text } } }
    case 'dingtalk-webhook': return { protocol, body: { msgtype: 'text', text: { content: text } } }
  }
}

async function fixture(protocol: MessageChannelProtocol = 'feishu-webhook') {
  const { root, store } = await createStore()
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const format = vi.fn<ExtensionHost['call']>(async (_method, params) => plan(params))
  const service = new ExtensionService(store, {
    createHost: () => ({
      call: async (method, params, signal) => method === 'channel.format' ? format(method, params, signal) : null,
      devtools: () => {},
      dispose: async () => {},
    }),
    createView: () => { throw new Error('unexpected view') },
    workbench: async event => event.requestId,
    get: async () => { throw new Error('unexpected network') },
    readText: async () => { throw new Error('unexpected file access') },
  })
  cleanup.push(() => service.dispose())
  const seal = { ...cipher }
  const vault = createCredentialVault({ buddyHome: root, cipher: seal })
  const send = vi.fn<MessageChannelTransport['send']>(async () => ({ status: 'accepted' }))
  const beginLogin = vi.fn<MessageChannelTransport['beginLogin']>(async () => handle(async () => connected))
  const { validateChatId } = createMessageChannelTransport({
    request: async () => { throw new Error('unexpected network') },
  })
  const transport = { send, beginLogin, validateChatId }
  const desktop = { visible: true }
  function start() {
    const host = new MessageChannelHost({ home: root, vault, extensions: service, transport, isDesktopVisible: () => desktop.visible })
    cleanup.push(() => host.dispose())
    return host
  }
  const host = start()
  async function install(version = '1.0.0') {
    const pkg = manifest({ id: extensionId, apiVersion: 5, executionScope: 'service', version, permissions: { messageChannels: [protocol] }, contributes: { messageChannels: [{ id: 'outbound', protocol, name: 'Test bot' }] } })
    const review = await reviewPackage(root, store, pkg, { 'extension.js': 'export function formatMessage({ protocol, text }) { return { protocol, body: { text } } }' })
    await service.install(review.token)
  }
  await install()
  const directory = join(root, 'secrets', 'message-channels')
  const stored = () => vault.read('message-channels', 'connections')
  return { root, host, service, desktop, start, install, directory, seal, vault, format, send, beginLogin, stored }
}

it('allows discovery on a fresh profile without a keyring but never overwrites an unreadable existing vault', async () => {
  const f = await fixture()
  f.seal.available = () => false
  const read = vi.spyOn(f.vault, 'read')
  expect(await f.host.list()).toEqual({ providers: [{ providerId, extensionId, protocol: webhook.protocol, name: 'Test bot' }], connections: [], targets: [] })
  await expect(f.host.saveConnection(webhook)).rejects.toThrow('MESSAGE_CHANNEL_STORAGE_UNAVAILABLE')
  expect(read).not.toHaveBeenCalled()
  await expect(access(f.directory)).rejects.toMatchObject({ code: 'ENOENT' })
  f.seal.available = () => true
  await f.host.saveConnection(webhook)
  const snapshot = await f.host.list()
  await f.host.dispose()
  const reopened = f.start()
  f.seal.available = () => false
  await expect(reopened.list()).rejects.toThrow('MESSAGE_CHANNEL_STORAGE_UNAVAILABLE')
  await expect(reopened.saveConnection(webhook)).rejects.toThrow('MESSAGE_CHANNEL_STORAGE_UNAVAILABLE')
  f.seal.available = () => true
  expect(await reopened.list()).toEqual(snapshot)
})

it('uses one private encrypted commit and gives an API 5 service only the authorized text', async () => {
  const f = await fixture()
  const first = await f.host.list()
  expect(first.providers).toEqual([{ providerId, name: 'Test bot', extensionId, protocol: webhook.protocol }])
  expect(f.format).not.toHaveBeenCalled()
  await expect(access(f.directory)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(f.host.saveConnection({ ...webhook, webhook: 'https://untrusted.invalid/fixture-secret' })).rejects.toThrow('MESSAGE_CHANNEL_INVALID_CREDENTIAL')
  await expect(f.host.saveConnection({ ...webhook, providerId: 'other.provider:outbound' })).rejects.toThrow('MESSAGE_CHANNEL_UNAVAILABLE')
  const changed = vi.fn()
  const release = f.host.subscribeChanged(changed)
  const connection = await f.host.saveConnection(webhook)
  const snapshot = messageChannelSnapshotSchema.parse(await f.host.list())
  const target = snapshot.targets[0]!
  expect(snapshot.connections).toEqual([connection])
  expect(target).toMatchObject({ name: webhook.name, connectionId: connection.connectionId })
  expect(await f.host.resolveTargets({ targets: [ref(target)] })).toEqual([target])
  expect(JSON.stringify(snapshot)).not.toContain('fixture-signing-secret')
  expect(JSON.stringify(snapshot)).not.toContain(webhook.webhook)
  expect(changed.mock.calls).toEqual([[]])
  release()
  const files = await readdir(f.directory)
  expect(files).toHaveLength(1)
  const bytes = await readFile(join(f.directory, files[0]!))
  expect(bytes.includes(webhook.secret)).toBe(false)
  expect(bytes.includes(webhook.webhook)).toBe(false)
  expect(backupPathAllowed(`buddy/secrets/message-channels/${files[0]}`, backupScopes)).toBe(false)
  expect(await exportBackupCredentials(f.root, backupScopes)).toEqual([])
  await f.host.dispose()
  const reopened = f.start()
  expect(await reopened.list()).toEqual(snapshot)
  expect(await reopened.send(message(target))).toEqual({ status: 'accepted' })
  expect(f.format.mock.calls[0]?.[1]).toEqual({ invocationId: expect.any(String), text: 'Report\nDone', protocol: 'feishu-webhook' })
  expect(f.send.mock.calls[0]?.[0].credential).toEqual({ protocol: webhook.protocol, webhook: webhook.webhook, secret: webhook.secret })
  expect(await reopened.send({ ...message(target), text: 'x'.repeat(4096) })).toEqual({ status: 'failed', code: 'INVALID_MESSAGE' })
  expect(f.send).toHaveBeenCalledTimes(1)
  expect(await reopened.removeConnection(connection)).toBe(true)
  expect(await reopened.resolveTargets({ targets: [ref(target)] })).toEqual([])
  expect(changed).toHaveBeenCalledTimes(1)
})

it('preserves the previous complete binding on encryption failure, late cancellation and unavailable/corrupt storage', async () => {
  const f = await fixture()
  const { connectionId } = await f.host.saveConnection(webhook)
  const old = await f.host.list()
  const path = join(f.directory, (await readdir(f.directory))[0]!)
  const bytes = await readFile(path)
  const changed = vi.fn()
  f.host.subscribeChanged(changed)
  const replace = () => f.host.saveConnection({ ...webhook, name: 'Changed', connectionId, secret: 'new-signing-secret' })
  f.seal.encrypt = () => {
    throw new Error('fixture-signing-secret')
  }
  await expect(replace()).rejects.toThrow('MESSAGE_CHANNEL_STORAGE_UNAVAILABLE')
  f.seal.encrypt = (text) => {
    f.host.detachDesktop()
    return cipher.encrypt(text)
  }
  await expect(replace()).rejects.toThrow()
  f.seal.encrypt = cipher.encrypt
  expect(await f.host.list()).toEqual(old)
  expect(await readdir(f.directory)).toHaveLength(1)
  f.seal.available = () => false
  await expect(replace()).rejects.toThrow('MESSAGE_CHANNEL_STORAGE_UNAVAILABLE')
  await expect(f.service.enable(extensionId, false)).rejects.toThrow()
  f.seal.available = () => true
  expect(await f.host.list()).toEqual(old)
  expect(await readFile(path)).toEqual(bytes)
  await writeFile(path, 'broken-vault')
  await expect(replace()).rejects.toThrow('MESSAGE_CHANNEL_STORAGE_UNAVAILABLE')
  expect(await readFile(path, 'utf8')).toBe('broken-vault')
  await f.vault.write('message-channels', 'connections', null)
  const invalid = await readFile(path)
  await expect(replace()).rejects.toThrow('MESSAGE_CHANNEL_STORAGE_UNAVAILABLE')
  expect(await readFile(path)).toEqual(invalid)
  expect(changed).not.toHaveBeenCalled()
  await writeFile(path, bytes)
  await replace()
  expect((await f.host.list()).targets[0]?.bindingId).not.toBe(old.targets[0]?.bindingId)
})

it('serializes target edits, never redirects an old delivery, and pauses sends without replacing the saved binding', async () => {
  const f = await fixture('telegram-bot')
  const { connectionId } = await f.host.saveConnection(telegram)
  const [one, two] = await Promise.all(['-123', '-456'].map(chatId => f.host.saveTarget({ connectionId, name: 'Team', chatId })))
  expect((await f.host.list()).targets).toHaveLength(2)
  const changed = await f.host.saveTarget({ connectionId, name: 'New group', targetId: one!.targetId, chatId: '-789' })
  expect(changed.targetId).toBe(one!.targetId)
  expect(changed.bindingId).not.toBe(one!.bindingId)
  expect(await f.host.removeTarget(ref(one!))).toBe(false)
  expect(await f.host.send(message(one!))).toMatchObject({ status: 'blocked' })
  expect(await f.host.resolveTargets({ targets: [ref(one!), ref(two!)] })).toEqual([two])
  expect(f.format).not.toHaveBeenCalled()
  expect(await f.host.test(ref(changed))).toEqual({ status: 'accepted' })
  expect(f.send.mock.calls[0]?.[0].chatId).toBe('-789')
  expect(JSON.stringify(await f.host.list())).not.toMatch(/-789|fixture-telegram-token/)
  const started = deferred<AbortSignal>()
  const finish = deferred<JsonValue>()
  f.format.mockImplementationOnce(async (_method, _params, signal) => {
    started.resolve(signal!)
    return finish.promise
  })
  const pending = f.host.send(message(two!))
  const signal = await started.promise
  await f.host.setEnabled({ connectionId, enabled: false })
  expect(signal.aborted).toBe(true)
  finish.resolve({ protocol: telegram.protocol, body: { text: 'Report\nDone' } })
  expect(await pending).toMatchObject({ status: 'blocked' })
  expect(f.send).toHaveBeenCalledTimes(1)
  expect(await f.host.resolveTargets({ targets: [ref(two!)] })).toEqual([])
  await f.host.setEnabled({ connectionId, enabled: true })
  expect(await f.host.resolveTargets({ targets: [ref(two!)] })).toEqual([two])
  await f.host.saveConnection({ ...telegram, connectionId, token: '321:replacement-token' })
  expect(await f.host.resolveTargets({ targets: [ref(two!), ref(changed)] })).toEqual([])
  const current = (await f.host.list()).targets[0]!
  expect(await f.host.removeTarget(ref(current))).toBe(true)
  expect(await f.host.test(ref(current))).toMatchObject({ status: 'blocked' })
})

it('retains the target but blocks every earlier enqueue, including the resume millisecond, across restart', async () => {
  const f = await fixture()
  const { connectionId } = await f.host.saveConnection(webhook)
  const target = (await f.host.list()).targets[0]!
  const beforePause = message(target)
  const resumed = new Date('2026-06-02T00:00:00.000Z')
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(resumed.getTime() - 10)
  await f.host.setEnabled({ connectionId, enabled: false })
  const duringPause = { ...beforePause, createdAt: new Date().toISOString() }
  vi.setSystemTime(resumed)
  await f.host.setEnabled({ connectionId, enabled: true })
  await f.host.dispose()
  const host = f.start()
  expect(await host.resolveTargets({ targets: [ref(target)] })).toEqual([target])
  for (const input of [beforePause, duringPause, { ...duringPause, createdAt: resumed.toISOString(), attempt: 2 }])
    expect(await host.send(input)).toEqual({ status: 'blocked', code: 'DELIVERY_BEFORE_RESUME' })
  expect(f.format).not.toHaveBeenCalled()
  expect(f.send).not.toHaveBeenCalled()
  expect(await host.test(ref(target))).toEqual({ status: 'accepted' })
  expect(await host.send({ ...beforePause, createdAt: new Date(resumed.getTime() + 1).toISOString() })).toEqual({ status: 'accepted' })
})

it('cancels foreground tests on desktop detach but lets an authorized background delivery finish', async () => {
  const f = await fixture()
  await f.host.saveConnection(webhook)
  const target = (await f.host.list()).targets[0]!
  const foreground = deferred<AbortSignal>()
  const background = deferred<AbortSignal>()
  const finish = deferred<MessageSendReceipt>()
  f.send.mockImplementation(async (packet, signal) => {
    const isDelivery = packet.plan.protocol === 'feishu-webhook' && packet.plan.body.content.text === 'Report\nDone'
    if (isDelivery)
      background.resolve(signal)
    else
      foreground.resolve(signal)
    return finish.promise
  })
  const delivery = f.host.send(message(target))
  const test = f.host.test(ref(target))
  const [testSignal, deliverySignal] = await Promise.all([foreground.promise, background.promise])
  f.desktop.visible = false
  f.host.detachDesktop()
  expect(testSignal.aborted).toBe(true)
  expect(deliverySignal.aborted).toBe(false)
  finish.resolve({ status: 'accepted' })
  expect(await test).toMatchObject({ status: 'unknown' })
  expect(await delivery).toMatchObject({ status: 'accepted' })
  expect(await f.host.test(ref(target))).toEqual({ status: 'blocked', code: 'CANCELLED' })
  expect(await f.host.send(message(target))).toEqual({ status: 'accepted' })
  expect(f.send).toHaveBeenCalledTimes(3)
})

it.each(['disable', 'update', 'uninstall', 'revoke'] as const)('aborts in-flight submissions on %s and prevents a grant from reviving after reinstall/re-enable', async (action) => {
  const f = await fixture()
  await f.host.saveConnection(webhook)
  const original = (await f.host.list()).targets[0]!
  const entered = deferred<AbortSignal>()
  const finish = deferred<MessageSendReceipt>()
  f.send.mockImplementationOnce(async (_request, signal) => {
    entered.resolve(signal)
    return finish.promise
  })
  const pending = f.host.send(message(original))
  const signal = await entered.promise
  if (action === 'disable') {
    await f.service.enable(extensionId, false)
    await f.service.enable(extensionId, true)
  }
  if (action === 'update') {
    await f.install('1.0.1')
    expect(signal.aborted).toBe(false)
    await f.service.applyUpdate(extensionId)
  }
  if (action === 'uninstall') {
    await f.service.uninstall(extensionId)
    await f.install()
  }
  if (action === 'revoke')
    await f.service.revokeResources(extensionId)
  expect(signal.aborted).toBe(true)
  finish.resolve({ status: 'accepted' })
  expect(await pending).toMatchObject({ status: 'unknown' })
  expect(JSON.stringify(await f.stored())).not.toContain(webhook.secret)
  expect((await f.host.list()).connections[0]).toMatchObject({ name: 'Team', enabled: false, status: 'expired' })
  expect((await f.host.list()).targets[0]?.bindingId).not.toBe(original.bindingId)
  expect(await f.host.resolveTargets({ targets: [ref(original)] })).toEqual([])
  expect(await f.host.test(ref(original))).toMatchObject({ status: 'blocked' })
  expect(f.send).toHaveBeenCalledTimes(1)
})

it('rejects a forged formatter result and treats a lost transport acknowledgement as unknown, without leaking errors', async () => {
  const f = await fixture()
  await f.host.saveConnection(webhook)
  const target = (await f.host.list()).targets[0]!
  f.format.mockResolvedValueOnce({ protocol: 'feishu-webhook', body: { msg_type: 'text', content: { text: 'different' } } })
  expect(await f.host.send(message(target))).toMatchObject({ status: 'blocked' })
  expect(await f.host.send(message(target), AbortSignal.abort())).toMatchObject({ status: 'blocked' })
  expect(f.send).not.toHaveBeenCalled()
  f.send.mockRejectedValueOnce(new Error(webhook.secret))
  expect(await f.host.send(message(target))).toEqual({ status: 'unknown', code: 'DELIVERY_UNKNOWN' })
})

it('exposes only QR challenges, commits after pairing and clears an expired Weixin credential', async () => {
  const f = await fixture('weixin-ilink')
  const poll = vi.fn<LoginHandle['poll']>()
    .mockResolvedValueOnce({ status: 'need_verifycode' })
    .mockResolvedValueOnce({ status: 'pairing', pairingCode: 'ABCDEF123456' })
    .mockResolvedValueOnce(connected)
  f.beginLogin.mockResolvedValueOnce(handle(poll))
  const start = await f.host.beginLogin(login)
  const request = { sessionId: start.sessionId }
  expect(start).toMatchObject({ status: 'waiting', qrCode: 'fixture-qr' })
  expect((await f.host.pollLogin(request)).status).toBe('need_verifycode')
  expect(await f.host.pollLogin({ ...request, verifyCode: '4567' })).toMatchObject({ status: 'pairing', pairingCode: 'ABCDEF123456' })
  expect(await f.stored()).toBeNull()
  const result = await f.host.pollLogin(request)
  expect(result).toEqual({ ...request, status: 'connected', connectionId: expect.any(String), expiresAt: start.expiresAt })
  expect(poll.mock.calls.map(args => args[1])).toEqual([undefined, '4567', undefined])
  expect(f.beginLogin.mock.calls[0]?.[0].aborted).toBe(true)
  expect(await f.host.cancelLogin(request)).toBe(false)
  const snapshot = await f.host.list()
  const target = snapshot.targets[0]!
  expect(JSON.stringify(snapshot)).not.toMatch(/fixture-|4567|ABCDEF/)
  f.send.mockResolvedValueOnce({ status: 'blocked', code: 'WEIXIN_SESSION_EXPIRED' })
  expect(await f.host.test(ref(target))).toEqual({ status: 'blocked', code: 'WEIXIN_SESSION_EXPIRED' })
  expect((await f.host.list()).connections[0]?.status).toBe('expired')
  expect(JSON.stringify(await f.stored())).not.toContain(weixin.token)
  expect(await f.host.resolveTargets({ targets: [ref(target)] })).toEqual([])
})

it('releases an expired QR session without a background poll', async () => {
  const f = await fixture('weixin-ilink')
  vi.useFakeTimers()
  const { sessionId } = await f.host.beginLogin(login)
  await vi.advanceTimersByTimeAsync(60_001)
  expect(f.beginLogin.mock.calls[0]?.[0].aborted).toBe(true)
  expect(await f.host.pollLogin({ sessionId })).toMatchObject({ status: 'expired' })
  expect(await f.stored()).toBeNull()
})

it('does not misreport cancellation once an atomic login commit has already succeeded', async () => {
  const f = await fixture('weixin-ilink')
  const { sessionId } = await f.host.beginLogin(login)
  const saved = deferred<void>()
  const release = deferred<void>()
  const write = f.vault.write
  vi.spyOn(f.vault, 'write').mockImplementationOnce(async (...args) => {
    await write(...args)
    saved.resolve()
    await release.promise
  })
  const poll = f.host.pollLogin({ sessionId })
  await saved.promise
  const cancelled = f.host.cancelLogin({ sessionId })
  release.resolve()
  expect(await cancelled).toBe(false)
  expect(await poll).toMatchObject({ status: 'connected' })
  expect((await f.host.list()).connections[0]?.status).toBe('ready')
})

it.each(['read', 'shutdown', 'replacement'] as const)('preserves a failed Weixin expiry until a safe %s commit', async (recovery) => {
  const f = await fixture('weixin-ilink')
  const { sessionId } = await f.host.beginLogin(login)
  await f.host.pollLogin({ sessionId })
  const target = (await f.host.list()).targets[0]!
  f.seal.encrypt = (text) => {
    if (text.includes('replacement-token'))
      return cipher.encrypt(text)
    throw new Error('fixture-unavailable')
  }
  f.send.mockResolvedValueOnce({ status: 'blocked', code: 'WEIXIN_SESSION_EXPIRED' })
  expect(await f.host.test(ref(target))).toEqual({ status: 'blocked', code: 'WEIXIN_SESSION_EXPIRED_UNSAVED' })
  expect((await f.host.list()).connections[0]?.status).toBe('expired')
  expect(await f.host.resolveTargets({ targets: [ref(target)] })).toEqual([])
  expect(await f.host.send(message(target))).toMatchObject({ status: 'blocked' })
  expect(f.send).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(await f.stored())).toContain(weixin.token)
  expect(await readdir(f.directory)).toHaveLength(1)
  if (recovery === 'replacement') {
    f.beginLogin.mockResolvedValueOnce(handle(async () => ({ status: 'connected', credential: { ...weixin, token: 'replacement-token' } })))
    const next = await f.host.beginLogin({ ...login, connectionId: target.connectionId })
    expect((await f.host.pollLogin({ sessionId: next.sessionId })).status).toBe('connected')
  }
  f.seal.encrypt = cipher.encrypt
  if (recovery === 'read') {
    expect((await f.host.list()).connections[0]?.status).toBe('expired')
    expect(JSON.stringify(await f.stored())).not.toContain(weixin.token)
  }
  await f.host.dispose()
  const reopened = f.start()
  expect((await reopened.list()).connections[0]?.status).toBe(recovery === 'replacement' ? 'ready' : 'expired')
  expect(await reopened.resolveTargets({ targets: [ref(target)] })).toEqual([])
  expect(JSON.stringify(await f.stored())).not.toContain(weixin.token)
})

it('refuses a hidden login and never revives an interrupted QR session when the desktop reappears', async () => {
  const f = await fixture('weixin-ilink')
  const { sessionId } = await f.host.beginLogin(login)
  f.desktop.visible = false
  f.host.detachDesktop()
  await expect(f.host.beginLogin(login)).rejects.toThrow('MESSAGE_CHANNEL_LOGIN_FAILED')
  expect(f.beginLogin.mock.calls[0]![0].aborted).toBe(true)
  f.desktop.visible = true
  expect((await f.host.pollLogin({ sessionId })).status).toBe('expired')
  expect(f.beginLogin).toHaveBeenCalledTimes(1)
  expect(await f.stored()).toBeNull()
})

it.each(['cancel', 'revoke', 'detach', 'maintenance', 'dispose'] as const)('drops a late login after %s and blocks concurrent poll', async (action) => {
  const f = await fixture('weixin-ilink')
  const started = deferred<AbortSignal>()
  const finish = deferred<typeof connected>()
  f.beginLogin.mockResolvedValueOnce(handle(async (signal) => {
    started.resolve(signal)
    return finish.promise
  }))
  const { sessionId } = await f.host.beginLogin(login)
  const pending = f.host.pollLogin({ sessionId })
  const signal = await started.promise
  await expect(f.host.pollLogin({ sessionId })).rejects.toThrow('MESSAGE_CHANNEL_LOGIN_BUSY')
  if (action === 'cancel')
    expect(await f.host.cancelLogin({ sessionId })).toBe(true)
  if (action === 'revoke')
    await f.service.revokeResources(extensionId)
  if (action === 'detach')
    f.host.detachDesktop()
  if (action === 'maintenance')
    await f.host.withStoppedStorage(async () => {})
  if (action === 'dispose')
    await f.host.dispose()
  expect(signal.aborted).toBe(true)
  finish.resolve(connected)
  expect((await pending).status).toBe('cancelled')
  expect(await f.stored()).toBeNull()
})
