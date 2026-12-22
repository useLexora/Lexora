package app.uselexora.mobile.network

import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.session.MobileOperationFailure
import okhttp3.Call
import okhttp3.CertificatePinner
import okhttp3.Dns
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.DataInputStream
import java.io.EOFException
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketAddress
import java.net.SocketException
import java.net.SocketTimeoutException
import java.security.cert.CertificateException
import java.time.Instant
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import javax.net.ssl.ExtendedSSLSession
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLException
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLPeerUnverifiedException
import javax.net.ssl.SSLProtocolException
import javax.net.ssl.SSLSocket

class RelayCloudTest {
    private val host = "cloud.fixture.invalid"
    private val ipv4 = InetAddress.getByName("127.0.0.1")
    private val ipv6 = InetAddress.getByName("::1")
    private val certificate = HeldCertificate.Builder().addSubjectAlternativeName(host).build()
    private val pin = CertificatePinner.pin(certificate.certificate)
    private val expiry = Instant.now().plusSeconds(120).toString()
    private fun session(network: RelayCloud) = RelaySession(JSONObject().put("origin", CLOUD_ORIGIN).put("login", "fixture")
        .put("token", "t".repeat(43)).put("expiresAt", expiry), network)

    private fun network(port: Int, trusted: HeldCertificate = certificate, proxy: Proxy = Proxy.NO_PROXY,
                        answers: List<InetAddress> = listOf(ipv6, ipv4), socket: () -> Socket = { Socket() }): RelayCloud {
        val trust = HandshakeCertificates.Builder().addTrustedCertificate(trusted.certificate).build()
        val base = OkHttpClient.Builder().sslSocketFactory(trust.sslSocketFactory(), trust.trustManager)
            .proxy(proxy).socketFactory(testSockets(socket)).dns(object : Dns {
                override fun lookup(hostname: String): List<InetAddress> {
                    check(hostname == if (proxy == Proxy.NO_PROXY) host else "proxy.fixture.invalid")
                    return answers
                }
            }).addInterceptor { chain ->
                val request = chain.request()
                val local = request.url.newBuilder().scheme("https").host(host).port(port).build()
                chain.proceed(request.newBuilder().url(local).build())
            }.build()
        return RelayCloud(base)
    }

    private fun server(identity: HeldCertificate = certificate, proxy: Boolean = false, use: (MockWebServer) -> Unit) {
        MockWebServer().use { server ->
            server.protocols = listOf(Protocol.HTTP_1_1)
            server.useHttps(HandshakeCertificates.Builder().heldCertificate(identity).build().sslSocketFactory(), proxy)
            server.start(ipv4, 0)
            use(server)
        }
    }

    private fun failure(code: String, operation: () -> Unit): ProtocolFailure {
        val error = assertThrows(ProtocolFailure::class.java, operation)
        assertEquals(code, error.code)
        return error
    }

    @Test fun unreachableFirstFamilyFallsBackForLookupReviewAndTicketWithoutRepeatingPostOn503() = server { cloud ->
        val attempts = CopyOnWriteArrayList<InetAddress>()
        val relay = session(network(cloud.port) {
            object : Socket() {
                override fun connect(endpoint: SocketAddress, timeout: Int) {
                    attempts.add((endpoint as InetSocketAddress).address)
                    super.connect(endpoint, timeout)
                }
            }
        })
        cloud.enqueue(MockResponse().setBody("{\"items\":[]}").setHeader("Connection", "close"))
        cloud.enqueue(MockResponse().setBody("""{"login":"fixture","expiresAt":"$expiry","relayPaused":false}""")
            .setHeader("Connection", "close"))
        cloud.enqueue(MockResponse().setResponseCode(503).setHeader("Retry-After", "0"))
        cloud.enqueue(MockResponse().setResponseCode(401))
        assertTrue(relay.lookupPairings().isEmpty())
        relay.checkRelayAccess()
        val transport = relay.transport("service", "profile", pin)
        try { failure("RELAY_UNAVAILABLE") { transport.request("/v1/device").close() } } finally { transport.close() }
        assertEquals(listOf(ipv6, ipv4, ipv6, ipv4, ipv6, ipv4), attempts)
        assertEquals(3, cloud.requestCount)
        for (path in listOf("/v1/relay/pairings/lookup", "/v1/auth/me", "/v1/relay/tickets")) {
            val request = cloud.takeRequest(1, TimeUnit.SECONDS)!!
            assertEquals("POST", request.method)
            assertEquals(path, request.path)
            assertEquals("$host:${cloud.port}", request.getHeader("Host"))
            assertNotNull(request.handshake)
            assertTrue(request.bodySize > 0)
        }
    }

    @Test fun ipv6WinnerKeepsTheOriginalDomainForSniAndHostWhenIpv4Fails() {
        val tls = HandshakeCertificates.Builder().heldCertificate(certificate).build().sslContext()
        tls.serverSocketFactory.createServerSocket(0, 1, ipv6).use { server ->
            server.soTimeout = 4000
            val relay = session(network(server.localPort, answers = listOf(ipv4, ipv6)))
            val lookup = CompletableFuture.supplyAsync { relay.lookupPairings() }
            (server.accept() as SSLSocket).use { peer ->
                peer.soTimeout = 3000
                val reader = peer.inputStream.bufferedReader(Charsets.US_ASCII)
                val headers = generateSequence { reader.readLine() }.takeWhile { it.isNotEmpty() }.toList()
                val sni = (peer.session as ExtendedSSLSession).requestedServerNames.single() as SNIHostName
                assertEquals(host, sni.asciiName)
                assertTrue(headers.contains("Host: $host:${server.localPort}"))
                assertEquals("{}", String(CharArray(2) { reader.read().toChar() }))
                peer.outputStream.write("HTTP/1.1 200 OK\r\nContent-Length: 12\r\nConnection: close\r\n\r\n{\"items\":[]}".toByteArray())
            }
            assertTrue(lookup.get(3, TimeUnit.SECONDS).isEmpty())
        }
    }

    @Test fun stalledFirstAddressIsCancelledByTcpWinnerAndAbortingACallClosesBothCandidates() = server { cloud ->
        for (cancel in listOf(false, true)) {
            val stalled = CountDownLatch(if (cancel) 2 else 1)
            val closed = CountDownLatch(stalled.count.toInt())
            val relay = session(network(cloud.port) {
                object : Socket() {
                    private val stopped = CountDownLatch(1)
                    override fun connect(endpoint: SocketAddress, timeout: Int) {
                        if (!cancel && (endpoint as InetSocketAddress).address == ipv4) return super.connect(endpoint, timeout)
                        stalled.countDown()
                        if (stopped.await(5, TimeUnit.SECONDS)) closed.countDown()
                        throw SocketException("Fixture unreachable")
                    }
                    override fun close() { stopped.countDown(); super.close() }
                }
            })
            val bound = CompletableFuture<Call>()
            cloud.enqueue(MockResponse().setResponseCode(429))
            val result = CompletableFuture.supplyAsync {
                runCatching { relay.checkRelayAccess { bound.complete(it) } }.exceptionOrNull()?.relayFailure()?.code
            }
            assertTrue(stalled.await(2, TimeUnit.SECONDS))
            if (cancel) bound.get(1, TimeUnit.SECONDS).cancel()
            assertEquals(if (cancel) "RELAY_UNAVAILABLE" else "RELAY_RATE_LIMITED", result.get(3, TimeUnit.SECONDS))
            assertTrue(closed.await(1, TimeUnit.SECONDS))
        }
        assertEquals(1, cloud.requestCount)
    }

    @Test fun cloudUsesOnlyTheSelectedProxyAndKeepsTheOriginForTlsAndHost() = server(proxy = true) { cloud ->
        val proxy = Proxy(Proxy.Type.HTTP, InetSocketAddress.createUnresolved("proxy.fixture.invalid", cloud.port))
        cloud.enqueue(MockResponse().setSocketPolicy(SocketPolicy.UPGRADE_TO_SSL_AT_END))
        cloud.enqueue(MockResponse().setBody("{\"items\":[]}"))
        assertTrue(session(network(cloud.port, proxy = proxy)).lookupPairings().isEmpty())
        val tunnel = cloud.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("CONNECT $host:${cloud.port} HTTP/1.1", tunnel.requestLine)
        assertNull(tunnel.getHeader("Authorization"))
        val request = cloud.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("$host:${cloud.port}", request.getHeader("Host"))
        assertNotNull(request.handshake)
    }

    @Test fun aNetworkChangeReplacesThePoolForExistingSessionsAndLostResponsesDoNotReplay() = server { cloud ->
        val network = network(cloud.port)
        val relay = session(network)
        repeat(3) { cloud.enqueue(MockResponse().setBody("{\"items\":[]}")) }
        repeat(2) { assertTrue(relay.lookupPairings().isEmpty()) }
        network.networkChanged()
        assertTrue(relay.lookupPairings().isEmpty())
        assertEquals(listOf(0, 1, 0), List(3) { cloud.takeRequest(1, TimeUnit.SECONDS)!!.sequenceNumber })
        cloud.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
        cloud.enqueue(MockResponse().setResponseCode(401))
        failure("RELAY_UNAVAILABLE") { relay.lookupPairings() }
        assertEquals(4, cloud.requestCount)
        assertEquals("{}", cloud.takeRequest(1, TimeUnit.SECONDS)!!.body.readUtf8())
    }

    private fun checkOuterFailures(port: Int, cloud: RelayCloud, expected: String) {
        val relay = session(cloud)
        failure(expected) { relay.lookupPairings() }
        val node = RelaySocketFactory(cloud.transport) { RelayTicket("https://$host:$port", "fixture") }
        for (transport in listOf(relay.transport("service", "profile", pin), PinnedTransport(null, pin, relay = node))) {
            try {
                failure(expected) { transport.request("/v1/device", timeoutMs = 4000).close() }
                val failed = CompletableFuture<Throwable>()
                val ws = transport.socket("/v1/rpc", "device-fixture", object : WebSocketListener() {
                    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                        response?.close()
                        failed.complete(t)
                    }
                })
                try {
                    val error = failed.get(4, TimeUnit.SECONDS)
                    assertEquals(expected, error.relayFailure()?.code)
                    assertEquals(expected, MobileOperationFailure.from(error).code)
                } finally { ws.cancel() }
            } finally { transport.close() }
        }
    }

    @Test fun eofAfterClientHelloIsTemporaryForCloudAndNodeAcrossHttpAndWebSocket() {
        ServerSocket(0, 5, ipv4).use { server ->
            server.soTimeout = 4000
            val closeAfterHello = CompletableFuture.runAsync {
                repeat(5) {
                    server.accept().use { socket ->
                        socket.soTimeout = 3000
                        val input = DataInputStream(socket.getInputStream())
                        assertEquals(22, input.readUnsignedByte())
                        input.readUnsignedShort()
                        val record = ByteArray(input.readUnsignedShort()).also(input::readFully)
                        assertEquals(1, record.first().toInt())
                    }
                }
            }
            checkOuterFailures(server.localPort, network(server.localPort), "RELAY_UNAVAILABLE")
            closeAfterHello.get(4, TimeUnit.SECONDS)
        }
    }

    @Test fun untrustedChainOrWrongNameNeverReachesHttpOrBecomesRecoverable() {
        for (trusted in listOf(false, true)) {
            val identity = HeldCertificate.Builder().addSubjectAlternativeName(if (trusted) "wrong.fixture.invalid" else host).build()
            server(identity) { server ->
                checkOuterFailures(server.port, network(server.port, if (trusted) identity else certificate), "RELAY_TLS_FAILED")
                assertEquals(0, server.requestCount)
            }
        }
    }

    @Test fun onlyExplicitHandshakeTransportErrorsAreRecoverableAndIdentityFailureWins() {
        fun handshake(cause: Throwable) = SSLHandshakeException("handshake failed").initCause(cause)
        for (error in listOf(handshake(EOFException()), handshake(SocketTimeoutException()), handshake(SocketException()),
            SSLHandshakeException("Connection closed by peer"), handshake(IOException("Connection closed by peer")),
            SSLHandshakeException("SSL handshake aborted: ssl=0x1234: I/O error during system call, Connection reset by peer"))) {
            assertEquals("RELAY_UNAVAILABLE", IOException(error).relayTransportFailure().code)
        }
        for (error in listOf(SSLHandshakeException("handshake failed"), SSLException("unknown TLS error"),
            SSLPeerUnverifiedException("Connection closed by peer"), SSLProtocolException("failure").initCause(EOFException()),
            handshake(CertificateException(EOFException())), handshake(SSLPeerUnverifiedException("peer")))) {
            assertEquals("RELAY_TLS_FAILED", IOException(error).relayTransportFailure().code)
        }
    }
}
