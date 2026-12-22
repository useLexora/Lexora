package app.uselexora.mobile.network

import app.uselexora.mobile.protocol.ProtocolFailure
import okhttp3.Call
import okhttp3.CertificatePinner
import okhttp3.EventListener
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.SocketTimeoutException
import java.time.Instant
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import javax.net.ssl.ExtendedSSLSession
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLSocket

class RelayTransportTest {
    private val address = "127.0.0.1"
    private val edge = edgeCertificate()
    private val core = HeldCertificate.Builder().addSubjectAlternativeName(address).build()
    private val trusted = HandshakeCertificates.Builder().addTrustedCertificate(edge.certificate).build()

    private fun edgeClient(port: Int) = OkHttpClient.Builder().sslSocketFactory(trusted.sslSocketFactory(), trusted.trustManager)
        .build().routeRelay(port)

    private fun SSLSocket.headers(): List<String> {
        val reader = inputStream.bufferedReader(Charsets.US_ASCII)
        return generateSequence { reader.readLine() }.takeWhile { it.isNotEmpty() }.toList()
    }

    private fun exchange(pin: String, accepted: Boolean) {
        val server = HandshakeCertificates.Builder().heldCertificate(edge).build().sslContext().serverSocketFactory
        val inner = HandshakeCertificates.Builder().heldCertificate(core).build().sslSocketFactory()
        server.createServerSocket(0, 1, InetAddress.getByName(address)).use { listener ->
            listener.soTimeout = 5000
            val result = CompletableFuture.supplyAsync {
                (listener.accept() as SSLSocket).use { outer ->
                    outer.soTimeout = 5000
                    val request = outer.headers()
                    assertEquals("GET /v1/tunnel HTTP/1.1", request.first())
                    assertTrue(request.contains("Host: ${java.net.URI(RELAY_ORIGIN).rawAuthority}"))
                    assertTrue(request.contains("Authorization: Bearer relay-ticket"))
                    assertFalse(request.any { it.contains("device-credential") || it.contains("saved.invalid") })
                    outer.outputStream.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: lexora-relay-v1\r\n\r\n".toByteArray())
                    (inner.createSocket(outer, address, 443, true) as SSLSocket).use { tunnel ->
                        tunnel.useClientMode = false
                        val headers = try { tunnel.headers() } catch (error: IOException) {
                            if (accepted) throw error
                            emptyList()
                        }
                        if (accepted) {
                            assertEquals("GET /v1/device HTTP/1.1", headers.first())
                            assertTrue(headers.contains("Authorization: Bearer device-credential"))
                            assertFalse(headers.any { it.contains("relay-ticket") })
                            tunnel.outputStream.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".toByteArray())
                        } else assertTrue(headers.isEmpty())
                    }
                }
            }
            val factory = RelaySocketFactory(edgeClient(listener.localPort)) { RelayTicket(RELAY_ORIGIN, "relay-ticket") }
            val transport = PinnedTransport("https://saved.invalid", pin, relay = factory)
            try {
                fun read() = transport.request("/v1/device", credential = "device-credential", timeoutMs = 5000).use { it.body!!.string() }
                if (accepted) assertEquals("{}", read()) else assertThrows(IOException::class.java) { read() }
                result.get(6, TimeUnit.SECONDS)
            } finally { transport.close() }
        }
    }

    @Test fun eachNewTunnelUsesItsOwnNodeForDnsTlsAndUpgrade() {
        val grants = listOf("west-1", "east-2", "wrong-name").mapIndexed { index, name ->
            RelayTicket("https://$name.relay.uselexora.app", index.toString().repeat(43))
        }
        val certificate = HeldCertificate.Builder().apply {
            for (grant in grants.take(2)) addSubjectAlternativeName(grant.origin.toHttpUrl().host)
        }.build()
        val server = HandshakeCertificates.Builder().heldCertificate(certificate).build().sslContext().serverSocketFactory
        val trust = HandshakeCertificates.Builder().addTrustedCertificate(certificate.certificate).build()
        server.createServerSocket(0, 1, InetAddress.getByName(address)).use { listener ->
            listener.soTimeout = 5000
            var expected = grants.first().origin.toHttpUrl()
            val client = OkHttpClient.Builder().sslSocketFactory(trust.sslSocketFactory(), trust.trustManager)
                .build().routeRelay(listener.localPort) { expected }
            val issued = grants.iterator()
            RelaySocketFactory(client) { issued.next() }.use { factory ->
                for (grant in grants) factory.createSocket().use { socket ->
                    expected = grant.origin.toHttpUrl()
                    val connecting = CompletableFuture.supplyAsync {
                        runCatching { socket.connect(InetSocketAddress(address, 443), 5000) }.exceptionOrNull()
                    }
                    (listener.accept() as SSLSocket).use { outer ->
                        outer.soTimeout = 5000
                        if (grant === grants.last()) {
                            val request = try { outer.headers() } catch (_: IOException) { emptyList() }
                            assertTrue(request.isEmpty())
                            assertEquals("RELAY_TLS_FAILED", connecting.get(5, TimeUnit.SECONDS)?.relayFailure()?.code)
                        } else {
                            val request = outer.headers()
                            val sni = (outer.session as ExtendedSSLSession).requestedServerNames.single() as SNIHostName
                            assertEquals(expected.host, sni.asciiName)
                            assertEquals("GET /v1/tunnel HTTP/1.1", request.first())
                            assertTrue(request.contains("Host: ${expected.host}"))
                            assertTrue(request.contains("Connection: Upgrade"))
                            assertTrue(request.contains("Upgrade: lexora-relay-v1"))
                            assertTrue(request.contains("Authorization: Bearer ${grant.value}"))
                            outer.outputStream.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: lexora-relay-v1\r\n\r\n".toByteArray())
                            assertNull(connecting.get(5, TimeUnit.SECONDS))
                        }
                    }
                }
            }
        }
    }

    @Test fun closingTransportCancelsOnlyItsInFlightTicketEvenWithASharedCloudClient() {
        val cancelled = CompletableFuture<Call>()
        val client = OkHttpClient.Builder().sslSocketFactory(trusted.sslSocketFactory(), trusted.trustManager)
            .eventListener(object : EventListener() {
                override fun canceled(call: Call) { cancelled.complete(call) }
            }).callTimeout(8, TimeUnit.SECONDS).build()
        val respond = CountDownLatch(1)
        MockWebServer().use { cloud ->
            cloud.useHttps(HandshakeCertificates.Builder().heldCertificate(edge).build().sslSocketFactory(), false)
            cloud.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    respond.await(5, TimeUnit.SECONDS)
                    return MockResponse().setResponseCode(429)
                }
            }
            cloud.start(InetAddress.getByName(address), 0)
            val session = RelaySession(JSONObject().put("origin", CLOUD_ORIGIN).put("login", "fixture")
                .put("token", "t".repeat(43)).put("expiresAt", Instant.now().plusSeconds(60).toString()), client.routeCloud(cloud))
            fun transport() = session.transport("service", "profile", CertificatePinner.pin(core.certificate))
            fun start(transport: PinnedTransport) = CompletableFuture.supplyAsync {
                runCatching { transport.request("/v1/device").close() }.exceptionOrNull()
            }
            val previous = transport()
            val replacement = transport()
            try {
                val first = start(previous)
                assertEquals("/v1/relay/tickets", cloud.takeRequest(3, TimeUnit.SECONDS)?.path)
                val second = start(replacement)
                assertEquals("/v1/relay/tickets", cloud.takeRequest(3, TimeUnit.SECONDS)?.path)
                previous.close()
                previous.close()
                assertTrue(cancelled.get(2, TimeUnit.SECONDS).isCanceled())
                assertNotNull(first.get(2, TimeUnit.SECONDS))
                respond.countDown()
                assertEquals("RELAY_RATE_LIMITED", (second.get(3, TimeUnit.SECONDS) as ProtocolFailure).code)
            } finally {
                respond.countDown()
                previous.close()
                replacement.close()
            }
        }
    }

    @Test fun disablingAServiceAndSigningOutStopItsIndependentTransfersWithoutStoppingOtherRoutes() {
        val connections = RelayTransports()
        val respond = CountDownLatch(1)
        MockWebServer().use { cloud ->
            cloud.useHttps(HandshakeCertificates.Builder().heldCertificate(edge).build().sslSocketFactory(), false)
            cloud.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    if (request.path == "/v1/device") return MockResponse().setBody("direct")
                    respond.await(8, TimeUnit.SECONDS)
                    return MockResponse().setResponseCode(429)
                }
            }
            cloud.start(InetAddress.getByName(address), 0)
            val client = OkHttpClient.Builder().sslSocketFactory(trusted.sslSocketFactory(), trusted.trustManager).build().routeCloud(cloud)
            val enabled = java.util.concurrent.ConcurrentHashMap.newKeySet<String>().apply { addAll(listOf("one", "two", "other")) }
            fun session(id: String, token: Char) = RelaySession(JSONObject().put("origin", CLOUD_ORIGIN).put("login", "fixture-$token")
                .put("token", token.toString().repeat(43)).put("expiresAt", Instant.now().plusSeconds(60).toString()),
                client, connections.Owner(id) { enabled.contains(id) })
            val first = session("one", 'a')
            val second = session("two", 'a')
            val other = session("other", 'b')
            val pin = CertificatePinner.pin(core.certificate)
            val download = first.transport("one", "profile", pin)
            val upload = first.transport("one", "profile", pin)
            val shared = second.transport("two", "profile", pin)
            val separate = other.transport("other", "profile", pin)
            val direct = PinnedTransport("https://$address:${cloud.port}", CertificatePinner.pin(edge.certificate))
            fun start(transport: PinnedTransport): CompletableFuture<Throwable?> {
                val request = CompletableFuture.supplyAsync { runCatching { transport.request("/v1/device").close() }.exceptionOrNull() }
                assertEquals("/v1/relay/tickets", cloud.takeRequest(3, TimeUnit.SECONDS)?.path)
                return request
            }
            fun assertStopped(transport: PinnedTransport) {
                assertEquals("CONNECTION_CLOSED", assertThrows(ProtocolFailure::class.java) { transport.request("/v1/device").close() }.code)
            }
            try {
                val inFlight = start(download)
                val stillRunning = start(shared)
                val unaffected = start(separate)
                enabled.remove("one")
                connections.disable("one", first)
                assertNotNull(inFlight.get(2, TimeUnit.SECONDS))
                assertStopped(download)
                assertStopped(upload)
                assertEquals("RELAY_DISABLED", assertThrows(ProtocolFailure::class.java) { first.transport("one", "profile", pin) }.code)
                assertFalse(stillRunning.isDone)
                enabled.remove("two")
                connections.signOut(listOf(first.record()))
                assertNotNull(stillRunning.get(2, TimeUnit.SECONDS))
                assertStopped(shared)
                assertEquals(3, cloud.requestCount)
                respond.countDown()
                assertEquals("RELAY_RATE_LIMITED", (unaffected.get(3, TimeUnit.SECONDS) as ProtocolFailure).code)
                assertEquals("direct", direct.request("/v1/device").use { it.body!!.string() })
            } finally {
                respond.countDown()
                listOf(download, upload, shared, separate, direct).forEach(PinnedTransport::close)
            }
        }
    }

    private fun SSLSocket.expectDisconnect() {
        soTimeout = 2500
        try { assertEquals(-1, inputStream.read()) }
        catch (failure: SocketTimeoutException) { throw failure }
        catch (_: IOException) { }
    }

    @Test fun closingDuringUpgradeOrAfterBridgingReleasesOnlyThatTunnel() {
        val server = HandshakeCertificates.Builder().heldCertificate(edge).build().sslContext().serverSocketFactory
        val target = InetSocketAddress(address, 443)
        server.createServerSocket(0, 2, InetAddress.getByName(address)).use { listener ->
            listener.soTimeout = 4000
            RelaySocketFactory(edgeClient(listener.localPort)) { RelayTicket(RELAY_ORIGIN, "fixture") }.use { factory ->
                val old = factory.createSocket()
                val waiting = CompletableFuture.supplyAsync { runCatching { old.connect(target, 8000) }.exceptionOrNull() }
                (listener.accept() as SSLSocket).use { previous ->
                    previous.soTimeout = 3000
                    assertTrue(previous.headers().isNotEmpty())
                    val next = factory.createSocket()
                    val connecting = CompletableFuture.runAsync { next.connect(target, 8000) }
                    (listener.accept() as SSLSocket).use { current ->
                        current.soTimeout = 3000
                        assertTrue(current.headers().isNotEmpty())
                        old.close()
                        old.close()
                        previous.expectDisconnect()
                        assertTrue(waiting.get(2, TimeUnit.SECONDS) is IOException)
                        current.outputStream.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: lexora-relay-v1\r\n\r\n".toByteArray())
                        connecting.get(2, TimeUnit.SECONDS)
                        next.outputStream.write(42)
                        assertEquals(42, current.inputStream.read())
                        current.outputStream.write(24)
                        next.soTimeout = 2000
                        assertEquals(24, next.inputStream.read())
                        factory.close()
                        assertTrue(next.isClosed)
                        current.expectDisconnect()
                    }
                }
            }
        }
    }

    @Test fun totalConnectDeadlineInterruptsAnIncompleteUpgradeAndClosesTheOuterSocket() {
        val server = HandshakeCertificates.Builder().heldCertificate(edge).build().sslContext().serverSocketFactory
        server.createServerSocket(0, 1, InetAddress.getByName(address)).use { listener ->
            listener.soTimeout = 3000
            RelaySocketFactory(edgeClient(listener.localPort)) { RelayTicket(RELAY_ORIGIN, "fixture") }.use { factory ->
                val socket = factory.createSocket()
                val failure = CompletableFuture.supplyAsync {
                    assertThrows(IOException::class.java) { socket.connect(InetSocketAddress(address, 443), 1500) }
                }
                (listener.accept() as SSLSocket).use { remote ->
                    remote.soTimeout = 3000
                    assertTrue(remote.headers().isNotEmpty())
                    remote.outputStream.write("HTTP/1.1 101 Switching Protocols\r\n".toByteArray())
                    remote.expectDisconnect()
                    assertEquals("RELAY_UNAVAILABLE", failure.get(2, TimeUnit.SECONDS).relayFailure()?.code)
                    assertTrue(socket.isClosed)
                }
            }
        }
    }

    @Test fun relayGetsOnlyItsTicketAndPinnedCoreGetsOnlyTheDeviceCredential() {
        exchange(CertificatePinner.pin(core.certificate), true)
    }

    @Test fun trustedRelayCannotSubstituteAKeyForThePairedCore() {
        exchange(CertificatePinner.pin(edge.certificate), false)
    }
}
