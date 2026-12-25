import type { AssistantMessage, Model, Models } from '@earendil-works/pi-ai'
import { createAssistantMessageEventStream, lazyStream } from '@earendil-works/pi-ai'
import { describe, expect, it, vi } from 'vitest'
import { completeFromStream } from '../completeFromStream'

const model: Model<'openai-completions'> = {
  api: 'openai-completions',
  provider: 'fixture',
  id: 'test',
  name: 'Fixture',
  baseUrl: 'https://fixture.invalid/v1',
  reasoning: false,
  input: ['text'],
  contextWindow: 8192,
  maxTokens: 128,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
}

const message: AssistantMessage = {
  role: 'assistant',
  api: model.api,
  model: model.id,
  provider: model.provider,
  stopReason: 'stop',
  content: [{ type: 'text', text: 'final' }],
  timestamp: 1,
  usage: { input: 3, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 8, cost: { ...model.cost, total: 0 } },
}
const args: Parameters<Models['completeSimple']> = [model, { messages: [] }, { maxTokens: 42 }]

describe('result-only model requests', () => {
  it.each(['stop', 'error', 'aborted'] as const)('drains the outer SDK queue and preserves %s results', async (stopReason) => {
    const terminal = { ...message, stopReason }
    const stream = lazyStream(model, async () => {
      const inner = createAssistantMessageEventStream()
      inner.push({ type: 'start', partial: message })
      for (let i = 0; i < 256; i++)
        inner.push({ type: 'text_delta', delta: 'part', contentIndex: 0, partial: message })
      if (stopReason === 'stop')
        inner.push({ type: 'done', reason: stopReason, message: terminal })
      else
        inner.push({ type: 'error', reason: stopReason, error: terminal })
      inner.end()
      return inner
    })
    const streamSimple = vi.fn<Models['streamSimple']>(() => stream)
    const completeSimple = vi.fn<Models['completeSimple']>()
    expect(await completeFromStream({ streamSimple, completeSimple }, ...args)).toBe(terminal)
    expect(streamSimple).toHaveBeenCalledExactlyOnceWith(...args)
    expect(completeSimple).not.toHaveBeenCalled()
    expect((await stream[Symbol.asyncIterator]().next()).done).toBe(true)
  })

  it('preserves completion-only runtimes without replaying the request', async () => {
    const completeSimple = vi.fn<Models['completeSimple']>(async () => message)
    expect(await completeFromStream({ completeSimple }, ...args)).toBe(message)
    expect(completeSimple).toHaveBeenCalledExactlyOnceWith(...args)
  })
})
