package app.uselexora.mobile.network

import app.uselexora.mobile.protocol.ProtocolFailure
import org.json.JSONObject

internal class RelayTransports {
    private val active = mutableMapOf<Permit, PinnedTransport>()

    inner class Owner(val deviceId: String?, val current: () -> Boolean) {
        fun permit(session: RelaySession) = Permit(this, session)
    }

    inner class Permit(val owner: Owner, val session: RelaySession) {
        @Volatile private var released = false
        fun check() {
            if (released || !owner.current() || released) throw ProtocolFailure("RELAY_DISABLED")
        }
        fun attach(transport: PinnedTransport) {
            try {
                synchronized(active) {
                    check()
                    active[this] = transport
                }
            } catch (error: Exception) {
                transport.close()
                throw error
            }
        }
        fun release() {
            released = true
            synchronized(active) { active.remove(this) }
        }
    }

    fun disable(id: String, session: RelaySession) = close { it.owner.deviceId == id && it.session.sameToken(session.record()) }
    fun signOut(records: List<JSONObject>) = close { permit -> records.any(permit.session::sameToken) }
    fun forget(id: String) = close { it.owner.deviceId == id }
    private fun close(matches: (Permit) -> Boolean) = synchronized(active) {
        active.filterKeys(matches).values.forEach(PinnedTransport::close)
    }
}
