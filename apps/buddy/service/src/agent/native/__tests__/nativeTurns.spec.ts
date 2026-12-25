import type { AssistantMessage, UserMessage } from '@earendil-works/pi-ai'
import type { AgentSession } from '@earendil-works/pi-coding-agent'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai'
import { describe, expect, it, vi } from 'vitest'
import { installNativeSession, projectBranch, releaseNativeSession, restoreNativeSession } from '../session'

type Runner = Parameters<AgentSession['agent']['setLoopRunner']>[0]
type Config = Parameters<Runner['runAgentLoop']>[2]
const user = (content: string): UserMessage => ({ role: 'user', content, timestamp: 1 })

// Deterministic host provider. Drive the actual worker and event listeners
// without a network, credentials, sleeps or a buffered subscription.
function fixture() {
  const setLoopRunner = vi.fn<AgentSession['agent']['setLoopRunner']>()
  const session = { agent: { setLoopRunner }, extensionRunner: { hasHandlers: () => false } } as unknown as AgentSession
  installNativeSession(session)
  const runner = setLoopRunner.mock.calls[0]![0]
  const trace: string[] = []
  const controller = new AbortController()
  const config: Config = {
    model: { id: 'scripted', provider: 'fixture', api: 'openai-completions' } as Config['model'],
    convertToLlm: messages => messages as UserMessage[],
    prepareRequest: async () => {
      trace.push('prepare')
    },
    finishTurn: async () => {
      trace.push('finish')
    },
  }
  let calls = 0
  const provider = () => {
    const stream = createAssistantMessageEventStream()
    const text = String(++calls)
    const reply: AssistantMessage = {
      role: 'assistant',
      model: config.model.id,
      provider: config.model.provider,
      api: config.model.api,
      content: [{ type: 'text', text }],
      timestamp: 2,
      stopReason: 'stop',
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    }
    stream.push({ type: 'start', partial: { ...reply, content: [] } })
    stream.push({ type: 'text_delta', contentIndex: 0, partial: reply, delta: text })
    stream.push({ type: 'done', reason: 'stop', message: reply })
    stream.end()
    return stream
  }
  const run = (onEnd?: () => void, signal = controller.signal) => runner.runAgentLoop([user('start')], { messages: [] }, config, async (event) => {
    if (event.type === 'message_end' && event.message.role === 'user')
      trace.push(String(event.message.content))
    else
      trace.push(event.type)
    if (event.type === 'turn_end')
      onEnd?.()
  }, signal, provider)
  return { run, trace, config, controller, close: () => releaseNativeSession(session) }
}

describe('native turn boundaries', () => {
  it('appends initial steering before preparation and polls after turn_end subscribers', async () => {
    const f = fixture()
    const queue = [user('first')]
    f.config.getSteeringMessages = async () => queue.splice(0)
    const followUp = vi.fn(async () => [] as UserMessage[])
    f.config.getFollowUpMessages = followUp
    let turns = 0
    const result = await f.run(() => {
      if (++turns === 1)
        queue.push(user('second'))
    })
    expect(result.map(m => m.role)).toEqual(['user', 'user', 'assistant', 'user', 'assistant'])
    expect(f.trace).toEqual([
      'agent_start',
      'turn_start',
      'message_start',
      'start',
      'message_start',
      'first',
      'prepare',
      'message_start',
      'message_update',
      'message_end',
      'finish',
      'turn_end',
      'turn_start',
      'message_start',
      'second',
      'prepare',
      'message_start',
      'message_update',
      'message_end',
      'finish',
      'turn_end',
      'agent_end',
    ])
    expect(followUp).toHaveBeenCalledOnce()
    f.close()
  })

  it('ends after one explicit continuation without polling past the end decision', async () => {
    const f = fixture()
    const followUp = vi.fn(async () => [] as UserMessage[])
    f.config.getFollowUpMessages = followUp
    let turns = 0
    f.config.finishTurn = async () => ({ action: ++turns === 1 ? 'continue' : 'end' })
    await f.run()
    expect(turns).toBe(2)
    expect(followUp).toHaveBeenCalledOnce()
    expect(f.trace.filter(e => e === 'turn_end')).toHaveLength(2)
    expect(f.trace.at(-1)).toBe('agent_end')
    f.close()
  })

  it('propagates turn_end failure without polling for further work', async () => {
    const f = fixture()
    const followUp = vi.fn(async () => [user('must not run')])
    f.config.getFollowUpMessages = followUp
    await expect(f.run(() => {
      throw new Error('Journal unavailable')
    })).rejects.toThrow('Journal unavailable')
    expect(followUp).not.toHaveBeenCalled()
    expect(f.trace.at(-1)).toBe('turn_end')
    f.close()
  })

  it('drops an interrupted opening and allows a new prompt', async () => {
    const f = fixture()
    const late = Promise.withResolvers<void>()
    f.config.transformContext = async (messages) => {
      f.controller.abort()
      await late.promise
      return messages
    }
    try {
      const result = await f.run()
      expect(result.at(-1)).toMatchObject({ stopReason: 'aborted' })
      expect(f.trace.slice(-2)).toEqual(['turn_end', 'agent_end'])
      f.config.transformContext = undefined
      const next = f.run(undefined, new AbortController().signal)
      late.resolve()
      expect((await next).at(-1)).toMatchObject({ stopReason: 'stop', content: [{ text: '1' }] })
    }
    finally {
      late.resolve()
      f.close()
    }
  })

  it('isolates a flat resume and projects a later context edit through Rust', async () => {
    const message = user('initial')
    const branch = [{ type: 'message', id: 'x', message, parentId: null, timestamp: new Date(0).toISOString() }] as const
    const state = { messages: [message] }
    const session = { agent: { state }, sessionManager: { getBranch: () => branch } } as unknown as AgentSession
    await restoreNativeSession(session)
    state.messages[0]!.content = 'local'
    expect(message.content).toBe('initial')
    const edit = { type: 'context_edit', targetId: 'x', replacement: { content: 'edited' }, id: 'y', parentId: 'x', timestamp: new Date(1).toISOString() }
    const projected = await projectBranch([...branch, edit] as Parameters<typeof projectBranch>[0])
    expect(projected.messages).toEqual([user('edited')])
    expect(message.content).toBe('initial')
  })
})

describe('cancellable native openings', () => {
  it.each(['poll', 'prepare'])('cancels a stalled %s before any HTTP work and ignores late answers', async (stage) => {
    const f = fixture()
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const stall = async () => {
      entered.resolve()
      await gate.promise
    }
    if (stage === 'poll') {
      f.config.getSteeringMessages = async () => {
        await stall()
        return [user('stale')]
      }
    }
    else {
      f.config.prepareRequest = stall
    }
    try {
      const run = f.run()
      await entered.promise
      f.controller.abort()
      expect((await run).at(-1)).toMatchObject({ stopReason: 'aborted' })
      expect(f.trace.slice(-2)).toEqual(['turn_end', 'agent_end'])
      f.config.getSteeringMessages = undefined
      f.config.prepareRequest = undefined
      const next = f.run(undefined, new AbortController().signal)
      gate.resolve()
      expect((await next).at(-1)).toMatchObject({ stopReason: 'stop', content: [{ text: '1' }] })
      expect(f.trace).not.toContain('stale')
    }
    finally {
      gate.resolve()
      f.close()
    }
  })
})
