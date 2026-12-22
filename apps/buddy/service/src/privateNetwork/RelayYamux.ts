import { Buffer } from 'node:buffer'
import { Duplex } from 'node:stream'

const headerBytes = 12
const frameBytes = 32 * 1024
const initialWindow = 256 * 1024
const maxWindow = 1024 * 1024
const growthIntervalMs = 500
const idleMs = 25_000
const maxStreams = 24
const data = 0
const windowUpdate = 1
const ping = 2
const syn = 1
const ack = 2
const fin = 4
const rst = 8

type WriteDone = (error?: Error | null) => void

class RelayStream extends Duplex {
  readonly id: number
  readonly #session: RelayYamux
  #capacity = initialWindow
  #receiveWindow = initialWindow
  #sendWindow = initialWindow
  #batchStart?: number
  #blocked = false
  #backlog?: { bytes: Buffer, length: number }
  #linger?: ReturnType<typeof setTimeout>
  #remoteFin = false
  #localFin = false
  #pending?: { bytes: Buffer, done: WriteDone }

  constructor(session: RelayYamux, id: number) {
    super({ allowHalfOpen: false, readableHighWaterMark: 1, writableHighWaterMark: frameBytes })
    this.id = id
    this.#session = session
    this.on('error', () => this.destroy())
  }

  receive(bytes: Buffer | null, delta: number, end: boolean) {
    if (bytes) {
      if (this.#remoteFin || bytes.length > this.#receiveWindow) {
        this.destroy()
        return
      }
      if (this.#receiveWindow === this.#capacity && this.#capacity < maxWindow)
        this.#batchStart = performance.now()
      this.#receiveWindow -= bytes.length
      if (this.#blocked) {
        // Coalesce paused fragments instead of retaining a transport buffer per tiny frame.
        const backlog = this.#backlog ??= { bytes: Buffer.allocUnsafe(this.#capacity), length: 0 }
        backlog.length += bytes.copy(backlog.bytes, backlog.length)
      }
      else {
        this.#blocked = !this.push(bytes)
      }
      if (this.#blocked)
        this.#batchStart = undefined
      this.#replenish()
    }
    if (delta) {
      if (this.#sendWindow + delta > maxWindow) {
        this.destroy()
        return
      }
      this.#sendWindow += delta
      if (this.#pending)
        this.#session.schedule(this)
    }
    if (end && !this.#remoteFin && !this.destroyed) {
      this.#remoteFin = true
      this.#linger ??= setTimeout(() => this.destroy(), idleMs).unref()
      this.#flushBacklog()
      this.push(null)
    }
  }

  #flushBacklog() {
    const backlog = this.#backlog
    this.#backlog = undefined
    this.#blocked = !!backlog && !this.push(backlog.bytes.subarray(0, backlog.length))
  }

  override _read() {
    this.#flushBacklog()
    // Node calls _read before removing the requested bytes from readableLength.
    if (this.#receiveWindow <= this.#capacity / 2)
      queueMicrotask(() => this.#replenish())
  }

  #replenish() {
    const buffered = this.readableLength + (this.#backlog?.length ?? 0)
    const consumed = this.#capacity - this.#receiveWindow - buffered
    if (consumed < this.#capacity / 2 || this.destroyed || this.#remoteFin)
      return
    const grow = !buffered && this.#capacity < maxWindow && this.#batchStart !== undefined && performance.now() - this.#batchStart < growthIntervalMs
    const delta = consumed + (grow ? this.#capacity : 0)
    if (grow)
      this.#capacity *= 2
    this.#batchStart = undefined
    this.#receiveWindow += delta
    this.#session.send(windowUpdate, 0, this.id, delta)
  }

  override _write(bytes: Buffer, _encoding: BufferEncoding, done: WriteDone) {
    this.#pending = { bytes, done }
    this.#session.schedule(this)
  }

  flushFrame() {
    const pending = this.#pending!
    if (!pending.bytes.length) {
      this.#pending = undefined
      pending.done()
      return
    }
    const length = Math.min(this.#sendWindow, frameBytes, pending.bytes.length)
    if (!length)
      return
    this.#sendWindow -= length
    this.#session.send(data, 0, this.id, length, pending.bytes.subarray(0, length))
    pending.bytes = pending.bytes.subarray(length)
    this.#session.schedule(this)
  }

  override _final(done: WriteDone) {
    this.#localFin = true
    this.#linger ??= setTimeout(() => this.destroy(), idleMs).unref()
    this.#session.send(windowUpdate, fin, this.id, 0)
    done()
  }

  override _destroy(error: Error | null, done: WriteDone) {
    clearTimeout(this.#linger)
    this.#backlog = undefined
    this.#session.remove(this, !this.#localFin)
    this.#pending?.done(error ?? new Error('RELAY_DISCONNECTED'))
    this.#pending = undefined
    done(error)
  }
}

export class RelayYamux {
  readonly #socket: Duplex
  readonly #accept: (stream: Duplex) => void
  readonly #streams = new Map<number, RelayStream>()
  readonly #ready = new Set<RelayStream>()
  readonly #timeout: ReturnType<typeof setTimeout>
  readonly closed: Promise<void>
  #header?: Buffer
  #writing = false

  constructor(socket: Duplex, accept: (stream: Duplex) => void) {
    this.#socket = socket
    this.#accept = accept
    this.#timeout = setTimeout(() => this.close(), idleMs).unref()
    this.closed = new Promise((resolve) => {
      socket.once('close', () => {
        this.close()
        resolve()
      })
    })
    socket.on('readable', this.#read)
    socket.on('drain', this.#drain)
  }

  get size() {
    return this.#streams.size
  }

  close() {
    clearTimeout(this.#timeout)
    this.#socket.off('readable', this.#read)
    this.#socket.off('drain', this.#drain)
    this.#socket.destroy()
    for (const stream of this.#streams.values()) stream.destroy()
  }

  remove(stream: RelayStream, reset: boolean) {
    this.#ready.delete(stream)
    if (this.#streams.delete(stream.id) && reset)
      this.send(windowUpdate, rst, stream.id, 0)
  }

  send(type: number, flags: number, id: number, length: number, bytes?: Buffer) {
    if (this.#socket.destroyed)
      return
    const frame = Buffer.allocUnsafe(headerBytes + (bytes?.length ?? 0))
    frame.writeUInt16BE(type, 0)
    frame.writeUInt16BE(flags, 2)
    frame.writeUInt32BE(id, 4)
    frame.writeUInt32BE(length, 8)
    bytes?.copy(frame, headerBytes)
    this.#socket.write(frame)
  }

  schedule(stream: RelayStream) {
    this.#ready.add(stream)
    this.#flush()
  }

  #flush() {
    if (this.#writing)
      return
    this.#writing = true
    // Requeue at the tail after one frame, so a bulk stream cannot own every drain.
    for (const stream of this.#ready) {
      if (this.#socket.destroyed || this.#socket.writableNeedDrain)
        break
      this.#ready.delete(stream)
      stream.flushFrame()
    }
    this.#writing = false
  }

  #drain = () => {
    this.#read()
    this.#flush()
  }

  #read = () => {
    const socket = this.#socket
    // Leave room for control frames while DATA is blocked, but bound that queue too.
    while (!socket.destroyed && (!socket.writableNeedDrain || socket.writableLength < 128 * 1024)) {
      const header = this.#header ?? socket.read(headerBytes) as Buffer | null
      if (!header)
        return
      if (header.length !== headerBytes || header[0] !== 0)
        return this.close()
      const type = header[1]!
      const flags = header.readUInt16BE(2)
      const id = header.readUInt32BE(4)
      const length = header.readUInt32BE(8)
      let bytes: Buffer | null = null
      if (type === data && length) {
        if (length > frameBytes)
          return this.close()
        bytes = socket.read(length) as Buffer | null
        if (!bytes) {
          this.#header = header
          return
        }
        if (bytes.length !== length)
          return this.close()
      }
      this.#header = undefined
      this.#timeout.refresh()
      if (type === ping && id === 0 && (flags === syn || flags === ack)) {
        if (flags === syn)
          this.send(ping, ack, 0, length)
        continue
      }
      if ((type !== data && type !== windowUpdate) || !(id & 1) || flags & ~(syn | fin | rst))
        return this.close()
      let stream = this.#streams.get(id)
      if (flags & syn) {
        if (stream || flags & rst)
          return this.close()
        if (this.#streams.size >= maxStreams) {
          this.send(windowUpdate, rst, id, 0)
          continue
        }
        stream = new RelayStream(this, id)
        this.#streams.set(id, stream)
        this.send(windowUpdate, ack, id, 0)
        try {
          this.#accept(stream)
        }
        catch {
          stream.destroy()
        }
      }
      if (!stream || stream.destroyed)
        continue
      if (flags & rst) {
        this.#streams.delete(id)
        stream.destroy()
        continue
      }
      stream.receive(bytes, type === windowUpdate ? length : 0, Boolean(flags & fin))
    }
  }
}
