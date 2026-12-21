package app.uselexora.mobile.network

import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.session.MobileOperationFailure
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.IOException
import java.time.Instant

class ConnectionEndpointsTest {
    private val lan = "https://192.168.1.12:8765"
    private val tail = "https://100.64.0.2:8765"
    private val origin = CLOUD_ORIGIN
    private val scan = JSONObject().put("relayOrigin", origin)
    private fun account(blocked: String? = null, base: String = origin) = RelaySession(
        JSONObject().put("origin", base).put("login", "fixture").put("token", "t".repeat(43))
            .put("expiresAt", if (blocked == "RELAY_LOGIN_REQUIRED") Instant.EPOCH.toString() else Instant.now().plusSeconds(120).toString())
            .put("blocked", blocked.takeUnless { it == "RELAY_LOGIN_REQUIRED" }),
    )

    @Test fun directRetrySurvivesExpiredPausedAndFreshlyDeniedRelaySessions() {
        for (endpoints in listOf(listOf(lan), listOf(tail), listOf(lan, tail))) {
            for (code in listOf("RELAY_LOGIN_REQUIRED", "RELAY_FORBIDDEN")) {
                val offline = IOException("offline")
                for (session in listOf(account(code), account())) {
                    val failure = assertThrows(IOException::class.java) {
                        connectSavedRoutes(endpoints, null, session, direct = { throw offline }) { relay ->
                            if (relay.blockedReason == null) throw IOException("ticket denied", ProtocolFailure(code))
                            relay.transport("service", "profile", "unused")
                        }
                    }
                    assertSame(offline, failure)
                    assertEquals("SERVICE_UNREACHABLE", MobileOperationFailure.from(failure).code)
                }
            }
        }
    }

    @Test fun disabledServiceDoesNotRequestLoginButExplicitPairingStillOffersRelay() {
        for (session in listOf(null, account("RELAY_LOGIN_REQUIRED"), account("RELAY_FORBIDDEN"))) {
            for ((endpoints, pairing) in listOf(emptyList<String>() to null, listOf(lan) to scan)) {
                val failure = assertThrows(ProtocolFailure::class.java) {
                    connectSavedRoutes(endpoints, pairing, session, direct = { throw ProtocolFailure("SERVICE_UNREACHABLE") }) {
                        it.transport("service", "profile", "unused")
                    }
                }
                assertEquals(session?.blockedReason ?: if (pairing == null) "RELAY_DISABLED" else "RELAY_LOGIN_REQUIRED", failure.code)
            }
        }
    }

    @Test fun identityAndAuthorizationFailuresAreNotFallbackOrRetrySignals() {
        for (code in listOf("NOT_AUTHORIZED", "DATA_GENERATION_CHANGED", "TLS_IDENTITY_MISMATCH")) {
            val failure = assertThrows(ProtocolFailure::class.java) {
                connectSavedRoutes(listOf(lan), null, account(), direct = { throw ProtocolFailure(code) }) { error("Unexpected relay") }
            }
            assertEquals(code, failure.code)
            val relayFailure = assertThrows(ProtocolFailure::class.java) {
                connectSavedRoutes(listOf(lan), null, account(), direct = { throw IOException() }) { throw ProtocolFailure(code) }
            }
            assertEquals(code, relayFailure.code)
        }
    }

    @Test fun refreshDropsStalePreferredAddressWithoutLosingEitherCurrentRoute() {
        val previous = "https://192.168.1.2:8765"
        val saved = JSONObject().put("endpoint", previous).put("relayOrigin", origin)
        saved.saveEndpoints(previous, emptyList())
        assertEquals(listOf(previous), saved.connectionEndpoints())
        saved.saveEndpoints(previous, listOf(lan, tail))
        assertEquals(listOf(lan, tail), saved.connectionEndpoints())
        saved.saveEndpoints(lan, listOf(tail, lan))
        assertEquals(listOf(lan, tail), saved.connectionEndpoints())
        saved.saveEndpoints(lan, listOf(tail))
        assertEquals(listOf(tail), saved.connectionEndpoints())
        assertEquals(origin, saved.relayOrigin())
    }

    @Test fun onlyBuildMatchedSessionsAndCodesCanUseRelayWhileDirectRoutesRemainIndependent() {
        val session = account()
        scan.checkRelay(session)
        assertEquals(listOf(lan), JSONArray().put(lan).put("$lan/").serviceEndpoints())
        assertEquals("https://[::1]", connectionEndpoint("https://[0:0:0:0:0:0:0:1]:443"))
        for (other in listOf("https://cloud.uselexora.app", "http://127.0.0.1:3000", "http://127.0.0.1:3001", "https://cloud.uselexora.app:444",
            "https://other.invalid", "$origin.other", "http://cloud.uselexora.app", "$origin/other", "$origin@other.invalid", RELAY_ORIGIN).filterNot { it == origin }) {
            for (current in listOf(null, session)) {
                val mismatch = assertThrows(ProtocolFailure::class.java) { JSONObject().put("relayOrigin", other).checkRelay(current) }
                assertEquals("RELAY_ORIGIN_MISMATCH", mismatch.code)
            }
            assertNull(RelaySession.restore(session.record().put("origin", other)))
            assertEquals("RELAY_LOGIN_REQUIRED", assertThrows(ProtocolFailure::class.java) { account(base = other) }.code)
        }
        val direct = "https://service.invalid"
        for (invalid in listOf("http://127.0.0.1:3000", "http://cloud.invalid", "https://user@cloud.invalid", "$direct/path", "$direct?x", "$direct#x", "$direct:", "$direct:65536")) {
            assertEquals("INVALID_ENDPOINT", assertThrows(ProtocolFailure::class.java) { connectionEndpoint(invalid) }.code)
        }
    }
}
