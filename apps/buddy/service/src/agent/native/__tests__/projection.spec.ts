import type { AssistantMessage } from '@earendil-works/pi-ai'
import { describe, expect, it } from 'vitest'
import { runNative } from '../client'
import { Transcript } from '../transcript'
import { NativeTurn } from '../turn'

function reply(): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: 'ready' }],
    api: 'openai-completions',
    provider: 'fixture',
    model: 'fixture',
    timestamp: 1,
    stopReason: 'stop',
    usage: {
      input: 4,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 6,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  }
}

describe('native session projections', () => {
  it('shares a prefix across runs and isolates transient request materialization', () => {
    const t = new Transcript()
    const history = Array.from({ length: 512 }, (_, i) => ({ role: 'user', content: String(i) }))
    expect(t.project(history, true).append).toHaveLength(512)
    t.additions()
    t.finish('previous')
    expect(t.begin().previous).toBe('previous')
    expect(t.project(history, true)).toEqual({ keep: 512, append: [] })
    expect(t.project([...history, { role: 'user', content: 'temporary' }])).toEqual({ keep: 512, append: [512] })
    expect(t.project(history)).toEqual({ keep: 512, append: [] })

    history[510]!.content = 'edited in place'
    expect(t.project(history, true)).toEqual({ keep: 510, append: [513, 511] })
    expect(t.project(history.slice(0, 40), true)).toEqual({ keep: 40, append: [] })
    t.finish()
    expect(t.project(history.slice(0, 1))).toEqual({ keep: 0, append: [0] })
  })

  it('reuses only the frozen rows of a committed suffix across branch edits', () => {
    const first = Object.freeze({ role: 'user', content: 'base' })
    const second = Object.freeze({ role: 'assistant', content: 'frozen' })
    const third = Object.freeze({ role: 'user', content: 'on branch A' })
    const t = Transcript.restored('lease', 1, JSON.stringify([first]), [first])
    expect(t.project([first, second, third], true, true)).toEqual({ keep: 1, append: [1, 2] })
    t.additions()
    expect(t.project([first, second], true, true)).toEqual({ keep: 2, append: [] })
    expect(t.providerView([first, { ...second, content: 'overlay' }])).toEqual({ length: 2, replace: [[1, 3]] })
    const edited: { role: string, content: string } = { ...second }
    expect(t.project([first, edited, third], true)).toEqual({ keep: 2, append: [2] })
    edited.content = 'change in place'
    expect(t.project([first, edited, third], true)).toEqual({ keep: 1, append: [4, 2] })
    expect(t.project([third, second], true, true)).toEqual({ keep: 0, append: [2, 1] })
    expect(t.read(1)).toEqual(second)
  })

  it('does not re-send the final message if the host accepts it', async () => {
    const t = new Transcript()
    const messages = [{ role: 'user', content: 'hello' }]
    t.project(messages, true)
    t.additions()
    const turn = new NativeTurn(t, () => {})
    const result = turn.capture({ messages }, () => {})!
    const plan = await turn.start(result)
    expect(plan).toEqual({ provider: {}, projection: { keep: 1, append: [] }, additions: undefined })
    const original = reply()
    expect(await turn.handle('providerEnd', { value: original })).toBeNull()
    original.content.length = 0
    const final = turn.takeMessage('low')
    expect(final).toEqual({ ...reply(), thinkingLevel: 'low' })
    expect(() => turn.takeMessage('low')).toThrow('Missing native terminal')
    t.register(1, final)
    expect(t.project([...messages, final])).toEqual({ keep: 1, append: [1] })
    expect(t.additions()).toBeUndefined()
    turn.close()
  })

  it('returns only host timing when all content matches', async () => {
    const turn = new NativeTurn(new Transcript(), () => {})
    const result = turn.capture({ messages: [] }, () => {})!
    await turn.start(result.then(message => ({ ...message, durationMs: 0 })))
    const original = reply()
    original.content = [{ type: 'text', text: '🧭'.repeat(32_768) }]
    expect(await turn.handle('providerEnd', { value: original })).toEqual({ durationMs: 0 })
    expect(turn.takeMessage('off')).toEqual({ ...original, durationMs: 0, thinkingLevel: 'off' })
    turn.close()
  })

  it('preserves in-place usage corrections and rejects stale callback results', async () => {
    const turn = new NativeTurn(new Transcript(), () => {})
    const result = turn.capture({ messages: [] }, () => {})!
    await turn.start(result.then((message) => {
      message.usage.output = 7
      message.usage.totalTokens = 11
      return message
    }))
    const replacement = await turn.handle('providerEnd', { value: reply() })
    expect(replacement).toMatchObject({ replace: { usage: { output: 7, totalTokens: 11 } } })
    expect(turn.takeMessage('off')).toMatchObject({ usage: { output: 7, totalTokens: 11 } })
    turn.close()
    expect(() => turn.handle('providerEnd', { value: reply() })).toThrow('No active')
  })

  it('rejects an out-of-bounds prefix before running any hooks', async () => {
    let calls = 0
    await expect(runNative('loop', {
      key: 'invalid-projection',
      context: { messages: { keep: 1, append: [] }, tools: [] },
      model: {},
      options: {},
      sequential: false,
    }, () => { calls++ })).rejects.toThrow('Invalid transcript prefix')
    expect(calls).toBe(0)
  })
})
