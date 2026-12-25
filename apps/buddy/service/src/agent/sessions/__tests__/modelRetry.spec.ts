import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai'
import type { ModelRetryLimit } from '../../../../../shared/runtime/runtimePreferences'
import type { BuddyExtensionRunContextStore } from '../../extensions/BuddyExtensionRunContext'
import type { BuddyInProcessExtension } from '../../extensions/BuddyInProcessExtension'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAssistantMessageEventStream, InMemoryCredentialStore } from '@earendil-works/pi-ai'
import { AgentSession, ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_RUNTIME_PREFERENCES } from '../../../../../shared/runtime/runtimePreferences'
import { createModelSwitchExtension } from '../../extensions/modelSwitchExtension'
import { getNativeJournal, NativeSessionManager } from '../../native/manager'
import { createReusableBuddySession } from '../createReusableBuddySession'
import { createIsolatedBuddySession } from './isolatedBuddySession'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse())
    await cleanup()
})

describe('model retry policy', () => {
  it('uses the same native controller for persistence, retries and settlement', async () => {
    let attempts = 0
    const { session, activate, reusable } = await createFixture(() => ++attempts === 1 ? '503 service unavailable' : undefined)
    expect(session).not.toBeInstanceOf(AgentSession)
    expect(session.sessionManager).not.toBeInstanceOf(SessionManager)
    const driver = getNativeJournal(session.sessionManager)!.driver
    const states: unknown[] = []
    const release = await activate(1)
    const unsubscribe = session.subscribe((event) => {
      if (event.type === 'auto_retry_start' || event.type === 'agent_settled')
        states.push([event.type, driver.active, driver.attempt, driver.settling])
    })
    try {
      await reusable.prompt('Recover one request')
      expect(states).toEqual([['auto_retry_start', true, 1, false], ['agent_settled', false, 0, true]])
      expect(driver.active || driver.settling).toBe(false)
      const live = session.sessionManager
      const recovered = NativeSessionManager.snapshot(live.getSessionFile()!)
      expect(recovered.getEntries()).toEqual(live.getEntries())
      const replies = recovered.buildSessionContext().messages.filter(message => message.role === 'assistant')
      expect(replies).toMatchObject([{ stopReason: 'stop' }])
    }
    finally {
      unsubscribe()
      release()
    }
  })

  it('prepares the smaller model context and honors another switch during compaction', async () => {
    const compactedModels: string[] = []
    const fixture = await createFixture(() => undefined, [], true, () => {
      compactedModels.push(fixture.session.model!.id)
      fixture.selectFirstModel()
    })
    const first = createAssistantMessageEventStream()
    const started = Promise.withResolvers<void>()
    const requests: { model: string, context: string }[] = []
    const toolModels: string[] = []
    fixture.session.subscribe((event) => {
      if (event.type === 'tool_execution_start')
        toolModels.push(fixture.runContext.current!.requestModel!.modelId)
    })
    vi.spyOn(fixture.runtime, 'streamSimple').mockImplementation((model, context) => {
      requests.push({ model: model.id, context: JSON.stringify(context.messages) })
      if (requests.length === 1) {
        started.resolve()
        return first
      }
      if (requests.length === 2) {
        const stream = createAssistantMessageEventStream()
        void response(model).result().then(message => stream.push({ type: 'done', reason: 'toolUse', message: { ...message, stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'inspect-again', name: 'ls', arguments: { path: '.' } }] } }))
        return stream
      }
      return response(model)
    })
    const release = await fixture.activate(0)
    const prompt = fixture.reusable.prompt('Inspect the current directory and preserve the task context')
    await started.promise
    expect(fixture.runContext.current?.requestModel?.modelId).toBe(fixture.models[0]!.id)
    fixture.selectNextModel()
    expect(fixture.runContext.current?.requestModel?.modelId).toBe(fixture.models[0]!.id)
    const original = await response(fixture.models[0]!).result()
    first.push({ type: 'done', reason: 'toolUse', message: { ...original, stopReason: 'toolUse', usage: { ...original.usage, input: 20_000, totalTokens: 20_000 }, content: [{ type: 'toolCall', id: 'inspect', name: 'ls', arguments: { path: '.' } }] } })
    await prompt
    expect(compactedModels).toEqual([fixture.models[1]!.id])
    expect(requests.map(request => request.model)).toEqual([fixture.models[0]!.id, fixture.models[1]!.id, fixture.models[0]!.id])
    expect(requests[1]!.context).toContain('Preserved task context before switching models')
    expect(toolModels).toEqual([fixture.models[0]!.id, fixture.models[1]!.id])
    expect(fixture.session.messages.at(-1)).toMatchObject({ model: requests.at(-1)!.model, stopReason: 'stop' })
    expect(fixture.session.sessionManager.getEntries().filter(entry => entry.type === 'message' && entry.message.role === 'user')).toHaveLength(1)
    release()
  })

  it.each(['idle', 'retry'] as const)('compacts with the selected smaller model before the first %s request', async (mode) => {
    const compactedModels: string[] = []
    const fixture = await createFixture(() => undefined, [], true, () => compactedModels.push(fixture.session.model!.id))
    const requests: { model: string, context: string }[] = []
    vi.spyOn(fixture.runtime, 'streamSimple').mockImplementation((model, context) => {
      requests.push({ model: model.id, context: JSON.stringify(context.messages) })
      if (mode === 'retry' && requests.length === 2)
        return response(model, '503 service unavailable')
      if (requests.length === 1) {
        const stream = createAssistantMessageEventStream()
        void response(model).result().then(message => stream.push({ type: 'done', reason: 'stop', message: { ...message, usage: { ...message.usage, input: 20_000, totalTokens: 20_000 } } }))
        return stream
      }
      return response(model)
    })
    const release = await fixture.activate(2)
    await fixture.reusable.prompt('Retain this task context for a smaller model later. '.repeat(2_000))
    expect(compactedModels).toEqual([])
    if (mode === 'idle') {
      fixture.selectNextModel()
      await fixture.reusable.prompt('Continue the task after switching')
    }
    else {
      const waiting = Promise.withResolvers<void>()
      fixture.session.subscribe(event => event.type === 'auto_retry_start' && waiting.resolve())
      fixture.session.settingsManager.applyOverrides({ retry: { baseDelayMs: 60_000 } })
      const prompt = fixture.reusable.prompt('Continue the task after switching')
      await waiting.promise
      fixture.selectNextModel()
      await prompt
    }
    expect(compactedModels).toEqual([fixture.models[1]!.id])
    expect(requests.map(request => request.model)).toEqual([...Array.from({ length: mode === 'retry' ? 2 : 1 }, () => fixture.models[0]!.id), fixture.models[1]!.id])
    expect(requests.at(-1)!.context).toContain('Preserved task context before switching models')
    expect(fixture.session.messages.at(-1)).toMatchObject({ model: fixture.models[1]!.id, stopReason: 'stop' })
    const entries = fixture.session.sessionManager.getEntries()
    expect(entries.filter(entry => entry.type === 'message' && entry.message.role === 'user')).toHaveLength(2)
    if (mode === 'retry')
      expect(entries.some(entry => entry.type === 'message' && entry.message.role === 'assistant' && entry.message.model === fixture.models[0]!.id && entry.message.stopReason === 'error')).toBe(true)
    release()
  })

  it('preserves the remaining retry budget and progress after switching models', async () => {
    const requests: string[] = []
    const fixture = await createFixture((model) => {
      requests.push(model.id)
      return '503 service unavailable'
    }, [], true)
    const release = await fixture.activate(2)
    const waiting = Promise.withResolvers<void>()
    const attempts: number[] = []
    fixture.reusable.subscribe((event) => {
      if (event.type === 'auto_retry_start') {
        attempts.push(event.attempt)
        expect(event.maxAttempts).toBe(2)
        waiting.resolve()
      }
    })
    const prompt = fixture.reusable.prompt('Keep the retry budget')
    await waiting.promise
    fixture.selectNextModel()
    await prompt
    expect(requests).toEqual([fixture.models[0]!.id, fixture.models[1]!.id, fixture.models[1]!.id])
    expect(attempts).toEqual([1, 2])
    release()
  })
  it('restores the finite retry budget for the next tool step after switching models', async () => {
    const fixture = await createFixture(() => undefined, [], true)
    const limit = 2
    const requests: string[] = []
    vi.spyOn(fixture.runtime, 'streamSimple').mockImplementation((model) => {
      requests.push(model.id)
      if (requests.length === 2) {
        const stream = createAssistantMessageEventStream()
        void response(model).result().then(message => stream.push({ type: 'done', reason: 'toolUse', message: { ...message, stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'inspect', name: 'ls', arguments: { path: '.' } }] } }))
        return stream
      }
      return response(model, requests.length <= limit + 2 ? '503 service unavailable' : undefined)
    })
    const release = await fixture.activate(limit)
    const waiting = Promise.withResolvers<void>()
    const attempts: number[] = []
    fixture.reusable.subscribe((event) => {
      if (event.type === 'auto_retry_start') {
        attempts.push(event.attempt)
        waiting.resolve()
      }
    })
    const prompt = fixture.reusable.prompt('Retry each tool step independently')
    await waiting.promise
    fixture.selectNextModel()
    await prompt
    expect(requests).toEqual([fixture.models[0]!.id, ...Array.from({ length: limit + 2 }, () => fixture.models[1]!.id)])
    expect(attempts).toEqual([1, ...Array.from({ length: limit }, (_, index) => index + 1)])
    expect(fixture.session.messages.at(-1)).toMatchObject({ model: fixture.models[1]!.id, stopReason: 'stop' })
    release()
  })

  it('retries interrupted output without dispatching unfinished calls or replaying completed tools', async () => {
    const fixture = await createFixture(() => undefined)
    const executed: string[] = []
    const inputs: string[] = []
    const call = { type: 'toolCall' as const, id: 'completed-call', name: 'ls', arguments: { path: '.' } }
    fixture.session.subscribe((event) => {
      if (event.type === 'tool_execution_start')
        executed.push(event.toolCallId)
    })
    vi.spyOn(fixture.runtime, 'streamSimple').mockImplementation((model, context) => {
      inputs.push(JSON.stringify(context.messages))
      if (inputs.length === 1) {
        const stream = createAssistantMessageEventStream()
        void response(model).result().then(message => stream.push({ type: 'done', reason: 'toolUse', message: { ...message, stopReason: 'toolUse', content: [call] } }))
        return stream
      }
      if (inputs.length === 2) {
        return response(model, 'terminated: other side closed (UND_ERR_SOCKET)', [
          { type: 'text', text: 'discarded draft' },
          { ...call, id: 'unfinished-call' },
        ])
      }
      return response(model)
    })
    const release = await fixture.activate(1)
    await fixture.reusable.prompt('Inspect once and summarize')
    expect(inputs).toHaveLength(3)
    expect(inputs[2]).toContain('completed-call')
    expect(inputs[2]).toContain('toolResult')
    expect(inputs[2]).not.toMatch(/discarded draft|unfinished-call/)
    expect(executed).toEqual(['completed-call'])
    expect(fixture.session.messages.at(-1)).toMatchObject({ stopReason: 'stop', content: [{ text: 'Recovered' }] })
    const journal = fixture.session.sessionManager.getEntries().filter(entry => entry.type === 'message')
    expect(journal.filter(entry => entry.message.role === 'user')).toHaveLength(1)
    expect(journal.filter(entry => entry.message.role === 'toolResult')).toMatchObject([
      { message: { toolCallId: 'completed-call', isError: false } },
    ])
    expect(journal.some(entry => entry.message.role === 'assistant' && entry.message.stopReason === 'error')).toBe(true)
    release()
  })

  it.each([0, 2])('preserves the last partial answer when %i retries are exhausted', async (limit) => {
    let requests = 0
    const fixture = await createFixture(() => undefined)
    vi.spyOn(fixture.runtime, 'streamSimple').mockImplementation(model => response(model, 'terminated: other side closed (UND_ERR_SOCKET)', [{ type: 'text', text: `attempt ${++requests}` }]))
    const release = await fixture.activate(limit)
    await fixture.reusable.prompt('Keep partial progress')
    expect(requests).toBe(limit + 1)
    expect(fixture.session.messages.at(-1)).toMatchObject({ stopReason: 'error', content: [{ text: `attempt ${limit + 1}` }] })
    release()
  })

  it.each([0, 2, 'unlimited'] as const)('executes the %s budget without duplicating the user input', async (limit) => {
    let requests = 0
    const failures = ['Unable to forward upstream stream', 'The service is temporarily unavailable', 'The upstream provider returned an error']
    const fixture = await createFixture(() => ++requests <= 5 ? failures[(requests - 1) % failures.length] : undefined)
    const release = await fixture.activate(limit)
    await fixture.reusable.prompt('Retry the model request')
    expect(requests).toBe(limit === 'unlimited' ? 6 : limit + 1)
    expect(fixture.session.messages.at(-1)).toMatchObject({ stopReason: limit === 'unlimited' ? 'stop' : 'error' })
    expect(fixture.session.sessionManager.getEntries().filter(entry => entry.type === 'message' && entry.message.role === 'user')).toHaveLength(1)
    release()
  })

  it.each(['401 invalid api key', '429 insufficient_quota', '400 server_error'])('does not retry %s even with an unlimited budget', async (failure) => {
    let requests = 0
    const fixture = await createFixture(() => {
      requests++
      return failure
    })
    const release = await fixture.activate('unlimited')
    await fixture.reusable.prompt('Do not repeat a permanent failure')
    expect(requests).toBe(1)
    expect(fixture.session.messages.at(-1)).toMatchObject({ stopReason: 'error' })
    release()
  })

  it.each(['429 rate limit', 'terminated: other side closed (UND_ERR_SOCKET)'])('cancels unlimited backoff after %s without sending another request', async (failure) => {
    let requests = 0
    const fixture = await createFixture(() => {
      requests++
      return failure
    }, failure.startsWith('429') ? [] : [{ type: 'text', text: 'partial answer' }])
    const release = await fixture.activate('unlimited')
    const waiting = Promise.withResolvers<void>()
    fixture.session.subscribe((event) => {
      if (event.type === 'auto_retry_start')
        waiting.resolve()
    })
    fixture.session.settingsManager.applyOverrides({ retry: { baseDelayMs: 60_000 } })
    const prompt = fixture.reusable.prompt('Cancel this retry')
    await waiting.promise
    await fixture.reusable.abort()
    await prompt
    expect(requests).toBe(1)
    expect(fixture.session.isRetrying).toBe(false)
    release()
  })

  it('freezes the running budget through cache warming changes and applies the new limit on reuse', async () => {
    let requests = 0
    const fixture = await createFixture(() => {
      requests++
      return '503 service unavailable'
    })
    let release = await fixture.activate(2)
    fixture.reusable.applyPreferences({ ...DEFAULT_RUNTIME_PREFERENCES, cacheWarming: 'streaming', codemode: 'off', modelRetryLimit: 0 })
    fixture.session.settingsManager.applyOverrides({ retry: { baseDelayMs: 1 } })
    await fixture.reusable.prompt('First run')
    expect(requests).toBe(3)
    release()
    release = await fixture.activate()
    await fixture.reusable.prompt('Second run')
    expect(requests).toBe(4)
    release()
  })
})

async function createFixture(failure: (model: Model<Api>) => string | undefined, failureContent: AssistantMessage['content'] = [], liveSelection = false, beforeCompact?: () => void) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'buddy-model-retry-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false })
  const models = runtime.getModels().filter(model => model.provider === 'anthropic').slice(0, 2)
  if (beforeCompact)
    models[1] = { ...models[1]!, contextWindow: 8_192, maxTokens: 1_024 }
  const model = models[0]!
  let selected = model
  const runContext: BuddyExtensionRunContextStore = { current: null }
  await runtime.setRuntimeApiKey(model.provider, 'offline-fixture')
  vi.spyOn(runtime, 'streamSimple').mockImplementation(target => response(target, failure(target), failureContent))
  const created = await createIsolatedBuddySession({
    agentDir: join(root, 'agent'),
    canonicalRoot: root,
    cwd: root,
    conversationsDirectory: join(root, 'conversations'),
    conversationId: 'retry-conversation',
    branchId: 'retry-branch',
    approvalPolicy: 'policy',
    executionProfile: 'read_only',
    model,
    modelRuntime: runtime,
    thinkingLevel: 'off',
    resources: { skillReadRoots: [], skillReferences: [], approvedSkills: [], context: { agentsFiles: [], diagnostics: [] }, directoryContext: '', revision: 'empty' },
    inProcessExtensions: [createModelSwitchExtension(runContext), ...beforeCompact
      ? [{
        name: 'lexora-model-compaction-fixture',
        factory(pi) {
          pi.on('session_before_compact', (event) => {
            beforeCompact()
            return { compaction: { summary: 'Preserved task context before switching models', firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } }
          })
        },
      } satisfies BuddyInProcessExtension]
      : []],
  })
  const { session } = created
  session.settingsManager.applyOverrides({ compaction: { enabled: !!beforeCompact, keepRecentTokens: 1, reserveTokens: 1_024 } })
  const reusable = createReusableBuddySession({
    session,
    shutdown: created.shutdown,
    assertModelAccess: async (_provider, id) => models.find(model => model.id === id)!,
    getModelSelection: liveSelection ? async () => ({ provider: selected.provider, model: selected.id, contextWindow: selected.contextWindow, maxTokens: selected.maxTokens, thinkingLevel: 'off' }) : undefined,
    runContext,
    inputReferences: { pending: null },
    materializeInput: async input => input.prompt,
  })
  cleanups.push(() => reusable.shutdown('quit'))
  let run = 0
  async function activate(limit?: ModelRetryLimit) {
    if (limit !== undefined)
      reusable.applyPreferences({ ...DEFAULT_RUNTIME_PREFERENCES, cacheWarming: 'off', codemode: 'off', modelRetryLimit: limit })
    const release = await reusable.activateTurn({ generation: 0, runId: `retry-run-${++run}`, provider: model.provider, model: model.id, contextWindow: null, maxTokens: null, signal: new AbortController().signal, flushProjectedEvents: async () => {}, onToolExecutionAuthorized: async () => {}, onToolExecutionDenied: async () => {} })
    session.settingsManager.applyOverrides({ retry: { baseDelayMs: 1 } })
    return release
  }
  return {
    session,
    reusable,
    runContext,
    activate,
    models,
    runtime,
    selectFirstModel: () => {
      selected = models[0]!
      reusable.refreshModelSelection?.()
    },
    selectNextModel: () => {
      selected = models[1]!
      reusable.refreshModelSelection?.()
    },
  }
}

function response(model: Model<Api>, failure?: string, failureContent: AssistantMessage['content'] = []) {
  const message: AssistantMessage = {
    api: model.api,
    provider: model.provider,
    model: model.id,
    role: 'assistant',
    timestamp: Date.now(),
    content: failure ? failureContent : [{ type: 'text', text: 'Recovered' }],
    stopReason: failure ? 'error' : 'stop',
    errorMessage: failure,
    usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  }
  const stream = createAssistantMessageEventStream()
  queueMicrotask(() => stream.push(failure ? { type: 'error', reason: 'error', error: message } : { type: 'done', reason: 'stop', message }))
  return stream
}
