package app.uselexora.mobile.storage

import app.uselexora.mobile.protocol.ProtocolFailure
import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.util.UUID

data class SavedDevice(
    val id: String, val name: String, val endpoint: String?, val lastConnectedAt: Long, val selected: Boolean,
    val platform: String? = null, val relayEnabled: Boolean = false,
)

private fun JSONObject.address(): String = opt("endpoint") as? String ?: getString("relayOrigin")
internal data class DeviceSelection(val id: String?, val revision: Long)
internal data class DeviceSnapshot(val id: String, val selection: DeviceSelection, val credential: JSONObject, val cloudRevision: Long)
internal data class PendingPairing(val id: String, val selection: DeviceSelection, val state: JSONObject)

internal class DeviceRegistry(private val secrets: SecretStore) {
    fun savedDevices(): List<SavedDevice> = secrets.devices { it.savedDevices() }
    fun selection(): DeviceSelection = secrets.devices { it.selection() }
    fun active(): DeviceSnapshot? = secrets.devices { it.active() }
    fun select(id: String): Boolean = secrets.devices { it.select(id) }
    fun rename(id: String, name: String) = secrets.devices { it.rename(id, name) }
    fun forget(id: String) = secrets.devices { it.forget(id) }
    fun remove(snapshot: DeviceSnapshot): Boolean = secrets.devices { if (!it.matches(snapshot)) false else { it.forget(snapshot.id); true } }
    fun paired(qr: JSONObject): DeviceSnapshot? = secrets.devices { it.paired(qr) }
    fun refresh(snapshot: DeviceSnapshot, value: JSONObject, relay: JSONObject?) = secrets.devices { it.refresh(snapshot, value, relay) }
    fun connected(snapshot: DeviceSnapshot, serviceName: String?, platform: String?, credential: JSONObject): Boolean = secrets.devices { it.connected(snapshot, serviceName, platform, credential) }
    fun pending(): PendingPairing? = secrets.devices { it.pending() }
    fun beginPairing(state: JSONObject, selection: DeviceSelection): PendingPairing = secrets.devices { it.beginPairing(state, selection) }
    fun advancePairing(pending: PendingPairing, state: JSONObject): PendingPairing = secrets.devices { it.advancePairing(pending, state) }
    fun completePairing(pending: PendingPairing, credential: JSONObject, relay: JSONObject? = null) = secrets.devices { it.completePairing(pending, credential, relay) }
}

internal class DeviceDirectory(stored: JSONObject?) {
    val value: JSONObject = if (isDirectory(stored)) copy(stored!!) else JSONObject().put("kind", KIND).put("version", 1)
        .put("selectionRevision", 0L).put("devices", JSONArray()).also { directory ->
            if (stored != null) {
                if (stored.optString("stage") == "active") {
                    val entry = entry(stored)
                    directory.getJSONArray("devices").put(entry)
                    directory.put("selectedDeviceId", entry.getString("id"))
                } else directory.put("pending", pendingValue(stored, DeviceSelection(null, 0L)))
            }
        }
    init { require(value.getInt("version") == 1) { "Unsupported device directory" } }
    private fun entries(): List<JSONObject> = value.getJSONArray("devices").let { values -> (0 until values.length()).map { values.getJSONObject(it) } }
    private fun selectedId(): String? = value.optString("selectedDeviceId").takeIf { it.isNotEmpty() }
    fun selection() = DeviceSelection(selectedId(), value.getLong("selectionRevision"))
    private fun advanceSelection(id: String?) {
        if (id == null) value.remove("selectedDeviceId") else value.put("selectedDeviceId", id)
        value.put("selectionRevision", value.getLong("selectionRevision") + 1)
    }
    fun current(): JSONObject? = active()?.credential ?: pending()?.takeIf { it.selection == selection() }?.state
    fun active(): DeviceSnapshot? = entries().firstOrNull { it.getString("id") == selectedId() }
        ?.let { DeviceSnapshot(it.getString("id"), selection(), copy(it.getJSONObject("credential")), cloudRevision) }
    fun paired(qr: JSONObject): DeviceSnapshot? = entries().firstOrNull { item ->
        val saved = item.getJSONObject("credential")
        saved.optString("serviceId") == qr.getString("serviceId") && saved.optString("profileId") == qr.getString("profileId")
    }?.let { DeviceSnapshot(it.getString("id"), selection(), copy(it.getJSONObject("credential")), cloudRevision) }
    fun savedDevices(): List<SavedDevice> = entries().map {
        val saved = it.getJSONObject("credential")
        val name = it.getString("name")
        val endpoint = saved.opt("endpoint") as? String
        val display = when {
            it.optBoolean("customName") || it.has("automaticName") -> name
            endpoint == null && (name == URI(saved.address()).host || name == "已配对服务") -> ""
            name == "已配对服务" -> URI(saved.address()).host
            else -> name
        }
        SavedDevice(it.getString("id"), display, endpoint, it.optLong("lastConnectedAt"), it.getString("id") == selectedId(),
            it.optString("platform").takeIf(String::isNotBlank), relayEnabled = it.optJSONObject("relaySession") != null)
    }.sortedWith(compareByDescending<SavedDevice> { it.selected }.thenByDescending { it.lastConnectedAt })
    fun select(id: String): Boolean {
        requireEntry(id)
        if (id == selectedId()) return false
        advanceSelection(id)
        return true
    }
    fun rename(id: String, name: String) {
        val normalized = name.trim()
        require(normalized.isNotEmpty() && normalized.length <= 80 && normalized.none { it.isISOControl() }) { "Invalid device name" }
        requireEntry(id).put("name", normalized).put("customName", true)
    }
    fun forget(id: String) {
        requireEntry(id)
        value.put("devices", JSONArray(entries().filter { it.getString("id") != id }))
        if (id == selectedId()) advanceSelection(null)
    }
    fun matches(snapshot: DeviceSnapshot): Boolean = snapshot.selection == selection() && active()?.credential?.toString() == snapshot.credential.toString()
    fun update(snapshot: DeviceSnapshot, credential: JSONObject): Boolean {
        if (!matches(snapshot)) return false
        requireEntry(snapshot.id).put("credential", copy(credential))
        return true
    }
    fun refresh(snapshot: DeviceSnapshot, credential: JSONObject, relay: JSONObject?) {
        val entry = requireEntry(snapshot.id)
        if (snapshot.selection != selection() || entry.getJSONObject("credential").toString() != snapshot.credential.toString()) throw ProtocolFailure("SOURCE_CHANGED")
        if (relay != null) {
            if (snapshot.cloudRevision != cloudRevision) throw ProtocolFailure("SOURCE_CHANGED")
            requireCloudAccount(relay)
            requireCompatibleRelay(relaySession(snapshot.id), relay)
            entry.put("relaySession", copy(relay))
        }
        entry.put("credential", copy(credential))
        if (snapshot.id != selectedId()) advanceSelection(snapshot.id)
    }
    val cloudRevision: Long get() = value.optLong("cloudRevision")
    val cloudSession: JSONObject? get() = value.optJSONObject("cloudSession")?.let(::copy)
    fun saveCloudSession(session: JSONObject?) {
        value.put("cloudSession", session?.let(::copy)).put("cloudRevision", cloudRevision + 1)
    }
    fun requireCloudAccount(session: JSONObject) {
        val current = cloudSession ?: throw ProtocolFailure("SOURCE_CHANGED")
        if (!session.sameToken(current) || current.opt("blocked") != session.opt("blocked") || current.optString("blocked") == "RELAY_LOGIN_REQUIRED")
            throw ProtocolFailure("SOURCE_CHANGED")
    }
    private fun relayOwners(): List<JSONObject> = entries() + listOfNotNull(value.optJSONObject("pending")?.optJSONObject("state"))
    fun relaySessions(): List<JSONObject> = relayOwners().mapNotNull { it.optJSONObject("relaySession")?.let(::copy) }
    fun usesSession(session: JSONObject): Boolean = session.sameToken(cloudSession) || relaySessions().any { session.sameToken(it) }
    fun updateRelayStatus(session: JSONObject, reason: String?) {
        val records = relayOwners().mapNotNull { it.optJSONObject("relaySession") } + listOfNotNull(value.optJSONObject("cloudSession"))
        for (current in records) {
            if (!session.sameToken(current) || current.optString("blocked") == "RELAY_LOGIN_REQUIRED") continue
            current.put("blocked", reason)
        }
    }
    fun signOutCloud(expected: JSONObject): List<JSONObject> {
        if (!expected.sameToken(cloudSession)) throw ProtocolFailure("SOURCE_CHANGED")
        val removed = mutableListOf(expected)
        for (owner in relayOwners()) {
            val current = owner.optJSONObject("relaySession") ?: continue
            if (current.opt("origin") != expected.getString("origin") || current.opt("login") != expected.getString("login")) continue
            removed.add(current)
            owner.remove("relaySession")
        }
        saveCloudSession(null)
        return removed.distinctBy { it.getString("token") }
    }
    fun relaySession(id: String): JSONObject? = requireEntry(id).optJSONObject("relaySession")?.let(::copy)
    fun saveRelayLogin(expected: DeviceSelection, previous: JSONObject?, session: JSONObject) {
        if (selection() != expected || expected.id == null) throw ProtocolFailure("SOURCE_CHANGED")
        requireCompatibleRelay(previous, session)
        replaceRelaySession(expected.id, previous, session)
    }
    fun matchesRelaySession(id: String, expected: JSONObject?): Boolean {
        val current = relaySession(id) ?: return expected == null
        return expected != null && current.length() == expected.length() && current.keys().asSequence().all { current.get(it) == expected.opt(it) }
    }
    fun replaceRelaySession(id: String, expected: JSONObject?, session: JSONObject?) {
        if (!matchesRelaySession(id, expected)) throw ProtocolFailure("SOURCE_CHANGED")
        requireEntry(id).put("relaySession", session?.let(::copy))
        value.put("cloudRevision", cloudRevision + 1)
    }
    fun connected(snapshot: DeviceSnapshot, serviceName: String? = null, platform: String? = null, credential: JSONObject = snapshot.credential): Boolean {
        if (!matches(snapshot)) return false
        val entry = requireEntry(snapshot.id)
        val oldName = entry.getString("name")
        val endpointHost = URI(snapshot.credential.address()).host
        val automatic = !entry.optBoolean("customName") && (oldName == endpointHost || oldName == "已配对服务" || oldName == entry.optString("automaticName"))
        if (automatic && !serviceName.isNullOrBlank()) {
            entry.put("name", serviceName.take(253)).put("automaticName", serviceName.take(253))
        } else if (automatic && oldName == endpointHost) entry.put("name", URI(credential.address()).host)
        if (platform != null) entry.put("platform", platform)
        entry.put("credential", copy(credential)).put("lastConnectedAt", System.currentTimeMillis())
        return true
    }
    fun pending(): PendingPairing? = value.optJSONObject("pending")?.let {
        PendingPairing(it.getString("id"), DeviceSelection(it.optString("selectedDeviceId").takeIf(String::isNotEmpty), it.getLong("selectionRevision")), copy(it.getJSONObject("state")))
    }
    fun beginPairing(state: JSONObject, expected: DeviceSelection): PendingPairing {
        if (selection() != expected) throw ProtocolFailure("SOURCE_CHANGED")
        state.optJSONObject("relaySession")?.let(::requireCloudAccount)
        value.put("pending", pendingValue(state, expected))
        return pending()!!
    }
    private fun requirePending(expected: PendingPairing): JSONObject {
        val current = pending()
        if (selection() != expected.selection || current == null || current.id != expected.id || current.state.toString() != expected.state.toString()) throw ProtocolFailure("SOURCE_CHANGED")
        return value.getJSONObject("pending")
    }
    fun advancePairing(expected: PendingPairing, state: JSONObject): PendingPairing {
        val current = requirePending(expected)
        val previous = expected.state.optJSONObject("relaySession")
        state.optJSONObject("relaySession")?.let {
            if (!it.sameToken(previous)) {
                requireCompatibleRelay(previous, it)
                requireCloudAccount(it)
            }
        }
        current.put("state", copy(state))
        return pending()!!
    }
    fun completePairing(expected: PendingPairing, credential: JSONObject, relay: JSONObject? = null) {
        requirePending(expected)
        val existing = paired(credential)
        if (existing != null) {
            if (existing.credential.optString("spkiPin") != credential.optString("spkiPin")) throw ProtocolFailure("TLS_IDENTITY_MISMATCH")
            if (existing.credential.optString("dataGeneration") != credential.optString("dataGeneration")) throw ProtocolFailure("DATA_GENERATION_CHANGED")
        }
        if (relay != null) {
            if (!relay.sameToken(expected.state.optJSONObject("relaySession"))) throw ProtocolFailure("SOURCE_CHANGED")
            requireCompatibleRelay(existing?.let { relaySession(it.id) }, relay)
        }
        val target = existing?.let { requireEntry(it.id) } ?: entry(credential).also { value.getJSONArray("devices").put(it) }
        target.put("credential", copy(credential)).put("lastConnectedAt", System.currentTimeMillis())
        if (relay != null) target.put("relaySession", copy(relay))
        value.remove("pending")
        advanceSelection(target.getString("id"))
    }
    fun replaceCurrent(credential: JSONObject) {
        if (credential.optString("stage") == "active") {
            val target = entries().firstOrNull { it.getString("id") == selectedId() }
                ?: entry(credential).also { value.getJSONArray("devices").put(it) }
            target.put("credential", copy(credential))
            value.remove("pending")
            advanceSelection(target.getString("id"))
        } else {
            selectedId()?.let { forget(it) }
            advanceSelection(null)
            value.put("pending", pendingValue(credential, selection()))
        }
    }
    fun removeCurrent() {
        selectedId()?.let { forget(it) } ?: value.remove("pending")
    }
    private fun requireEntry(id: String): JSONObject = entries().firstOrNull { it.getString("id") == id } ?: throw ProtocolFailure("SOURCE_CHANGED")
    companion object {
        private fun JSONObject.sameToken(other: JSONObject?): Boolean = other != null && opt("origin") == other.opt("origin") &&
            opt("token") is String && opt("token") == other.opt("token")
        fun requireCompatibleRelay(previous: JSONObject?, next: JSONObject) {
            if (previous?.has("login") == true && (previous.opt("origin") != next.opt("origin") || previous.opt("login") != next.opt("login")))
                throw ProtocolFailure("RELAY_ACCOUNT_MISMATCH")
        }
        private const val KIND = "lexora-device-directory"
        fun isDirectory(value: JSONObject?): Boolean = value?.optString("kind") == KIND
        private fun copy(value: JSONObject) = JSONObject(value.toString())
        private fun entry(credential: JSONObject): JSONObject {
            val name = URI(credential.address()).host
            return JSONObject().put("id", UUID.randomUUID().toString()).put("name", name).put("credential", copy(credential)).put("lastConnectedAt", 0L)
        }
        private fun pendingValue(state: JSONObject, selection: DeviceSelection): JSONObject = JSONObject()
            .put("id", UUID.randomUUID().toString()).put("state", copy(state)).put("selectionRevision", selection.revision)
            .apply { selection.id?.let { put("selectedDeviceId", it) } }
    }
}
