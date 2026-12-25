import type { ApplicationDiagnostic } from '../../../../shared/diagnostics/applicationDiagnostic'
import type { Model, Provider, StreamOptions } from '../../agent/contracts/ai'
import { InMemoryCredentialStore, InMemoryModelsStore, isRetryableAssistantError, normalizeContext } from '@earendil-works/pi-ai'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { applicationDiagnosticSchema } from '../../../../shared/diagnostics/applicationDiagnostic'
import { PiApplicationObserver } from '../../agent/events/PiApplicationObserver'
import { diagnosticContext } from '../../diagnostics/diagnosticContext'
import { normalizeModelRequestFailure } from '../modelRequestFailure'
import { INFERRED_STREAM_COMPLETION, withProviderStream } from '../withProviderStream'

const encoder = new TextEncoder()
const context = normalizeContext({ messages: [{ role: 'user', content: 'hello', timestamp: 1 }] })
let provider: Provider
let model: Model<'openai-completions'>
const diagnostics: ApplicationDiagnostic[] = []

beforeAll(async () => {
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, modelsStore: new InMemoryModelsStore(), refreshOnCreate: false })
  runtime.registerProvider('fixture', {
    api: 'openai-completions',
    baseUrl: 'https://fixture.example.test/v1',
    models: [{ id: 'model', name: 'Model', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 4096, maxTokens: 1024 }],
  })
  provider = withProviderStream(runtime.getProvider('fixture')!, record => diagnostics.push(applicationDiagnosticSchema.parse(record)))
  model = runtime.getModels('fixture')[0] as Model<'openai-completions'>
})

beforeEach(() => {
  diagnostics.length = 0
})

function frame(value: unknown): string {
  return `data: ${JSON.stringify(value)}\n\n`
}

function textDelta(content: string): string {
  return frame({ id: 'response-fixture', choices: [{ index: 0, delta: { content }, finish_reason: null }] })
}

function stream(body: ReadableStream<Uint8Array> | string, options: StreamOptions = {}) {
  return provider.stream(model, context, {
    apiKey: 'fixture-key',
    maxRetries: 0,
    fetch: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    ...options,
  })
}

describe('openAI stream completion compatibility', () => {
  it.each(['\n', '\r\n', '\r'])('preserves incremental Unicode text and usage with a byte-split %j terminator', async (newline) => {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({ start: value => controller = value })
    const response = stream(body)
    const deltas: string[] = []
    controller.enqueue(encoder.encode(textDelta('你好')))
    for await (const event of response) {
      if (event.type === 'text_delta') {
        deltas.push(event.delta)
        if (deltas.length === 1) {
          const remaining = `${textDelta('，世界') + frame({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 } })}data: [DONE]\n\n`
          for (const byte of encoder.encode(remaining.replaceAll('\n', newline)))
            controller.enqueue(new Uint8Array([byte]))
          controller.close()
        }
      }
      expect(event.type, event.type === 'error' ? event.error.errorMessage : undefined).not.toBe('error')
    }
    const result = await response.result()
    expect(deltas).toEqual(['你好', '，世界'])
    expect(result).toMatchObject({ stopReason: 'stop', content: [{ type: 'text', text: '你好，世界' }], usage: { input: 7, output: 4, totalTokens: 11 } })
    expect(result.rawStopReason).toBeUndefined()
    expect(result.diagnostics).toEqual([{ type: INFERRED_STREAM_COMPLETION, timestamp: expect.any(Number) }])
  })

  it.each([
    ['content that mentions the sentinel', textDelta('[DONE]')],
    ['incomplete sentinel', `${textDelta('partial')}data: [DONE]`],
    ['sentinel comment', `${textDelta('partial')}: data: [DONE]\n\n`],
    ['empty response', 'data: [DONE]\n\n'],
    ['provider error', `${textDelta('partial')}${frame({ error: { message: 'fixture upstream failure' } })}data: [DONE]\n\n`],
    ['upstream error with the same wording', `${textDelta('partial')}${frame({ error: { message: 'Stream ended without finish_reason' } })}data: [DONE]\n\n`],
    ['malformed JSON', `${textDelta('partial')}data: {invalid}\n\ndata: [DONE]\n\n`],
  ])('does not recover %s', async (_name, body) => {
    const result = await stream(body).result()
    expect(result.stopReason).toBe('error')
    expect(result.errorMessage).toBeTruthy()
    expect(result.diagnostics).toBeUndefined()
  })

  it.each(['disconnect', 'cancel'] as const)('preserves %s after receiving text', async (action) => {
    const abort = new AbortController()
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const response = stream(new ReadableStream<Uint8Array>({ start: value => controller = value }), { signal: abort.signal })
    controller.enqueue(encoder.encode(textDelta('partial')))
    for await (const event of response) {
      if (event.type === 'text_delta') {
        if (action === 'cancel') {
          abort.abort()
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
          controller.close()
        }
        else {
          controller.error(new Error('fixture connection closed'))
        }
      }
    }
    const result = await response.result()
    expect(result.stopReason).toBe(action === 'cancel' ? 'aborted' : 'error')
    expect(result.diagnostics).toBeUndefined()
  })

  it('leaves the existing provider-specific compatibility policy intact', async () => {
    const result = await provider.stream({ ...model, compat: { supportsFinishReason: false } }, context, {
      apiKey: 'fixture-key',
      fetch: async () => new Response(textDelta('accepted'), { headers: { 'content-type': 'text/event-stream' } }),
    }).result()
    expect(result.stopReason).toBe('stop')
    expect(result.diagnostics).toBeUndefined()
  })

  it.each([
    ['text/html', '<html>private-response</html>', 'unknown'],
    ['text/event-stream', '', 'not_observed'],
  ])('captures %s without recording its body or claiming a cause', async (contentType, body, doneMarker) => {
    await stream(body, { fetch: async () => new Response(body, { headers: { 'content-type': contentType, 'set-cookie': 'private-cookie' } }) }).result()
    const last = diagnostics.at(-1)!
    expect(last).toMatchObject({ event: 'provider.request.failed', providerRequest: { responseObserved: true, status: 200, completion: contentType === 'text/event-stream' ? 'incomplete' : 'unknown', failureStage: contentType === 'text/event-stream' ? 'stream' : 'unknown', doneMarker } })
    expect(JSON.stringify(diagnostics)).not.toMatch(/private|fixture-key|fixture.example/)
  })

  it('isolates concurrent completion evidence and diagnostics for inferred, standard and incomplete streams', async () => {
    const messages = await Promise.all([
      diagnosticContext.run({ operationId: 'operation-a', runId: 'run-a' }, () => stream(`${textDelta('private-answer')}data: [DONE]\n\n`).result()),
      diagnosticContext.run({ operationId: 'operation-b', runId: 'run-b' }, () => stream(`${textDelta('private-answer')}${frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}data: [DONE]\n\n`).result()),
      diagnosticContext.run({ operationId: 'operation-c', runId: 'run-c' }, () => stream(textDelta('private-answer')).result()),
    ])
    expect(messages.map(message => message.stopReason)).toEqual(['stop', 'stop', 'error'])
    const results = diagnostics.filter(record => record.event === 'provider.request.completed')
    expect(results).toHaveLength(2)
    expect(results.find(record => record.runId === 'run-a')).toMatchObject({ operationId: 'operation-a', providerRequest: { completion: 'inferred', doneMarker: 'observed', contentEvents: 1, toolCalls: 0 } })
    expect(results.find(record => record.runId === 'run-b')).toMatchObject({ operationId: 'operation-b', providerRequest: { completion: 'sdk' } })
    const failed = diagnostics.filter(record => record.event === 'provider.request.failed')
    expect(failed).toMatchObject([{ operationId: 'operation-c', runId: 'run-c', providerRequest: { completion: 'incomplete', doneMarker: 'not_observed' } }])
    expect(new Set([...results, ...failed].map(record => record.requestId)).size).toBe(3)
    expect(JSON.stringify(diagnostics)).not.toContain('private-answer')

    const records: unknown[] = []
    const observer = new PiApplicationObserver({ runId: 'run-a', report: record => records.push(applicationDiagnosticSchema.parse(record)) })
    observer.handle({ type: 'turn_start' })
    observer.handle({ type: 'turn_end', message: messages[0]!, toolResults: [] })
    expect(records).toContainEqual(expect.objectContaining({ event: INFERRED_STREAM_COMPLETION, level: 'warn', runId: 'run-a', turnId: 'run-a:1' }))
    expect(JSON.stringify(records)).not.toContain('private-answer')
  })

  it('records a bounded transport code without exposing error text, URL or credentials', async () => {
    await stream('', { fetch: async () => {
      throw new Error('private-key https://private.test/path', { cause: { code: 'ECONNRESET' } })
    } }).result()
    expect(diagnostics.at(-1)).toMatchObject({ providerRequest: { responseObserved: false, transportCode: 'ECONNRESET', failureStage: 'request', completion: 'unknown' } })
    expect(JSON.stringify(diagnostics)).not.toContain('private')
  })

  it('does not classify a payload preparation failure as an interrupted stream', async () => {
    let requests = 0
    const result = await stream('', {
      onPayload: () => { throw new Error('private payload preparation failure') },
      fetch: async () => {
        requests++
        throw new Error('Unexpected request')
      },
    }).result()
    expect(result.stopReason).toBe('error')
    expect(requests).toBe(0)
    expect(diagnostics.at(-1)).toMatchObject({ event: 'provider.request.failed', providerRequest: { responseObserved: false, responseCount: 0, failureStage: 'unknown', completion: 'unknown' } })
    expect(JSON.stringify(diagnostics)).not.toContain('private')
  })

  it.each([
    [400, false, 'MODEL_REQUEST_FAILED'],
    [401, false, 'PROVIDER_AUTHENTICATION_FAILED'],
    [403, false, 'PROVIDER_ACCESS_DENIED'],
    [404, false, 'MODEL_SERVICE_UNREACHABLE'],
    [422, false, 'MODEL_REQUEST_FAILED'],
    [408, true, 'MODEL_REQUEST_TIMED_OUT'],
    [409, true, 'MODEL_REQUEST_FAILED'],
    [425, true, 'MODEL_REQUEST_FAILED'],
    [429, true, 'PROVIDER_RATE_LIMITED'],
    [503, true, 'MODEL_SERVICE_UNAVAILABLE'],
  ] as const)('classifies HTTP %s before matching transient-looking error text', async (status, retryable, code) => {
    const result = await stream('', { fetch: async () => Response.json({ error: { message: 'Provider returned error: server overloaded (private detail)' } }, { status }) }).result()
    expect(result.stopReason).toBe('error')
    expect(isRetryableAssistantError(result)).toBe(retryable)
    expect(normalizeModelRequestFailure(result).code).toBe(code)
    expect(diagnostics.at(-1)).toMatchObject({ event: 'provider.request.failed', providerRequest: { responseObserved: true, status, failureStage: 'http', completion: 'unknown' } })
    expect(JSON.stringify(diagnostics)).not.toContain('private')
  })

  it.each([
    ['CERT_HAS_EXPIRED', 'MODEL_SERVICE_UNREACHABLE', false],
    ['CERT_NOT_YET_VALID', 'MODEL_SERVICE_UNREACHABLE', false],
    ['CERT_REVOKED', 'MODEL_SERVICE_UNREACHABLE', false],
    ['DEPTH_ZERO_SELF_SIGNED_CERT', 'MODEL_SERVICE_UNREACHABLE', false],
    ['SELF_SIGNED_CERT_IN_CHAIN', 'MODEL_SERVICE_UNREACHABLE', false],
    ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'MODEL_SERVICE_UNREACHABLE', false],
    ['UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'MODEL_SERVICE_UNREACHABLE', false],
    ['ERR_TLS_CERT_ALTNAME_INVALID', 'MODEL_SERVICE_UNREACHABLE', false],
    ['CERTIFICATE_VERIFY_FAILED', 'MODEL_SERVICE_UNREACHABLE', false],
    ['ECONNRESET', 'MODEL_SERVICE_UNREACHABLE', true],
    ['UND_ERR_SOCKET', 'MODEL_SERVICE_UNREACHABLE', true],
    ['ETIMEDOUT', 'MODEL_REQUEST_TIMED_OUT', true],
  ] as const)('preserves the structured %s cause through the SDK', async (code, expected, retryable) => {
    const result = await stream('', {
      fetch: async () => {
        throw new TypeError('fetch failed: authentication failed', { cause: Object.assign(new Error('private cause'), { code }) })
      },
    }).result()
    expect(result.stopReason).toBe('error')
    expect(normalizeModelRequestFailure(result).code).toBe(expected)
    expect(isRetryableAssistantError(result)).toBe(retryable)
    expect(diagnostics.at(-1)).toMatchObject({ event: 'provider.request.failed', providerRequest: { responseObserved: false, transportCode: code, failureStage: 'request' } })
    expect(JSON.stringify(result.diagnostics)).not.toContain('private')
    expect(JSON.stringify(diagnostics)).not.toContain('private')
  })

  it('does not retry a quota exhaustion even when the provider returns 429', async () => {
    const result = await stream('', { fetch: async () => Response.json({ error: { message: 'insufficient_quota: rate limit exceeded' } }, { status: 429 }) }).result()
    expect(isRetryableAssistantError(result)).toBe(false)
  })
})
