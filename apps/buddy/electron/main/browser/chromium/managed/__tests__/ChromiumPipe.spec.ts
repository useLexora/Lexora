import { Buffer } from 'node:buffer'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { ChromiumConnection } from '../../ChromiumConnection'

it('handles split UTF-8 and multiple CDP messages per read without losing the session', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const connection = ChromiumConnection.fromPipe(input, output)
  const event = connection.onEvent = vi.fn()
  try {
    const result = connection.command('Page.getFrameTree', {}, 'root')
    expect(input.read().toString()).toBe(`${JSON.stringify({ id: 1, method: 'Page.getFrameTree', params: {}, sessionId: 'root' })}\0`)
    const reply = Buffer.from('町')
    output.write(Buffer.from('{"sessionId":"root","id":1,"result":{"title":"'))
    output.write(reply.subarray(0, 1))
    output.write(Buffer.concat([reply.subarray(1), Buffer.from('"}}\0{"method":"Page.loadEventFired","params":{},"sessionId":"root"}\0')]))
    await expect(result).resolves.toEqual({ title: '町' })
    expect(event).toHaveBeenCalledWith('Page.loadEventFired', {}, 'root')
  }
  finally {
    connection.close()
  }
  await setImmediate()
  expect(input.destroyed && output.destroyed).toBe(true)
})

it.each(['wrong session', 'lost pipe', 'oversize'])('fails closed on %s and never replays commands', async (failure) => {
  const input = new PassThrough()
  const output = new PassThrough()
  const connection = ChromiumConnection.fromPipe(input, output)
  const writes: string[] = []
  input.on('data', (data: Buffer) => writes.push(data.toString()))
  const pending = connection.command('Page.navigate', {}, 'root')
  if (failure === 'wrong session') {
    output.write('{"sessionId":"child","id":1,"result":{}}\0')
  }
  else if (failure === 'lost pipe') {
    output.end()
  }
  else {
    const chunk = Buffer.alloc(1024 * 1024, 65)
    for (let i = 0; i < 49; i++)
      output.write(chunk)
  }
  await expect(pending).rejects.toMatchObject({ code: 'BROWSER_SOURCE_UNAVAILABLE' })
  await expect(connection.command('Page.navigate')).rejects.toMatchObject({ code: 'BROWSER_SOURCE_UNAVAILABLE' })
  expect(connection.closed.aborted).toBe(true)
  expect(writes).toEqual(['{"id":1,"method":"Page.navigate","params":{},"sessionId":"root"}\0', '{"id":0,"method":"Browser.close"}\0'])
})
