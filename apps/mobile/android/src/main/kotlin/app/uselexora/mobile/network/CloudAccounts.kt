package app.uselexora.mobile.network

import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.storage.DeviceDirectory
import app.uselexora.mobile.storage.DeviceSelection
import app.uselexora.mobile.storage.SecretStore
import org.json.JSONObject

internal class RelayLoginBinding(
    val selection: DeviceSelection,
    val revision: Long,
    val account: RelaySession?,
    val deviceId: String?,
    val previous: JSONObject?,
    val pendingId: String?,
) {
    private var committedRevision: Long? = null
    private fun checkTarget(directory: DeviceDirectory) {
        if (directory.selection() != selection || pendingId != null && directory.pending()?.id != pendingId)
            throw ProtocolFailure("SOURCE_CHANGED")
    }
    fun check(directory: DeviceDirectory) {
        checkTarget(directory)
        if (directory.cloudRevision != revision || deviceId != null && !directory.matchesRelaySession(deviceId, previous))
            throw ProtocolFailure("SOURCE_CHANGED")
    }
    fun checkPairing(directory: DeviceDirectory, session: RelaySession) {
        checkTarget(directory)
        if (directory.cloudRevision != committedRevision) throw ProtocolFailure("SOURCE_CHANGED")
        session.blockedReason?.let { throw ProtocolFailure(it) }
        directory.requireCloudAccount(session.record())
    }
    fun commit(directory: DeviceDirectory, session: RelaySession) {
        check(directory)
        val record = session.record()
        if (!session.signedIn) throw ProtocolFailure("RELAY_LOGIN_REQUIRED")
        if (account != null) directory.requireCloudAccount(record)
        if (deviceId != null) directory.saveRelayLogin(selection, previous, record)
        if (account == null) directory.saveCloudSession(record)
        else if (session.blockedReason == "RELAY_FORBIDDEN") directory.updateRelayStatus(record, null)
        committedRevision = directory.cloudRevision
    }
}

internal class ServiceRelayState(
    val id: String, val session: RelaySession?, val account: RelaySession?,
    private val record: JSONObject?, private val selection: DeviceSelection, private val revision: Long,
) {
    val enabled: Boolean get() = record != null
    fun update(directory: DeviceDirectory, disable: Boolean) {
        if (selection.id != id || directory.selection() != selection || directory.cloudRevision != revision ||
            record == null || !directory.matchesRelaySession(id, record)) throw ProtocolFailure("SOURCE_CHANGED")
        if (disable) directory.replaceRelaySession(id, record, null) else directory.updateRelayStatus(record, null)
    }
}

internal fun SecretStore.restoreSession(record: JSONObject?, owner: RelayTransports.Owner? = null): RelaySession? = record?.let { value ->
    RelaySession.restore(value, owner) { reason -> devices { it.updateRelayStatus(value, reason) } }
}

internal class CloudAccounts(private val secrets: SecretStore) {
    private val transports = RelayTransports()
    private fun restore(record: JSONObject?, id: String? = null): RelaySession? = secrets.restoreSession(record, transports.Owner(id) {
        secrets.devices { directory ->
            if (id != null) directory.matchesRelaySession(id, record)
            else { directory.requireCloudAccount(requireNotNull(record)); true }
        }
    })
    fun restorePending(record: JSONObject?): RelaySession? = secrets.restoreSession(record, transports.Owner(null) {
        secrets.devices { directory ->
            val current = directory.pending()?.state?.optJSONObject("relaySession")
            current != null && current.opt("token") == record?.opt("token") && current.opt("blocked") == record?.opt("blocked")
        }
    })
    fun account(): RelaySession? = secrets.devices { restore(it.cloudSession) }
    fun relay(id: String): RelaySession? = secrets.devices { restore(it.relaySession(id), id) }
    fun settings(id: String): ServiceRelayState = secrets.devices { directory ->
        val record = directory.relaySession(id)
        ServiceRelayState(id, restore(record, id), restore(directory.cloudSession)?.takeIf { it.signedIn },
            record, directory.selection(), directory.cloudRevision)
    }
    fun bind(deviceId: String?, resumePairing: Boolean): RelayLoginBinding = secrets.devices { directory ->
        val selection = directory.selection()
        if (deviceId != null && deviceId != selection.id) throw ProtocolFailure("SOURCE_CHANGED")
        val pending = if (resumePairing) directory.pending()?.takeIf { it.selection == selection } ?: throw ProtocolFailure("PAIRING_EXPIRED") else null
        val current = restore(directory.cloudSession)?.takeIf { it.signedIn }
        val previous = deviceId?.let(directory::relaySession)
        if (current != null) DeviceDirectory.requireCompatibleRelay(previous ?: pending?.state?.optJSONObject("relaySession"), current.record())
        RelayLoginBinding(selection, directory.cloudRevision, current, deviceId, previous, pending?.id)
    }
    fun commit(binding: RelayLoginBinding, session: RelaySession): RelaySession {
        val (previous, saved) = secrets.devices { directory ->
            val previous = directory.cloudSession
            binding.commit(directory, session)
            previous to requireNotNull(restore(directory.cloudSession))
        }
        if (previous != null && !saved.sameToken(previous)) transports.signOut(listOf(previous))
        val id = binding.deviceId
        if (id != null && binding.previous != null && !session.sameToken(binding.previous))
            RelaySession.restore(binding.previous)?.let { old -> transports.disable(id, old) }
        return saved
    }
    fun retry(expected: ServiceRelayState) {
        requireNotNull(expected.session).checkRelayAccess()
        secrets.devices { expected.update(it, disable = false) }
    }
    fun disable(expected: ServiceRelayState) {
        secrets.devices { expected.update(it, disable = true) }
        expected.session?.let { transports.disable(expected.id, it) }
    }
    fun signOut(expected: RelaySession): Pair<List<JSONObject>, String?> = secrets.devices { directory ->
        val active = directory.selection().id?.takeIf { runCatching { directory.relaySession(it) }.getOrNull() != null }
        val removed = directory.signOutCloud(expected.record())
        removed to active?.takeIf { directory.relaySession(it) == null }
    }.also { (removed, _) -> transports.signOut(removed) }
    fun forget(id: String) = transports.forget(id)
    fun disconnect() = transports.disconnect()
    fun revokeIfUnused(session: RelaySession) {
        runCatching {
            if (session.signedIn && !secrets.devices { it.usesSession(session.record()) }) session.signOut()
        }
    }
}
