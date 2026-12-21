package app.uselexora.mobile.network

import app.uselexora.mobile.protocol.ProductIdentity
import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.protocol.ProtocolSchemas
import app.uselexora.mobile.storage.DeviceRegistry
import app.uselexora.mobile.storage.PendingPairing
import app.uselexora.mobile.storage.SecretStore
import org.json.JSONObject
import java.time.Instant

internal fun JSONObject.checkRelay(relay: RelaySession?) {
    if (relayOrigin() == null && relay != null) throw ProtocolFailure("RELAY_ORIGIN_MISMATCH")
}

class PairingClient(secrets: SecretStore, private val schemas: ProtocolSchemas, private val version: String) {
    private val devices = DeviceRegistry(secrets)
    fun start(raw: String, deviceName: String, relay: RelaySession? = null): ProductIdentity = start(readCode(raw), deviceName, relay)

    internal fun readCode(raw: String): JSONObject {
        val qr = try { JSONObject(raw) } catch (_: org.json.JSONException) { throw ProtocolFailure("INVALID_PAIRING_CODE") }
        if (!schemas.valid(qr, schemas.document.getJSONObject("pairing").getJSONObject("pairingQrSchema")) ||
            qr.has("alternateEndpoint") && !qr.has("endpoint")) throw ProtocolFailure("INVALID_PAIRING_CODE")
        qr.connectionEndpoints()
        qr.relayOrigin()
        if (!Instant.now().isBefore(Instant.parse(qr.getString("expiresAt")))) throw ProtocolFailure("PAIRING_EXPIRED")
        return qr
    }

    internal fun start(qr: JSONObject, deviceName: String, relay: RelaySession? = null): ProductIdentity {
        qr.checkRelay(relay)
        val selection = devices.selection()
        val pending = devices.pending()?.takeIf { it.selection == selection }
        val prior = pending?.state?.optJSONObject("qr")
        if (pending != null && prior != null && prior.opt("relayOrigin") == qr.opt("relayOrigin") &&
            listOf("serviceId", "profileId", "spkiPin", "issuerInstanceId", "ticketId", "ticketSecret").all { prior.opt(it) == qr.opt(it) })
            return finish(pending, relay)
        val transport = pairingTransport(qr, relay)
        try {
            val context = JSONObject(qr, arrayOf("serviceId", "profileId", "issuerInstanceId", "ticketId", "ticketSecret"))
            val attempt = transport.json("/v1/pairing/prepare", context.put("deviceName", deviceName))
            validate("pairingPrepareResultSchema", attempt)
            val state = JSONObject().put("stage", "prepared").put("qr", qr).put("attempt", attempt)
                .put("endpoint", transport.endpoint).put("relaySession", relay?.record())
            return finish(devices.beginPairing(state, selection), relay, transport)
        } finally { transport.close() }
    }
    fun resume(): ProductIdentity? = if (devices.active() == null) resumePending(null) else null
    internal fun resumePending(relay: RelaySession?): ProductIdentity? {
        val pending = devices.pending()?.takeIf { it.selection == devices.selection() } ?: return null
        return finish(pending, relay)
    }
    private fun finish(initial: PendingPairing, supplied: RelaySession?, prepared: PinnedTransport? = null): ProductIdentity {
        var pending = initial
        val saved = JSONObject(initial.state.toString())
        val qr = saved.getJSONObject("qr")
        val attempt = saved.getJSONObject("attempt")
        val relay = supplied ?: saved.optJSONObject("relaySession")?.let { RelaySession.restore(it) }
        qr.checkRelay(relay)
        if (supplied != null && prepared == null) {
            saved.put("relaySession", supplied.record())
            pending = devices.advancePairing(pending, saved)
        }
        val transport = prepared ?: pairingTransport(qr, relay, saved.connectionEndpoints().firstOrNull())
        try {
            if (!saved.has("credential")) {
                val recovery = JSONObject(qr, arrayOf("serviceId", "profileId")).put("attemptId", attempt.getString("attemptId")).put("recoverySecret", attempt.getString("recoverySecret"))
                val redeem = JSONObject(recovery.toString()).put("issuerInstanceId", qr.getString("issuerInstanceId")).put("ticketId", qr.getString("ticketId")).put("ticketSecret", qr.getString("ticketSecret"))
                val credential = try { transport.json("/v1/pairing/redeem", redeem) } catch (failure: ProtocolFailure) {
                    if (failure.code != "RECOVERY_REQUIRED") throw failure
                    transport.json("/v1/pairing/recover", recovery)
                }
                validate("deviceCredentialSchema", credential)
                saved.put("credentialRecord", credential).put("credential", "${credential.getString("credentialId")}.${credential.getString("credentialSecret")}").put("stage", "credential_saved")
                pending = devices.advancePairing(pending, saved)
            }
            val credential = saved.getString("credential")
            val record = saved.getJSONObject("credentialRecord")
            val confirmed = transport.json("/v1/pairing/confirm", JSONObject(), credential)
            validate("deviceStateSchema", confirmed)
            if (confirmed.getString("state") != "active" || confirmed.getString("deviceId") != record.getString("deviceId") ||
                confirmed.getString("grantGeneration") != record.getString("grantGeneration")) throw ProtocolFailure("NOT_AUTHORIZED")
            val client = ProductClient(transport, credential, schemas)
            try {
                val identity = client.connect(version, if (transport.usingRelay) 25 else 15)
                if (identity.serviceId != qr.getString("serviceId") || identity.profileId != qr.getString("profileId") || identity.deviceId != record.getString("deviceId")) throw ProtocolFailure("TLS_IDENTITY_MISMATCH")
                val active = JSONObject(saved, arrayOf("credential", "credentialRecord")).saveEndpoints(transport.endpoint, qr.connectionEndpoints())
                    .put("stage", "active").put("spkiPin", qr.getString("spkiPin")).put("relayOrigin", qr.relayOrigin())
                    .put("serviceId", identity.serviceId).put("profileId", identity.profileId).put("dataGeneration", identity.dataGeneration).put("deviceId", identity.deviceId)
                devices.completePairing(pending, active, relay?.record())
                client.reportDeviceProfile(version)
                return identity
            } finally { client.close() }
        } catch (error: Exception) {
            val reason = error.relayFailure()?.code
            if (relay != null && (reason == "RELAY_LOGIN_REQUIRED" || reason == "RELAY_FORBIDDEN")) {
                saved.put("relaySession", relay.record().put("blocked", reason))
                devices.advancePairing(pending, saved)
            }
            throw error
        } finally { transport.close() }
    }
    private fun pairingTransport(qr: JSONObject, relay: RelaySession?, preferred: String? = null): PinnedTransport {
        val endpoints = qr.connectionEndpoints()
        val pin = qr.getString("spkiPin")
        if (endpoints.size == 1 && qr.relayOrigin() == null) return PinnedTransport(endpoints.single(), pin)
        try {
            return tryConnectionEndpoints(endpoints.sortedBy { it != preferred }) { endpoint ->
                val transport = PinnedTransport(endpoint, pin, connectTimeoutSeconds = 3)
                try {
                    transport.request("/v1/connection-info", timeoutMs = 4000).use { response ->
                        if (!response.isSuccessful) throw ProtocolFailure("SERVICE_UNREACHABLE")
                        val info = JSONObject(response.peekBody(8192).string())
                        if (info.optString("serviceId") != qr.getString("serviceId") || info.optString("profileId") != qr.getString("profileId")) throw ProtocolFailure("TLS_IDENTITY_MISMATCH")
                    }
                    transport
                } catch (failure: Exception) {
                    transport.close()
                    throw failure
                }
            }
        } catch (failure: Exception) {
            if (qr.relayOrigin() == null || !failure.canUseRelay()) throw failure
            return relay?.transport(qr) ?: throw ProtocolFailure("RELAY_LOGIN_REQUIRED")
        }
    }
    private fun validate(schema: String, value: JSONObject) {
        if (!schemas.valid(value, schemas.document.getJSONObject("pairing").getJSONObject(schema))) throw ProtocolFailure("PROTOCOL_INCOMPATIBLE")
    }
}
