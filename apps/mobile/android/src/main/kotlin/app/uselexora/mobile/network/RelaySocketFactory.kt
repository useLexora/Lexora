package app.uselexora.mobile.network

import app.uselexora.mobile.protocol.ProtocolFailure
import okhttp3.Call
import okhttp3.OkHttpClient
import java.io.Closeable
import java.io.FilterInputStream
import java.io.FilterOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketAddress
import java.net.SocketException
import java.util.concurrent.ExecutionException
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import javax.net.SocketFactory

internal class RelayBridge(val socket: Socket) {
    @Volatile var refusal: ProtocolFailure? = null
}

internal class RelaySocketFactory(
    private val owned: RelayTunnel? = null,
    private val open: (RelayBridge) -> Closeable,
) : SocketFactory(), Closeable {
    constructor(tunnel: RelayTunnel) : this(tunnel, { bridge -> tunnel.reserve().open(bridge) {} })
    constructor(client: OkHttpClient, issue: ((Call) -> Unit) -> RelayTicket) : this(RelayTunnel(client, issue))

    private val sockets = mutableSetOf<RelaySocket>()
    private var closed = false

    override fun createSocket(): Socket = synchronized(sockets) {
        if (closed) throw SocketException("Socket factory closed")
        RelaySocket().also { sockets.add(it) }
    }

    override fun close() {
        val active = synchronized(sockets) {
            if (closed) return
            closed = true
            sockets.toList()
        }
        owned?.close()
        active.forEach { runCatching { it.close() } }
    }

    private inner class RelaySocket : Socket() {
        private val resources = mutableListOf<Closeable>()
        private var released = false
        private val establishment = FutureTask { establish() }
        private lateinit var channel: RelayBridge

        override fun connect(endpoint: SocketAddress, timeout: Int) {
            if (endpoint !is InetSocketAddress || endpoint.address?.isLoopbackAddress != true) throw IOException("RELAY_INVALID_TARGET")
            try {
                relayIO.execute(establishment)
                val budget = if (timeout > 0) minOf(timeout, CONNECT_TIMEOUT_MS) else CONNECT_TIMEOUT_MS
                establishment.get(budget.toLong(), TimeUnit.MILLISECONDS)
            } catch (failure: Exception) {
                close()
                val cause = (failure as? ExecutionException)?.cause ?: failure
                val reason = cause.relayTransportFailure()
                throw IOException(reason.code, reason)
            }
        }

        private fun <T : Closeable> own(resource: T): T {
            synchronized(resources) {
                if (!released) {
                    resources.add(resource)
                    return resource
                }
            }
            resource.close()
            throw SocketException("Socket closed")
        }

        private fun establish() {
            // OkHttp must wrap a real socket in its own pinned TLS, not the relay's TLS descriptor.
            val loopback = InetAddress.getByName("127.0.0.1")
            val bridge = own(ServerSocket(0, 1, loopback)).use { server ->
                server.soTimeout = 2000
                super.connect(InetSocketAddress(loopback, server.localPort), 2000)
                own(server.accept()).also { if (it.port != localPort) throw IOException("RELAY_LOCAL_PEER") }
            }
            tcpNoDelay = true
            bridge.tcpNoDelay = true
            bridge.sendBufferSize = 32768
            channel = RelayBridge(bridge)
            own(open(channel))
        }

        // An early relay refusal otherwise appears to the inner TLS stack as a bare loopback EOF.
        private inline fun <T> checked(operation: () -> T): T {
            val result = try { operation() } catch (failure: IOException) {
                channel.refusal?.let { throw IOException(it.code, it) }
                throw failure
            }
            channel.refusal?.let { throw IOException(it.code, it) }
            return result
        }

        override fun getInputStream(): InputStream = object : FilterInputStream(super.getInputStream()) {
            override fun read(): Int = checked { super.read() }
            override fun read(bytes: ByteArray, offset: Int, length: Int): Int = checked { super.read(bytes, offset, length) }
        }

        override fun getOutputStream(): OutputStream = object : FilterOutputStream(super.getOutputStream()) {
            override fun write(value: Int) = checked { out.write(value) }
            override fun write(bytes: ByteArray, offset: Int, length: Int) = checked { out.write(bytes, offset, length) }
        }

        override fun close() {
            establishment.cancel(true)
            val owned = synchronized(resources) {
                if (released) return
                released = true
                resources.asReversed().toList().also { resources.clear() }
            }
            owned.forEach { runCatching { it.close() } }
            synchronized(sockets) { sockets.remove(this) }
            super.close()
        }
    }

    override fun createSocket(host: String, port: Int): Socket = throw IOException("RELAY_INVALID_TARGET")
    override fun createSocket(host: String, port: Int, local: InetAddress, localPort: Int): Socket = throw IOException("RELAY_INVALID_TARGET")
    override fun createSocket(host: InetAddress, port: Int): Socket = throw IOException("RELAY_INVALID_TARGET")
    override fun createSocket(host: InetAddress, port: Int, local: InetAddress, localPort: Int): Socket = throw IOException("RELAY_INVALID_TARGET")

    companion object { const val CONNECT_TIMEOUT_MS = 22000 }
}
