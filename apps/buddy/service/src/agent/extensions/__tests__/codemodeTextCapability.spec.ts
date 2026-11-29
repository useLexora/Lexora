import type { AssistantMessage, Usage } from '@earendil-works/pi-ai'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import type { CodemodeTextCapabilityOptions } from '../codemodeTextCapability'
import type { BuddySessionExtensionServices } from '../createBuddySessionExtensions'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { CODEMODE_TEXT_EXTENSION, CODEMODE_TEXT_TOOL_NAME, createCodemodeTextCapability } from '../codemodeTextCapability'
import { createBuddySessionExtensions } from '../createBuddySessionExtensions'

const configured = { providerId: 'openrouter', modelId: 'jev' }
const usage: Usage = {
  input: 3,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 4,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

interface RegisteredTool {
  name: string
  label: string
  description: string
  exposure?: string
  parameters: unknown
  outputSchema?: unknown
  execute: (toolCallId: string, parameters: Record<string, unknown>, signal?: AbortSignal) => Promise<{
    content: Array<{ type: string, text: string }>
    details: unknown
    structuredContent: {
      provider: string
      model: string
      text: string
      usage?: Usage
      stopReason: string
      errorMessage?: string
    }
  }>
}

function assistantResult(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant',
    api: 'openai-completions',
    provider: 'openrouter',
    model: 'jev',
    content: [
      { type: 'thinking', thinking: 'hidden' },
      { type: 'text', text: 'hello' },
      { type: 'text', text: ' world' },
    ],
    stopReason: 'stop',
    timestamp: 1,
    usage,
    ...overrides,
  }
}

function createHarness(overrides: Partial<CodemodeTextCapabilityOptions> & {
  available?: Set<string>
  completeSimple?: ReturnType<typeof vi.fn>
  sessionModel?: Record<string, unknown>
} = {}) {
  const available = overrides.available ?? new Set(['openrouter/jev'])
  const releases: Array<() => void> = []
  const completeSimple = overrides.completeSimple ?? vi.fn(async (model: { provider: string, id: string }, _context: unknown, options?: { signal?: AbortSignal }) => {
    return await new Promise<AssistantMessage>((resolve, reject) => {
      const finish = () => resolve(assistantResult({ provider: model.provider, model: model.id, usage }))
      const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      if (options?.signal?.aborted) {
        onAbort()
        return
      }
      options?.signal?.addEventListener('abort', onAbort, { once: true })
      releases.push(() => {
        options?.signal?.removeEventListener('abort', onAbort)
        finish()
      })
    })
  })
  const resolveSession = vi.fn(async (selection: { providerId: string, modelId: string }) => {
    if (!available.has(`${selection.providerId}/${selection.modelId}`))
      throw Object.assign(new Error('Lexora provider is unavailable'), { code: 'PROVIDER_UNAVAILABLE' })
    return {
      model: overrides.sessionModel ?? { provider: selection.providerId, id: selection.modelId },
      runtime: { completeSimple },
    }
  })
  const isChatModelAvailable = vi.fn((selection: { providerId: string, modelId: string }) => available.has(`${selection.providerId}/${selection.modelId}`))
  const record = vi.fn(async () => null)
  let mode: 'off' | 'on' | 'only' = 'on'
  let model: { providerId: string, modelId: string } | null = configured
  const runContext: {
    current: {
      runId: string
      signal: AbortSignal
      flushProjectedEvents: () => Promise<void>
      onToolExecutionAuthorized: () => Promise<void>
    } | null
  } = {
    current: {
      runId: 'run-1',
      signal: new AbortController().signal,
      flushProjectedEvents: async () => {},
      onToolExecutionAuthorized: async () => {},
    },
  }
  const capability = createCodemodeTextCapability({
    getCodemodeMode: () => mode,
    getConfiguredModel: () => model,
    textModels: {
      isChatModelAvailable,
      resolveSession: resolveSession as unknown as Parameters<typeof createCodemodeTextCapability>[0]['textModels']['resolveSession'],
    },
    usage: { record },
    runContext,
    ...overrides,
  })
  let tool!: RegisteredTool
  capability.extension.factory({
    registerTool(registered: RegisteredTool) {
      tool = registered
    },
    on() {},
  } as unknown as ExtensionAPI)
  const disclosed = () => capability.disclosure?.[0]?.available?.({ model: undefined }, CODEMODE_TEXT_TOOL_NAME) === true
  const call = (parameters: Record<string, unknown> = { prompt: 'Say hello' }, signal?: AbortSignal, toolCallId = 'call-1') => tool.execute(toolCallId, parameters, signal)
  return {
    available,
    capability,
    call,
    completeSimple,
    disclosed,
    record,
    releases,
    resolveSession,
    runContext,
    setMode: (next: typeof mode) => {
      mode = next
    },
    setModel: (next: typeof model) => {
      model = next
    },
    tool,
  }
}

describe('codemode text capability', () => {
  it('keeps the Pi codemode models bridge disabled', () => {
    const source = readFileSync(new URL('../codemodeExtension.ts', import.meta.url), 'utf8')
    expect(source).toContain('models: false')
  })

  it('stays hidden unless CodeMode is on and the configured model is enabled', () => {
    const harness = createHarness()
    expect(harness.capability.disclosure?.[0]).toMatchObject({
      exposure: 'codemode',
      tools: [{ name: CODEMODE_TEXT_TOOL_NAME }],
    })
    expect(harness.disclosed()).toBe(true)
    expect(harness.tool.exposure).toBe('codemode')
    expect(harness.tool.name).toBe('lexora_generate_text')
    expect(harness.tool.label).toBe('Generate text')
    expect(harness.tool.outputSchema).toMatchObject({ type: 'object', required: expect.arrayContaining(['provider', 'model', 'text', 'stopReason']) })

    harness.setMode('off')
    expect(harness.disclosed()).toBe(false)
    harness.setMode('only')
    expect(harness.disclosed()).toBe(true)
    harness.setModel(null)
    expect(harness.disclosed()).toBe(false)
    harness.setModel(configured)
    harness.available.delete('openrouter/jev')
    expect(harness.disclosed()).toBe(false)
  })

  it('refuses to execute when text generation is not configured, the prompt is empty, or the model is unavailable', async () => {
    const off = createHarness()
    off.setMode('off')
    await expect(off.call()).resolves.toMatchObject({ structuredContent: { stopReason: 'error', errorMessage: 'CodeMode text generation is not available.', text: '' } })
    expect(off.resolveSession).not.toHaveBeenCalled()
    expect(off.completeSimple).not.toHaveBeenCalled()

    const missing = createHarness()
    missing.setModel(null)
    await expect(missing.call()).resolves.toMatchObject({ structuredContent: { stopReason: 'error', text: '' } })
    expect(missing.resolveSession).not.toHaveBeenCalled()

    const disabled = createHarness()
    disabled.available.clear()
    await expect(disabled.call()).resolves.toMatchObject({ structuredContent: { provider: 'openrouter', model: 'jev', stopReason: 'error', text: '' } })
    expect(disabled.resolveSession).not.toHaveBeenCalled()
    expect(disabled.completeSimple).not.toHaveBeenCalled()

    const blank = createHarness()
    await expect(blank.call({ prompt: '   ' })).resolves.toMatchObject({ structuredContent: { stopReason: 'error', text: '', errorMessage: 'prompt must not be empty.' } })
    expect(blank.resolveSession).not.toHaveBeenCalled()
    expect(blank.completeSimple).not.toHaveBeenCalled()
  })

  it('generates text without requesting reasoning and returns the extracted text', async () => {
    const harness = createHarness()
    const pending = harness.call({ prompt: 'Say hello', system: 'Be brief', maxTokens: 32 })
    await vi.waitFor(() => expect(harness.completeSimple).toHaveBeenCalledTimes(1))
    expect(harness.resolveSession).toHaveBeenCalledWith({
      providerId: 'openrouter',
      modelId: 'jev',
      contextWindow: null,
      maxTokens: null,
    })
    const [model, context, options] = harness.completeSimple.mock.calls[0]!
    expect(model).toMatchObject({ provider: 'openrouter', id: 'jev' })
    expect(context).toEqual({
      systemPrompt: 'Be brief',
      messages: [{ role: 'user', content: 'Say hello', timestamp: expect.any(Number) }],
    })
    expect(options).toEqual({ signal: undefined, maxTokens: 32, cacheRetention: 'none' })
    expect(options).not.toHaveProperty('reasoning')
    harness.releases[0]?.()
    const result = await pending
    expect(result.structuredContent).toEqual({
      provider: 'openrouter',
      model: 'jev',
      text: 'hello world',
      usage,
      stopReason: 'stop',
    })
    expect(result.details).toEqual(result.structuredContent)
    expect(JSON.parse(result.content[0]!.text)).toEqual(result.structuredContent)
    expect(harness.capability.classify({ type: 'tool_call', toolCallId: 'call-1', toolName: CODEMODE_TEXT_TOOL_NAME, input: {} } as never, new AbortController().signal)).toEqual({ access: 'read', paths: [] })

    const plain = harness.call({ prompt: 'Only prompt' }, undefined, 'call-2')
    await vi.waitFor(() => expect(harness.completeSimple).toHaveBeenCalledTimes(2))
    expect(harness.completeSimple.mock.calls[1]?.[1]).toEqual({
      messages: [{ role: 'user', content: 'Only prompt', timestamp: expect.any(Number) }],
    })
    expect(harness.completeSimple.mock.calls[1]?.[2]).toEqual({ signal: undefined, cacheRetention: 'none' })
    expect(harness.completeSimple.mock.calls[1]?.[2]).not.toHaveProperty('reasoning')
    harness.releases.at(-1)?.()
    await expect(plain).resolves.toMatchObject({ structuredContent: { text: 'hello world', stopReason: 'stop' } })
  })

  it('sends images and files only when the selected model supports them', async () => {
    const capable = createHarness({
      sessionModel: {
        provider: 'openrouter',
        id: 'jev',
        api: 'openai-completions',
        baseUrl: 'https://example.test/v1',
        input: ['text', 'image'],
        pdfInput: true,
        audioInput: true,
      },
    })
    const pending = capable.call({
      prompt: 'Describe these.',
      images: [{ type: 'image', data: 'abc', mimeType: 'image/png' }],
      files: [{ name: 'page.pdf', data: 'JVBERi0=', mimeType: 'application/pdf' }],
    })
    await vi.waitFor(() => expect(capable.completeSimple).toHaveBeenCalledTimes(1))
    const [, context, options] = capable.completeSimple.mock.calls[0]!
    const content = context.messages[0].content
    expect(content[0]).toEqual({ type: 'text', text: 'Describe these.' })
    expect(content[1]).toEqual({ type: 'image', data: 'abc', mimeType: 'image/png' })
    expect(content[2].text).toMatch(/^buddy-file:/)
    const payload = {
      messages: [{ role: 'user', content: [{ type: 'text', text: content[2].text }] }],
    }
    expect(await options.onPayload(payload, capable.completeSimple.mock.calls[0]![0])).toMatchObject({
      messages: [{ content: [{ type: 'file', file: { filename: 'page.pdf' } }] }],
    })
    capable.releases[0]?.()
    await expect(pending).resolves.toMatchObject({ structuredContent: { stopReason: 'stop' } })

    const textOnly = createHarness()
    await expect(textOnly.call({
      prompt: 'Describe this.',
      images: [{ type: 'image', data: 'abc', mimeType: 'image/png' }],
    }, undefined, 'call-image')).resolves.toMatchObject({
      structuredContent: { stopReason: 'error', errorMessage: 'Selected text model does not support image input.' },
    })
    await expect(textOnly.call({
      prompt: 'Read this.',
      files: [{ name: 'page.pdf', data: 'JVBERi0=', mimeType: 'application/pdf' }],
    }, undefined, 'call-file')).resolves.toMatchObject({
      structuredContent: { stopReason: 'error', errorMessage: 'Selected text model does not support this file input.' },
    })
    expect(textOnly.completeSimple).not.toHaveBeenCalled()
  })

  it('accepts an enabled model override and rejects a disabled one through resolveSession', async () => {
    const harness = createHarness()
    harness.available.add('openai/gpt-6-luna')
    const pending = harness.call({ prompt: 'hi', model: { providerId: 'openai', modelId: 'gpt-6-luna' } })
    await vi.waitFor(() => expect(harness.completeSimple).toHaveBeenCalledTimes(1))
    expect(harness.resolveSession).toHaveBeenCalledWith({
      providerId: 'openai',
      modelId: 'gpt-6-luna',
      contextWindow: null,
      maxTokens: null,
    })
    expect(harness.completeSimple.mock.calls[0]?.[0]).toMatchObject({ provider: 'openai', id: 'gpt-6-luna' })
    harness.releases[0]?.()
    await expect(pending).resolves.toMatchObject({ structuredContent: { provider: 'openai', model: 'gpt-6-luna', stopReason: 'stop' } })

    const rejected = await harness.call({ prompt: 'hi', model: { providerId: 'openai', modelId: 'disabled' } }, undefined, 'call-2')
    expect(rejected.structuredContent).toMatchObject({
      provider: 'openai',
      model: 'disabled',
      text: '',
      stopReason: 'error',
      errorMessage: 'Lexora provider is unavailable',
    })
    expect(harness.completeSimple).toHaveBeenCalledTimes(1)
  })

  it('limits generation to four in-flight calls and cancels a queued call', async () => {
    const harness = createHarness()
    const calls = [0, 1, 2, 3].map(index => harness.call({ prompt: 'Say hello' }, undefined, `call-${index}`))
    await vi.waitFor(() => expect(harness.completeSimple).toHaveBeenCalledTimes(4))
    const controller = new AbortController()
    const queued = harness.call({ prompt: 'Say hello' }, controller.signal, 'call-4')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(harness.completeSimple).toHaveBeenCalledTimes(4)
    controller.abort()
    await expect(queued).resolves.toMatchObject({ structuredContent: { provider: 'openrouter', model: 'jev', stopReason: 'aborted', text: '' } })
    expect(harness.completeSimple).toHaveBeenCalledTimes(4)

    const followUp = harness.call({ prompt: 'Say hello' }, undefined, 'call-5')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(harness.completeSimple).toHaveBeenCalledTimes(4)
    harness.releases[0]?.()
    await vi.waitFor(() => expect(harness.completeSimple).toHaveBeenCalledTimes(5))
    harness.releases.splice(1).forEach(release => release())
    await Promise.all([...calls, followUp])
  })

  it('revalidates model availability after waiting in the concurrency queue', async () => {
    const harness = createHarness({ maxConcurrency: 1 })
    const first = harness.call({ prompt: 'Say hello' }, undefined, 'call-1')
    await vi.waitFor(() => expect(harness.completeSimple).toHaveBeenCalledTimes(1))

    const queued = harness.call({ prompt: 'Say hello' }, undefined, 'call-2')
    harness.available.delete('openrouter/jev')
    harness.releases[0]?.()

    await expect(first).resolves.toMatchObject({ structuredContent: { stopReason: 'stop' } })
    await expect(queued).resolves.toMatchObject({
      structuredContent: {
        stopReason: 'error',
        errorMessage: 'CodeMode text generation is not available.',
        text: '',
      },
    })
    expect(harness.completeSimple).toHaveBeenCalledTimes(1)
    expect(harness.resolveSession).toHaveBeenCalledTimes(1)
  })

  it('returns length and provider failures as structured results', async () => {
    const length = createHarness({
      completeSimple: vi.fn(async () => assistantResult({
        stopReason: 'length',
        content: [{ type: 'text', text: 'partial answer' }],
      })),
    })
    await expect(length.call({ prompt: 'write a lot' })).resolves.toMatchObject({
      structuredContent: { stopReason: 'length', text: 'partial answer', provider: 'openrouter', model: 'jev' },
    })

    const failed = createHarness({
      completeSimple: vi.fn(async () => assistantResult({
        stopReason: 'error',
        content: [],
        errorMessage: 'provider exploded',
      })),
    })
    await expect(failed.call({ prompt: 'hi' })).resolves.toMatchObject({
      structuredContent: { stopReason: 'error', text: '', errorMessage: 'provider exploded' },
    })

    const thrown = createHarness({
      completeSimple: vi.fn(async () => {
        throw new Error('network down')
      }),
    })
    await expect(thrown.call({ prompt: 'hi' })).resolves.toMatchObject({
      structuredContent: { stopReason: 'error', text: '', errorMessage: 'network down' },
    })

    const toolUse = createHarness({
      completeSimple: vi.fn(async () => assistantResult({
        stopReason: 'toolUse',
        content: [{ type: 'text', text: 'calling' }],
      })),
    })
    const unexpected = await toolUse.call({ prompt: 'hi' })
    expect(unexpected.structuredContent.stopReason).toBe('error')
    expect(unexpected.structuredContent.text).toBe('calling')
    expect(unexpected.structuredContent.errorMessage).toContain('toolUse')
  })

  it('records tool usage and still returns the text when accounting fails', async () => {
    const harness = createHarness()
    const pending = harness.call()
    await vi.waitFor(() => expect(harness.completeSimple).toHaveBeenCalledTimes(1))
    harness.releases[0]?.()
    await pending
    expect(harness.record).toHaveBeenCalledWith(expect.objectContaining({
      model: 'jev',
      provider: 'openrouter',
      purpose: 'tool',
      runId: 'run-1',
      sourceEntryId: 'codemode:text:call-1',
      usage,
    }))

    harness.record.mockRejectedValueOnce(new Error('usage store failed'))
    const again = harness.call({ prompt: 'Say hello' }, undefined, 'call-2')
    await vi.waitFor(() => expect(harness.completeSimple).toHaveBeenCalledTimes(2))
    harness.releases.at(-1)?.()
    await expect(again).resolves.toMatchObject({ structuredContent: { stopReason: 'stop', text: 'hello world' } })

    harness.runContext.current = null
    const unscoped = harness.call({ prompt: 'Say hello' }, undefined, 'call-3')
    await vi.waitFor(() => expect(harness.completeSimple).toHaveBeenCalledTimes(3))
    harness.releases.at(-1)?.()
    await unscoped
    expect(harness.record).toHaveBeenCalledTimes(2)
  })

  it('publishes the tool only while the session text model is available', async () => {
    const extensions = await createBuddySessionExtensions({
      canonicalRoot: '/tmp',
      conversationId: 'text-conversation',
      approvalPolicy: 'manual',
      executionProfile: 'read_only',
      grants: [],
      services: {
        codemodeWorkers: { acquire: async () => () => {} },
        textModels: {
          isChatModelAvailable: (selection: { providerId: string, modelId: string }) => selection.providerId === 'openrouter' && selection.modelId === 'jev',
          resolveSession: async () => {
            throw new Error('not called')
          },
        },
        usage: { record: async () => null },
        approvalService: { request: async () => ({ approvalId: 'approval-1', decision: 'approved_once' }) },
        attachmentService: {},
        changeCaptureService: { beginInvocation: async () => ({ invocationId: 'invocation-1', runId: 'run-1' }), finishInvocation: async () => ({ complete: true }), markPartial: async () => {} },
        fileResources: {},
        mutations: {},
        createCapabilities: async () => [],
        directoryGrants: { assertCurrent() {}, grant: async () => { throw new Error('unexpected grant') } },
      } as unknown as BuddySessionExtensionServices,
      sessionMode: 'interactive',
      signal: new AbortController().signal,
      spaceId: null,
    })
    try {
      const extension = extensions.inProcessExtensions.find(item => item.name === CODEMODE_TEXT_EXTENSION)
      expect(extension).toBeDefined()
      const exposures: string[] = []
      const publish = () => extension!.factory({
        registerTool(tool: { exposure?: string }) {
          exposures.push(tool.exposure ?? '')
        },
        on() {},
      } as unknown as ExtensionAPI)
      publish()
      expect(exposures.at(-1)).toBe('hidden')
      extensions.setCodemodeMode('on')
      extensions.setCodemodeTextModel(configured)
      publish()
      expect(exposures.at(-1)).toBe('codemode')
      extensions.setCodemodeTextModel(null)
      publish()
      expect(exposures.at(-1)).toBe('hidden')
      extensions.setCodemodeTextModel({ providerId: 'openai', modelId: 'missing' })
      publish()
      expect(exposures.at(-1)).toBe('hidden')
    }
    finally {
      await extensions.dispose()
    }
  })
})
