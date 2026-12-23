import type { RuntimeWireMessage } from '../../../../shared/runtime/runtimeProtocol'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { RuntimeRpcPeer } from '../../../../platform/ipc/runtimeRpcPeer'
import { createHostNetworkAuthorizer } from '../../../../shared/network/networkAuthorization'
import { beginNetworkRequest, requestWithNetworkAuthorization, withNetworkAuthorization } from '../networkAuthorizationContext'

const peers: RuntimeRpcPeer[] = []
afterEach(() => {
  for (const peer of peers.splice(0))
    peer.close(new Error('test finished'))
})

function pair() {
  let receiveService: (message: unknown) => void = () => {}
  let receiveHost: (message: unknown) => void = () => {}
  const service = new RuntimeRpcPeer({ transport: {
    postMessage: (message: RuntimeWireMessage) => queueMicrotask(() => receiveHost(message)),
    subscribe(listener) {
      receiveService = listener
      return () => {}
    },
  } })
  const host = new RuntimeRpcPeer({ transport: {
    postMessage: (message: RuntimeWireMessage) => queueMicrotask(() => receiveService(message)),
    subscribe(listener) {
      receiveHost = listener
      return () => {}
    },
  } })
  peers.push(service, host)
  return { service, host }
}

describe('private network authorization callbacks', () => {
  it('uses the transport request identity and the trusted tool closure rather than model parameters', async () => {
    const { service, host } = pair()
    const targets: string[] = []
    host.onRequest('host.test', async (_params, signal, requestId) => {
      await createHostNetworkAuthorizer(host, requestId, signal)('https://redirect.example/resource', 'download')
      return 'transferred'
    })
    const result = await withNetworkAuthorization({
      toolCallId: 'trusted-call',
      toolName: 'lexora_web_fetch',
      authorizeNetwork: async (input) => { targets.push(`${input.toolCallId}:${input.toolName}:${input.operation}:${input.url}`) },
    }, () => requestWithNetworkAuthorization(service, 'host.test', { requestId: randomUUID(), toolCallId: 'forged' }))
    expect(result).toBe('transferred')
    expect(targets).toEqual(['trusted-call:lexora_web_fetch:download:https://redirect.example/resource'])
  })

  it('accepts private browser callbacks only for their active operation and cancels its lifetime on return', async () => {
    const { service, host } = pair()
    const message = { kind: 'local', sessionId: randomUUID(), requestId: randomUUID(), accept: true }
    let operationId: string | undefined
    let lifetime: AbortSignal | undefined
    const respond = (id: string | undefined, body: unknown = message) => host.request('runtime.browser.interact', { operationId: id, message: body })
    host.onRequest('host.test', async (_, _signal, requestId) => {
      operationId = requestId
      await expect(respond(randomUUID())).resolves.toEqual({ kind: 'denied' })
      await expect(respond(requestId, { ...message, sessionId: 'invalid' })).resolves.toEqual({ kind: 'denied' })
      return respond(requestId)
    })
    const accepted = await withNetworkAuthorization({
      toolCallId: 'trusted-call',
      toolName: 'lexora_browser_act',
      browserInteraction: async (input, signal) => {
        lifetime = signal
        return { kind: input.kind === 'local' && input.requestId === message.requestId ? 'approved' : 'denied' }
      },
    }, () => requestWithNetworkAuthorization(service, 'host.test', {}))
    expect(accepted).toEqual({ kind: 'approved' })
    expect(lifetime?.aborted).toBe(true)
    await expect(respond(operationId)).resolves.toEqual({ kind: 'denied' })
  })

  it('rejects unknown and expired request IDs without invoking another tool authorizer', async () => {
    const { service, host } = pair()
    const request = beginNetworkRequest(service)
    const params = { requestId: request.requestId, url: 'https://example.com', operation: 'access' }
    request.dispose()
    await expect(host.request('runtime.network.authorize', params)).resolves.toEqual({ ok: false })
    await expect(host.request('runtime.network.authorize', { ...params, requestId: randomUUID() })).resolves.toEqual({ ok: false })
  })

  it('preserves the original denial and prevents the host operation from passing its gate', async () => {
    const { service, host } = pair()
    const denied = Object.assign(new Error('domain denied'), { toolCallBlockReason: 'NETWORK_PERMISSION_DENIED' })
    let transferred = false
    host.onRequest('host.test', async (_params, signal, requestId) => {
      try {
        await createHostNetworkAuthorizer(host, requestId, signal)('https://denied.example/')
        transferred = true
        return true
      }
      catch { return false }
    })
    await expect(withNetworkAuthorization({
      toolCallId: 'call',
      toolName: 'lexora_browser_open',
      authorizeNetwork: async () => { throw denied },
    }, () => requestWithNetworkAuthorization(service, 'host.test', {}))).rejects.toBe(denied)
    expect(transferred).toBe(false)
  })

  it('keeps a completed navigation when the host withdraws an outstanding resource request', async () => {
    const { service, host } = pair()
    const checkingResource = Promise.withResolvers<void>()
    let resourceAuthorized = false
    host.onRequest('host.test', async (_params, signal, requestId) => {
      const authorize = createHostNetworkAuthorizer(host, requestId, signal)
      await authorize('https://example.com/')
      const resource = new AbortController()
      const pending = authorize('https://example.com/image', 'access', resource.signal)
        .then(() => { resourceAuthorized = true }, () => {})
      await checkingResource.promise
      resource.abort()
      await pending
      return 'document-ready'
    })
    const result = await withNetworkAuthorization({
      toolCallId: 'call',
      toolName: 'lexora_browser_open',
      authorizeNetwork: async ({ url, signal }) => {
        if (url.endsWith('/image')) {
          checkingResource.resolve()
          await new Promise<void>((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }))
        }
      },
    }, () => requestWithNetworkAuthorization(service, 'host.test', {}))
    expect(result).toBe('document-ready')
    expect(resourceAuthorized).toBe(false)
  })

  it('cancels a waiting decision even when the authorization implementation never settles', async () => {
    const { service, host } = pair()
    const started = Promise.withResolvers<void>()
    const controller = new AbortController()
    let transferred = false
    host.onRequest('host.test', async (_params, signal, requestId) => {
      await createHostNetworkAuthorizer(host, requestId, signal)('https://example.com/')
      transferred = true
    })
    const running = withNetworkAuthorization({
      toolCallId: 'call',
      toolName: 'lexora_browser_open',
      signal: controller.signal,
      authorizeNetwork: async () => {
        started.resolve()
        await new Promise<void>(() => {})
      },
    }, () => requestWithNetworkAuthorization(service, 'host.test', {}))
    const rejected = expect(running).rejects.toThrow()
    await started.promise
    controller.abort()
    await rejected
    expect(transferred).toBe(false)
  })

  it('keeps concurrent tool callbacks isolated on the same peer', async () => {
    const { service, host } = pair()
    const targets = new Map<string, string[]>()
    host.onRequest('host.test', async (params, signal, requestId) => {
      await createHostNetworkAuthorizer(host, requestId, signal)(String(params))
      return true
    })
    await Promise.all(['one', 'two'].map(toolCallId => withNetworkAuthorization({
      toolCallId,
      toolName: 'lexora_web_fetch',
      authorizeNetwork: async (input) => {
        targets.set(input.toolCallId, [...targets.get(input.toolCallId) ?? [], input.url])
      },
    }, () => requestWithNetworkAuthorization(service, 'host.test', `https://${toolCallId}.example/`))))
    expect(Object.fromEntries(targets)).toEqual({ one: ['https://one.example/'], two: ['https://two.example/'] })
  })
})
