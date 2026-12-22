package app.uselexora.mobile.network

import app.uselexora.mobile.protocol.ProtocolFailure
import okhttp3.Call
import okhttp3.OkHttpClient
import org.json.JSONObject
import java.io.Closeable

internal class RelayTransports {
    private class Route(val session: RelaySession, val service: String, val profile: String, val tunnel: RelayTunnel) {
        val users = mutableSetOf<Permit>()
        var idleOwner: String? = null
    }

    private val active = mutableMapOf<Permit, PinnedTransport>()
    private val routes = mutableListOf<Route>()

    inner class Owner(val deviceId: String?, val current: () -> Boolean) {
        fun permit(session: RelaySession) = Permit(this, session)
        fun revoke(session: RelaySession, denial: String? = null) = close(denial) { _, other -> session.sameToken(other) }
    }

    inner class Permit(val owner: Owner, val session: RelaySession) {
        @Volatile private var released = false
        private fun check() {
            session.blockedReason?.let { throw ProtocolFailure(it) }
            if (released || !owner.current() || released) throw ProtocolFailure("RELAY_DISABLED")
        }

        fun attach(transport: PinnedTransport) {
            synchronized(active) { active[this] = transport }
            try { check() } catch (error: Exception) {
                transport.close()
                throw error
            }
        }

        fun open(bridge: RelayBridge, client: OkHttpClient, service: String, profile: String, issue: ((Call) -> Unit) -> RelayTicket): Closeable {
            check()
            val opening = synchronized(active) {
                if (released) throw ProtocolFailure("RELAY_DISABLED")
                val route = routes.firstOrNull { it.service == service && it.profile == profile && session.sameToken(it.session) }
                    ?: Route(session, service, profile, RelayTunnel(client, issue, session.expiresAt, vacant = ::vacant)).also(routes::add)
                route.tunnel.reserve().also { route.users.add(this) }
            }
            return opening.open(bridge, ::check)
        }

        fun release() = synchronized(active) {
            released = true
            active.remove(this)
            routes.forEach { if (it.users.remove(this) && it.users.isEmpty()) it.idleOwner = owner.deviceId }
        }
    }

    private fun vacant(tunnel: RelayTunnel) {
        synchronized(active) { if (tunnel.empty) routes.removeAll { it.tunnel === tunnel } }
    }

    fun disable(id: String, session: RelaySession) = close { device, other -> device == id && session.sameToken(other) }
    fun signOut(records: List<JSONObject>) = close { _, session -> records.any(session::sameToken) }
    fun forget(id: String) = close { device, _ -> device == id }
    fun disconnect() = close { _, _ -> true }

    private fun close(denial: String? = null, matches: (String?, RelaySession) -> Boolean) {
        val tunnels = synchronized(active) {
            // A Cloud denial must reach the pending caller as 401/403, not as a cancelled OkHttp call.
            if (denial == null) active.filterKeys { matches(it.owner.deviceId, it.session) }.values.forEach(PinnedTransport::close)
            routes.filter { route ->
                if (route.users.isEmpty()) matches(route.idleOwner, route.session)
                else route.users.all { matches(it.owner.deviceId, route.session) }
            }.also { routes.removeAll(it.toSet()) }
        }
        tunnels.forEach { it.tunnel.close(denial ?: "RELAY_DISABLED") }
    }
}
