package app.uselexora.mobile.network

import app.uselexora.mobile.protocol.ProtocolFailure
import okhttp3.Call
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import java.io.Closeable
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketAddress
import java.net.SocketException
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import javax.net.SocketFactory
import javax.net.ssl.SSLSocket

internal class RelayTicket(val origin: String, val value: String)

internal class RelaySocketFactory(
    private val client: OkHttpClient,
    private val issue: ((Call) -> Unit) -> RelayTicket,
) : SocketFactory(), Closeable {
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
        active.forEach { runCatching { it.close() } }
    }

    private inner class RelaySocket : Socket() {
        private val resources = mutableListOf<Closeable>()
        private var released = false
        private val establishment = FutureTask { establish() }

        override fun connect(endpoint: SocketAddress, timeout: Int) {
            if (endpoint !is InetSocketAddress || endpoint.address?.isLoopbackAddress != true) throw IOException("RELAY_INVALID_TARGET")
            try {
                transfers.execute(establishment)
                val budget = if (timeout > 0) minOf(timeout, CONNECT_TIMEOUT_MS) else CONNECT_TIMEOUT_MS
                establishment.get(budget.toLong(), TimeUnit.MILLISECONDS)
            } catch (failure: Exception) {
                close()
                val cause = (failure as? ExecutionException)?.cause ?: failure
                val reason = when (cause) {
                    is ProtocolFailure -> cause
                    is javax.net.ssl.SSLHandshakeException, is javax.net.ssl.SSLPeerUnverifiedException -> ProtocolFailure("RELAY_TLS_FAILED", cause)
                    else -> ProtocolFailure("RELAY_UNAVAILABLE", cause)
                }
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
            var signing: Closeable? = null
            val grant = try {
                issue { call -> signing = own(Closeable { call.cancel() }) }
            } finally {
                signing?.let { synchronized(resources) { resources.remove(it) } }
            }
            val remote = openTunnel(grant)
            // OkHttp must wrap a real socket in its own pinned TLS, not the relay's TLS descriptor.
            val loopback = InetAddress.getByName("127.0.0.1")
            val bridge = own(ServerSocket(0, 1, loopback)).use { server ->
                server.soTimeout = 2000
                super.connect(InetSocketAddress(loopback, server.localPort), 2000)
                own(server.accept()).also { if (it.port != localPort) throw IOException("RELAY_LOCAL_PEER") }
            }
            bridge.tcpNoDelay = true
            pump(bridge, remote)
            pump(remote, bridge)
        }

        private fun openTunnel(grant: RelayTicket): SSLSocket {
            val endpoint = grant.origin.toHttpUrl()
            val raw = own(client.socketFactory.createSocket())
            raw.connect(InetSocketAddress(client.dns.lookup(endpoint.host).first(), endpoint.port), 8000)
            raw.tcpNoDelay = true
            val socket = own(client.sslSocketFactory.createSocket(raw, endpoint.host, endpoint.port, true) as SSLSocket)
            socket.soTimeout = 8000
            socket.sslParameters = socket.sslParameters.apply { endpointIdentificationAlgorithm = "HTTPS" }
            socket.startHandshake()
            val request = "GET /v1/tunnel HTTP/1.1\r\nHost: ${grant.origin.removePrefix("https://")}\r\n" +
                "Connection: Upgrade\r\nUpgrade: lexora-relay-v1\r\nAuthorization: Bearer ${grant.value}\r\n\r\n"
            socket.outputStream.apply { write(request.toByteArray(Charsets.US_ASCII)); flush() }
            socket.soTimeout = 12000
            val input = socket.inputStream
            val response = StringBuilder()
            while (!response.endsWith("\r\n\r\n")) {
                val byte = input.read()
                if (byte == -1 || response.length >= 8192) throw IOException("RELAY_UPGRADE_FAILED")
                response.append(byte.toChar())
            }
            val headers = response.toString().lines()
            if (headers.first().startsWith("HTTP/1.1 429 ")) throw ProtocolFailure("RELAY_RATE_LIMITED")
            if (!headers.first().startsWith("HTTP/1.1 101 ") || headers.none { it.equals("Upgrade: lexora-relay-v1", true) })
                throw IOException("RELAY_UPGRADE_FAILED")
            socket.soTimeout = 0
            return socket
        }

        private fun pump(source: Socket, target: Socket) {
            transfers.execute {
                try { source.getInputStream().copyTo(target.getOutputStream(), 32768) }
                catch (_: IOException) { }
                finally { releaseTunnel() }
            }
        }

        private fun releaseTunnel() {
            val owned = synchronized(resources) {
                if (released) return
                released = true
                resources.toList().also { resources.clear() }
            }
            owned.forEach { runCatching { it.close() } }
        }

        override fun close() {
            establishment.cancel(true)
            releaseTunnel()
            synchronized(sockets) { sockets.remove(this) }
            super.close()
        }
    }

    override fun createSocket(host: String, port: Int): Socket = throw IOException("RELAY_INVALID_TARGET")
    override fun createSocket(host: String, port: Int, local: InetAddress, localPort: Int): Socket = throw IOException("RELAY_INVALID_TARGET")
    override fun createSocket(host: InetAddress, port: Int): Socket = throw IOException("RELAY_INVALID_TARGET")
    override fun createSocket(host: InetAddress, port: Int, local: InetAddress, localPort: Int): Socket = throw IOException("RELAY_INVALID_TARGET")

    companion object {
        const val CONNECT_TIMEOUT_MS = 22000
        private val transfers = Executors.newCachedThreadPool { runnable -> Thread(runnable, "lexora-relay").apply { isDaemon = true } }
    }
}
