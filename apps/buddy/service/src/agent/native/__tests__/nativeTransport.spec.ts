import type { Api, AssistantMessageEvent, Model } from '@earendil-works/pi-ai'
import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { decodeDeltas } from '../deltas'
import { lazyStream } from '../stream'

function record(tag: number, index: number, data: string) {
  const bytes = Buffer.from(data)
  const header = Buffer.alloc(9)
  header[0] = tag
  header.writeUInt32LE(index, 1)
  header.writeUInt32LE(bytes.length, 5)
  return Buffer.concat([header, bytes])
}

describe('native event transport', () => {
  it('preserves block indices, Unicode and the order of mixed records', () => {
    const structured = { type: 'text_start', contentIndex: 41 }
    const bytes = Buffer.concat([
      record(0, 0, JSON.stringify(structured)),
      record(1, 41, '你好🌏\n'),
      record(2, 42, '\t'),
      record(3, 300, '{"query":"a\\nb"}'),
    ])
    expect(decodeDeltas(bytes)).toEqual([
      structured,
      { type: 'text_delta', contentIndex: 41, delta: '你好🌏\n' },
      { type: 'thinking_delta', contentIndex: 42, delta: '\t' },
      { type: 'toolcall_delta', contentIndex: 300, delta: '{"query":"a\\nb"}' },
    ])
  })

  it.each([
    [Buffer.alloc(8), 'header'],
    [record(1, 1, '中文').subarray(0, -1), 'payload'],
    [record(4, 0, ''), 'tag'],
  ] as const)('rejects a malformed frame %# before returning any events', (invalid, reason) => {
    const bytes = Buffer.concat([record(1, 0, 'prefix'), invalid])
    expect(() => decodeDeltas(bytes)).toThrow(reason)
  })

  it('settles the iterator and result if a provider ends without a terminal event', async () => {
    const model = { api: 'openai-completions', provider: 'fixture', id: 'fixture' } as Model<Api>
    const output = lazyStream(model, async () => ({
      async* [Symbol.asyncIterator](): AsyncGenerator<AssistantMessageEvent> {
        yield* []
      },
    }))
    const iterator = output[Symbol.asyncIterator]()
    expect(await iterator.next()).toMatchObject({ value: { type: 'error', reason: 'error' } })
    expect(await iterator.next()).toMatchObject({ done: true })
    expect(await output.result()).toMatchObject({ stopReason: 'error', errorMessage: expect.stringContaining('terminal message') })
  })
})
