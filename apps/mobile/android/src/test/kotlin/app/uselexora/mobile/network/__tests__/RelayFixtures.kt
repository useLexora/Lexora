package app.uselexora.mobile.network

import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HeldCertificate
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketAddress
import javax.net.SocketFactory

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
}).socketFactory(object : SocketFactory() {
    override fun createSocket() = object : Socket() {
        override fun connect(endpoint: SocketAddress, timeout: Int) {
            check(endpoint is InetSocketAddress && endpoint.address.isLoopbackAddress)
            super.connect(if (endpoint.port == target().port) InetSocketAddress(endpoint.address, localPort) else endpoint, timeout)
        }
    }
    override fun createSocket(host: String, port: Int): Socket = error("Unexpected connection")
    override fun createSocket(host: String, port: Int, local: InetAddress, localPort: Int): Socket = error("Unexpected connection")
    override fun createSocket(host: InetAddress, port: Int): Socket = error("Unexpected connection")
    override fun createSocket(host: InetAddress, port: Int, local: InetAddress, localPort: Int): Socket = error("Unexpected connection")
}).build()
