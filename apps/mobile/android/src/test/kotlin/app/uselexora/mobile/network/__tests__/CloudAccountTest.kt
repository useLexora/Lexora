package app.uselexora.mobile.network

import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.storage.DeviceDirectory
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.IOException
import java.time.Instant

class CloudAccountTest {
    private val expires = Instant.now().plusSeconds(3600)
    private fun session(token: Char = 'a', login: String = "fixture", expiry: Instant = expires) = JSONObject()
        .put("origin", CLOUD_ORIGIN).put("login", login).put("token", token.toString().repeat(43)).put("expiresAt", expiry.toString())
    private fun JSONObject.fields() = keys().asSequence().associateWith(::get)
    private fun JSONObject.similar(other: JSONObject?) = fields() == other?.fields()
    private fun credential(name: String) = JSONObject().put("stage", "active").put("endpoint", "https://$name.invalid")
        .put("serviceId", name).put("profileId", "profile").put("spkiPin", "pin-$name").put("dataGeneration", "generation")
        .put("deviceId", "device-$name").put("credential", "fixture-$name")
    private fun DeviceDirectory.pair(name: String): String {
        completePairing(beginPairing(JSONObject().put("stage", "prepared"), selection()), credential(name))
        return active()!!.id
    }
    private fun DeviceDirectory.bind(id: String? = null) = RelayLoginBinding(selection(), cloudRevision,
        cloudSession?.let { RelaySession.restore(it) }?.takeIf { it.signedIn }, id, id?.let(::relaySession), null)
    private fun failure(code: String, block: () -> Unit) {
        assertEquals(code, assertThrows(ProtocolFailure::class.java, block).code)
    }

    @Test fun accountCanExistBeforePairingAndOnlyAnExplicitServiceBindingEnablesRelay() {
        val directory = DeviceDirectory(null)

        val login = directory.bind()
        login.commit(directory, RelaySession(session()))
        assertNull(directory.current())
        assertNull(directory.active())
        assertTrue(directory.savedDevices().isEmpty())
        val restored = DeviceDirectory(directory.value)
        val first = restored.pair("first")
        val second = restored.pair("second")
        assertNull(restored.relaySession(first))
        assertNull(restored.relaySession(second))
        val enable = restored.bind(second)
        enable.commit(restored, enable.account!!)
        assertNull(restored.relaySession(first))
        assertTrue(session().similar(restored.relaySession(second)))
        assertEquals(listOf(second), restored.savedDevices().filter { it.relayEnabled }.map { it.id })
        assertEquals(credential("second").toString(), restored.current().toString())
        restored.replaceRelaySession(second, restored.relaySession(second), null)
        assertFalse(restored.savedDevices().any { it.relayEnabled })
        assertTrue(restored.usesSession(session()))
        restored.forget(second)
        assertNull(restored.active())
        assertTrue(session().similar(restored.cloudSession))
    }

    @Test fun unavailableCredentialsDoNotPreventDirectAccess() {
        val direct = connectSavedRoutes(listOf("https://broken.invalid"), null, null, IOException(), direct = { "direct" }) { error("unexpected relay") }
        assertEquals("direct", direct)
        failure("RELAY_CREDENTIAL_UNAVAILABLE") {
            connectSavedRoutes(emptyList(), null, null, IOException(), direct = { throw ProtocolFailure("SERVICE_UNREACHABLE") }) { error("unexpected relay") }
        }
    }

    @Test fun signOutClearsOnlyMatchingAccountBindingsRevokesEachTokenOnceAndKeepsPairingRecovery() {
        val directory = DeviceDirectory(null)
        val first = directory.pair("first")
        val second = directory.pair("second")
        val third = directory.pair("third")
        val other = session('c', "another")
        directory.replaceRelaySession(first, null, session())
        directory.replaceRelaySession(second, null, session('b'))
        directory.replaceRelaySession(third, null, other)
        directory.saveCloudSession(session())
        val recovery = JSONObject().put("stage", "credential_saved").put("credential", "synthetic").put("relaySession", session())
        val pending = directory.beginPairing(recovery, directory.selection())
        val selected = directory.selection()
        val removed = directory.signOutCloud(session())
        assertEquals(2, removed.size)
        assertEquals(2, removed.distinctBy { it.getString("token") }.size)
        assertNull(directory.cloudSession)
        assertNull(directory.relaySession(first))
        assertNull(directory.relaySession(second))
        assertTrue(other.similar(directory.relaySession(third)))
        assertEquals(selected, directory.selection())
        assertFalse(directory.pending()!!.state.has("relaySession"))
        assertEquals("synthetic", directory.pending()!!.state.getString("credential"))
        failure("SOURCE_CHANGED") { directory.completePairing(pending, credential("late"), session()) }
        val restored = DeviceDirectory(directory.value)

        assertNull(restored.cloudSession)
        assertEquals(credential("third").toString(), restored.current().toString())
        assertEquals(credential("first").toString(), restored.paired(credential("first"))!!.credential.toString())
    }

    @Test fun pausedAccessCanRecoverButInvalidTokensCannotReviveOrChangeANewLogin() {
        val directory = DeviceDirectory(null)
        val first = directory.pair("first")
        val second = directory.pair("second")
        directory.saveCloudSession(session())
        directory.replaceRelaySession(first, null, session())
        directory.replaceRelaySession(second, null, session())
        directory.updateRelayStatus(session(), "RELAY_FORBIDDEN")
        val retry = directory.bind()
        assertEquals("RELAY_FORBIDDEN", retry.account!!.blockedReason)
        retry.commit(directory, retry.account)
        assertFalse(directory.relaySession(second)!!.has("blocked"))
        directory.updateRelayStatus(session(), "RELAY_LOGIN_REQUIRED")
        directory.updateRelayStatus(session(), null)
        assertNull(directory.bind().account)
        val replacement = session('c', "another")
        directory.bind().commit(directory, RelaySession(replacement))
        directory.updateRelayStatus(session(), "RELAY_FORBIDDEN")
        assertTrue(replacement.similar(directory.cloudSession))
        for (id in listOf(first, second)) assertEquals("RELAY_LOGIN_REQUIRED", directory.relaySession(id)!!.getString("blocked"))
        failure("RELAY_ACCOUNT_MISMATCH") { directory.bind(second).commit(directory, RelaySession(replacement)) }
        failure("RELAY_ACCOUNT_MISMATCH") { directory.refresh(directory.active()!!, credential("second"), replacement) }
        failure("SOURCE_CHANGED") { directory.signOutCloud(session()) }
        assertEquals(credential("second").toString(), directory.current().toString())
    }

    @Test fun staleGrantOrScanCannotRestoreDisabledRelayOrOverwriteANewerAccount() {
        val directory = DeviceDirectory(null)
        val first = directory.pair("first")

        val late = directory.bind(first)
        directory.bind().commit(directory, RelaySession(session()))
        failure("SOURCE_CHANGED") { late.commit(directory, RelaySession(session('b'))) }
        assertNull(directory.relaySession(first))
        val enable = directory.bind(first)
        enable.commit(directory, enable.account!!)
        val scan = directory.active()!!
        directory.replaceRelaySession(first, directory.relaySession(first), null)
        failure("SOURCE_CHANGED") { directory.refresh(scan, credential("first"), session()) }
        val lateEnable = directory.bind(first)
        directory.signOutCloud(session())
        failure("SOURCE_CHANGED") { lateEnable.commit(directory, lateEnable.account!!) }
        failure("SOURCE_CHANGED") { directory.beginPairing(JSONObject().put("relaySession", session()), directory.selection()) }
        assertNull(directory.relaySession(first))
        assertNull(directory.cloudSession)
        assertEquals(credential("first").toString(), directory.current().toString())
    }

    @Test fun enablingTwoServicesSharesTheAccountAndStaleSettingsOrPinCannotUndoADisable() {
        val directory = DeviceDirectory(null)
        val first = directory.pair("first")
        val second = directory.pair("second")
        val account = RelaySession(session())
        directory.saveCloudSession(account.record())
        directory.bind(second).commit(directory, account)
        directory.select(first)
        directory.bind(first).commit(directory, account)
        fun settings() = ServiceRelayState(first, account, account, directory.relaySession(first), directory.selection(), directory.cloudRevision)
        val stale = settings()
        directory.select(second)
        directory.select(first)
        failure("SOURCE_CHANGED") { stale.update(directory, disable = true) }
        val pin = directory.bind()
        pin.commit(directory, account)
        pin.checkPairing(directory, account)
        settings().update(directory, disable = true)
        failure("SOURCE_CHANGED") { pin.checkPairing(directory, account) }
        assertNull(directory.relaySession(first))
        assertTrue(directory.usesSession(account.record()))
        assertTrue(directory.matchesRelaySession(second, account.record()))
        assertTrue(account.record().similar(directory.cloudSession))
        assertEquals(credential("first").toString(), directory.current().toString())
    }

    @Test fun accountCheckUsesOnlyTheConfiguredOriginAndBearerAndOnlyAuthDenialsBlockReuse() {
        var status = 200
        var response = JSONObject().put("login", "fixture").put("expiresAt", expires.toString()).put("relayPaused", false)
        val client = OkHttpClient.Builder().addInterceptor { chain ->
            val request = chain.request()
            assertEquals("$CLOUD_ORIGIN/v1/auth/me", request.url.toString())
            assertEquals("POST", request.method)
            assertEquals("{}", Buffer().also { request.body!!.writeTo(it) }.readUtf8())
            assertEquals("Bearer ${session().getString("token")}", request.header("Authorization"))
            if (status == 0) throw IOException("offline")
            Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(status).message("test")
                .body(response.toString().toResponseBody()).build()
        }.build()
        val denied = mutableListOf<String>()
        val account = RelaySession(session(), client) { denied.add(it) }
        account.checkRelayAccess()
        response.put("login", "foreign")
        failure("RELAY_INVALID_RESPONSE") { account.checkRelayAccess() }
        response = JSONObject().put("login", "fixture").put("expiresAt", expires.toString()).put("relayPaused", true)
        for (offline in listOf(0, 503)) {
            status = offline
            failure("RELAY_UNAVAILABLE") { account.checkRelayAccess() }
        }
        assertTrue(denied.isEmpty())
        assertTrue(account.checkSignIn())
        for (paused in listOf(200, 403)) {
            status = paused
            assertTrue(account.checkSignIn())
        }
        status = 401
        assertFalse(account.checkSignIn())
        assertEquals(listOf("RELAY_FORBIDDEN", "RELAY_FORBIDDEN", "RELAY_LOGIN_REQUIRED"), denied)
    }
}
