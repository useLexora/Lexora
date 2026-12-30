package app.uselexora.mobile.network

import app.uselexora.mobile.protocol.ProtocolFailure
import okhttp3.Call
import okhttp3.CertificatePinner
import okhttp3.Dns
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
import java.net.Socket
import java.net.SocketAddress
import java.net.SocketException
import java.net.SocketTimeoutException
import java.time.Instant
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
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
                    assertEquals("GET /v2/tunnel HTTP/1.1", request.first())
                    assertTrue(request.contains("Host: ${java.net.URI(RELAY_ORIGIN).rawAuthority}"))
                    assertTrue(request.contains("Upgrade: lexora-relay-v2"))
                    assertTrue(request.contains("Authorization: Bearer relay-ticket"))
                    assertFalse(request.any { it.contains("device-credential") || it.contains("saved.invalid") })
                    RelayPeer(outer).core(inner, 1) { tunnel ->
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
                            assertEquals("GET /v2/tunnel HTTP/1.1", request.first())
                            assertTrue(request.contains("Host: ${expected.host}"))
                            assertTrue(request.contains("Connection: Upgrade"))
                            assertTrue(request.contains("Upgrade: lexora-relay-v2"))
                            assertTrue(request.contains("Authorization: Bearer ${grant.value}"))
                            val peer = RelayPeer(outer)
                            assertNull(connecting.get(5, TimeUnit.SECONDS))
                            peer.syn(1)
                            peer.send(3, 0, 0)
                            socket.soTimeout = 3000
                            assertEquals(-1, socket.inputStream.read())
                        }
                    }
                }
            }
        }
    }

    private inner class DualStack(private val relayPort: Int?) {
        val ipv6 = InetAddress.getByName("::1")
        val ipv4 = InetAddress.getByName(address)
        val attempts = CopyOnWriteArrayList<InetAddress>()
        val blocked = CountDownLatch(if (relayPort == null) 2 else 1)
        val cancelled = CountDownLatch(if (relayPort == null) 2 else 1)
        val client = OkHttpClient.Builder().sslSocketFactory(trusted.sslSocketFactory(), trusted.trustManager)
            .dns(object : Dns {
                override fun lookup(hostname: String) = listOf(ipv6, InetAddress.getByName("::2"), ipv4)
            }).socketFactory(testSockets {
                object : Socket() {
                    private val stopped = CountDownLatch(1)
                    override fun connect(endpoint: SocketAddress, timeout: Int) {
                        val ip = (endpoint as InetSocketAddress).address
                        attempts.add(ip)
                        check(timeout in 1..8000)
                        if (ip == ipv4 && relayPort != null) {
                            super.connect(InetSocketAddress(ip, relayPort), timeout)
                            return
                        }
                        blocked.countDown()
                        if (stopped.await(5, TimeUnit.SECONDS)) cancelled.countDown()
                        throw SocketException("Unreachable candidate")
                    }
                    override fun close() { stopped.countDown(); super.close() }
                }
            }).build()
    }

    @Test fun aStalledFirstAddressDoesNotBlockTheOtherFamilyOrExposeTheTicketTwice() {
        val server = HandshakeCertificates.Builder().heldCertificate(edge).build().sslContext().serverSocketFactory
        server.createServerSocket(0, 1, InetAddress.getByName(address)).use { listener ->
            listener.soTimeout = 3000
            val dns = DualStack(listener.localPort)
            val issued = AtomicInteger()
            RelaySocketFactory(dns.client) { issued.incrementAndGet(); RelayTicket(RELAY_ORIGIN, "fixture") }.use { factory ->
                val opening = CompletableFuture.runAsync { factory.createSocket().connect(InetSocketAddress(address, 443), 4000) }
                (listener.accept() as SSLSocket).use { outer ->
                    outer.soTimeout = 3000
                    val headers = outer.headers()
                    assertTrue(headers.contains("Authorization: Bearer fixture"))
                    assertTrue(headers.contains("Host: ${RELAY_ORIGIN.removePrefix("https://")}"))
                    val peer = RelayPeer(outer)
                    opening.get(3, TimeUnit.SECONDS)
                    peer.syn(1)
                    assertTrue(dns.cancelled.await(2, TimeUnit.SECONDS))
                    assertEquals(listOf(dns.ipv6, dns.ipv4), dns.attempts)
                    assertEquals(1, issued.get())
                }
            }
        }
    }

    @Test fun cancellingDuringAddressSelectionClosesBothProbesWithoutStartingTheThird() {
        val dns = DualStack(null)
        RelaySocketFactory(dns.client) { RelayTicket(RELAY_ORIGIN, "fixture") }.use { factory ->
            val socket = factory.createSocket()
            val opening = CompletableFuture.supplyAsync {
                runCatching { socket.connect(InetSocketAddress(address, 443), 4000) }.exceptionOrNull()
            }
            assertTrue(dns.blocked.await(2, TimeUnit.SECONDS))
            socket.close()
            assertTrue(opening.get(2, TimeUnit.SECONDS) is IOException)
            assertTrue(dns.cancelled.await(2, TimeUnit.SECONDS))
            assertEquals(listOf(dns.ipv6, dns.ipv4), dns.attempts)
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
            fun transport(profile: String) = session.transport("service", profile, CertificatePinner.pin(core.certificate))
            fun start(transport: PinnedTransport) = CompletableFuture.supplyAsync {
                runCatching { transport.request("/v1/device").close() }.exceptionOrNull()
            }
            val previous = transport("previous")
            val replacement = transport("next")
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
            val separate = other.transport("one", "profile", pin)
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

    private fun SSLSocket.readOrEof(): Int {
        soTimeout = 2500
        return try { inputStream.read() }
        catch (failure: SocketTimeoutException) { throw failure }
        catch (_: IOException) { -1 }
    }

    @Test fun concurrentOpensShareOneUpgradeAndCancellingTheFirstDoesNotStopTheSecond() {
        val server = HandshakeCertificates.Builder().heldCertificate(edge).build().sslContext().serverSocketFactory
        val target = InetSocketAddress(address, 443)
        server.createServerSocket(0, 2, InetAddress.getByName(address)).use { listener ->
            listener.soTimeout = 4000
            val joined = CountDownLatch(2)
            val tunnel = RelayTunnel(edgeClient(listener.localPort), { RelayTicket(RELAY_ORIGIN, "fixture") })
            RelaySocketFactory(tunnel) { bridge ->
                val opening = tunnel.reserve()
                joined.countDown()
                opening.open(bridge) {}
            }.use { factory ->
                val old = factory.createSocket()
                val waiting = CompletableFuture.supplyAsync { runCatching { old.connect(target, 8000) }.exceptionOrNull() }
                (listener.accept() as SSLSocket).use { previous ->
                    previous.soTimeout = 3000
                    assertTrue(previous.headers().isNotEmpty())
                    val next = factory.createSocket()
                    val connecting = CompletableFuture.runAsync { next.connect(target, 8000) }
                    assertTrue(joined.await(2, TimeUnit.SECONDS))
                    old.close()
                    old.close()
                    assertTrue(waiting.get(2, TimeUnit.SECONDS) is IOException)
                    val peer = RelayPeer(previous)
                    connecting.get(2, TimeUnit.SECONDS)
                    peer.syn(1)
                    next.outputStream.write(42)
                    val data = peer.next()
                    assertEquals("Unexpected frame: type=${data.type}, flags=${data.flags}, id=${data.id}", 0, data.type)
                    assertEquals(1, data.id)
                    assertArrayEquals(byteArrayOf(42), data.bytes)
                    peer.send(0, 2, 1, bytes = byteArrayOf(24))
                    next.soTimeout = 2000
                    assertEquals(24, next.inputStream.read())
                    factory.close()
                    assertTrue(next.isClosed)
                    // The stream RST can reach the wire before the shared TLS socket closes.
                    val version = previous.readOrEof()
                    if (version != -1) {
                        val reset = peer.next(version)
                        assertEquals(1, reset.type)
                        assertEquals(8, reset.flags)
                        assertEquals(1, reset.id)
                        assertEquals(0, reset.value)
                        assertEquals(-1, previous.readOrEof())
                    }
                }
            }
        }
    }

    @Test fun temporaryAndDevicePermitsShareOneRouteButRevokingOneOwnerKeepsTheOtherAlive() {
        val server = HandshakeCertificates.Builder().heldCertificate(edge).build().sslContext().serverSocketFactory
        server.createServerSocket(0, 1, InetAddress.getByName(address)).use { listener ->
            listener.soTimeout = 4000
            val links = RelayTransports()
            val http = edgeClient(listener.localPort)
            val account = RelaySession(JSONObject().put("origin", CLOUD_ORIGIN).put("login", "fixture")
                .put("token", "t".repeat(43)).put("expiresAt", Instant.now().plusSeconds(60).toString()), http)
            val grants = AtomicInteger()
            fun connect(id: String?): Pair<PinnedTransport, Socket> {
                val permit = links.Owner(id) { true }.permit(account)
                val factory = RelaySocketFactory { bridge ->
                    permit.open(bridge, http, "service", "profile") { grants.incrementAndGet(); RelayTicket(RELAY_ORIGIN, "fixture") }
                }
                val transport = PinnedTransport(null, CertificatePinner.pin(core.certificate), relay = factory, permit = permit).also(permit::attach)
                return transport to factory.createSocket().apply { connect(InetSocketAddress(address, 443), 3000); soTimeout = 3000 }
            }
            val initial = CompletableFuture.supplyAsync { connect(null) }
            (listener.accept() as SSLSocket).use { outer ->
                outer.soTimeout = 4000
                assertTrue(outer.headers().isNotEmpty())
                val peer = RelayPeer(outer)
                peer.syn(1)
                initial.get(3, TimeUnit.SECONDS).first.close()
                assertEquals(8, peer.next().flags)
                val (previous, _) = connect("old")
                peer.syn(3)
                val (current, active) = connect("current")
                peer.syn(5)
                links.disable("old", account)
                val reset = peer.next()
                assertEquals(3, reset.id)
                assertEquals(8, reset.flags)
                links.forget("old")
                peer.send(0, 2, 5, bytes = byteArrayOf(91))
                assertEquals(91, active.inputStream.read())
                assertEquals("CONNECTION_CLOSED", assertThrows(ProtocolFailure::class.java) { previous.request("/v1/device").close() }.code)
                current.close()
                assertEquals(8, peer.next().flags)
                links.disable("current", account)
                assertEquals(-1, outer.readOrEof())
                assertEquals(1, grants.get())
            }
        }
    }

    @Test fun refusedStreamReportsCapacityOrUnavailableInsteadOfAnInnerTlsError() {
        val server = HandshakeCertificates.Builder().heldCertificate(edge).build().sslContext().serverSocketFactory
        val cases = listOf(429 to "RELAY_RATE_LIMITED", 503 to "RELAY_UNAVAILABLE")
        server.createServerSocket(0, 1, InetAddress.getByName(address)).use { listener ->
            listener.soTimeout = 4000
            val node = CompletableFuture.runAsync {
                (listener.accept() as SSLSocket).use { outer ->
                    outer.soTimeout = 4000
                    assertTrue(outer.headers().isNotEmpty())
                    val peer = RelayPeer(outer)
                    cases.forEachIndexed { index, (status, _) ->
                        val id = 2 * index + 1
                        peer.syn(id)
                        peer.send(1, 2, id)
                        assertEquals(0, peer.next().type)
                        peer.send(1, 8, id, status)
                    }
                }
            }
            val factory = RelaySocketFactory(edgeClient(listener.localPort)) { RelayTicket(RELAY_ORIGIN, "fixture") }
            val transport = PinnedTransport(null, CertificatePinner.pin(core.certificate), relay = factory)
            try {
                for ((_, reason) in cases) {
                    val failure = assertThrows(ProtocolFailure::class.java) { transport.request("/v1/device", timeoutMs = 4000).close() }
                    assertEquals(reason, failure.code)
                }
                node.get(4, TimeUnit.SECONDS)
            } finally { transport.close() }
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
                    assertEquals(-1, remote.readOrEof())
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
