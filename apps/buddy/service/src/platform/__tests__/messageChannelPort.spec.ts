import type { MessageChannelPort, MessageSend } from '../../../../shared/messageChannels/messageChannelApi'
import { describe, expect, it, onTestFinished } from 'vitest'
import { registerMessageChannelHostRpc } from '../../../../electron/main/extensions/registerMessageChannelHostRpc'
import { HostConnection } from '../../../../platform/service/HostConnection'
import { messageChannelHostRpc, messageChannelsChanged } from '../../../../shared/messageChannels/messageChannelApi'
import { createServiceConnection } from '../../rpc/__tests__/serviceConnectionHarness'
import { createMessageChannelPort } from '../createMessageChannelPort'

const target = { targetId: 'group', bindingId: 'first-binding' }
const authorized = { ...target, name: 'Test group', connectionId: 'account' }
const message: MessageSend = { deliveryId: 'delivery', createdAt: '2026-06-01T00:00:00.000Z', attempt: 1, target, title: 'Title', text: 'Test' }

function connect(host: Pick<MessageChannelPort, 'resolveTargets' | 'send'> | null) {
  const peer = createServiceConnection()
  const stop = registerMessageChannelHostRpc(peer.client, () => host)
  const port = createMessageChannelPort(peer.server)
  onTestFinished(() => {
    stop()
    peer.close()
  })
  return { peer, port }
}

describe('private message channel RPC', () => {
  it('accepts only the requested bindings and rejects a replacement even with the same target ID', async () => {
    let bindings = [authorized]
    const { port, peer } = connect({ resolveTargets: async () => bindings, send: async () => ({ status: 'accepted' }) })
    const request = { targets: [target] }
    expect(await port.resolveTargets(request)).toEqual([authorized])
    bindings = [{ ...authorized, bindingId: 'replacement' }]
    await expect(port.resolveTargets(request)).rejects.toThrow('MESSAGE_CHANNEL_BINDING_MISMATCH')
    bindings = [authorized, authorized]
    await expect(port.resolveTargets(request)).rejects.toThrow('MESSAGE_CHANNEL_BINDING_MISMATCH')
    bindings = []
    expect(await port.resolveTargets(request)).toEqual([])
    let changes = 0
    const stop = port.subscribeChanged(() => changes++)
    peer.client.notify(messageChannelsChanged.method, { token: 'must-not-cross' })
    peer.client.notify(messageChannelsChanged.method, {})
    await Promise.resolve()
    stop()
    peer.client.notify(messageChannelsChanged.method, {})
    await Promise.resolve()
    expect(changes).toBe(1)
  })

  it('rejects out-of-contract sends at either end without forwarding or truncating them', async () => {
    const received: MessageSend[] = []
    const { port, peer } = connect({
      resolveTargets: async () => [],
      async send(input) {
        received.push(input)
        return { status: 'accepted' }
      },
    })
    const exact = { ...message, text: 'x'.repeat(4090) }
    expect(await port.send(exact)).toEqual({ status: 'accepted' })
    expect(await port.send({ ...exact, text: `${exact.text}x` })).toMatchObject({ status: 'failed' })
    expect(await peer.server.request(messageChannelHostRpc.send.method, { ...message, webhook: 'not-a-target' })).toMatchObject({ status: 'failed' })
    expect(await peer.server.request(messageChannelHostRpc.send.method, { ...message, createdAt: undefined })).toMatchObject({ status: 'failed' })
    expect(await port.send(message, AbortSignal.abort())).toMatchObject({ status: 'blocked' })
    expect(received).toEqual([exact])
  })

  it('does not replay an in-flight delivery or trust its previous binding after a host replacement', async () => {
    const connection = new HostConnection()
    const port = createMessageChannelPort(connection)
    const started = Promise.withResolvers<void>()
    const first = connect({
      resolveTargets: async () => [authorized],
      async send(_input, signal) {
        started.resolve()
        await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }))
        return { status: 'accepted' }
      },
    })
    connection.attach('first', first.peer.server)
    const pending = port.send(message)
    await started.promise
    connection.detach('first')
    expect(await pending).toMatchObject({ status: 'unknown' })
    const second = connect({ resolveTargets: async () => [], send: async () => ({ status: 'accepted' }) })
    connection.attach('second', second.peer.server)
    expect(await port.resolveTargets({ targets: [target] })).toEqual([])
    expect(second.peer.received.map(frame => 'method' in frame && frame.method)).toEqual([messageChannelHostRpc.resolveTargets.method])
    connection.close(new Error('finished'))
  })

  it('distinguishes an unavailable host from uncertain results after dispatch', async () => {
    const unavailable = connect(null)
    await expect(unavailable.port.resolveTargets({ targets: [target] })).rejects.toThrow()
    expect(await unavailable.port.send(message)).toMatchObject({ status: 'blocked' })
    const started = Promise.withResolvers<void>()
    const aborted = Promise.withResolvers<void>()
    const { port } = connect({
      resolveTargets: async () => [],
      async send(input, signal) {
        if (input.attempt === 1)
          throw new Error('private transport detail')
        if (input.attempt === 2)
          return { status: 'accepted', secret: 'private receipt' }
        started.resolve()
        await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }))
        aborted.resolve()
        return { status: 'accepted' }
      },
    })
    const unknown = { status: 'unknown', code: 'DELIVERY_UNKNOWN' }
    expect(await port.send(message)).toEqual(unknown)
    expect(await port.send({ ...message, attempt: 2 })).toEqual(unknown)
    const controller = new AbortController()
    const pending = port.send({ ...message, attempt: 3 }, controller.signal)
    await started.promise
    controller.abort()
    expect(await pending).toEqual(unknown)
    await aborted.promise
  })
})
