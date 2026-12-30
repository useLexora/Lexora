import type { MessageChannelProtocol } from '../../../shared/extensions/extensionMessageChannels'
import type { JsonValue } from '../../../shared/workbench/workbenchState'
import type { ExtensionHost, ExtensionServicePorts } from '../ExtensionService'
import { rm } from 'node:fs/promises'
import { deferred } from '@buddy-tests/deferred'
import { afterEach, expect, it, vi } from 'vitest'
import { ExtensionService } from '../ExtensionService'
import { createStore, manifest, reviewPackage } from './fixtures'

const extensionId = 'tests.channel'
const text = 'Authorized text'
const plan = { protocol: 'telegram-bot', body: { text } }
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.useRealTimers()
  for (const action of cleanup.splice(0).reverse()) await action()
})

function channel(version = '1.0.0', protocol: MessageChannelProtocol = 'telegram-bot') {
  return manifest({ id: extensionId, version, apiVersion: 5, executionScope: 'service', permissions: { messageChannels: [protocol] }, contributes: { messageChannels: [{ id: 'news', name: 'News', protocol }] } })
}

async function fixture(format: ExtensionHost['call'] = async () => plan, activate?: () => Promise<void>) {
  const { root, store } = await createStore()
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const hosts: Array<{ disposed: boolean, broker: Parameters<ExtensionServicePorts['createHost']>[1], fail: () => void }> = []
  const calls: { method: string, params: JsonValue }[] = []
  const service = new ExtensionService(store, {
    createHost: (_pkg, broker, fail) => {
      const host = { disposed: false, broker, fail }
      hosts.push(host)
      return {
        call: async (method, params, signal) => {
          calls.push({ method, params })
          if (method === 'activate')
            await activate?.()
          return method === 'channel.format' ? format(method, params, signal) : null
        },
        dispose: async () => { host.disposed = true },
        devtools: () => {},
      }
    },
    createView: () => { throw new Error('unexpected view') },
    workbench: async event => event.requestId,
    get: async () => { throw new Error('unexpected network') },
    readText: async () => { throw new Error('unexpected file access') },
  })
  cleanup.push(() => service.dispose())
  const changes: string[] = []
  service.onDidChangeMessageChannels((id, reason) => changes.push(`${id}:${reason}`))
  const revoke = vi.fn(async (_id: string) => {})
  const binding = service.bindMessageChannelRevocation(revoke)
  const install = async (value = channel()) => {
    const review = await reviewPackage(root, store, value, { 'extension.js': 'export function formatMessage({protocol,text}) { return { protocol, body: { text } } }' })
    await service.install(review.token)
    return review
  }
  const provider = async () => (await service.listMessageChannels())[0]!
  const signal = new AbortController().signal
  return { root, store, service, hosts, calls, changes, revoke, binding, install, provider, signal }
}

it('discovers current declarations without running plugins, publishing raw Core contributions or revoking unrelated settings', async () => {
  const f = await fixture()
  expect(await f.service.listMessageChannels()).toEqual([])
  await f.install(manifest())
  await f.service.enable('tests.reader', false)
  expect(f.revoke).not.toHaveBeenCalled()
  expect(f.changes).toEqual([])
  const review = await f.install()
  expect(review.addedPermissions).toEqual(['messageChannels:telegram-bot', 'executionScope:service'])
  const provider = await f.provider()
  expect(provider).toMatchObject({ extensionId, name: 'News', protocol: 'telegram-bot', available: true, enabled: true, revision: review.sha256 })
  expect(await f.service.capabilityContributions()).toEqual([])
  expect(f.hosts).toHaveLength(0)
  for (const patch of [{ extensionId: 'tests.reader' }, { generation: 'invented' }, { revision: 'fake' }, { version: '0.0.1' }, { id: 'other' }, { protocol: 'feishu-webhook' as const }])
    await expect(f.service.formatMessageChannel({ ...provider, ...patch }, text, f.signal)).rejects.toThrow('EXTENSION_MESSAGE_CHANNEL_UNAVAILABLE')
  await expect(f.service.formatMessageChannel(provider, 'x'.repeat(4097), f.signal)).rejects.toThrow('EXTENSION_MESSAGE_CHANNEL_INVALID_TEXT')
  await expect(f.service.formatMessageChannel(provider, text, AbortSignal.abort())).rejects.toThrow()
  expect(f.hosts).toHaveLength(0)
})

it('scopes formatting to text and protocol, denies the entire broker, survives desktop detach and recycles an unused host', async () => {
  const entered = deferred<void>()
  const finish = deferred<JsonValue>()
  const f = await fixture(async () => {
    entered.resolve()
    return finish.promise
  })
  await f.install()
  const provider = await f.provider()
  vi.useFakeTimers()
  const result = f.service.formatMessageChannel(provider, text, f.signal)
  await entered.promise
  expect(f.calls).toEqual([{ method: 'activate', params: { manifest: expect.any(Object), panes: [] } }, { method: 'channel.format', params: { invocationId: expect.any(String), text, protocol: 'telegram-bot' } }])
  const host = f.hosts[0]!
  for (const method of ['network.get', 'storage.read', 'storage.set', 'invocation.request', 'agent.request', 'inference.bind', 'notifications.show'])
    await expect(host.broker(method, null)).rejects.toThrow('EXTENSION_METHOD_DENIED')
  await f.service.detachDesktop()
  await vi.advanceTimersByTimeAsync(2000)
  finish.resolve(plan)
  expect(await result).toEqual(plan)
  await vi.advanceTimersByTimeAsync(4999)
  expect(host.disposed).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(host.disposed).toBe(true)
  expect(await f.provider()).toEqual(provider)
  await expect(f.service.formatMessageChannel(provider, text, f.signal)).resolves.toEqual(plan)
  expect(f.hosts).toHaveLength(2)
})

it('withdraws a cancelled text while another delivery waits for the same cold start', async () => {
  const ready = deferred<void>()
  const entered = deferred<void>()
  const f = await fixture(undefined, async () => {
    entered.resolve()
    await ready.promise
  })
  await f.install()
  const provider = await f.provider()
  const caller = new AbortController()
  const first = f.service.formatMessageChannel(provider, 'withdrawn', caller.signal)
  await entered.promise
  const second = f.service.formatMessageChannel(provider, text, f.signal)
  caller.abort()
  await expect(first).rejects.toThrow()
  ready.resolve()
  await expect(second).resolves.toEqual(plan)
  expect(f.hosts).toHaveLength(1)
  expect(JSON.stringify(f.calls)).not.toContain('withdrawn')
})

it('bounds each package to four formatters, queues a delivery burst and withdraws individual waiters before exposing their text', async () => {
  const entered = deferred<void>()
  const resume = deferred<void>()
  const delivered: string[] = []
  let active = 0
  let peak = 0
  const f = await fixture(async (_method, params) => {
    const { text } = params as { text: string }
    delivered.push(text)
    peak = Math.max(peak, ++active)
    if (active === 4)
      entered.resolve()
    await resume.promise
    active--
    return { protocol: plan.protocol, body: { text } }
  })
  await f.install()
  const provider = await f.provider()
  const cancelled = new AbortController()
  const batch = Array.from({ length: 132 }, (_, index) => `synthetic-${index}`)
  const completed = Promise.allSettled(batch.map((value, index) => f.service.formatMessageChannel(provider, value, index === 4 ? cancelled.signal : f.signal)))
  await entered.promise
  expect(delivered).toEqual(batch.slice(0, 4))
  await expect(f.service.formatMessageChannel(provider, 'overflow', f.signal)).rejects.toThrow('EXTENSION_REQUEST_LIMIT')
  cancelled.abort()
  const replacement = f.service.formatMessageChannel(provider, 'replacement', f.signal)
  resume.resolve()
  const results = await completed
  expect(results.filter(item => item.status === 'rejected')).toHaveLength(1)
  expect(results[4]?.status).toBe('rejected')
  expect((await replacement).body).toEqual({ text: 'replacement' })
  expect(delivered).toEqual([...batch.slice(0, 4), ...batch.slice(5), 'replacement'])
  expect(peak).toBe(4)
})

it('withdraws all queued messages when a grant is revoked before slots become available', async () => {
  const entered = deferred<void>()
  const resume = deferred<void>()
  let count = 0
  const f = await fixture(async () => {
    if (++count === 4)
      entered.resolve()
    await resume.promise
    return plan
  })
  await f.install()
  const provider = await f.provider()
  const batch = Promise.allSettled(Array.from({ length: 8 }, () => f.service.formatMessageChannel(provider, text, f.signal)))
  await entered.promise
  await f.service.enable(extensionId, false)
  resume.resolve()
  expect((await batch).every(item => item.status === 'rejected')).toBe(true)
  expect(count).toBe(4)
})

it('refuses an untrusted result before it can select a target or change the text', async () => {
  const f = await fixture(async () => ({ ...plan, body: { text, chat_id: 'different' } }))
  await f.install()
  await expect(f.service.formatMessageChannel(await f.provider(), text, f.signal)).rejects.toThrow('EXTENSION_MESSAGE_CHANNEL_INVALID_RESULT')
})

it.each(['cancel', 'disable', 'revoke', 'update', 'uninstall'] as const)('cancels the matching invocation on %s, rejects a late result and fences old grants', async (action) => {
  const entered = deferred<AbortSignal>()
  const finish = deferred<JsonValue>()
  const f = await fixture(async (_method, _params, signal) => {
    entered.resolve(signal!)
    return finish.promise
  })
  await f.install()
  const original = await f.provider()
  const controller = new AbortController()
  const result = f.service.formatMessageChannel(original, text, controller.signal)
  const rejected = expect(result).rejects.toThrow()
  const signal = await entered.promise
  if (action === 'cancel')
    controller.abort()
  if (action === 'disable')
    await f.service.enable(extensionId, false)
  if (action === 'revoke')
    await f.service.revokeResources(extensionId)
  if (action === 'uninstall')
    await f.service.uninstall(extensionId)
  if (action === 'update') {
    const next = await f.install(channel('1.1.0', 'feishu-webhook'))
    expect(next).toMatchObject({ replacesMessageChannels: true, addedPermissions: ['messageChannels:feishu-webhook'] })
    expect(f.revoke).toHaveBeenCalledTimes(1)
    expect(signal.aborted).toBe(false)
    expect(await f.provider()).toEqual(original)
    await f.service.applyUpdate(extensionId)
    expect(await f.provider()).toMatchObject({ version: '1.1.0', protocol: 'feishu-webhook', revision: next.sha256 })
  }
  expect(signal.aborted).toBe(true)
  expect(f.calls.find(call => call.method === 'channel.cancel')?.params).toEqual({ invocationId: (f.calls.find(call => call.method === 'channel.format')!.params as { invocationId: string }).invocationId })
  finish.resolve(plan)
  await rejected
  if (action === 'cancel') {
    expect(await f.provider()).toEqual(original)
    return
  }
  if (action === 'disable') {
    expect(await f.provider()).toMatchObject({ available: false, enabled: false })
    await f.service.enable(extensionId, true)
  }
  if (action === 'uninstall') {
    expect(await f.service.listMessageChannels()).toEqual([])
    expect(f.changes).toContain(`${extensionId}:uninstalled`)
    await f.install()
    expect((await f.provider()).revision).toEqual(original.revision)
  }
  expect((await f.provider()).generation).not.toBe(original.generation)
  await expect(f.service.formatMessageChannel(original, text, f.signal)).rejects.toThrow('EXTENSION_MESSAGE_CHANNEL_UNAVAILABLE')
})

it('requires successful durable revocation before initial activation, replacement, disable, resource withdrawal and uninstall', async () => {
  const f = await fixture()
  f.revoke.mockRejectedValueOnce(new Error('vault unavailable'))
  await expect(f.install()).rejects.toThrow('vault unavailable')
  expect(await f.service.listMessageChannels()).toEqual([])
  await f.install()
  await f.install(channel('1.1.0'))
  const gate = deferred<void>()
  const requested = deferred<void>()
  f.revoke.mockImplementationOnce(async () => {
    requested.resolve()
    await gate.promise
  })
  const promotion = f.service.applyUpdate(extensionId)
  await requested.promise
  expect(f.store.installed[extensionId]?.current.manifest.version).toBe('1.0.0')
  gate.resolve()
  await promotion
  await f.install(channel('1.2.0'))
  for (const operation of [() => f.service.applyUpdate(extensionId), () => f.service.enable(extensionId, false), () => f.service.revokeResources(extensionId), () => f.service.uninstall(extensionId)]) {
    f.revoke.mockRejectedValueOnce(new Error('vault unavailable'))
    await expect(operation()).rejects.toThrow('vault unavailable')
    expect(await f.provider()).toMatchObject({ enabled: true, version: '1.1.0' })
  }
  f.binding.dispose()
  await expect(f.service.applyUpdate(extensionId)).rejects.toThrow('EXTENSION_MESSAGE_CHANNEL_REVOCATION_UNAVAILABLE')
  expect(await f.provider()).toMatchObject({ enabled: true, version: '1.1.0' })
})

it('withdraws a failed formatter until explicit restart and never accepts the previous generation', async () => {
  const f = await fixture()
  await f.install()
  const before = await f.provider()
  await f.service.formatMessageChannel(before, text, f.signal)
  f.hosts[0]!.fail()
  expect(await f.provider()).toMatchObject({ enabled: true, available: false })
  await f.service.restart(extensionId)
  expect(await f.provider()).toMatchObject({ available: true })
  await expect(f.service.formatMessageChannel(before, text, f.signal)).rejects.toThrow('EXTENSION_MESSAGE_CHANNEL_UNAVAILABLE')
})
