package app.uselexora.mobile.network

import app.uselexora.mobile.protocol.ProtocolFailure
import okio.Buffer
import java.io.Closeable
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException
import java.net.Socket
import java.net.SocketException
import java.util.concurrent.LinkedBlockingDeque
import java.util.concurrent.TimeUnit

internal class YamuxSession(private val socket: Socket, timeoutMs: Long = 30000, private val disconnected: () -> Unit) : Closeable {
    private class Frame(val type: Int, val flags: Int, val id: Int, val length: Int = 0,
        val data: ByteArray? = null, val offset: Int = 0, val written: (() -> Unit)? = null)

    private val streams = mutableMapOf<Int, Stream>()
    private val outbound = LinkedBlockingDeque<Frame>(MAX_STREAMS * 4 + 16)
    private var nextId = 1
    @Volatile private var closed = false
    @Volatile private var lastFrame = System.nanoTime()
    @Volatile private var writingSince = 0L
    private val timeout = TimeUnit.MILLISECONDS.toNanos(timeoutMs)
    private val watchdog = relayTimers.scheduleWithFixedDelay({
        val now = System.nanoTime()
        val writing = writingSince
        if (now - lastFrame >= timeout || writing != 0L && now - writing >= timeout) relayIO.execute(::close)
    }, timeoutMs / 6, timeoutMs / 6, TimeUnit.MILLISECONDS)

    fun start() {
        relayIO.execute { try { readFrames() } catch (_: IOException) { } finally { close() } }
        relayIO.execute { try { writeFrames() } catch (_: IOException) { } finally { close() } }
    }

    fun open(bridge: RelayBridge, released: () -> Unit): Closeable {
        val stream = synchronized(streams) {
            if (closed || nextId <= 0) throw SocketException("Relay disconnected")
            // A cancelled waiter can still resume when the shared upgrade completes.
            if (bridge.socket.isClosed) throw SocketException("Relay bridge closed")
            if (streams.size >= MAX_STREAMS) throw ProtocolFailure("RELAY_RATE_LIMITED")
            val id = nextId
            nextId += 2
            val stream = Stream(id, bridge, released)
            enqueue(Frame(UPDATE, SYN, id))
            streams[id] = stream
            stream
        }
        stream.start()
        return stream
    }

    private fun enqueue(frame: Frame) {
        val added = if (frame.type == PING) outbound.offerFirst(frame) else outbound.offerLast(frame)
        if (!added) throw SocketException("Relay writer stalled")
    }

    private fun writeFrames() {
        val output = DataOutputStream(socket.getOutputStream().buffered(MAX_FRAME + 12))
        while (!closed) {
            val frame = outbound.take()
            if (closed) return
            writingSince = System.nanoTime()
            output.writeByte(0)
            output.writeByte(frame.type)
            output.writeShort(frame.flags)
            output.writeInt(frame.id)
            output.writeInt(frame.length)
            frame.data?.let { output.write(it, frame.offset, frame.length) }
            output.flush()
            writingSince = 0L
            frame.written?.invoke()
        }
    }

    private fun readFrames() {
        val input = DataInputStream(socket.getInputStream().buffered(MAX_FRAME))
        val payload = ByteArray(MAX_FRAME)
        while (!closed) {
            if (input.readUnsignedByte() != 0) throw IOException("Invalid yamux version")
            val type = input.readUnsignedByte()
            val flags = input.readUnsignedShort()
            val id = input.readInt()
            val length = input.readInt()
            lastFrame = System.nanoTime()
            when (type) {
                PING -> {
                    if (id != 0 || flags != SYN && flags != ACK) throw IOException("Invalid yamux ping")
                    if (flags == SYN) enqueue(Frame(PING, ACK, 0, length))
                }
                GO_AWAY -> return
                DATA, UPDATE -> {
                    if (id == 0 || flags > 15 || type == DATA && length !in 0..MAX_FRAME)
                        throw IOException("Invalid yamux frame")
                    if (type == DATA) input.readFully(payload, 0, length)
                    if (flags and SYN != 0) {
                        enqueue(Frame(UPDATE, RST, id))
                        continue
                    }
                    val stream = synchronized(streams) { streams[id] } ?: continue
                    stream.receive(type, flags, length, payload)
                }
                else -> throw IOException("Invalid yamux type")
            }
        }
    }

    override fun close() {
        val active = synchronized(streams) {
            if (closed) return
            closed = true
            streams.values.toList().also { streams.clear() }
        }
        watchdog.cancel(false)
        outbound.clear()
        outbound.offer(Frame(GO_AWAY, 0, 0))
        disconnected()
        active.forEach { it.stop(reset = false) }
        runCatching { socket.close() }
    }

    // The shared reader only copies into a bounded stream window. Blocking loopback I/O runs per stream.
    private inner class Stream(val id: Int, val channel: RelayBridge, val released: () -> Unit) : Closeable {
        private val bridge = channel.socket
        private val lock = Object()
        private var receivedData = false
        private val incoming = Buffer()
        private var receiveWindow = INITIAL_WINDOW
        private var sendWindow = INITIAL_WINDOW
        private var writing = false
        private var remoteFin = false
        private var drained = false
        private var localFin = false
        private var stopped = false

        fun start() {
            pump(::send)
            pump(::drain)
        }

        private fun pump(operation: () -> Unit) = relayIO.execute {
            try { operation() } catch (_: IOException) { close() }
        }

        fun receive(type: Int, flags: Int, length: Int, payload: ByteArray) {
            if (flags and RST != 0) {
                if (!receivedData && type == UPDATE) channel.refusal = when (length) {
                    429 -> ProtocolFailure("RELAY_RATE_LIMITED")
                    503 -> ProtocolFailure("RELAY_UNAVAILABLE")
                    else -> null
                }
                return stop(reset = false)
            }
            synchronized(lock) {
                if (stopped) return
                if (type == DATA) {
                    if (remoteFin || length > receiveWindow) return@synchronized
                    receiveWindow -= length
                    if (length > 0) receivedData = true
                    incoming.write(payload, 0, length)
                } else {
                    if (length !in 0..(MAX_WINDOW - sendWindow)) return@synchronized
                    sendWindow += length
                }
                if (flags and FIN != 0) remoteFin = true
                lock.notifyAll()
                return
            }
            close()
        }

        private fun drain() {
            val output = bridge.getOutputStream()
            val bytes = ByteArray(MAX_FRAME)
            var window = INITIAL_WINDOW
            var consumed = 0
            var batchStart = 0L
            while (true) {
                val count = synchronized(lock) {
                    while (!stopped && !remoteFin && incoming.size == 0L) lock.wait()
                    if (stopped) return
                    incoming.read(bytes)
                }
                if (count == -1) break
                if (consumed == 0) batchStart = System.nanoTime()
                output.write(bytes, 0, count)
                consumed += count
                if (consumed >= window / 2) {
                    // Only expand after a fast half-window drain. Credit is not a buffer allocation.
                    val growth = if (window < MAX_WINDOW && System.nanoTime() - batchStart < FAST_DRAIN_NS) window else 0
                    val credit = consumed + growth
                    synchronized(lock) {
                        if (stopped) return
                        receiveWindow += credit
                        enqueue(Frame(UPDATE, 0, id, credit))
                    }
                    window += growth
                    consumed = 0
                }
            }
            bridge.shutdownOutput()
            if (synchronized(lock) { drained = true; localFin }) stop(reset = false)
        }

        private fun send() {
            val input = bridge.getInputStream()
            val bytes = ByteArray(MAX_FRAME)
            while (true) {
                val count = input.read(bytes)
                if (count == -1) break
                var offset = 0
                while (offset < count) {
                    synchronized(lock) {
                        while (!stopped && sendWindow == 0) lock.wait()
                        if (stopped) return
                        val size = minOf(count - offset, sendWindow)
                        sendWindow -= size
                        // Keep at most one data frame per stream on the wire queue; reuse its backing array.
                        writing = true
                        enqueue(Frame(DATA, 0, id, size, bytes, offset) {
                            synchronized(lock) { writing = false; lock.notifyAll() }
                        })
                        while (!stopped && writing) lock.wait()
                        if (stopped) return
                        offset += size
                    }
                }
            }
            val finished = synchronized(lock) {
                if (stopped) return
                enqueue(Frame(UPDATE, FIN, id))
                localFin = true
                drained
            }
            if (finished) stop(reset = false)
        }

        override fun close() = stop(reset = true)

        fun stop(reset: Boolean) {
            synchronized(lock) {
                if (stopped) return
                stopped = true
                incoming.clear()
                lock.notifyAll()
            }
            synchronized(streams) { streams.remove(id) }
            if (reset && !closed && !outbound.offer(Frame(UPDATE, RST, id))) this@YamuxSession.close()
            released()
            runCatching { bridge.close() }
        }
    }

    companion object {
        const val MAX_STREAMS = 24
        private const val MAX_FRAME = 32 * 1024
        private const val INITIAL_WINDOW = 256 * 1024
        private const val MAX_WINDOW = 1024 * 1024
        private val FAST_DRAIN_NS = TimeUnit.MILLISECONDS.toNanos(500)
        private const val DATA = 0
        private const val UPDATE = 1
        private const val PING = 2
        private const val GO_AWAY = 3
        private const val SYN = 1
        private const val ACK = 2
        private const val FIN = 4
        private const val RST = 8
    }
}
