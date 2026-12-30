package app.uselexora.mobile.network

import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HeldCertificate
import java.io.ByteArrayInputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketAddress
import javax.net.SocketFactory
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory

private val cloudEndpoint = CLOUD_ORIGIN.toHttpUrl()
private val relayEndpoint = RELAY_ORIGIN.toHttpUrl()

internal fun edgeCertificate(origin: String = RELAY_ORIGIN): HeldCertificate = HeldCertificate.Builder().apply {
    for (host in setOf("127.0.0.1", origin.toHttpUrl().host)) addSubjectAlternativeName(host)
}.build()

internal fun OkHttpClient.routeCloud(server: MockWebServer): OkHttpClient = newBuilder().addInterceptor { chain ->
    val request = chain.request()
    check(request.url.scheme == cloudEndpoint.scheme && request.url.host == cloudEndpoint.host && request.url.port == cloudEndpoint.port)
    val local = request.url.newBuilder().scheme("https").host("127.0.0.1").port(server.port).build()
    chain.proceed(request.newBuilder().url(local).build())
}.build()

internal fun OkHttpClient.routeRelay(localPort: Int, target: () -> HttpUrl = { relayEndpoint }): OkHttpClient = newBuilder().dns(object : Dns {
    override fun lookup(hostname: String): List<InetAddress> {
        check(hostname == target().host || hostname == "127.0.0.1")
        return listOf(InetAddress.getByName("127.0.0.1"))
    }
}).socketFactory(testSockets {
    object : Socket() {
        override fun connect(endpoint: SocketAddress, timeout: Int) {
            check(endpoint is InetSocketAddress && endpoint.address.isLoopbackAddress)
            super.connect(if (endpoint.port == target().port) InetSocketAddress(endpoint.address, localPort) else endpoint, timeout)
        }
    }
}).build()

internal fun testSockets(create: () -> Socket): SocketFactory = object : SocketFactory() {
    override fun createSocket() = create()
    override fun createSocket(host: String, port: Int): Socket = error("Unexpected connection")
    override fun createSocket(host: String, port: Int, local: InetAddress, localPort: Int): Socket = error("Unexpected connection")
    override fun createSocket(host: InetAddress, port: Int): Socket = error("Unexpected connection")
    override fun createSocket(host: InetAddress, port: Int, local: InetAddress, localPort: Int): Socket = error("Unexpected connection")
}

internal class RelayPeer(val outer: SSLSocket) {
    class Frame(val type: Int, val flags: Int, val id: Int, val value: Int, val bytes: ByteArray)
    private val input = DataInputStream(outer.inputStream)
    private val output = DataOutputStream(outer.outputStream.buffered())

    init {
        output.writeBytes("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: lexora-relay-v2\r\n\r\n")
        output.flush()
    }

    fun next(version: Int = input.readUnsignedByte()): Frame {
        check(version == 0)
        val type = input.readUnsignedByte()
        val flags = input.readUnsignedShort()
        val id = input.readInt()
        val value = input.readInt()
        if (type == 0) check(value in 0..32768)
        return Frame(type, flags, id, value, ByteArray(if (type == 0) value else 0).also(input::readFully))
    }

    fun send(type: Int, flags: Int, id: Int, value: Int = 0, bytes: ByteArray? = null) {
        output.writeByte(0)
        output.writeByte(type)
        output.writeShort(flags)
        output.writeInt(id)
        output.writeInt(bytes?.size ?: value)
        bytes?.let(output::write)
        output.flush()
    }

    fun syn(id: Int) {
        val frame = next()
        check(frame.type == 1 && frame.flags == 1 && frame.id == id && frame.value == 0)
    }

    fun core(tls: SSLSocketFactory, id: Int, operation: (SSLSocket) -> Unit) {
        syn(id)
        send(1, 2, id)
        var ended = false
        fun receive(): ByteArray? {
            val frame = next()
            check(frame.id == id)
            if (frame.flags and 12 != 0) { ended = true; return null }
            check(frame.type == 0 && frame.value > 0)
            return frame.bytes
        }
        val stream = object : Socket() {
            val source = object : InputStream() {
                private var pending = ByteArrayInputStream(byteArrayOf())
                override fun read(): Int = ByteArray(1).let { if (read(it) < 0) -1 else it[0].toInt() and 255 }
                override fun read(bytes: ByteArray, offset: Int, length: Int): Int {
                    if (pending.available() == 0) {
                        if (ended) return -1
                        pending = ByteArrayInputStream(receive() ?: return -1)
                    }
                    return pending.read(bytes, offset, length)
                }
            }
            val sink = object : OutputStream() {
                override fun write(byte: Int) = write(byteArrayOf(byte.toByte()))
                override fun write(bytes: ByteArray, offset: Int, length: Int) = send(0, 0, id, bytes = bytes.copyOfRange(offset, offset + length))
            }
            override fun isConnected() = true
            override fun getInetAddress(): InetAddress = outer.inetAddress
            override fun getInputStream(): InputStream = source
            override fun getOutputStream(): OutputStream = sink
        }
        (tls.createSocket(stream, "127.0.0.1", 443, true) as SSLSocket).use { inner ->
            inner.useClientMode = false
            operation(inner)
        }
        if (!ended) send(1, 4, id)
        while (!ended) receive()
    }
}
