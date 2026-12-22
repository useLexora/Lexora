import type { TLSSocket } from 'node:tls'
import { Buffer } from 'node:buffer'
import { createPrivateKey } from 'node:crypto'
import { once } from 'node:events'
import { Duplex, duplexPair } from 'node:stream'
import { setImmediate as tick } from 'node:timers/promises'
import { connect, createServer } from 'node:tls'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RelayYamux } from '../RelayYamux'
import 'reflect-metadata'

const windowBytes = 256 * 1024
const frameBytes = 32 * 1024
const sessions: RelayYamux[] = []
afterEach(() => {
  for (const session of sessions.splice(0)) session.close()
})

function frame(type: number, flags: number, id: number, value: Buffer | number = 0) {
  const header = Buffer.alloc(12)
  header[1] = type
  header.writeUInt16BE(flags, 2)
  header.writeUInt32BE(id, 4)
  header.writeUInt32BE(typeof value === 'number' ? value : value.length, 8)
  return typeof value === 'number' ? header : Buffer.concat([header, value])
}
const open = (id: number) => frame(1, 1, id)
const ack = (id: number) => frame(1, 2, id)
const fin = (id: number) => frame(1, 4, id)
const reset = (id: number) => frame(1, 8, id)
const payload = (id: number, bytes: Buffer) => frame(0, 0, id, bytes)

function fixture(options: { accept?: (stream: Duplex) => void, write?: (frame: Buffer, done: () => void) => void, highWaterMark?: number } = {}) {
  const sent: Buffer[] = []
  const streams: Duplex[] = []
  const socket = new Duplex({
    writableHighWaterMark: options.highWaterMark,
    read() {},
    write(chunk: Buffer, _encoding, done) {
      sent.push(chunk)
      if (options.write)
        options.write(chunk, done)
      else
        done()
    },
  })
  const session = new RelayYamux(socket, (stream) => {
    streams.push(stream)
    options.accept?.(stream)
  })
  sessions.push(session)
  async function input(...frames: Buffer[]) {
    socket.push(Buffer.concat(frames))
    await tick()
  }
  return { session, socket, input, sent, streams }
}

describe('relayYamux', () => {
  it('reassembles split frames, accepts a DATA SYN, and flushes replies before acknowledging FIN', async () => {
    const { session, input, sent, streams } = fixture()
    const hello = frame(0, 1, 5, Buffer.from('hello'))
    await input(hello.subarray(0, 7))
    await input(hello.subarray(7, 14))
    expect(sent).toHaveLength(0)
    await input(hello.subarray(14), frame(0, 4, 5, Buffer.from('!')), open(1))
    expect(sent).toEqual([ack(5), ack(1)])
    const stream = streams[0]!
    const bytes: Buffer[] = []
    stream.on('data', chunk => bytes.push(chunk))
    stream.once('end', () => stream.write('ok'))
    await once(stream, 'close')
    expect(Buffer.concat(bytes)).toEqual(Buffer.from('hello!'))
    expect(sent.slice(2)).toEqual([payload(5, Buffer.from('ok')), fin(5)])
    expect(session.size).toBe(1)
    expect(streams[1]!.destroyed).toBe(false)
  })

  it('refuses excess streams without letting late data or an error reset affect siblings', async () => {
    const { session, input, sent, streams } = fixture()
    await input(...Array.from({ length: 25 }, (_, i) => open(2 * i + 1)), payload(49, Buffer.from('late')))
    expect(session.size).toBe(24)
    expect(sent.at(-1)).toEqual(reset(49))
    await input(frame(1, 8, 1, 0xFFFFFFFF), payload(1, Buffer.from('late')), open(51))
    expect(streams[0]!.destroyed).toBe(true)
    expect(sent.slice(25)).toEqual([ack(51)])
    expect(session.size).toBe(24)
    streams[1]!.destroy(new Error('Core rejected the stream'))
    await tick()
    expect(sent.at(-1)).toEqual(reset(3))
    expect(session.size).toBe(23)
  })

  it('returns credit only for consumed bytes, never for paused readable buffers', async () => {
    const { input, sent, streams } = fixture()
    const batch = Array.from({ length: 8 }, () => payload(1, Buffer.alloc(frameBytes, 1)))
    await input(open(1), ...batch, open(3), frame(2, 1, 0, 0xFFFFFFFF))
    const stream = streams[0]!
    expect(sent).toEqual([ack(1), ack(3), frame(2, 2, 0, 0xFFFFFFFF)])
    expect(stream.read(windowBytes / 2).equals(Buffer.alloc(windowBytes / 2, 1))).toBe(true)
    await tick()
    expect(sent.slice(3)).toEqual([frame(1, 0, 1, windowBytes / 2)])
    await input(...batch.slice(0, 4))
    const drained: Buffer[] = []
    stream.on('data', chunk => drained.push(chunk))
    await tick()
    expect(Buffer.concat(drained).equals(Buffer.alloc(windowBytes, 1))).toBe(true)
    const granted = sent.slice(3).reduce((sum, chunk) => sum + chunk.readUInt32BE(8), 0)
    expect(granted).toBe(windowBytes * 1.5)
    await input(...batch)
    expect(stream.destroyed).toBe(false)
  })

  it('grows a fast consumer through 512 KiB to 1 MiB, never beyond that even with more demand', async () => {
    let received = 0
    const { input, sent, streams } = fixture({ accept: stream => stream.on('data', chunk => received += chunk.length) })
    const batch = (count: number) => Array.from({ length: count }, () => payload(1, Buffer.alloc(frameBytes)))
    await input(open(1))
    await input(...batch(4))
    expect(sent.at(-1)).toEqual(frame(1, 0, 1, 1.5 * windowBytes))
    await input(...batch(8))
    expect(sent.at(-1)).toEqual(frame(1, 0, 1, 3 * windowBytes))
    await input(...batch(16))
    expect(sent.at(-1)).toEqual(frame(1, 0, 1, 2 * windowBytes))
    expect(received).toBe(28 * frameBytes)
    streams[0]!.pause()
    await input(...batch(32))
    expect(sent).toHaveLength(4)
    await input(payload(1, Buffer.alloc(1)))
    expect(sent.at(-1)).toEqual(reset(1))
  })

  it('does not grow a slowly consumed window', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] })
    const { input, sent } = fixture({ accept: stream => stream.on('data', () => {}) })
    const chunk = payload(1, Buffer.alloc(frameBytes))
    await input(open(1))
    await input(chunk, chunk)
    vi.advanceTimersByTime(1000)
    await input(chunk, chunk)
    expect(sent).toEqual([ack(1), frame(1, 0, 1, windowBytes / 2)])
  })

  it('isolates receive and send window overruns', async () => {
    const { session, input, sent } = fixture()
    await input(open(1), open(3), open(5), ...Array.from({ length: 8 }, () => payload(1, Buffer.alloc(frameBytes))))
    await input(payload(1, Buffer.alloc(1)), frame(1, 0, 3, 3 * windowBytes + 1))
    expect(sent.slice(3)).toEqual([reset(1), reset(3)])
    expect(session.size).toBe(1)
  })

  it('fragments writes, waits at the per-stream window and honors a 1 MiB window update', async () => {
    const { input, sent, streams } = fixture()
    await input(open(1), open(3))
    const content = Buffer.alloc(5 * windowBytes, 17)
    const completed: (Error | null | undefined)[] = []
    expect(streams[0]!.write(content, error => completed.push(error))).toBe(false)
    streams[1]!.write('ok')
    await tick()
    expect(completed).toHaveLength(0)
    expect(sent).toHaveLength(11)
    expect(sent.at(-1)).toEqual(payload(3, Buffer.from('ok')))
    await input(frame(1, 0, 1, 4 * windowBytes))
    expect(completed).toHaveLength(1)
    expect(completed[0]).toBeFalsy()
    const chunks = sent.filter(chunk => chunk[1] === 0 && chunk.readUInt32BE(4) === 1)
    expect(chunks.every(chunk => chunk.readUInt32BE(8) === frameBytes && chunk.length === frameBytes + 12)).toBe(true)
    expect(Buffer.concat(chunks.map(chunk => chunk.subarray(12))).equals(content)).toBe(true)
  })

  it('bounds shared writes on drain, services control frames and rotates waiting streams', async () => {
    const blocked: (() => void)[] = []
    const { socket, input, sent, streams } = fixture({ highWaterMark: 1024, write: (chunk, done) => {
      if (chunk[1] === 0)
        blocked.push(done)
      else
        done()
    } })
    await input(open(1), open(3))
    streams[0]!.write(Buffer.alloc(3 * frameBytes))
    streams[1]!.write(Buffer.alloc(frameBytes))
    expect(socket.writableLength).toBe(frameBytes + 12)
    await input(frame(2, 1, 0, 42))
    expect(socket.writableLength).toBe(frameBytes + 24)
    for (let i = 0; i < 4; i++) {
      blocked.shift()!()
      await tick()
    }
    expect(sent[3]).toEqual(frame(2, 2, 0, 42))
    expect(sent.filter(chunk => chunk[1] === 0).map(chunk => chunk.readUInt32BE(4))).toEqual([1, 1, 3, 1])
    expect(socket.writableLength).toBe(0)
  })

  it('stops reading a flood of controls while the transport is blocked', async () => {
    const { socket, input } = fixture({ highWaterMark: 1024, write: () => {} })
    await input(Buffer.concat(Array.from({ length: 12000 }, () => frame(2, 1, 0, 42))))
    expect(socket.writableNeedDrain).toBe(true)
    expect(socket.writableLength).toBeLessThan(128 * 1024 + 12)
    expect(socket.readableLength).toBeGreaterThan(0)
  })

  it.each(['reset', 'disconnect'])('settles pending writes on %s and never resumes them', async (reason) => {
    const { session, input, sent, streams } = fixture()
    await input(open(1))
    const errors: (Error | null | undefined)[] = []
    streams[0]!.write(Buffer.alloc(windowBytes + 1), error => errors.push(error))
    streams[0]!.write('queued', error => errors.push(error))
    if (reason === 'reset')
      await input(reset(1), frame(1, 0, 1, windowBytes))
    else
      session.close()
    await tick()
    expect(errors).toHaveLength(2)
    expect(errors.every(error => error instanceof Error)).toBe(true)
    expect(sent).toHaveLength(9)
    expect(session.size).toBe(0)
  })

  it('bounds a half-close if the peer stops returning credit while other streams stay alive', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { input, streams, session } = fixture()
    await input(open(1), open(3))
    streams[0]!.resume()
    streams[0]!.write(Buffer.alloc(windowBytes + 1))
    await input(fin(1))
    vi.advanceTimersByTime(20_000)
    await input(frame(2, 1, 0, 42))
    vi.advanceTimersByTime(5000)
    expect(streams[0]!.destroyed).toBe(true)
    expect(session.size).toBe(1)
  })

  it('refreshes the idle deadline on traffic, then tears down a silent tunnel', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { session, socket, input, streams } = fixture()
    await input(open(1))
    vi.advanceTimersByTime(20_000)
    await input(payload(1, Buffer.from('active')))
    vi.advanceTimersByTime(24_999)
    expect(socket.destroyed).toBe(false)
    vi.advanceTimersByTime(1)
    await session.closed
    expect(streams[0]!.destroyed).toBe(true)
  })

  it.each([open(2), frame(0, 0, 1, 0xFFFFFFFF), frame(3, 0, 0), Buffer.alloc(12, 1)])('tears down invalid framing or GoAway without waiting for a payload: %j', async (header) => {
    const { session, socket, input } = fixture()
    await input(open(1), header)
    expect(socket.destroyed).toBe(true)
    expect(session.size).toBe(0)
  })
})

async function tlsFixture() {
  const { X509CertificateGenerator } = await import('@peculiar/x509')
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const cert = (await X509CertificateGenerator.createSelfSigned({ name: 'CN=localhost', signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' }, keys })).toString('pem')
  const key = createPrivateKey({ key: Buffer.from(await crypto.subtle.exportKey('pkcs8', keys.privateKey)), type: 'pkcs8', format: 'der' }).export({ type: 'pkcs8', format: 'pem' })
  const server = createServer({ key, cert })
  const [clientWire, relayWire] = duplexPair()
  const { socket, input, session, sent } = fixture({
    accept: stream => server.emit('connection', stream),
    write: (chunk, done) => {
      if (chunk[1] === 0 && chunk.readUInt32BE(4) === 1)
        relayWire.write(chunk.subarray(12))
      if (chunk.equals(fin(1)))
        relayWire.end()
      done()
    },
  })
  relayWire.on('data', (chunk: Buffer) => {
    for (let offset = 0; offset < chunk.length; offset += frameBytes)
      socket.push(payload(1, chunk.subarray(offset, offset + frameBytes)))
  })
  relayWire.once('end', () => socket.push(fin(1)))
  await input(open(1))
  const secured = once(server, 'secureConnection')
  const client = connect({ socket: clientWire, ca: cert, servername: 'localhost' })
  await once(client, 'secureConnect')
  const [core] = await secured as [TLSSocket]
  return { session, server, input, sent, client, core }
}

describe('core TLS over relay streams', () => {
  it('delivers real bidirectional TLS, isolates handshake failure, and releases the stream after shutdown', async () => {
    const { session, server, input, sent, client, core } = await tlsFixture()
    const failure = once(server, 'tlsClientError')
    await input(open(3), payload(3, Buffer.from('GET / HTTP/1.1\r\n\r\n')))
    await failure
    await vi.waitFor(() => expect(session.size).toBe(1))
    expect(sent.some(chunk => chunk.equals(reset(3)))).toBe(true)
    const request = once(core, 'data')
    client.write('request')
    expect((await request)[0].toString()).toBe('request')
    const response = once(client, 'data')
    const closed = once(core, 'close')
    core.end('response')
    expect((await response)[0].toString()).toBe('response')
    client.end()
    await closed
    await vi.waitFor(() => expect(session.size).toBe(0))
    expect(sent.some(chunk => chunk.equals(fin(1)))).toBe(true)
    client.destroy()
  })

  it('expands credit on sustained Core TLS traffic and preserves every byte across windows', async () => {
    const { session, client, core, sent } = await tlsFixture()
    const received: Buffer[] = []
    let total = 0
    core.on('data', (chunk: Buffer) => {
      total += chunk.length
      received.push(chunk)
    })
    const request = Buffer.alloc(16 * 1024, 42)
    for (let i = 0; i < 32; i++) {
      client.write(request)
      await tick()
    }
    await vi.waitFor(() => expect(total).toBe(windowBytes * 2))
    expect(Buffer.concat(received).equals(Buffer.alloc(total, 42))).toBe(true)
    const grants = sent.filter(chunk => chunk[1] === 1 && chunk.readUInt16BE(2) === 0).map(chunk => chunk.readUInt32BE(8))
    expect(grants.some(credit => credit > windowBytes)).toBe(true)
    session.close()
    client.destroy()
  })

  it.each(['fin', 'reset', 'disconnect'])('releases an idle Core TLS socket after peer %s', async (reason) => {
    const { session, input, client, core } = await tlsFixture()
    core.resume()
    if (reason === 'disconnect')
      session.close()
    else
      await input(reason === 'fin' ? fin(1) : reset(1))
    await vi.waitFor(() => expect(core.destroyed).toBe(true))
    expect(session.size).toBe(0)
    client.destroy()
  })

  it('closes a TLS socket with a pending write when its peer resets the stream', async () => {
    const { session, input, client, core } = await tlsFixture()
    const errors: Error[] = []
    core.on('error', error => errors.push(error))
    core.write(Buffer.alloc(2 * windowBytes))
    await tick()
    await input(reset(1))
    await vi.waitFor(() => expect(core.destroyed).toBe(true))
    expect(session.size).toBe(0)
    expect(errors.length).toBeLessThanOrEqual(1)
    client.destroy()
  })
})
