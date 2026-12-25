import { AsyncLocalStorage } from 'node:async_hooks'
import { describe, expect, it } from 'vitest'
import { runNative } from '../client'
import { convertMessages, projectBranch } from '../session'

function input(id: string) {
  return {
    prompts: [{ role: 'user', content: id, timestamp: 0 }],
    context: { messages: [], tools: [] },
    model: { id: 'test', provider: 'test', api: 'openai-completions' },
    options: {},
    sequential: false,
  }
}

function answer(text: string) {
  return { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' }
}

describe('buddy native connection', () => {
  it('routes nested calls and concurrent turns to their own async scopes', async () => {
    const scope = new AsyncLocalStorage<string>()
    await Promise.all(['first', '第二🧭', 'third'].map(id => scope.run(id, async () => {
      const messages: string[] = []
      await runNative('loop', input(id), async (method, frame) => {
        expect(scope.getStore()).toBe(id)
        if (method === 'event' && frame.type === 'message_end')
          messages.push(frame.message.content)
        if (method === 'stream') {
          const result = await convertMessages([{ role: 'user', content: id, timestamp: 1 }])
          return answer(String(result[0].content))
        }
        if (method === 'steering' || method === 'followUp')
          return []
      })
      expect(messages).toEqual([id, [{ type: 'text', text: id }]])
    })))
  })

  it('cancels a stalled stream and still emits a terminal turn', async () => {
    const controller = new AbortController()
    const events: string[] = []
    await runNative('loop', input('abort'), (method, event) => {
      if (method === 'event') {
        events.push(event.type)
        if (event.message?.role === 'assistant')
          expect(event.message.stopReason).toBe('aborted')
      }
      if (method === 'stream') {
        controller.abort()
        return new Promise(() => {})
      }
      if (method === 'steering' || method === 'followUp')
        return []
    }, controller.signal)
    expect(events.slice(-3)).toEqual(['message_end', 'turn_end', 'agent_end'])
  })

  it('drops a cancelled lease when the prepare callback has not returned its snapshot', async () => {
    const controller = new AbortController()
    const request = { ...input('cancel'), key: 'cancelled-lease' }
    const result = await runNative('loop', request, (method) => {
      if (method === 'poll')
        return []
      if (method === 'prepareRequest') {
        controller.abort()
        return new Promise(() => {})
      }
    }, controller.signal)
    expect(result).toMatchObject({ retained: false })
    const retry = { ...request, previous: request.key, key: 'replacement-lease' }
    expect(await runNative('loop', retry, () => {
      throw new Error('Unexpected callback on a cache miss')
    })).toEqual({ miss: true })
  })

  it('stops the entire tool batch when writing the assistant message fails', async () => {
    const tool = { name: 'action', parameters: { type: 'object', properties: {} } }
    const request = { ...input('persist'), key: 'batch', context: { tools: [tool], messages: [] } }
    const calls: string[] = []
    let turn = 0
    await expect(runNative('loop', request, (method, frame) => {
      if (method === 'poll')
        return []
      if (method === 'prepareRequest') {
        const message = ++turn === 1
          ? {
              role: 'assistant',
              stopReason: 'toolUse',
              content: ['one', 'two'].map(id => ({ type: 'toolCall', id, name: tool.name, arguments: {} })),
            }
          : answer('done')
        return { plan: { message } }
      }
      if (method === 'event' && frame.type === 'message_end' && frame.message.stopReason === 'toolUse')
        throw new Error('Failed to persist message')
      if (method === 'execute') {
        calls.push(frame.id)
        return { content: [], details: {} }
      }
    })).rejects.toThrow('Failed to persist message')
    expect(calls).toEqual([])
  })

  it('prepares arguments before validation and respects a host veto', async () => {
    const tool = {
      name: 'counter',
      parameters: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] },
      prepare: true,
    }
    const request = { ...input('blocked'), context: { tools: [tool], messages: [] } }
    const operations: string[] = []
    let turns = 0
    await runNative('loop', request, (method, data) => {
      operations.push(method)
      switch (method) {
        case 'steering':
        case 'followUp':
          return []
        case 'stream':
          if (++turns > 1)
            return answer('done')
          return {
            role: 'assistant',
            stopReason: 'toolUse',
            content: [{ type: 'toolCall', id: 'call-1', name: tool.name, arguments: { count: 3 } }],
          }
        case 'prepareArguments':
          return { n: data.args.count }
        case 'beforeToolCall':
          expect(data.args).toEqual({ n: 3 })
          expect(data.toolCall.arguments).toEqual({ count: 3 })
          return { block: true, reason: 'approval denied' }
      }
    })
    expect(operations).toContain('beforeToolCall')
    expect(operations).not.toContain('execute')
    expect(turns).toBe(2)
  })

  it('isolates malformed requests from later projections', async () => {
    await expect(runNative('loop', {}, () => {})).rejects.toThrow()
    expect(await projectBranch([])).toEqual({ messages: [], unknownUsage: false })
  })
})
