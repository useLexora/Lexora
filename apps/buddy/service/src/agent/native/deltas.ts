import type { Buffer } from 'node:buffer'
import type { NativeProviderDelta } from '../../providers/nativeProviderEvents'

const tags = ['text_delta', 'thinking_delta', 'toolcall_delta'] as const

// One N-API Buffer per ready batch. A record carries tag, block number and
// UTF-8 length. Structured records stay on the same queue to preserve order.
export function decodeDeltas(input: Buffer) {
  const events: NativeProviderDelta[] = []
  let offset = 0
  while (offset < input.length) {
    if (input.length - offset < 9)
      throw new Error('Incomplete native delta header')
    const tag = input[offset]!
    const contentIndex = input.readUInt32LE(offset + 1)
    const size = input.readUInt32LE(offset + 5)
    offset += 9
    if (size > input.length - offset)
      throw new Error('Incomplete native delta payload')
    const data = input.toString('utf8', offset, offset + size)
    offset += size
    if (tag === 0) {
      events.push(JSON.parse(data))
      continue
    }
    const type = tags[tag - 1]
    if (!type)
      throw new Error('Unexpected native delta tag')
    events.push({ type, contentIndex, delta: data })
  }
  return events
}
