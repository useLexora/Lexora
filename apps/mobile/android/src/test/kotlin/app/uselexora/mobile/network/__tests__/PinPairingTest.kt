package app.uselexora.mobile.network

import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.session.MobileOperationFailure
import okhttp3.CertificatePinner
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.net.InetAddress
import java.time.Instant
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLSocket

class PinPairingTest {
    private val ip = "127.0.0.1"
    private val node = if (RELAY_ORIGIN == "https://relay.uselexora.app") "https://west-2.relay.uselexora.app" else RELAY_ORIGIN
    private val cert = edgeCertificate(node)
    private val pin = CertificatePinner.pin(cert.certificate)
    private val token = "t".repeat(43)
    private val expiry = Instant.now().plusSeconds(120).toString()
    private val trusted = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
    private val client = OkHttpClient.Builder().sslSocketFactory(trusted.sslSocketFactory(), trusted.trustManager)
        .retryOnConnectionFailure(false).followRedirects(false).followSslRedirects(false).build()

    private fun server(certificate: HeldCertificate = cert, check: (MockWebServer, String) -> Unit) {
        MockWebServer().use { server ->
            server.useHttps(HandshakeCertificates.Builder().heldCertificate(certificate).build().sslSocketFactory(), false)
            server.start(InetAddress.getByName(ip), 0)
            check(server, "https://$ip:${server.port}")
        }
    }
    private fun assertCode(code: String, operation: () -> Unit) {
        val error = assertThrows(ProtocolFailure::class.java, operation)
        assertEquals(code, error.code)
    }
    private fun session() = JSONObject().put("login", "synthetic").put("token", token).put("origin", CLOUD_ORIGIN).put("expiresAt", expiry)
    private fun offer(service: String) = JSONObject().put("serviceId", service).put("profileId", "profile").put("spkiPin", pin).put("expiresAt", expiry)

    @Test fun tlsProbeSendsNoHttpAndThePinNeedsAnExactConfirmedFingerprintAndEightAsciiDigits() = server { server, origin ->
        val target = probePairingEndpoint(origin)
        assertEquals(pin, target.spkiPin)
        assertEquals(origin, probePairingEndpoint(origin.removePrefix("https://")).endpoint)
        assertEquals(pin.removePrefix("sha256/").take(12), target.fingerprint)
        val wrong = target.fingerprint.map { if (it.isUpperCase()) it.lowercaseChar() else it.uppercaseChar() }.joinToString("")
        assertCode("TLS_IDENTITY_MISMATCH") { target.exchange(if (wrong == target.fingerprint) "" else wrong, "01234567") }
        for (invalid in listOf("1234567", "123456789", " 1234567", "１２３４５６７８")) assertCode("PIN_INVALID") { target.exchange(target.fingerprint, invalid) }
        assertEquals(0, server.requestCount)
        server.enqueue(MockResponse().setBody(JSONObject().put("spkiPin", pin).toString()))
        assertEquals(pin, target.exchange(target.fingerprint, "01234567").getString("spkiPin"))
        val request = server.takeRequest(2, TimeUnit.SECONDS)!!
        assertEquals("POST", request.method)
        assertEquals("/v1/pairing/pin", request.path)
        assertNull(request.getHeader("Authorization"))
        assertEquals("{\"pin\":\"01234567\"}", request.body.readUtf8())
    }

    @Test fun invalidAddressesWrongHostsAndExpiredCertificatesCannotBecomePinTargets() {
        for (origin in listOf("http://127.0.0.1:443", "https://example.invalid:443", "https://127.0.0.1", "https://user@127.0.0.1:443", "https://127.0.0.1:443/x"))
            assertCode("INVALID_ENDPOINT") { probePairingEndpoint(origin) }
        val wrongName = HeldCertificate.Builder().addSubjectAlternativeName("127.0.0.2").build()
        server(wrongName) { _, origin -> assertCode("TLS_IDENTITY_MISMATCH") { probePairingEndpoint(origin) } }
        val expired = HeldCertificate.Builder().addSubjectAlternativeName(ip).validityInterval(1000, 2000).build()
        server(expired) { _, origin ->
            val error = assertThrows(Exception::class.java) { probePairingEndpoint(origin) }
            assertEquals("TLS_IDENTITY_MISMATCH", MobileOperationFailure.from(error).code)
        }
    }

    @Test fun pinCannotSwitchThePinnedKeyAndPairingFailuresDoNotMasqueradeAsRevocation() = server { server, origin ->
        val target = probePairingEndpoint(origin)
        server.enqueue(MockResponse().setBody(JSONObject().put("spkiPin", "different").toString()))
        assertCode("TLS_IDENTITY_MISMATCH") { target.exchange(target.fingerprint, "00000000") }
        server.enqueue(MockResponse().setResponseCode(400).setBody("{\"error\":\"PAIRING_UNAVAILABLE\"}"))
        assertCode("PIN_UNAVAILABLE") { target.exchange(target.fingerprint, "00000000") }
        server.enqueue(MockResponse().setResponseCode(429).setBody("{\"error\":\"LIMIT_EXCEEDED\"}"))
        assertCode("PIN_RATE_LIMITED") { target.exchange(target.fingerprint, "00000000") }
    }

    @Test fun lookupOnlySendsBearerAndAnEmptyObjectAndPreservesMultipleUnexpiredChoices() = server { server, _ ->
        val session = RelaySession(session(), client.routeCloud(server))
        server.enqueue(MockResponse().setBody(JSONObject().put("items", JSONArray().put(offer("one")).put(offer("two"))
            .put(offer("expired").put("expiresAt", Instant.EPOCH.toString()))).toString()))
        val choices = session.lookupPairings()
        assertEquals(listOf("one", "two"), choices.map { it.serviceId })
        assertEquals(pin, choices.first().spkiPin)
        val lookup = server.takeRequest()
        assertEquals("POST", lookup.method)
        assertEquals("/v1/relay/pairings/lookup", lookup.path)
        assertEquals("Bearer $token", lookup.getHeader("Authorization"))
        assertEquals("{}", lookup.body.readUtf8())
        assertCode("RELAY_ORIGIN_MISMATCH") { JSONObject().put("relayOrigin", "$CLOUD_ORIGIN/other").checkRelay(session) }
        assertCode("TLS_IDENTITY_MISMATCH") { choices.first().exchange("not-verified", "01234567") }
        assertEquals(1, server.requestCount)
    }

    @Test fun relayPinOnlyReachesTheInnerTlsPeerAndTheReplyCannotSwitchServiceOrCloud() = server { cloud, _ ->
        val core = HeldCertificate.Builder().addSubjectAlternativeName(ip).build()
        val corePin = CertificatePinner.pin(core.certificate)
        val lookup = offer("service").put("spkiPin", corePin)
        val outerTls = HandshakeCertificates.Builder().heldCertificate(cert).build().sslContext().serverSocketFactory
        val innerTls = HandshakeCertificates.Builder().heldCertificate(core).build().sslSocketFactory()
        outerTls.createServerSocket(0, 1, InetAddress.getByName(ip)).use { listener ->
            listener.soTimeout = 5000
            val session = RelaySession(session(), client.routeCloud(cloud).routeRelay(listener.localPort) { node.toHttpUrl() })
            val target = PinTarget.fromLookup(lookup, session)
            val ticket = "a".repeat(43)
            fun exchange(reply: JSONObject, expectedFailure: String? = null) {
                cloud.enqueue(MockResponse().setBody(JSONObject().put("origin", node).put("ticket", ticket)
                    .put("expiresAt", Instant.now().plusSeconds(30).toString()).toString()))
                val tunnel = CompletableFuture.runAsync {
                    (listener.accept() as SSLSocket).use { outer ->
                        outer.soTimeout = 5000
                        val headers = outer.inputStream.bufferedReader(Charsets.US_ASCII)
                        val request = generateSequence { headers.readLine() }.takeWhile { it.isNotEmpty() }.toList()
                        assertEquals("GET /v1/tunnel HTTP/1.1", request.first())
                        assertTrue(request.contains("Host: ${node.removePrefix("https://")}"))
                        assertTrue(request.contains("Authorization: Bearer $ticket"))
                        assertFalse(request.any { it.contains(token) || it.contains("01234567") })
                        outer.outputStream.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: lexora-relay-v1\r\n\r\n".toByteArray())
                        (innerTls.createSocket(outer, ip, 443, true) as SSLSocket).use { inner ->
                            inner.useClientMode = false
                            val reader = inner.inputStream.bufferedReader(Charsets.US_ASCII)
                            val fields = generateSequence { reader.readLine() }.takeWhile { it.isNotEmpty() }.toList()
                            assertEquals("POST /v1/pairing/pin HTTP/1.1", fields.first())
                            assertTrue(fields.none { it.startsWith("Authorization:", true) })
                            val size = fields.single { it.startsWith("Content-Length:", true) }.substringAfter(": ").toInt()
                            assertEquals("{\"pin\":\"01234567\"}", String(CharArray(size) { reader.read().toChar() }))
                            val body = reply.toString().toByteArray()
                            inner.outputStream.write("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: ${body.size}\r\n\r\n".toByteArray())
                            inner.outputStream.write(body)
                        }
                    }
                }
                if (expectedFailure == null) assertEquals("service", target.exchange(target.fingerprint, "01234567").getString("serviceId"))
                else assertCode(expectedFailure) { target.exchange(target.fingerprint, "01234567") }
                tunnel.get(6, TimeUnit.SECONDS)
                val grant = cloud.takeRequest(2, TimeUnit.SECONDS)!!
                assertEquals("/v1/relay/tickets", grant.path)
                assertEquals(setOf("role", "serviceId", "profileId"), JSONObject(grant.body.readUtf8()).keys().asSequence().toSet())
            }
            val qr = JSONObject(lookup.toString()).put("version", 3).put("relayOrigin", CLOUD_ORIGIN)
            exchange(qr)
            exchange(JSONObject(qr.toString()).put("serviceId", "different"), "TLS_IDENTITY_MISMATCH")
            exchange(JSONObject(qr.toString()).put("relayOrigin", "$CLOUD_ORIGIN/other"), "TLS_IDENTITY_MISMATCH")
        }
    }

    @Test fun cloudDenialsAreNeverCoreRevocationAndOnlyAuthorizationFailuresBlockFurtherRelayUse() = server { server, _ ->
        for ((status, code) in listOf(401 to "RELAY_LOGIN_REQUIRED", 403 to "RELAY_FORBIDDEN", 429 to "RELAY_RATE_LIMITED", 503 to "RELAY_UNAVAILABLE")) {
            var blocked: String? = null
            val session = RelaySession(session(), client.routeCloud(server)) { blocked = it }
            server.enqueue(MockResponse().setResponseCode(status))
            val target = PinTarget.fromLookup(offer("service"), session)
            assertCode(code) { target.exchange(target.fingerprint, "01234567") }
            val request = server.takeRequest(2, TimeUnit.SECONDS)!!
            assertEquals("/v1/relay/tickets", request.path)
            val body = JSONObject(request.body.readUtf8())
            assertEquals(setOf("role", "serviceId", "profileId"), body.keys().asSequence().toSet())
            assertEquals("client", body.getString("role"))
            assertEquals(code.takeIf { status == 401 || status == 403 }, blocked)
            if (blocked != null) {
                val restored = RelaySession(session.record().put("blocked", blocked), client.routeCloud(server))
                assertCode(code) { restored.transport(offer("service")) }
            }
        }
        assertEquals(4, server.requestCount)
    }
}
