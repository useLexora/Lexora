package app.uselexora.mobile.network

import app.uselexora.mobile.protocol.ProtocolFailure
import okhttp3.CertificatePinner
import okhttp3.Dns
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okhttp3.tls.HeldCertificate
import okio.Buffer
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.net.InetAddress
import java.security.MessageDigest
import java.time.Instant
import java.util.Base64

class RelayAuthorizationTest {
    private val app = "app.uselexora.mobile"
    private val code = "a_-" + "B".repeat(40)
    private val token = "t".repeat(43)
    private val nonce = Regex("[A-Za-z0-9_-]{43}")
    private val start = 500L
    private fun redirect(auth: RelayAuthorization) = auth.url.queryParameter("redirect_uri")!!
    private fun state(auth: RelayAuthorization) = auth.url.queryParameter("state")!!
    private fun callback(auth: RelayAuthorization) = "${redirect(auth)}?code=$code&state=${state(auth)}"
    private fun denial(auth: RelayAuthorization) = "${redirect(auth)}?error=access_denied&state=${state(auth)}"
    private fun session() = JSONObject().put("login", "fixture").put("expiresAt", Instant.now().plusSeconds(120).toString())
        .put("token", token).put("origin", CLOUD_ORIGIN)

    @Test fun exactClientRedirectAndS256ForEachBuildVariant() {
        val randomValues = mutableSetOf<String>()
        for (id in listOf(app, "$app.dev", "$app.benchmark")) {
            val auth = RelayAuthorization(id, start)
            val url = auth.url
            assertEquals("$CLOUD_ORIGIN/v1/auth/authorize", url.toString().substringBefore('?'))
            assertEquals(5, url.querySize)
            assertEquals("android", url.queryParameter("client_id"))
            assertEquals("$id://relay/callback", redirect(auth))
            assertTrue(url.encodedQuery!!.contains("redirect_uri=$id%3A%2F%2Frelay%2Fcallback"))
            assertEquals("S256", url.queryParameter("code_challenge_method"))
            val grant = auth.receive(callback(auth), start) as RelayGrant
            val body = grant.body()
            assertEquals(setOf("client_id", "redirect_uri", "code", "code_verifier"), body.keys().asSequence().toSet())
            assertEquals("android", body.getString("client_id"))
            assertEquals(redirect(auth), body.getString("redirect_uri"))
            assertEquals(code, body.getString("code"))
            val verifier = body.getString("code_verifier")
            for (value in listOf(state(auth), verifier)) {
                assertTrue(nonce.matches(value))
                assertEquals(32, Base64.getUrlDecoder().decode(value).size)
                assertTrue(randomValues.add(value))
            }
            val hash = MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray(Charsets.US_ASCII))
            assertEquals(Base64.getUrlEncoder().withoutPadding().encodeToString(hash), url.queryParameter("code_challenge"))
            assertFalse(url.toString().contains(verifier))
            assertNull(auth.receive(callback(auth), start))
        }
        for (id in listOf("$app.other", "$app.dev.extra", "https", "", app.uppercase()))
            assertThrows(IllegalArgumentException::class.java) { RelayAuthorization(id, start) }
    }

    @Test fun malformedForeignAndLateCallbacksCannotConsumeOrReplaceAnActiveAttempt() {
        val auth = RelayAuthorization(app, start)
        val uri = callback(auth)
        val state = state(auth)
        for (wrong in listOf(uri.replace(app, "$app.dev"), uri.replace("://relay", "://relay:443"), uri.replace("://relay", "://user@relay"),
            uri.replace("/callback", "/callback/"), uri.replace("relay/", "RELAY/"), uri.replace("/callback", "/%63allback"),
            "$uri#", "$uri&state=$state", "$uri&error=access_denied", "$uri&code=$code", "$uri&", uri.substringBefore('&'),
            uri.dropLast(1), uri.replace(code, code + "="), uri.replace(code, code.drop(1)), uri.replace(code, "!".repeat(43)),
            uri.replace("code=$code", "error=unknown"), callback(RelayAuthorization(app, start)))) {
            assertNull(auth.receive(wrong, start + 1))
        }
        assertTrue(auth.receive("${redirect(auth)}?state=$state&code=$code", start + 299999) is RelayGrant)
        assertNull(auth.receive(uri, start + 299999))
    }

    @Test fun cancellationDenialAndFiveMinuteDeadlineAreTerminal() {
        val denied = RelayAuthorization(app, start)
        assertNull(denied.receive(denial(RelayAuthorization(app, start)), start))
        assertNull(denied.receive("${denial(denied)}&code=$code", start))
        assertSame(RelayReply.Denied, denied.receive(denial(denied), start))
        assertNull(denied.receive(denial(denied), start))
        assertNull(denied.receive(callback(denied), start))
        val cancelled = RelayAuthorization(app, start)
        cancelled.cancel()
        assertNull(cancelled.receive(callback(cancelled), start))
        val expired = RelayAuthorization(app, start)
        assertSame(RelayReply.Expired, expired.receive(callback(expired), start + 300000))
        assertNull(expired.receive(callback(expired), start))
        val lateDenial = RelayAuthorization(app, start)
        assertSame(RelayReply.Expired, lateDenial.receive(denial(lateDenial), start + RelayAuthorization.TIMEOUT_MS))
    }

    @Test fun exchangeIsUnauthenticatedAndOnlyTheConfiguredSessionFieldsAreSaved() {
        val auth = RelayAuthorization(app, start)
        val grant = auth.receive(callback(auth), start) as RelayGrant
        val requests = mutableListOf<String>()
        val client = OkHttpClient.Builder().addInterceptor { chain ->
            val request = chain.request()
            requests.add(request.url.toString())
            assertEquals("POST", request.method)
            val body = JSONObject(Buffer().also { request.body!!.writeTo(it) }.readUtf8())
            val response = if (request.url.encodedPath == "/v1/auth/exchange") {
                assertNull(request.header("Authorization"))
                val expected = grant.body()
                assertEquals(expected.length(), body.length())
                for (key in expected.keys()) assertEquals(expected.getString(key), body.getString(key))
                session().put("origin", "https://other.invalid").put("unused", "ignore")
            } else {
                assertEquals("Bearer $token", request.header("Authorization"))
                assertEquals(0, body.length())
                JSONObject()
            }
            Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(200).message("OK")
                .body(response.toString().toResponseBody()).build()
        }.build()
        val session = RelaySession.exchange(grant, client)
        assertEquals(setOf("login", "token", "expiresAt", "origin"), session.record().keys().asSequence().toSet())
        assertEquals(CLOUD_ORIGIN, session.record().getString("origin"))
        session.signOut()
        assertEquals(listOf("$CLOUD_ORIGIN/v1/auth/exchange", "$CLOUD_ORIGIN/v1/auth/logout"), requests)
    }

    @Test fun ticketOriginCannotRedirectTheOuterTlsSocket() {
        val pin = CertificatePinner.pin(HeldCertificate.Builder().build().certificate)
        val official = "https://relay.uselexora.app"
        for (untrusted in listOfNotNull(official, "https://west-2.relay.uselexora.app".takeIf { RELAY_ORIGIN != official },
            "https://127.0.0.1:8443", "https://127.0.0.1:8444", "$RELAY_ORIGIN.evil.invalid", "$RELAY_ORIGIN/path",
            "$RELAY_ORIGIN/", "$RELAY_ORIGIN\n", RELAY_ORIGIN.uppercase(), CLOUD_ORIGIN, "https://127.0.0.1", JSONObject.NULL, 42,
        ).filterNot { it == RELAY_ORIGIN }) {
            val client = OkHttpClient.Builder().dns(object : Dns {
                override fun lookup(hostname: String): List<InetAddress> = error("Unexpected tunnel")
            }).addInterceptor { chain ->
                val request = chain.request()
                assertEquals("$CLOUD_ORIGIN/v1/relay/tickets", request.url.toString())
                val ticket = JSONObject().put("origin", untrusted).put("ticket", "x".repeat(43))
                Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(200).message("OK")
                    .body(ticket.toString().toResponseBody()).build()
            }.build()
            val transport = RelaySession(session(), client).transport("service", "profile", pin)
            try {
                val failure = assertThrows(ProtocolFailure::class.java) { transport.request("/v1/device").close() }
                assertEquals("RELAY_INVALID_RESPONSE", failure.code)
            } finally { transport.close() }
        }
    }
}
