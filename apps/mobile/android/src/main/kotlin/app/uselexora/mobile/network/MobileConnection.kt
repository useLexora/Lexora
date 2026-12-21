package app.uselexora.mobile.network

import android.content.Context
import android.net.Network
import android.os.Handler
import android.os.Looper
import app.uselexora.mobile.protocol.ProductIdentity
import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.protocol.ProtocolSchemas
import app.uselexora.mobile.storage.DeviceRegistry
import app.uselexora.mobile.storage.DeviceSnapshot
import app.uselexora.mobile.storage.SavedDevice
import app.uselexora.mobile.storage.SecretStore
import org.json.JSONObject
import java.util.concurrent.Executors

class MobileConnection(context: Context, private val schemas: ProtocolSchemas, private val version: String, private val secrets: SecretStore = SecretStore(context)) {
    private val devices = DeviceRegistry(secrets)
    private val connectionLock = Any()
    @Volatile internal var reconnectAllowed = true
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
    fun savedDevices(): List<SavedDevice> = devices.savedDevices()
    fun activeDeviceId(): String? = devices.selection().id
    fun selectDevice(id: String): Boolean = synchronized(connectionLock) {
        devices.select(id).also { if (it) closeActive() }
    }
    fun renameDevice(id: String, name: String) = devices.rename(id, name)
    fun forgetDevice(id: String) = synchronized(connectionLock) {
        val selected = id == devices.selection().id
        devices.forget(id)
        if (selected) closeActive()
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
    fun connect(): ProductClient? = connect(null) { true }
    internal fun connect(network: Network?, valid: () -> Boolean): ProductClient? {
        val generation = synchronized(connectionLock) {
            if (!valid()) return null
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
            PairingClient(secrets, schemas, version).resume()
            devices.active() ?: return null
        }
        val client = connectSaved(saved.credential)
        try {
            val updated = JSONObject(saved.credential.toString()).saveEndpoints(client.endpoint, saved.credential.connectionEndpoints())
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
        val endpoints = runCatching { client.fetchConnectionEndpoints() }.getOrNull()?.takeIf { client.endpoint in it }
        if (name != null || platform != null || endpoints != null) {
            synchronized(connectionLock) {
                if (active !== current || !client.isConnected) return
                val saved = current.saved
                val updated = endpoints?.let { JSONObject(saved.credential.toString()).saveEndpoints(client.endpoint, it) } ?: saved.credential
                if (!devices.connected(saved, name, platform, updated)) return
                current.saved = saved.copy(credential = updated)
            }
            client.onMetadataChanged()
        }
        if (client.isConnected) client.reportDeviceProfile(version)
    }
    fun description(): JSONObject? {
        val saved = devices.active()?.credential ?: return null
        return JSONObject().apply { for (key in listOf("endpoint", "serviceId", "profileId", "dataGeneration", "deviceId")) put(key, saved.getString(key)) }
    }
    fun hasSavedIdentity() = secrets.read() != null
    fun logout(expected: JSONObject): Boolean {
        val snapshot = expectedActive(expected) ?: return false
        val saved = snapshot.credential
        var revoked = false
        try {
            val endpoint = connectSaved(saved).let { client -> client.endpoint.also { client.close() } }
            val transport = PinnedTransport(endpoint, saved.getString("spkiPin"))
            try {
                val response = transport.json("/v1/device/logout", JSONObject(), saved.getString("credential"))
                if (!response.optBoolean("revoked")) throw ProtocolFailure("PROTOCOL_INCOMPATIBLE")
                revoked = true
            } finally { transport.close() }
        } catch (error: Exception) { if (generateSequence<Throwable>(error) { it.cause }.take(12).none { it is ProtocolFailure && it.code == "NOT_AUTHORIZED" }) throw error }
        synchronized(connectionLock) {
            if (!devices.remove(snapshot)) throw ProtocolFailure("SOURCE_CHANGED")
            closeActive()
        }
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
    }
    private fun expectedActive(expected: JSONObject?): DeviceSnapshot? {
        val snapshot = devices.active() ?: run {
            if (expected != null && secrets.read() != null) throw ProtocolFailure("SOURCE_CHANGED")
            return null
        }
        if (expected == null || listOf("serviceId", "profileId", "dataGeneration", "deviceId").any { snapshot.credential.optString(it) != expected.optString(it) }) throw ProtocolFailure("SOURCE_CHANGED")
        return snapshot
    }
    private fun refreshPairedDevice(qr: JSONObject): ProductIdentity? {
        val snapshot = devices.active() ?: return null
        val saved = snapshot.credential
        if (listOf("serviceId", "profileId", "spkiPin").any { qr.getString(it) != saved.getString(it) }) return null
        val endpoints = qr.connectionEndpoints()
        val candidate = try {
            connectSaved(saved, endpoints)
        } catch (failure: Exception) {
            val cause = if (failure is java.util.concurrent.ExecutionException) failure.cause else failure
            if (cause is ProtocolFailure && cause.code in setOf("NOT_AUTHORIZED", "DATA_GENERATION_CHANGED")) return null
            throw failure
        }
        try {
            val updated = JSONObject(saved.toString()).saveEndpoints(candidate.endpoint, endpoints)
            synchronized(connectionLock) {
                if (!devices.update(snapshot, updated)) throw ProtocolFailure("SOURCE_CHANGED")
                closeActive()
            }
            return candidate.identity!!
        } finally { candidate.close() }
    }
    private fun connectSaved(saved: JSONObject, endpoints: List<String> = saved.connectionEndpoints()): ProductClient {
        val hasFallback = endpoints.size > 1
        fun open(endpoint: String) = ProductClient(
            PinnedTransport(endpoint, saved.getString("spkiPin"), if (hasFallback) 3 else 10),
            saved.getString("credential"), schemas,
        )
        return connectVerifiedEndpoint(endpoints, ::open) { client ->
            val identity = client.connect(version, if (hasFallback) 5 else 15)
            if (identity.serviceId != saved.getString("serviceId") || identity.profileId != saved.getString("profileId") ||
                identity.dataGeneration != saved.getString("dataGeneration") || identity.deviceId != saved.getString("deviceId"))
                throw ProtocolFailure("DATA_GENERATION_CHANGED")
        }
    }
    internal fun <T> withPreviewClient(partition: String, operation: (ProductClient) -> T): T {
        if (!reconnectAllowed) throw ProtocolFailure("LOCAL_COPY_UNAVAILABLE")
        val saved = devices.active() ?: throw ProtocolFailure("LOCAL_COPY_UNAVAILABLE")
        if (ProductIdentity.partition(saved.credential) != partition) throw ProtocolFailure("SOURCE_CHANGED")
        val shared = synchronized(connectionLock) {
            active?.takeIf { it.expiry == null && it.saved.selection == saved.selection }?.client
        }
        if (shared?.isConnected == true && shared.identity?.partition == partition) return operation(shared)
        val client = connectSaved(saved.credential)
        try {
            if (!reconnectAllowed || devices.selection() != saved.selection) throw ProtocolFailure("SOURCE_CHANGED")
            return operation(client)
        } finally { client.close() }
    }
    fun <T> http(identity: ProductIdentity, operation: (PinnedTransport, String) -> T): T {
        val saved = devices.active()?.credential ?: throw ProtocolFailure("NOT_CONNECTED")
        if (saved.optString("serviceId") != identity.serviceId || saved.optString("profileId") != identity.profileId || saved.optString("dataGeneration") != identity.dataGeneration || saved.optString("deviceId") != identity.deviceId) throw ProtocolFailure("DATA_GENERATION_CHANGED")
        val transport = PinnedTransport(saved.getString("endpoint"), saved.getString("spkiPin"))
        return try { operation(transport, saved.getString("credential")) } finally { transport.close() }
    }
    fun pair(code: String): ProductIdentity {
        synchronized(connectionLock) { closeActive() }
        val pairing = PairingClient(secrets, schemas, version)
        val qr = pairing.readCode(code)
        return refreshPairedDevice(qr) ?: pairing.start(qr, androidDeviceName())
    }
}
