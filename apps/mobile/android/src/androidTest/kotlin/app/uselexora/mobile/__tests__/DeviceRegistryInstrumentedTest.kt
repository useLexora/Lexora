package app.uselexora.mobile

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import app.uselexora.mobile.network.PairingClient
import app.uselexora.mobile.protocol.ProtocolFailure
import okhttp3.CertificatePinner
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import java.time.Instant
import app.uselexora.mobile.protocol.ProtocolSchemas
import app.uselexora.mobile.storage.DeviceRegistry
import app.uselexora.mobile.storage.SecretStore
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class DeviceRegistryInstrumentedTest {
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private fun credential(name: String) = JSONObject().put("stage", "active").put("endpoint", "https://$name.example")
        .put("serviceId", "service-$name").put("profileId", "profile-$name").put("dataGeneration", "generation-$name")
        .put("deviceId", "device-$name").put("spkiPin", "synthetic-pin").put("credential", "synthetic-$name")
    @Test fun encryptedLegacyMigrationAndConditionalRemovalPreserveOtherComputers() {
        val namespace = "test-devices-${UUID.randomUUID()}"
        val store = SecretStore(context, namespace)
        val other = SecretStore(context, namespace)
        try {
            val first = credential("first")
            store.write(first)
            val devices = DeviceRegistry(store)
            val firstId = devices.savedDevices().single().id
            assertEquals(first.toString(), other.read()!!.toString())
            val pending = devices.beginPairing(JSONObject().put("stage", "prepared"), devices.selection())
            devices.completePairing(pending, credential("second"))
            val secondId = devices.active()!!.id
            assertFalse(other.clearIfMatches(first))
            devices.select(firstId)
            assertTrue(other.clearIfMatches(first))
            assertNull(store.read())
            val restored = DeviceRegistry(other)
            assertEquals(secondId, restored.savedDevices().single().id)
            restored.select(secondId)
            assertEquals(credential("second").toString(), store.read()!!.toString())
        } finally { store.clear() }
    }
    @Test fun versionThreeNeedsNoFakeAddressAndDirectRecoveryKeepsTheSameAttemptAndCredential() {
        val store = SecretStore(context, "test-relay-recovery-${UUID.randomUUID()}")
        val certificate = HeldCertificate.Builder().addSubjectAlternativeName("localhost").build()
        val expiry = Instant.now().plusSeconds(120).toString()
        val qr = JSONObject().put("format", "lexora-pairing").put("version", 3).put("relayOrigin", BuildConfig.CLOUD_ORIGIN)
            .put("serviceId", "service").put("profileId", "profile").put("issuerInstanceId", "issuer")
            .put("ticketId", "ticket").put("ticketSecret", "s".repeat(43)).put("expiresAt", expiry)
            .put("spkiPin", CertificatePinner.pin(certificate.certificate))
        val schemas = ProtocolSchemas(JSONObject(context.assets.open("protocol-schema.json").bufferedReader().use { it.readText() }))
        val pairing = PairingClient(store, schemas, BuildConfig.VERSION_NAME)
        fun expect(code: String, operation: () -> Unit) {
            try { operation(); fail("Expected a protocol failure") } catch (failure: ProtocolFailure) { assertEquals(code, failure.code) }
        }
        try {
            expect("RELAY_LOGIN_REQUIRED") { pairing.start(qr.toString(), "Test phone") }
            assertNull(store.read())
            for (other in listOf("https://cloud.uselexora.app", "http://127.0.0.1:3000", "https://cloud.uselexora.app:444").filterNot { it == BuildConfig.CLOUD_ORIGIN }) {
                val foreign = JSONObject(qr.toString()).put("relayOrigin", other)
                expect("RELAY_ORIGIN_MISMATCH") { pairing.start(foreign.toString(), "Test phone") }
            }
            val invalid = JSONObject(qr.toString()).apply { remove("relayOrigin") }
            expect("INVALID_PAIRING_CODE") { pairing.start(invalid.toString(), "Test phone") }
            MockWebServer().use { server ->
                server.useHttps(HandshakeCertificates.Builder().heldCertificate(certificate).build().sslSocketFactory(), false)
                server.start()
                qr.put("endpoint", server.url("/").toString().trimEnd('/'))
                fun info() = server.enqueue(MockResponse().setBody("{\"serviceId\":\"service\",\"profileId\":\"profile\"}"))
                fun interrupted() = server.enqueue(MockResponse().setResponseCode(503).setBody("{\"error\":\"STORAGE_UNAVAILABLE\"}"))
                info()
                server.enqueue(MockResponse().setBody(JSONObject().put("attemptId", "attempt").put("recoverySecret", "r".repeat(43)).put("expiresAt", expiry).toString()))
                interrupted()
                expect("STORAGE_UNAVAILABLE") { pairing.start(qr.toString(), "Test phone") }
                assertEquals("prepared", store.read()!!.getString("stage"))
                val credential = JSONObject().put("deviceId", "device").put("credentialId", "credential").put("credentialSecret", "c".repeat(43))
                    .put("grantGeneration", "1").put("expiresAt", expiry).put("absoluteExpiresAt", expiry)
                info()
                server.enqueue(MockResponse().setResponseCode(400).setBody("{\"error\":\"RECOVERY_REQUIRED\"}"))
                server.enqueue(MockResponse().setBody(credential.toString()))
                interrupted()
                expect("STORAGE_UNAVAILABLE") { pairing.resume() }
                val recorded = store.read()!!
                assertEquals("credential_saved", recorded.getString("stage"))
                assertFalse(recorded.has("relaySession"))
                info(); interrupted()
                expect("STORAGE_UNAVAILABLE") { pairing.resume() }
                assertEquals(recorded.toString(), store.read()!!.toString())
                val requests = (0 until server.requestCount).map { server.takeRequest() }
                assertEquals(listOf("connection-info", "prepare", "redeem", "connection-info", "redeem", "recover", "confirm", "connection-info", "confirm"),
                    requests.map { it.path!!.substringAfterLast('/') })
                val recovery = JSONObject(requests[5].body.readUtf8())
                assertEquals("attempt", recovery.getString("attemptId"))
                assertFalse(recovery.has("ticketSecret"))
                assertEquals(requests[6].getHeader("Authorization"), requests[8].getHeader("Authorization"))
            }
        } finally { store.clear() }
    }

    @Test fun failedPairingWithAnotherComputerKeepsTheWorkingIdentityAndItsRecoveryState() {
        val store = SecretStore(context, "test-pairing-failure-${UUID.randomUUID()}")
        val certificate = HeldCertificate.Builder().addSubjectAlternativeName("localhost").build()
        val server = MockWebServer().apply {
            useHttps(HandshakeCertificates.Builder().heldCertificate(certificate).build().sslSocketFactory(), false)
            start()
        }
        try {
            val first = credential("first")
            store.write(first)
            val expiry = Instant.now().plusSeconds(120).toString()
            val qr = JSONObject().put("format", "lexora-pairing").put("version", 1)
                .put("serviceId", "service-second").put("profileId", "profile-second").put("issuerInstanceId", "instance-second")
                .put("ticketId", "ticket-second").put("ticketSecret", "s".repeat(43)).put("expiresAt", expiry)
                .put("endpoint", server.url("/").toString().trimEnd('/')).put("spkiPin", CertificatePinner.pin(certificate.certificate))
            server.enqueue(MockResponse().setBody(JSONObject().put("attemptId", "attempt-second").put("recoverySecret", "r".repeat(43)).put("expiresAt", expiry).toString()))
            server.enqueue(MockResponse().setResponseCode(503).setBody(JSONObject().put("error", "PAIRING_UNAVAILABLE").toString()))
            val schemas = ProtocolSchemas(JSONObject(context.assets.open("protocol-schema.json").bufferedReader().use { it.readText() }))
            val pairing = PairingClient(store, schemas, BuildConfig.VERSION_NAME)
            try { pairing.start(qr.toString(), "Test phone"); fail("The second computer should reject pairing") }
            catch (failure: ProtocolFailure) { assertEquals("PAIRING_UNAVAILABLE", failure.code) }
            assertEquals(first.toString(), store.read()!!.toString())
            assertEquals("prepared", DeviceRegistry(store).pending()!!.state.getString("stage"))
            assertNull(pairing.resume())
            assertEquals(2, server.requestCount)
        } finally { store.clear(); server.shutdown() }
    }
}
