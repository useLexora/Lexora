import type { ClassifierApi, ClassifierModel, ClassifierResult, Usage } from '@earendil-works/pi-ai'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import type { CodemodeClassifierCapabilityOptions } from '../codemodeClassifierCapability'
import type { BuddySessionExtensionServices } from '../createBuddySessionExtensions'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { CODEMODE_CLASSIFIER_EXTENSION, CODEMODE_CLASSIFIER_TOOL_NAME, createCodemodeClassifierCapability } from '../codemodeClassifierCapability'
import { createBuddySessionExtensions } from '../createBuddySessionExtensions'

const configured = { providerId: 'openrouter', modelId: 'jev' }
const questions = {
  label: { type: 'choice', instructions: 'Classify the item.', criteria: { keep: 'Keep it', drop: 'Drop it' } },
  rank: { type: 'score', instructions: 'Score it.', criteria: ['low', 'high'] },
  ok: { type: 'bool', instructions: 'Is it acceptable?', criteria: { true: 'yes', false: 'no' } },
}
const state = { id: 'item-1', text: 'hello' }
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
      answers: Record<string, unknown>
      usage?: Usage
      responseId?: string
      stopReason: string
      errorMessage?: string
    }
  }>
}

function classifierResult(overrides: Partial<ClassifierResult> = {}): ClassifierResult {
  return {
    api: 'typesafe-system-one',
    provider: 'openrouter',
    model: 'jev',
    answers: { ok: { type: 'bool', probability: 0.8 } },
    stopReason: 'stop',
    timestamp: 1,
    ...overrides,
  }
}

function createHarness(overrides: Partial<CodemodeClassifierCapabilityOptions> & {
  available?: Set<string>
  input?: Array<'text' | 'image'>
  classify?: ReturnType<typeof vi.fn>
} = {}) {
  const available = overrides.available ?? new Set(['openrouter/jev'])
  const input = overrides.input ?? ['text']
  const releases: Array<() => void> = []
  const classify = overrides.classify ?? vi.fn(async (model: { provider: string, id: string }, _context: unknown, options?: { signal?: AbortSignal }) => {
    return await new Promise<ClassifierResult>((resolve, reject) => {
      const finish = () => resolve(classifierResult({ provider: model.provider, model: model.id, usage, responseId: 'gen-1' }))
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
  const resolveClassifierSession = vi.fn(async (selection: { providerId: string, modelId: string }) => {
    if (!available.has(`${selection.providerId}/${selection.modelId}`))
      throw Object.assign(new Error('Lexora provider is unavailable'), { code: 'PROVIDER_UNAVAILABLE' })
    return {
      model: { provider: selection.providerId, id: selection.modelId, input } as ClassifierModel<ClassifierApi>,
      runtime: { classify },
      displayName: selection.modelId,
      input,
    }
  })
  const isClassifierModelAvailable = vi.fn((selection: { providerId: string, modelId: string }) => available.has(`${selection.providerId}/${selection.modelId}`))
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
  const capability = createCodemodeClassifierCapability({
    getCodemodeMode: () => mode,
    getConfiguredModel: () => model,
    classifiers: {
      isClassifierModelAvailable,
      resolveClassifierSession: resolveClassifierSession as unknown as Parameters<typeof createCodemodeClassifierCapability>[0]['classifiers']['resolveClassifierSession'],
    },
    usage: { record },
    runContext,
    ...overrides,
  })
  let tool!: RegisteredTool
  const listeners = new Map<string, Array<() => void>>()
  capability.extension.factory({
    registerTool(registered: RegisteredTool) {
      tool = registered
    },
    on(event: string, handler: () => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), handler])
    },
  } as unknown as ExtensionAPI)
  const disclosed = () => capability.disclosure?.[0]?.available?.({ model: undefined }, CODEMODE_CLASSIFIER_TOOL_NAME) === true
  const call = (parameters: Record<string, unknown> = { state, questions }, signal?: AbortSignal, toolCallId = 'call-1') => tool.execute(toolCallId, parameters, signal)
  return {
    available,
    capability,
    call,
    classify,
    disclosed,
    listeners,
    record,
    releases,
    resolveClassifierSession,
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

describe('codemode classifier capability', () => {
  it('keeps the Pi codemode models bridge disabled', () => {
    const source = readFileSync(new URL('../codemodeExtension.ts', import.meta.url), 'utf8')
    expect(source).toContain('models: false')
  })

  it('stays hidden unless CodeMode is on and the configured model is enabled', () => {
    const harness = createHarness()
    expect(harness.capability.disclosure?.[0]).toMatchObject({
      exposure: 'codemode',
      tools: [{ name: CODEMODE_CLASSIFIER_TOOL_NAME }],
    })
    expect(harness.disclosed()).toBe(true)
    expect(harness.tool.exposure).toBe('codemode')
    expect(harness.tool.name).toBe('lexora_classify')
    expect(harness.tool.label).toBe('Classify')
    expect(harness.tool.outputSchema).toMatchObject({ type: 'object', required: expect.arrayContaining(['provider', 'model', 'answers', 'stopReason']) })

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

  it('refuses to execute when classification is not configured or the model is unavailable', async () => {
    const off = createHarness()
    off.setMode('off')
    await expect(off.call()).resolves.toMatchObject({ structuredContent: { stopReason: 'error', errorMessage: 'CodeMode classification is not available.', answers: {} } })
    expect(off.resolveClassifierSession).not.toHaveBeenCalled()
    expect(off.classify).not.toHaveBeenCalled()

    const missing = createHarness()
    missing.setModel(null)
    await expect(missing.call()).resolves.toMatchObject({ structuredContent: { stopReason: 'error', answers: {} } })
    expect(missing.resolveClassifierSession).not.toHaveBeenCalled()

    const disabled = createHarness()
    disabled.available.clear()
    await expect(disabled.call()).resolves.toMatchObject({ structuredContent: { provider: 'openrouter', model: 'jev', stopReason: 'error', answers: {} } })
    expect(disabled.resolveClassifierSession).not.toHaveBeenCalled()
    expect(disabled.classify).not.toHaveBeenCalled()
  })

  it('classifies with the configured model and returns the structured result', async () => {
    const harness = createHarness()
    const pending = harness.call()
    await vi.waitFor(() => expect(harness.classify).toHaveBeenCalledTimes(1))
    expect(harness.resolveClassifierSession).toHaveBeenCalledWith(configured)
    expect(harness.classify.mock.calls[0]?.[1]).toEqual({ state, questions })
    harness.releases[0]?.()
    const result = await pending
    expect(result.structuredContent).toEqual({
      provider: 'openrouter',
      model: 'jev',
      answers: { ok: { type: 'bool', probability: 0.8 } },
      usage,
      responseId: 'gen-1',
      stopReason: 'stop',
    })
    expect(result.details).toEqual(result.structuredContent)
    expect(JSON.parse(result.content[0]!.text)).toEqual(result.structuredContent)
    expect(harness.capability.classify({ type: 'tool_call', toolCallId: 'call-1', toolName: CODEMODE_CLASSIFIER_TOOL_NAME, input: {} } as never, new AbortController().signal)).toEqual({ access: 'read', paths: [] })
  })

  it('accepts an enabled model override and rejects a disabled one', async () => {
    const harness = createHarness()
    harness.available.add('openai/gpt-6-luna')
    const pending = harness.call({ state, questions, model: { providerId: 'openai', modelId: 'gpt-6-luna' } })
    await vi.waitFor(() => expect(harness.classify).toHaveBeenCalledTimes(1))
    expect(harness.resolveClassifierSession).toHaveBeenCalledWith({ providerId: 'openai', modelId: 'gpt-6-luna' })
    expect(harness.classify.mock.calls[0]?.[0]).toMatchObject({ provider: 'openai', id: 'gpt-6-luna' })
    harness.releases[0]?.()
    await expect(pending).resolves.toMatchObject({ structuredContent: { provider: 'openai', model: 'gpt-6-luna', stopReason: 'stop' } })

    const rejected = await harness.call({ state, questions, model: { providerId: 'openai', modelId: 'disabled' } }, undefined, 'call-2')
    expect(rejected.structuredContent).toMatchObject({
      provider: 'openai',
      model: 'disabled',
      answers: {},
      stopReason: 'error',
      errorMessage: 'Lexora provider is unavailable',
    })
    expect(harness.classify).toHaveBeenCalledTimes(1)
  })

  it('rejects images the model cannot read and forwards them when it can', async () => {
    const textOnly = createHarness()
    const image = { type: 'image' as const, data: 'abc', mimeType: 'image/png' }
    const rejected = await textOnly.call({ state, questions, images: [image] })
    expect(rejected.structuredContent).toEqual({
      provider: 'openrouter',
      model: 'jev',
      answers: {},
      stopReason: 'error',
      errorMessage: 'Selected classifier model does not support image input.',
    })
    expect(textOnly.classify).not.toHaveBeenCalled()

    const visual = createHarness({ input: ['text', 'image'] })
    const pending = visual.call({ state, questions, images: [image] })
    await vi.waitFor(() => expect(visual.classify).toHaveBeenCalledTimes(1))
    expect(visual.classify.mock.calls[0]?.[1]).toEqual({ state, questions, images: [image] })
    visual.releases[0]?.()
    await expect(pending).resolves.toMatchObject({ structuredContent: { stopReason: 'stop' } })
  })

  it('limits classification to four in-flight calls and cancels a queued call', async () => {
    const harness = createHarness()
    const calls = [0, 1, 2, 3].map(index => harness.call({ state, questions }, undefined, `call-${index}`))
    await vi.waitFor(() => expect(harness.classify).toHaveBeenCalledTimes(4))
    const controller = new AbortController()
    const queued = harness.call({ state, questions }, controller.signal, 'call-4')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(harness.classify).toHaveBeenCalledTimes(4)
    controller.abort()
    await expect(queued).resolves.toMatchObject({ structuredContent: { provider: 'openrouter', model: 'jev', stopReason: 'aborted', answers: {} } })
    expect(harness.classify).toHaveBeenCalledTimes(4)

    const followUp = harness.call({ state, questions }, undefined, 'call-5')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(harness.classify).toHaveBeenCalledTimes(4)
    harness.releases[0]?.()
    await vi.waitFor(() => expect(harness.classify).toHaveBeenCalledTimes(5))
    harness.releases.splice(1).forEach(release => release())
    await Promise.all([...calls, followUp])
  })

  it('records tool usage and still returns the answer when accounting fails', async () => {
    const harness = createHarness()
    const pending = harness.call()
    await vi.waitFor(() => expect(harness.classify).toHaveBeenCalledTimes(1))
    harness.releases[0]?.()
    await pending
    expect(harness.record).toHaveBeenCalledWith(expect.objectContaining({
      model: 'jev',
      provider: 'openrouter',
      purpose: 'tool',
      runId: 'run-1',
      sourceEntryId: 'codemode:classify:call-1',
      usage,
    }))

    harness.record.mockRejectedValueOnce(new Error('usage store failed'))
    const again = harness.call({ state, questions }, undefined, 'call-2')
    await vi.waitFor(() => expect(harness.classify).toHaveBeenCalledTimes(2))
    harness.releases.at(-1)?.()
    await expect(again).resolves.toMatchObject({ structuredContent: { stopReason: 'stop' } })

    harness.runContext.current = null
    const unscoped = harness.call({ state, questions }, undefined, 'call-3')
    await vi.waitFor(() => expect(harness.classify).toHaveBeenCalledTimes(3))
    harness.releases.at(-1)?.()
    await unscoped
    expect(harness.record).toHaveBeenCalledTimes(2)
  })

  it('revalidates model availability after waiting in the concurrency queue', async () => {
    const harness = createHarness({ maxConcurrency: 1 })
    const first = harness.call({ state, questions }, undefined, 'call-1')
    await vi.waitFor(() => expect(harness.classify).toHaveBeenCalledTimes(1))

    const queued = harness.call({ state, questions }, undefined, 'call-2')
    // Disable the configured model while call-2 is queued.
    harness.available.delete('openrouter/jev')
    harness.releases[0]?.()

    await expect(first).resolves.toMatchObject({ structuredContent: { stopReason: 'stop' } })
    await expect(queued).resolves.toMatchObject({
      structuredContent: {
        stopReason: 'error',
        errorMessage: 'CodeMode classification is not available.',
        answers: {},
      },
    })
    expect(harness.classify).toHaveBeenCalledTimes(1)
  })

  it('rejects an invalid question without calling the model', async () => {
    const harness = createHarness()
    const result = await harness.call({ state, questions: { rank: { type: 'score', instructions: 'Score it.', criteria: ['only'] } } })
    expect(result.structuredContent).toMatchObject({ stopReason: 'error', answers: {}, errorMessage: expect.stringContaining('at least 2') })
    expect(harness.resolveClassifierSession).not.toHaveBeenCalled()
    expect(harness.classify).not.toHaveBeenCalled()
  })

  it('publishes the tool only while the session configuration is available', async () => {
    const extensions = await createBuddySessionExtensions({
      canonicalRoot: '/tmp',
      conversationId: 'classifier-conversation',
      approvalPolicy: 'manual',
      executionProfile: 'read_only',
      grants: [],
      services: {
        codemodeWorkers: { acquire: async () => () => {} },
        classifiers: {
          isClassifierModelAvailable: (selection: { providerId: string, modelId: string }) => selection.providerId === 'openrouter' && selection.modelId === 'jev',
          resolveClassifierSession: async () => {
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
      const extension = extensions.inProcessExtensions.find(item => item.name === CODEMODE_CLASSIFIER_EXTENSION)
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
      extensions.setCodemodeClassifierModel(configured)
      publish()
      expect(exposures.at(-1)).toBe('codemode')
      extensions.setCodemodeClassifierModel(null)
      publish()
      expect(exposures.at(-1)).toBe('hidden')
    }
    finally {
      await extensions.dispose()
    }
  })
})
