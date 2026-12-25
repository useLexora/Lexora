import { describe, expect, it } from 'vitest'
import { runNative } from '../client'
import { Transcript } from '../transcript'

describe('native session transcript', () => {
  it('reuses equal wire values and detects edits made in place', () => {
    const transcript = new Transcript()
    const original = { role: 'user', content: '青岚🧭' }
    expect(transcript.encode([original, { ...original }])).toEqual([0, 0])
    const batch = transcript.additions()
    original.content = 'updated'
    expect(batch?.values).toEqual([{ role: 'user', content: '青岚🧭' }])
    expect(transcript.encode([original])).toEqual([1])
    expect(transcript.read(0).content).toBe('青岚🧭')
    expect(transcript.additions()?.values).toEqual([original])
    transcript.finish('old')
    expect(transcript.begin().previous).toBe('old')
    transcript.finish()
    expect(transcript.encode([original])).toEqual([0])
    expect(() => transcript.read(1)).toThrow()
  })

  it('refuses stale handles before any side effect', async () => {
    const calls: string[] = []
    const loop = {
      key: 'new',
      previous: 'absent',
      context: { messages: [0], tools: [] },
      model: {},
      options: {},
      sequential: false,
    }
    const result = await runNative('loop', loop, method => calls.push(method))
    expect(result).toEqual({ miss: true })
    expect(calls).toEqual([])
  })

  it('restores references and isolates edits from the original journal', async () => {
    const original = { role: 'user', content: 'before', timestamp: 1 }
    const input = {
      key: 'restore-test',
      branch: [
        { id: 'a', type: 'message', message: 0 },
        { id: 'b', type: 'message', message: 0 },
        { id: 'c', type: 'context_edit', targetId: 'b', replacement: { content: 'after' } },
      ],
      additions: { values: [original], bytes: 100 },
    }
    expect(await runNative('restore', input, () => {})).toEqual({
      retained: true,
      messages: [0, { ...original, content: 'after' }],
    })
    const events: string[] = []
    const result = await runNative<{ events: { type: string }[] }>('loop', {
      key: 'next-test',
      previous: input.key,
      context: { messages: [0], tools: [] },
      model: {},
      options: {},
      sequential: false,
    }, (method, data) => {
      if (method === 'event')
        events.push(data.type)
      if (method === 'poll')
        return []
      if (method === 'stream')
        return { message: { role: 'assistant', content: [], stopReason: 'stop' } }
    })
    events.push(...result.events.map(e => e.type))
    expect(events).toEqual(['agent_start', 'turn_start', 'message_end', 'turn_end', 'agent_end'])
  })
})
