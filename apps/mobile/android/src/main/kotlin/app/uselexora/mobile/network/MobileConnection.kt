package app.uselexora.mobile.network

import android.content.Context
import android.net.Network
import android.os.Handler
import android.os.Looper
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.protocol.ProductIdentity
import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.protocol.ProtocolSchemas
import app.uselexora.mobile.storage.DeviceDirectory
import app.uselexora.mobile.storage.DeviceRegistry
import app.uselexora.mobile.storage.DeviceSnapshot
import app.uselexora.mobile.storage.SavedDevice
import app.uselexora.mobile.storage.SecretStore
import org.json.JSONObject
import java.util.concurrent.Executors

internal class CloudSignOut(val disconnectedId: String?, val confirmed: Boolean)

class MobileConnection(context: Context, private val schemas: ProtocolSchemas, private val version: String, private val secrets: SecretStore = SecretStore(context)) {
    private val devices = DeviceRegistry(secrets)
    private val cloud = CloudAccounts(secrets)
    private val pairing = PairingClient(secrets, schemas, version, cloud::restorePending)
    private val connectionLock = Any()
    @Volatile internal var reconnectAllowed = true
        set(value) {
            field = value
            if (!value) synchronized(connectionLock) { active?.saved?.id?.let(cloud::forget) }
        }
    private var relayNetwork: Network? = null
    private var connectionGeneration = 0L
    private class Active(val client: ProductClient, val network: Network?, var saved: DeviceSnapshot) {
        var expiry: Runnable? = null
    }
    private val handler = Handler(Looper.getMainLooper())
    private var active: Active? = null
    private companion object {
        const val HANDOFF_MS = 3000L
        val metadata = Executors.newSingleThreadExecutor()
    }
    fun savedDevices(): List<SavedDevice> = devices.savedDevices().map {
        if (it.name.isEmpty()) it.copy(name = mobileText(R.string.mobile_paired_service)) else it
    }
    fun activeDeviceId(): String? = devices.selection().id
    private fun pending() = devices.pending()?.takeIf { it.selection == devices.selection() }
    fun hasPendingPairing(): Boolean = pending() != null
    fun pendingRelayOrigin(): String? = pending()?.state?.optJSONObject("qr")?.relayOrigin()
    internal fun cloudAccount(): RelaySession? = cloud.account()
    internal fun relaySettings(id: String) = cloud.settings(id)
    internal fun bindRelayLogin(deviceId: String?, resumePairing: Boolean) = cloud.bind(deviceId, resumePairing)
    internal fun checkRelayLogin(binding: RelayLoginBinding) = secrets.devices(binding::check)
    internal fun loginCloud(binding: RelayLoginBinding, session: RelaySession): RelaySession {
        val saved = cloud.commit(binding, session)
        binding.deviceId?.let(::invalidateRelay)
        return saved
    }
    internal fun signOutCloud(expected: RelaySession): CloudSignOut {
        val (removed, affected) = synchronized(connectionLock) {
            cloud.signOut(expected).also { (_, id) -> id?.let(::invalidateRelay) }
        }
        var confirmed = true
        for (record in removed) {
            val session = RelaySession.restore(record) ?: continue
            if (!session.signedIn) continue
            try { session.signOut() } catch (failure: ProtocolFailure) {
                if (failure.code != "RELAY_LOGIN_REQUIRED") confirmed = false
            }
        }
        return CloudSignOut(affected, confirmed)
    }
    internal fun disableRelay(expected: ServiceRelayState) {
        cloud.disable(expected)
        invalidateRelay(expected.id)
        expected.session?.let(cloud::revokeIfUnused)
    }
    internal fun retryRelay(expected: ServiceRelayState) = cloud.retry(expected)
    private fun invalidateRelay(id: String) = synchronized(connectionLock) {
        if (devices.selection().id == id && active?.client?.usingRelay != false) closeActive()
    }
    fun selectDevice(id: String): Boolean = synchronized(connectionLock) {
        devices.select(id).also { if (it) closeActive() }
    }
    fun renameDevice(id: String, name: String) = devices.rename(id, name)
    fun forgetDevice(id: String) = synchronized(connectionLock) {
        val selected = id == devices.selection().id
        devices.forget(id)
        if (selected) closeActive()
        cloud.forget(id)
    }
    private fun closeActive() {
        connectionGeneration++
        val previous = active ?: return
        active = null
        previous.expiry?.let(handler::removeCallbacks)
        previous.client.close()
    }
    internal fun release(client: ProductClient, handoff: Boolean) = synchronized(connectionLock) {
        val current = active?.takeIf { it.client === client } ?: return@synchronized
        client.onDisconnected = {}
        client.onMetadataChanged = {}
        if (!handoff || !client.isConnected) {
            closeActive()
            return@synchronized
        }
        val expiry = Runnable {
            synchronized(connectionLock) {
                if (active === current && current.expiry != null) closeActive()
            }
        }
        current.expiry = expiry
        handler.postDelayed(expiry, HANDOFF_MS)
    }
    internal fun networkChanged(network: Network?) = synchronized(connectionLock) {
        if (network != relayNetwork) {
            resetCloudConnections()
            if (relayNetwork != null) cloud.disconnect()
        }
        relayNetwork = network
    }
    fun connect(): ProductClient? = connect(null) { true }
    internal fun connect(network: Network?, valid: () -> Boolean): ProductClient? {
        val generation = synchronized(connectionLock) {
            if (!valid()) return null
            networkChanged(network)
            val current = active
            val expiry = current?.expiry
            if (expiry != null && current.network == network && current.client.isConnected) {
                val saved = devices.active()
                if (saved?.selection == current.saved.selection && saved.credential.toString() == current.saved.credential.toString()) {
                    handler.removeCallbacks(expiry)
                    current.expiry = null
                    return current.client
                }
            }
            closeActive()
            connectionGeneration
        }
        val saved = devices.active() ?: run {
            synchronized(pairing) { pairing.resume() }
            devices.active() ?: return null
        }
        val client = connectSaved(saved)
        try {
            val updated = if (client.usingRelay) saved.credential else JSONObject(saved.credential.toString()).saveEndpoints(client.endpoint, saved.credential.connectionEndpoints())
            val current = Active(client, network, saved.copy(credential = updated))
            synchronized(connectionLock) {
                if (!valid() || generation != connectionGeneration || !devices.connected(saved, null, null, updated)) throw ProtocolFailure("SOURCE_CHANGED")
                active = current
            }
            metadata.execute { runCatching { refreshMetadata(current) } }
            return client
        } catch (failure: Throwable) { client.close(); throw failure }
    }
    private fun refreshMetadata(current: Active) {
        val client = current.client
        if (!client.isConnected) return
        fun field(method: String, key: String) = if (client.supports(method)) runCatching {
            client.call(method, JSONObject(), timeoutSeconds = 3).getString(key)
        }.getOrNull() else null
        val name = field("service.info", "name")
        val platform = field("service.host", "platform")
        val endpoints = runCatching { client.fetchConnectionEndpoints() }.getOrNull()?.takeIf { addresses ->
            addresses.isNotEmpty() && (client.usingRelay || client.endpoint in addresses)
        }
        if (name != null || platform != null || endpoints != null) {
            synchronized(connectionLock) {
                if (active !== current || !client.isConnected) return
                val saved = current.saved
                val updated = endpoints?.let { available ->
                    val preferred = client.endpoint ?: saved.credential.connectionEndpoints().firstOrNull()
                    JSONObject(saved.credential.toString()).saveEndpoints(preferred, available)
                } ?: saved.credential
                if (!devices.connected(saved, name, platform, updated)) return
                current.saved = saved.copy(credential = updated)
            }
            client.onMetadataChanged()
        }
        if (client.isConnected) client.reportDeviceProfile(version)
    }
    fun description(): JSONObject? {
        val saved = devices.active()?.credential ?: return null
        return JSONObject(saved, arrayOf("endpoint", "relayOrigin", "serviceId", "profileId", "dataGeneration", "deviceId"))
    }
    fun hasSavedIdentity() = secrets.read() != null
    fun logout(expected: JSONObject): Boolean {
        val snapshot = expectedActive(expected) ?: return false
        val saved = snapshot.credential
        var revoked = false
        try {
            val client = connectSaved(snapshot)
            val transport = try { transferTransport(snapshot, client) } finally { client.close() }
            try {
                val response = transport.json("/v1/device/logout", JSONObject(), saved.getString("credential"))
                if (!response.optBoolean("revoked")) throw ProtocolFailure("PROTOCOL_INCOMPATIBLE")
                revoked = true
            } finally { transport.close() }
        } catch (error: Exception) { if (generateSequence<Throwable>(error) { it.cause }.take(12).none { it is ProtocolFailure && it.code == "NOT_AUTHORIZED" }) throw error }
        val session = runCatching { cloud.relay(snapshot.id) }.getOrNull()
        synchronized(connectionLock) {
            if (!devices.remove(snapshot)) throw ProtocolFailure("SOURCE_CHANGED")
            closeActive()
        }
        cloud.forget(snapshot.id)
        if (session != null) cloud.revokeIfUnused(session)
        return revoked
    }
    fun forget(expected: JSONObject?) = synchronized(connectionLock) {
        val snapshot = expectedActive(expected)
        if (snapshot != null) {
            if (!devices.remove(snapshot)) throw ProtocolFailure("SOURCE_CHANGED")
        } else {
            val saved = secrets.read() ?: return@synchronized
            if (saved.optString("stage") == "active" || !secrets.clearIfMatches(saved)) throw ProtocolFailure("SOURCE_CHANGED")
        }
        closeActive()
        if (snapshot != null) cloud.forget(snapshot.id)
    }
    private fun expectedActive(expected: JSONObject?): DeviceSnapshot? {
        val snapshot = devices.active() ?: run {
            if (expected != null && secrets.read() != null) throw ProtocolFailure("SOURCE_CHANGED")
            return null
        }
        if (expected == null || listOf("serviceId", "profileId", "dataGeneration", "deviceId").any { snapshot.credential.optString(it) != expected.optString(it) }) throw ProtocolFailure("SOURCE_CHANGED")
        return snapshot
    }
    private fun refreshPairedDevice(qr: JSONObject, supplied: RelaySession?): ProductIdentity? {
        val snapshot = devices.paired(qr) ?: return null
        val saved = snapshot.credential
        if (qr.getString("spkiPin") != saved.getString("spkiPin")) throw ProtocolFailure("TLS_IDENTITY_MISMATCH")
        if (supplied != null) DeviceDirectory.requireCompatibleRelay(secrets.devices { it.relaySession(snapshot.id) }, supplied.record())
        val candidate = connectSaved(snapshot, qr, supplied)
        try {
            val updated = JSONObject(saved.toString())
            if (!candidate.usingRelay) updated.saveEndpoints(candidate.endpoint, qr.connectionEndpoints().ifEmpty { saved.connectionEndpoints() })
            qr.relayOrigin()?.let { updated.put("relayOrigin", it) }
            synchronized(connectionLock) {
                devices.refresh(snapshot, updated, supplied?.record())
                closeActive()
            }
            return candidate.identity!!
        } finally { candidate.close() }
    }
    private fun connectSaved(snapshot: DeviceSnapshot, scanned: JSONObject? = null, supplied: RelaySession? = null): ProductClient {
        val saved = snapshot.credential
        val endpoints = scanned?.connectionEndpoints()?.ifEmpty { saved.connectionEndpoints() } ?: saved.connectionEndpoints()
        val restored = runCatching {
            supplied ?: if (scanned == null || scanned.relayOrigin() == CLOUD_ORIGIN) cloud.relay(snapshot.id) else null
        }
        val account = restored.getOrNull()
        val hasFallback = endpoints.size > 1 || (account != null && account.blockedReason == null)
        fun open(endpoint: String) = ProductClient(
            PinnedTransport(endpoint, saved.getString("spkiPin"), if (hasFallback) 3 else 10),
            saved.getString("credential"), schemas,
        )
        fun verify(client: ProductClient) {
            val identity = client.connect(version, if (client.usingRelay) 25 else if (hasFallback) 5 else 15)
            if (identity.serviceId != saved.getString("serviceId") || identity.profileId != saved.getString("profileId") ||
                identity.dataGeneration != saved.getString("dataGeneration") || identity.deviceId != saved.getString("deviceId"))
                throw ProtocolFailure("DATA_GENERATION_CHANGED")
        }
        return connectSavedRoutes(endpoints, scanned, account, restored.exceptionOrNull(), direct = {
            connectVerifiedEndpoint(endpoints, ::open, ::verify)
        }) { relay ->
            val client = ProductClient(relay.transport(saved), saved.getString("credential"), schemas)
            try { client.also(::verify) } catch (e: Throwable) { client.close(); throw e }
        }
    }
    private fun transferTransport(snapshot: DeviceSnapshot, client: ProductClient?): PinnedTransport {
        val saved = snapshot.credential
        if (client?.usingRelay == true || !saved.has("endpoint")) {
            val relay = cloud.relay(snapshot.id) ?: throw ProtocolFailure("RELAY_DISABLED")
            if (client != null && !client.usesSession(relay)) throw ProtocolFailure("SOURCE_CHANGED")
            return relay.transport(saved)
        }
        return PinnedTransport(client?.endpoint ?: saved.getString("endpoint"), saved.getString("spkiPin"))
    }
    internal fun <T> withPreviewClient(partition: String, operation: (ProductClient) -> T): T {
        if (!reconnectAllowed) throw ProtocolFailure("LOCAL_COPY_UNAVAILABLE")
        val saved = devices.active() ?: throw ProtocolFailure("LOCAL_COPY_UNAVAILABLE")
        if (ProductIdentity.partition(saved.credential) != partition) throw ProtocolFailure("SOURCE_CHANGED")
        val shared = synchronized(connectionLock) {
            active?.takeIf { it.expiry == null && it.saved.selection == saved.selection }?.client
        }
        if (shared?.isConnected == true && shared.identity?.partition == partition) return operation(shared)
        val client = connectSaved(saved)
        try {
            if (!reconnectAllowed || devices.selection() != saved.selection) throw ProtocolFailure("SOURCE_CHANGED")
            return operation(client)
        } finally { client.close() }
    }
    fun <T> http(identity: ProductIdentity, via: ProductClient? = null, operation: (PinnedTransport, String) -> T): T {
        if (via != null && via.identity != identity) throw ProtocolFailure("SOURCE_CHANGED")
        val snapshot = devices.active() ?: throw ProtocolFailure("NOT_CONNECTED")
        val saved = snapshot.credential
        if (saved.optString("serviceId") != identity.serviceId || saved.optString("profileId") != identity.profileId || saved.optString("dataGeneration") != identity.dataGeneration || saved.optString("deviceId") != identity.deviceId) throw ProtocolFailure("DATA_GENERATION_CHANGED")
        val current = via ?: synchronized(connectionLock) { active?.takeIf { it.saved.selection == snapshot.selection }?.client }
        val transport = transferTransport(snapshot, current)
        return try { operation(transport, saved.getString("credential")) } finally { transport.close() }
    }
    internal fun pairAfterLogin(code: String?, session: RelaySession, binding: RelayLoginBinding): ProductIdentity = synchronized(pairing) {
        secrets.devices { binding.checkPairing(it, session) }
        if (code != null) pair(code, session) else resumePairing(session) ?: throw ProtocolFailure("PAIRING_EXPIRED")
    }
    fun pair(code: String, relay: RelaySession? = null): ProductIdentity = synchronized(pairing) {
        val qr = pairing.readCode(code)
        qr.checkRelay(relay)
        synchronized(connectionLock) { closeActive() }
        refreshPairedDevice(qr, relay) ?: pairing.start(qr, androidDeviceName(), relay)
    }
    fun resumePairing(relay: RelaySession? = null): ProductIdentity? = synchronized(pairing) {
        if (!hasPendingPairing()) return null
        synchronized(connectionLock) { closeActive() }
        pairing.resumePending(relay)
    }
    internal fun pairingCode(target: PinTarget, confirmedFingerprint: String, pin: String): String {
        val code = pairing.readCode(target.exchange(confirmedFingerprint, pin).toString())
        target.endpoint?.let { endpoint ->
            if (code.getInt("version") == 1) code.put("endpoint", endpoint)
            else code.saveEndpoints(endpoint, listOf(endpoint) + code.connectionEndpoints())
        }
        return code.toString()
    }
    fun pairPin(target: PinTarget, confirmedFingerprint: String, pin: String): ProductIdentity =
        pair(pairingCode(target, confirmedFingerprint, pin), target.relay)
}
