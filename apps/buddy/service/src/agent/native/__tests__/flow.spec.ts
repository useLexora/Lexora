import type { AssistantMessage, Model, UserMessage } from '@earendil-works/pi-ai'
import type { AgentSession } from '@earendil-works/pi-coding-agent'
import { Buffer } from 'node:buffer'
import { lazyStream, normalizeContext } from '@earendil-works/pi-ai'
import { describe, expect, it, vi } from 'vitest'
import { nativeDeltaWindow, streamNative } from '../../../providers/nativeChatProvider'
import { runNative } from '../client'
import { DeltaWindow } from '../flow'
import { installNativeSession, releaseNativeSession } from '../session'

const model: Model<'openai-completions'> = {
  api: 'openai-completions',
  baseUrl: 'https://fixture.invalid/v1',
  provider: 'fixture',
  id: 'model',
  name: 'Fixture',
  reasoning: false,
  input: ['text'],
  contextWindow: 8192,
  maxTokens: 128,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
}

const context = normalizeContext({ messages: [{ role: 'user', content: 'hello', timestamp: 1 }] })
const headers = { 'content-type': 'text/event-stream' }
const parts = ['a', '🧭', '"\n', '工具', 'b']
const body = `${parts.map((content, index) => {
  const reason = index === parts.length - 1 ? 'stop' : null
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: reason }] })}\n\n`
}).join('')}data: [DONE]\n\n`
const minimal = { events: 1, bytes: 1 }

function hostSession() {
  const setLoopRunner = vi.fn<AgentSession['agent']['setLoopRunner']>()
  const session = { agent: { setLoopRunner }, extensionRunner: { hasHandlers: () => false } } as unknown as AgentSession
  installNativeSession(session)
  return { session, runner: setLoopRunner.mock.calls[0]![0] }
}

function open() {
  return streamNative(model, context, {
    apiKey: 'fixture',
    fetch: async () => new Response(body, { headers }),
    [nativeDeltaWindow]: minimal,
  })
}

function provider(window: typeof minimal | undefined, consume: (method: string, events: unknown[]) => unknown, signal?: AbortSignal) {
  let read = false
  return runNative<AssistantMessage>('provider', {
    model,
    messages: context.messages,
    options: { apiKey: 'fixture' },
    fetch: true,
    sign: false,
    payload: false,
    response: false,
    raw: false,
    diagnostics: false,
    window,
  }, (method, data) => {
    if (method === 'fetch')
      return { status: 200, headers }
    if (method === 'read') {
      if (read)
        return null
      read = true
      return Buffer.from(body).toString('base64')
    }
    return consume(method, data)
  }, signal)
}

describe('backpressure on native provider streams', () => {
  it('waits for actual deliveries and releases a stalled window when the consumer closes', async () => {
    const window = new DeltaWindow()
    expect(window.drain()).toBeUndefined()
    expect(window.sent()).toBe(true)
    expect(window.sent()).toBe(true)
    const first = window.drain()
    window.consumed()
    expect(window.drain()).toBe(first)
    window.consumed()
    await first
    expect(window.drain()).toBeUndefined()
    window.sent()
    const second = window.drain()
    window.close()
    await second
    expect(window.sent()).toBe(false)
  })

  it('limits live events, bypasses a full window for completion and leaves legacy peers alone', async () => {
    for (const window of [undefined, { events: 2, bytes: 65536 }, { events: 64, bytes: 1 }]) {
      let live = 0
      let drains = 0
      let total = 0
      const result = await provider(window, (method, events) => {
        if (method === 'drain') {
          drains++
          live = 0
        }
        else {
          expect(method).toBe('deltas')
          total += events.length
          live += events.length
          if (window)
            expect(live).toBeLessThanOrEqual(window.bytes === 1 ? 1 : window.events)
        }
      })
      expect(result.content).toMatchObject([{ text: parts.join('') }])
      expect(total).toBeGreaterThan(parts.length)
      expect(drains).toBe(window ? Math.floor((total - 1) / (window.bytes === 1 ? 1 : window.events)) : 0)
    }
  })

  it('accounts for UTF-8 and JSON escaping when splitting a ready batch', async () => {
    const groups: number[][] = [[]]
    const bytes = 105
    const response = await provider({ events: 64, bytes }, (method, events) => {
      if (method === 'drain')
        groups.push([])
      else
        groups.at(-1)!.push(...events.map(event => Buffer.byteLength(JSON.stringify(event))))
    })
    expect(response.stopReason).toBe('stop')
    expect(groups.length).toBeGreaterThan(2)
    for (const [index, sizes] of groups.entries()) {
      const sum = sizes.reduce((total, size) => total + size, 0)
      if (sum > bytes)
        expect(sizes).toHaveLength(1)
      const next = groups[index + 1]
      if (next)
        expect(sum + next[0]!).toBeGreaterThan(bytes)
    }
  })

  it('fails the provider when an acknowledgement is rejected', async () => {
    const result = await provider(minimal, (method) => {
      if (method === 'drain')
        throw new Error('consumer closed')
    })
    expect(result).toMatchObject({ stopReason: 'error', errorMessage: 'consumer closed' })
  })

  it('cancels while the consumer is stalled without blocking another request', async () => {
    const gate = Promise.withResolvers<void>()
    const stalled = Promise.withResolvers<void>()
    const controller = new AbortController()
    let sent = 0
    const slow = provider(minimal, (method, events) => {
      if (method === 'drain') {
        stalled.resolve()
        return gate.promise
      }
      sent += events.length
    }, controller.signal)
    try {
      await stalled.promise
      expect((await open().result()).stopReason).toBe('stop')
      expect(sent).toBe(1)
      controller.abort()
      expect((await slow).stopReason).toBe('aborted')
    }
    finally {
      gate.resolve()
    }
  })

  it('retains exact delta order and a single terminal event with oversized Unicode events', async () => {
    const response = open()
    const text = []
    const terminal = []
    for await (const event of response) {
      if (event.type === 'text_delta')
        text.push(event.delta)
      if (event.type === 'done' || event.type === 'error')
        terminal.push(event.type)
    }
    expect(text).toEqual(parts)
    expect(terminal).toEqual(['done'])
    expect((await response.result()).content).toMatchObject([{ text: parts.join('') }])
  })

  it('waits for the outer listener even when SDK middleware eagerly reads the stream', async () => {
    const { session, runner } = hostSession()
    const drain = vi.spyOn(DeltaWindow.prototype, 'drain')
    const gate = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const run = runner.runAgentLoop([{ role: 'user', content: 'hello', timestamp: 1 }], { messages: [] }, {
      model,
      convertToLlm: messages => messages as UserMessage[],
    }, async (event) => {
      if (event.type === 'message_start' && event.message.role === 'assistant') {
        entered.resolve()
        await gate.promise
      }
    }, new AbortController().signal, (model, context, options) => lazyStream(model, async () => streamNative(model, context, {
      ...options,
      apiKey: 'fixture',
      fetch: async () => new Response(body, { headers }),
      [nativeDeltaWindow]: minimal,
    })))
    try {
      await entered.promise
      await vi.waitFor(() => expect(drain).toHaveBeenCalled())
      expect(drain.mock.results[0]!.value).toBeInstanceOf(Promise)
      gate.resolve()
      expect((await run).at(-1)).toMatchObject({ stopReason: 'stop', content: [{ text: parts.join('') }] })
    }
    finally {
      gate.resolve()
      drain.mockRestore()
      releaseNativeSession(session)
    }
  })

  it('interrupts a stalled read after a listener rejects a delta', async () => {
    const { session, runner } = hostSession()
    const cancelled = vi.fn()
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        // A first fragment without EOF forces the next transport read to wait.
        controller.enqueue(new TextEncoder().encode(`${body.split('\n\n')[0]!}\n\n`))
      },
      cancel: cancelled,
    })
    try {
      const run = runner.runAgentLoop([{ role: 'user', content: 'hello', timestamp: 1 }], { messages: [] }, {
        model,
        convertToLlm: messages => messages as UserMessage[],
      }, async (event) => {
        if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta')
          throw new Error('subscriber stopped')
      }, new AbortController().signal, (model, context, options) => streamNative(model, context, {
        ...options,
        apiKey: 'fixture',
        fetch: async () => new Response(source, { headers }),
      }))
      await expect(run).rejects.toThrow('subscriber stopped')
      expect(cancelled).toHaveBeenCalledOnce()
      expect((await open().result()).stopReason).toBe('stop')
    }
    finally {
      releaseNativeSession(session)
    }
  })

  it('keeps every delta when result and iteration are requested concurrently', async () => {
    for (const resultFirst of [true, false]) {
      const response = open()
      const terminal = resultFirst ? response.result() : undefined
      const text: string[] = []
      const read = (async () => {
        for await (const event of response) {
          if (event.type === 'text_delta')
            text.push(event.delta)
        }
      })()
      const [message] = await Promise.all([terminal ?? response.result(), read])
      expect(text).toEqual(parts)
      expect(message.content).toMatchObject([{ text: parts.join('') }])
    }
  })

  it('allows a result-only consumer and an early iterator return', async () => {
    const expected = [{ text: parts.join('') }]
    expect((await open().result()).content).toMatchObject(expected)
    const response = open()
    const iterator = response[Symbol.asyncIterator]()
    expect(await iterator.next()).toMatchObject({ value: { type: 'start' } })
    await iterator.return!()
    expect((await response.result()).content).toMatchObject(expected)
  })
})

describe('live native text turns', () => {
  it('drains steering once after the committed reply, preserving order and only one agent lifecycle', async () => {
    const { session, runner } = hostSession()
    const events: string[] = []
    const pending: UserMessage[] = []
    const fetch = vi.fn(async () => new Response(body, { headers }))
    try {
      const result = await runner.runAgentLoop([{ role: 'user', content: 'hello', timestamp: 1 }], { messages: [] }, {
        model,
        convertToLlm: messages => messages as UserMessage[],
        getSteeringMessages: async () => pending.splice(0),
        prepareNextTurn: async () => {
          events.push('refresh')
        },
        finishTurn: async () => {
          events.push('finish')
        },
      }, async (event) => {
        if (event.type === 'message_end')
          events.push(event.message.role)
        if (event.type === 'turn_end' && fetch.mock.calls.length === 1)
          pending.push({ role: 'user', content: 'next', timestamp: 2 })
        if (['agent_start', 'agent_end', 'turn_start', 'turn_end'].includes(event.type))
          events.push(event.type)
      }, new AbortController().signal, (model, context, options) => streamNative(model, context, {
        ...options,
        apiKey: 'fixture',
        fetch,
      }))
      expect(fetch).toHaveBeenCalledTimes(2)
      expect(result.map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
      expect(events).toEqual(['agent_start', 'turn_start', 'user', 'assistant', 'finish', 'turn_end', 'refresh', 'turn_start', 'user', 'assistant', 'finish', 'turn_end', 'agent_end'])
    }
    finally {
      releaseNativeSession(session)
    }
  })

  it('does not start a request when publishing input fails and can reuse the session', async () => {
    const { session, runner } = hostSession()
    const fetch = vi.fn(async () => new Response(body, { headers }))
    const run = (reject: boolean) => runner.runAgentLoop([{ role: 'user', content: 'hi', timestamp: 1 }], { messages: [] }, {
      model,
      convertToLlm: messages => messages as UserMessage[],
    }, async (event) => {
      if (reject && event.type === 'message_end' && event.message.role === 'user')
        throw new Error('commit rejected')
    }, new AbortController().signal, (model, input, options) => streamNative(model, input, { ...options, apiKey: 'fixture', fetch }))
    try {
      await expect(run(true)).rejects.toThrow('commit rejected')
      expect(fetch).not.toHaveBeenCalled()
      expect((await run(false)).at(-1)).toMatchObject({ stopReason: 'stop' })
      expect(fetch).toHaveBeenCalledOnce()
    }
    finally {
      releaseNativeSession(session)
    }
  })
})
