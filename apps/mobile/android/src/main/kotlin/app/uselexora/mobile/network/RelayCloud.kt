package app.uselexora.mobile.network

import okhttp3.ConnectionPool
import okhttp3.Dns
import okhttp3.OkHttpClient
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.Socket
import java.net.SocketAddress
import java.net.SocketException
import java.util.concurrent.TimeUnit
import javax.net.SocketFactory
import javax.net.ssl.SSLSocketFactory

internal class RelayCloud(val transport: OkHttpClient = OkHttpClient.Builder().apply {
    if (CLOUD_ORIGIN.startsWith("http://")) proxy(Proxy.NO_PROXY)
}.build()) {
    private val sockets = CloudSockets(transport)
    @Volatile var client = transport.newBuilder().connectionPool(ConnectionPool())
        .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
        .callTimeout(8, TimeUnit.SECONDS).connectTimeout(8, TimeUnit.SECONDS)
        .dns(sockets).socketFactory(sockets)
        .sslSocketFactory(CloudTls(transport.sslSocketFactory), requireNotNull(transport.x509TrustManager))
        .addInterceptor { chain ->
            try { chain.proceed(chain.request()) } finally { sockets.clear() }
        }.build()
        private set

    @Synchronized fun networkChanged() {
        val previous = client
        client = previous.newBuilder().connectionPool(ConnectionPool()).build()
        relayIO.execute { previous.connectionPool.evictAll() }
    }
}

// OkHttp 4.12 selects the proxy and resolves its actual TCP peer before creating the
// raw socket on the same call thread. Never resolve the origin on a proxy's behalf.
private class CloudSockets(private val transport: OkHttpClient) : SocketFactory(), Dns {
    private val candidates = ThreadLocal<List<InetAddress>>()
    override fun lookup(hostname: String): List<InetAddress> = transport.dns.lookup(hostname).also(candidates::set)
    fun clear() = candidates.remove()
    override fun createSocket(): Socket {
        val addresses = candidates.get()
        clear()
        if (addresses == null || addresses.size < 2) return transport.socketFactory.createSocket()
        return CloudSocket(transport, addresses)
    }
    override fun createSocket(host: String, port: Int) = transport.socketFactory.createSocket(host, port)
    override fun createSocket(host: String, port: Int, local: InetAddress, localPort: Int) = transport.socketFactory.createSocket(host, port, local, localPort)
    override fun createSocket(host: InetAddress, port: Int) = transport.socketFactory.createSocket(host, port)
    override fun createSocket(host: InetAddress, port: Int, local: InetAddress, localPort: Int) = transport.socketFactory.createSocket(host, port, local, localPort)
}

private class CloudSocket(private val transport: OkHttpClient, private val addresses: List<InetAddress>) : Socket() {
    private var race: RelayTcpDialer? = null
    private var readTimeout = 0
    @Volatile private var connected: Socket? = null
    val peer get() = connected ?: throw SocketException("Socket not connected")

    override fun connect(endpoint: SocketAddress, timeout: Int) {
        if (endpoint !is InetSocketAddress || endpoint.address !in addresses) throw SocketException("Unexpected Cloud route")
        val dialer = RelayTcpDialer(transport, timeout)
        synchronized(this) {
            if (isClosed) throw SocketException("Socket closed")
            race = dialer
        }
        val socket = dialer.connect(endpoint.port) { addresses }
        synchronized(this) {
            if (isClosed) {
                socket.close()
                throw SocketException("Socket closed")
            }
            race = null
            connected = socket
            socket.soTimeout = readTimeout
        }
    }

    override fun setSoTimeout(timeout: Int) { readTimeout = timeout; connected?.soTimeout = timeout }
    override fun getSoTimeout() = connected?.soTimeout ?: readTimeout
    override fun getInputStream() = peer.getInputStream()
    override fun getOutputStream() = peer.getOutputStream()
    override fun isClosed() = super.isClosed() || connected?.isClosed == true
    override fun isInputShutdown() = connected?.isInputShutdown == true
    override fun isOutputShutdown() = connected?.isOutputShutdown == true
    override fun close() {
        val resource = synchronized(this) {
            super.close()
            connected ?: race
        }
        resource?.close()
    }
}

// Conscrypt must receive the real connected descriptor, with OkHttp's original hostname.
private class CloudTls(private val tls: SSLSocketFactory) : SSLSocketFactory() {
    override fun createSocket(socket: Socket, host: String, port: Int, autoClose: Boolean) =
        tls.createSocket((socket as? CloudSocket)?.peer ?: socket, host, port, autoClose)
    override fun getDefaultCipherSuites() = tls.defaultCipherSuites
    override fun getSupportedCipherSuites() = tls.supportedCipherSuites
    override fun createSocket() = tls.createSocket()
    override fun createSocket(host: String, port: Int) = tls.createSocket(host, port)
    override fun createSocket(host: String, port: Int, local: InetAddress, localPort: Int) = tls.createSocket(host, port, local, localPort)
    override fun createSocket(host: InetAddress, port: Int) = tls.createSocket(host, port)
    override fun createSocket(host: InetAddress, port: Int, local: InetAddress, localPort: Int) = tls.createSocket(host, port, local, localPort)
}
