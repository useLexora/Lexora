package app.uselexora.mobile.network

import app.uselexora.mobile.protocol.ProtocolFailure
import okhttp3.Call
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import java.io.Closeable
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.time.Duration
import java.time.Instant
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.SSLSocket

internal val relayIO = Executors.newCachedThreadPool { action -> Thread(action, "lexora-relay").apply { isDaemon = true } }
internal val relayTimers = ScheduledThreadPoolExecutor(1) { action -> Thread(action, "lexora-relay-timer").apply { isDaemon = true } }
    .apply { removeOnCancelPolicy = true }

internal class RelayTicket(val origin: String, val value: String)
internal fun interface RelayOpening {
    fun open(bridge: RelayBridge, authorize: () -> Unit): Closeable
}

internal class RelayTunnel(
    private val client: OkHttpClient,
    private val issue: ((Call) -> Unit) -> RelayTicket,
    private val expiresAt: Instant? = null,
    private val idleMs: Long = 15000,
    private val vacant: (RelayTunnel) -> Unit = {},
) : Closeable {
    private val lock = Any()
    private var current: Dial? = null
    private var closed = false
    val empty: Boolean get() = synchronized(lock) { current == null }

    // Reserve under the route lock, never wait for a ticket, TLS or a stream there.
    fun reserve(): RelayOpening = synchronized(lock) {
        if (closed) throw ProtocolFailure("RELAY_DISABLED")
        val dial = current ?: Dial().also {
            current = it
            relayIO.execute(it::connect)
        }
        if (dial.users >= YamuxSession.MAX_STREAMS) throw ProtocolFailure("RELAY_RATE_LIMITED")
        dial.users++
        dial.idle?.cancel(false)
        RelayOpening { bridge, authorize ->
            try {
                val session = try { dial.ready.get() } catch (error: ExecutionException) { throw error.cause ?: error }
                authorize()
                session.open(bridge, dial::release)
            } catch (error: Throwable) {
                dial.release()
                throw error
            }
        }
    }

    override fun close() = close("RELAY_DISABLED")

    fun close(reason: String) {
        val dial = synchronized(lock) { closed = true; current } ?: return
        dial.disconnect(ProtocolFailure(reason))
    }

    private inner class Dial {
        var users = 0
        var idle: ScheduledFuture<*>? = null
        val ready = CompletableFuture<YamuxSession>()
        private var cancel: Closeable? = null
        private val expiry = expiresAt?.let { end ->
            relayTimers.schedule({ disconnect(ProtocolFailure("RELAY_LOGIN_REQUIRED")) },
                Duration.between(Instant.now(), end).toMillis(), TimeUnit.MILLISECONDS)
        }

        fun release() {
            synchronized(lock) {
                if (--users != 0 || current !== this) return
                if (ready.isDone) {
                    idle = relayTimers.schedule({ disconnect(ifIdle = true) }, idleMs, TimeUnit.MILLISECONDS)
                    return
                }
            }
            disconnect(ifIdle = true)
        }

        fun disconnect(error: Throwable = SocketException("Relay disconnected"), ifIdle: Boolean = false) {
            val resource = synchronized(lock) {
                if (current !== this || ifIdle && users != 0) return
                current = null
                idle?.cancel(false)
                expiry?.cancel(false)
                cancel
            }
            if (!ready.completeExceptionally(error)) ready.thenAccept { session -> relayIO.execute(session::close) }
            if (resource != null) relayIO.execute { runCatching { resource.close() } }
            vacant(this@RelayTunnel)
        }

        private fun bind(resource: Closeable) {
            synchronized(lock) {
                if (current === this) {
                    cancel = resource
                    return
                }
            }
            resource.close()
            throw SocketException("Relay disconnected")
        }

        fun connect() {
            try {
                val grant = issue { call -> bind(Closeable { call.cancel() }) }
                val socket = upgrade(grant)
                val session = YamuxSession(socket) { disconnect() }
                if (ready.complete(session)) session.start() else session.close()
            } catch (error: Throwable) { disconnect(error) }
        }

        private fun upgrade(grant: RelayTicket): SSLSocket {
            val endpoint = grant.origin.toHttpUrl()
            val race = RelayTcpDialer(client).also(::bind)
            val raw = race.connect(endpoint.host, endpoint.port).also(::bind)
            raw.tcpNoDelay = true
            val socket = client.sslSocketFactory.createSocket(raw, endpoint.host, endpoint.port, true) as SSLSocket
            socket.soTimeout = 8000
            socket.sslParameters = socket.sslParameters.apply { endpointIdentificationAlgorithm = "HTTPS" }
            socket.startHandshake()
            val request = "GET /v2/tunnel HTTP/1.1\r\nHost: ${grant.origin.removePrefix("https://")}\r\n" +
                "Connection: Upgrade\r\nUpgrade: lexora-relay-v2\r\nAuthorization: Bearer ${grant.value}\r\n\r\n"
            socket.outputStream.apply { write(request.toByteArray(Charsets.US_ASCII)); flush() }
            socket.soTimeout = 12000
            val response = StringBuilder()
            val input = socket.inputStream
            while (!response.endsWith("\r\n\r\n")) {
                val byte = input.read()
                if (byte == -1 || response.length >= 8192) throw IOException("RELAY_UPGRADE_FAILED")
                response.append(byte.toChar())
            }
            val headers = response.toString().lines()
            if (headers.first().startsWith("HTTP/1.1 429 ")) throw ProtocolFailure("RELAY_RATE_LIMITED")
            if (!headers.first().startsWith("HTTP/1.1 101 ") || headers.none { it.equals("Upgrade: lexora-relay-v2", true) } ||
                headers.none { it.equals("Connection: Upgrade", true) }) throw IOException("RELAY_UPGRADE_FAILED")
            socket.soTimeout = 35000
            return socket
        }
    }
}

// Race only raw TCP. The winning connection alone receives TLS and application bytes.
internal class RelayTcpDialer(private val client: OkHttpClient, timeoutMs: Int = 8000) : Closeable {
    private val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs.toLong())
    private val winner = CompletableFuture<Socket>()
    private val sockets = mutableSetOf<Socket>()

    fun connect(host: String, port: Int): Socket = connect(port) { client.dns.lookup(host) }

    fun connect(port: Int, lookup: () -> List<InetAddress>): Socket {
        relayIO.execute {
            try {
                val addresses = lookup().distinct()
                val preferred = addresses.firstOrNull()?.javaClass ?: throw UnknownHostException()
                val (first, other) = addresses.partition { it.javaClass == preferred }
                val queue = ConcurrentLinkedQueue<InetAddress>()
                for (index in 0 until 8) {
                    first.getOrNull(index)?.let(queue::add)
                    other.getOrNull(index)?.let(queue::add)
                    if (queue.size >= 8) break
                }
                val pending = AtomicInteger(queue.size)
                val worker = Runnable { dial(queue, pending, port) }
                if (queue.size > 1) relayTimers.schedule({ if (!winner.isDone) relayIO.execute(worker) }, 250, TimeUnit.MILLISECONDS)
                worker.run()
            } catch (error: Throwable) { winner.completeExceptionally(error) }
        }
        try {
            val socket = winner.get(deadline - System.nanoTime(), TimeUnit.NANOSECONDS)
            synchronized(sockets) { sockets.remove(socket) }
            return socket
        } catch (error: ExecutionException) {
            throw error.cause as? IOException ?: IOException("Relay connect failed", error.cause)
        } catch (_: java.util.concurrent.TimeoutException) {
            throw SocketTimeoutException("Relay connect timed out")
        } catch (_: java.util.concurrent.CancellationException) {
            throw SocketException("Relay connect cancelled")
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            throw java.io.InterruptedIOException("Relay connect interrupted")
        } finally { close() }
    }

    private fun dial(addresses: ConcurrentLinkedQueue<InetAddress>, pending: AtomicInteger, port: Int) {
        while (!winner.isDone) {
            val address = addresses.poll() ?: return
            var candidate: Socket? = null
            try {
                val socket = client.socketFactory.createSocket()
                candidate = socket
                val admitted = synchronized(sockets) { !winner.isDone && sockets.add(socket) }
                if (admitted) {
                    val budget = (deadline - System.nanoTime()) / (1 + addresses.size / 2)
                    if (budget <= 0) throw SocketTimeoutException()
                    socket.connect(InetSocketAddress(address, port), TimeUnit.NANOSECONDS.toMillis(budget).coerceAtLeast(1).toInt())
                    if (winner.complete(socket)) return
                }
            } catch (failure: Exception) {
                if (pending.decrementAndGet() == 0) winner.completeExceptionally(failure)
            }
            candidate?.let { runCatching { it.close() }; synchronized(sockets) { sockets.remove(it) } }
        }
    }

    override fun close() {
        winner.cancel(false)
        val pending = synchronized(sockets) { sockets.toList().also { sockets.clear() } }
        pending.forEach { runCatching { it.close() } }
    }
}
