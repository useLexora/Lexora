import type { ApplicationDiagnostic } from '../../../../shared/diagnostics/applicationDiagnostic'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { InMemoryCredentialStore, InMemoryModelsStore, normalizeContext } from '@earendil-works/pi-ai'
import { builtinProviders } from '@earendil-works/pi-ai/providers/all'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { describe, expect, it, vi } from 'vitest'
import { createBuiltinProviderInstance } from '../createBuiltinProviderInstance'
import { createProviderModelRuntime } from '../createProviderModelRuntime'
import { isUnchangedPayload, markBudgetCheck, markStandardPayload, requestLimits } from '../nativePayload'
import { prepareNativeRequest } from '../nativeProviderRequest'
import { ProviderRequestHeaders } from '../ProviderRequestHeaders'

const context = normalizeContext({ messages: [{ role: 'user', content: 'hello', timestamp: 1 }] })
const frame = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`
const chunk = (delta: object, finish_reason: string | null = null) => frame({ choices: [{ index: 0, delta, finish_reason }] })
const done = 'data: [DONE]\n\n'
const headers = { 'content-type': 'text/event-stream' }

async function setup(baseUrl = 'https://fixture.invalid/v1') {
  const credentials = new InMemoryCredentialStore()
  const runtime = await ModelRuntime.create({ credentials, modelsPath: null, modelsStore: new InMemoryModelsStore(), refreshOnCreate: false })
  const diagnostics: ApplicationDiagnostic[] = []
  const registration = createProviderModelRuntime(runtime, new ProviderRequestHeaders({ getRequestHeaders: () => [] } as never), record => diagnostics.push(record))
  registration.registerProvider('fixture', {
    api: 'openai-completions',
    name: 'Fixture',
    baseUrl,
    models: [{ id: 'model', name: 'Fixture', reasoning: false, input: ['text'], contextWindow: 8192, maxTokens: 128, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  })
  await credentials.modify('fixture', async () => ({ type: 'api_key', key: 'fixture-key' }))
  return { runtime, model: runtime.getModels('fixture')[0]!, registration, diagnostics }
}

describe('native chat providers', () => {
  it('checks budgets before posting and preserves dynamic payload handlers', async () => {
    const { runtime, model } = await setup('http://127.0.0.1:1/v1')
    const limited = { ...model, inputLimits: { maxRequestBytes: 4 } }
    const original = vi.fn()
    const guarded = vi.fn()
    let extensionLoaded = false
    markStandardPayload(original, () => !extensionLoaded)
    markBudgetCheck(guarded, original)
    expect(isUnchangedPayload(limited, { onPayload: original })).toBe(true)
    expect(isUnchangedPayload(limited, { onPayload: guarded })).toBe(false)
    expect(isUnchangedPayload(limited, { onPayload: original, fetch: globalThis.fetch })).toBe(false)
    expect(isUnchangedPayload(limited, { onPayload: vi.fn() })).toBe(false)
    expect(requestLimits(limited, { onPayload: original })).toBeUndefined()
    expect(requestLimits(limited, { onPayload: guarded, fetch: globalThis.fetch })).toBeUndefined()
    expect(requestLimits(limited, { onPayload: guarded })?.bytes).toBe(4)
    const result = await runtime.streamSimple(limited, context, { onPayload: guarded }).result()
    expect(result.stopReason).toBe('error')
    expect(result.errorMessage).toContain('MODEL_INPUT_TOO_LARGE')
    expect(guarded).not.toHaveBeenCalled()
    extensionLoaded = true
    expect(isUnchangedPayload(limited, { onPayload: original })).toBe(false)
    expect(requestLimits(limited, { onPayload: guarded })).toBeUndefined()
    expect(requestLimits(limited, { onPayload: vi.fn() })).toBeUndefined()
  })

  it('rechecks the same payload hook on each HTTP request in a live session', async () => {
    const requests: Record<string, unknown>[] = []
    const server = createServer(async (req, res) => {
      let body = ''
      for await (const data of req)
        body += data
      requests.push(JSON.parse(body))
      res.writeHead(200, headers)
      res.end(chunk({ content: 'ok' }, 'stop') + done)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const address = server.address()
      if (!address || typeof address === 'string')
        throw new Error('Expected a loopback server')
      const { runtime, model } = await setup(`http://127.0.0.1:${address.port}/v1`)
      let enabled = false
      const onPayload = vi.fn((body: unknown) => {
        if (enabled)
          Object.assign(body as object, { sample: 'extension' })
        return body
      })
      markStandardPayload(onPayload, () => !enabled)
      const send = () => runtime.completeSimple(model, context, { sessionId: 'live', onPayload })
      expect((await send()).stopReason).toBe('stop')
      expect(onPayload).not.toHaveBeenCalled()
      enabled = true
      expect((await send()).stopReason).toBe('stop')
      expect(onPayload).toHaveBeenCalledOnce()
      expect(requests).toHaveLength(2)
      expect(requests[0]).not.toHaveProperty('sample')
      expect(requests[1]).toMatchObject({ sample: 'extension', messages: requests[0]!.messages })
    }
    finally {
      server.close()
      server.closeAllConnections()
    }
  })

  it('streams through the native HTTP client and keeps the request hooks and usage diagnostics', async () => {
    const requests: { url?: string, auth?: string, body: string }[] = []
    const server = createServer(async (req, res) => {
      let body = ''
      for await (const data of req)
        body += data
      requests.push({ url: req.url, auth: req.headers.authorization, body })
      res.writeHead(200, headers)
      res.write(chunk({ content: '你' }))
      res.end(chunk({ content: '好' }) + frame({ choices: [], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } }) + done)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const address = server.address()
      if (!address || typeof address === 'string')
        throw new Error('Expected a loopback server')
      const { runtime, model, diagnostics } = await setup(`http://127.0.0.1:${address.port}/v1`)
      const response = vi.fn()
      const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected JS HTTP'))
      try {
        const stream = runtime.streamSimple(model, context, {
          onPayload: (body) => { Object.assign(body as object, { sample: true }) },
          onResponse: response,
        })
        const fragments = []
        for await (const event of stream) {
          if (event.type === 'text_delta')
            fragments.push([event.contentIndex, event.delta])
        }
        expect(await stream.result()).toMatchObject({ stopReason: 'stop', content: [{ type: 'text', text: '你好' }], usage: { totalTokens: 6 } })
        expect(fragments).toEqual([[0, '你'], [0, '好']])
        expect(fetch).not.toHaveBeenCalled()
      }
      finally {
        fetch.mockRestore()
      }
      expect(requests).toEqual([{ url: '/v1/chat/completions', auth: 'Bearer fixture-key', body: expect.stringContaining('"sample":true') }])
      expect(response).toHaveBeenCalledWith(expect.objectContaining({ status: 200 }), expect.objectContaining({ provider: 'fixture' }))
      expect(diagnostics.at(-1)?.providerRequest).toMatchObject({ responseCount: 1, completion: 'inferred', doneMarker: 'observed', usage: { reported: { totalTokens: 6 } } })
    }
    finally {
      server.close()
      server.closeAllConnections()
    }
  })

  it('decodes a split UTF-8 frame, reasoning and concurrent tools after an explicit host fetch', async () => {
    const { runtime, model } = await setup()
    const frames = chunk({ reasoning_content: '考虑' })
      + chunk({ content: '继续' })
      + chunk({ tool_calls: [{ index: 0, id: 'a', function: { name: 'read', arguments: '{"path":' } }, { index: 1, id: 'b', function: { name: 'write', arguments: '{"path":' } }] })
      + chunk({ tool_calls: [{ index: 1, function: { arguments: '"b"}' } }, { index: 0, function: { arguments: '"a"}' } }] }, 'tool_calls')
      + done
    const bytes = new TextEncoder().encode(frames)
    const split = bytes.findIndex(byte => byte > 127) + 1
    const raw = vi.fn()
    const stream = runtime.streamSimple(model, context, {
      onProviderStreamEvent: raw,
      fetch: async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.slice(0, split))
          controller.enqueue(bytes.slice(split))
          controller.close()
        },
      }), { headers }),
    })
    const fragments = []
    for await (const event of stream) {
      if ('delta' in event)
        fragments.push([event.contentIndex, event.delta])
    }
    expect(fragments).toEqual([[0, '考虑'], [1, '继续'], [2, '{"path":'], [3, '{"path":'], [3, '"b"}'], [2, '"a"}']])
    expect(raw).toHaveBeenCalledTimes(4)
    expect(await stream.result()).toMatchObject({ stopReason: 'toolUse', content: [{ thinking: '考虑' }, { text: '继续' }, { id: 'a', arguments: { path: 'a' } }, { id: 'b', arguments: { path: 'b' } }] })
  })

  it('preserves instance identity without calling the catalog provider stream', async () => {
    const source = builtinProviders().find(provider => provider.id === 'opencode-go')!
    const legacy = vi.fn(() => {
      throw new Error('Unexpected SDK chat dispatch')
    })
    const provider = createBuiltinProviderInstance({
      id: 'second',
      name: 'Second',
      source: { ...source, stream: legacy, streamSimple: legacy },
      getCatalogModels: () => source.getModels(),
    })
    const model = provider.getModels().find(item => item.api === 'openai-completions')!
    const observer = vi.fn()
    const response = await provider.streamSimple(model, context, {
      apiKey: 'fixture',
      onProviderStreamEvent: observer,
      fetch: async () => new Response(chunk({ content: 'Hello' }, 'stop') + done, { headers }),
    }).result()
    expect(legacy).not.toHaveBeenCalled()
    expect(observer).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ provider: 'second' }))
    expect(response).toMatchObject({ provider: 'second', stopReason: 'stop', content: [{ text: 'Hello' }] })
  })

  it('retains HTTP status on failure and releases the host reader on cancellation', async () => {
    const { runtime, model, diagnostics } = await setup()
    const failed = await runtime.completeSimple(model, context, {
      fetch: async () => Response.json({ error: { message: 'limited' } }, { status: 429 }),
      maxRetries: 0,
    })
    expect(failed.stopReason).toBe('error')
    expect(diagnostics.at(-1)?.providerRequest).toMatchObject({ status: 429, failureStage: 'http' })
    const controller = new AbortController()
    const cancelled = vi.fn()
    const stream = runtime.streamSimple(model, context, {
      signal: controller.signal,
      fetch: async () => new Response(new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode(chunk({ content: 'partial' }))) },
        cancel: cancelled,
      }), { headers }),
    })
    for await (const event of stream) {
      if (event.type === 'text_delta')
        controller.abort()
    }
    expect((await stream.result()).stopReason).toBe('aborted')
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalledOnce())
  })

  it('signs Bedrock requests with scoped credentials and leaves secrets out of protocol options', async () => {
    const model = builtinProviders().find(provider => provider.id === 'amazon-bedrock')!.getModels()[0]!
    const options = { env: { AWS_REGION: 'eu-west-2', AWS_ACCESS_KEY_ID: 'fixture', AWS_SECRET_ACCESS_KEY: 'scoped-secret' } }
    const request = await prepareNativeRequest(model, context, options)
    expect(JSON.stringify(request.fields)).not.toContain('scoped-secret')
    expect(request.model.baseUrl).toBe('https://bedrock-runtime.eu-west-2.amazonaws.com')
    const signed = await request.sign!({ url: request.model.baseUrl, headers: { 'content-type': 'application/json' }, body: '{}' })
    expect(signed.authorization).toContain('/eu-west-2/bedrock/aws4_request')
    expect(signed).not.toHaveProperty('host')
  })
})
