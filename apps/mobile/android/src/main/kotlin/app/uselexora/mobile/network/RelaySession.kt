package app.uselexora.mobile.network

import android.content.Context
import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.storage.DeviceSelection
import app.uselexora.mobile.storage.SecretStore
import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.net.Proxy
import java.time.Instant
import java.util.concurrent.TimeUnit

internal class RelayAccount(context: Context, private val id: String, private val secrets: SecretStore = SecretStore(context)) {
    private val legacy = SecretStore(context, "relay-$id")

    fun record(): JSONObject? {
        val existing = secrets.devices { it.relaySession(id) }
        if (existing != null) return existing
        val previous = legacy.read() ?: return null
        secrets.devices { it.replaceRelaySession(id, null, previous) }
        legacy.clearIfMatches(previous)
        return previous
    }
    fun read(): RelaySession? = record()?.let { value ->
        RelaySession.restore(value) { reason ->
            val blocked = JSONObject(value.toString()).put("blocked", reason)
            secrets.devices { it.replaceRelaySession(id, value, blocked) }
        }
    }
    fun login(selection: DeviceSelection, previous: JSONObject?, session: RelaySession) {
        try { secrets.devices { it.saveRelayLogin(selection, previous, session.record()) } }
        catch (error: Exception) {
            runCatching { session.signOut() }
            throw error
        }
        if (previous != null && previous.optString("token") != session.record().getString("token")) runCatching { RelaySession.restore(previous)?.signOut() }
    }
    fun retry() {
        val previous = record() ?: throw ProtocolFailure("RELAY_LOGIN_REQUIRED")
        if (RelaySession.restore(previous) == null) throw ProtocolFailure("RELAY_LOGIN_REQUIRED")
        if (previous.optString("blocked") != "RELAY_FORBIDDEN") return
        val enabled = JSONObject(previous.toString()).apply { remove("blocked") }
        secrets.devices { it.replaceRelaySession(id, previous, enabled) }
    }
    fun logout() {
        val current = record() ?: return
        legacy.clear()
        secrets.devices { it.replaceRelaySession(id, current, null) }
        runCatching { RelaySession.restore(current)?.signOut() }
    }
    fun forgetLegacy() = legacy.clear()
}

class RelaySession internal constructor(
    private val value: JSONObject,
    private val client: OkHttpClient = cloud,
    private val onBlocked: (String) -> Unit = {},
) {
    init { if (value.opt("origin") != CLOUD_ORIGIN) throw ProtocolFailure("RELAY_LOGIN_REQUIRED") }
    val login = value.getString("login")
    private val token = value.getString("token").also { require(secret.matches(it)) }
    private val expiresAt = Instant.parse(value.getString("expiresAt"))
    val expired: Boolean get() = !Instant.now().isBefore(expiresAt)
    val blockedReason: String? get() = if (expired) "RELAY_LOGIN_REQUIRED" else value.opt("blocked") as? String
    internal fun record(): JSONObject = JSONObject(value, arrayOf("origin", "login", "token", "expiresAt", "blocked"))
    fun signOut() { cloudPost(client, "/v1/auth/logout", JSONObject(), token) }

    private fun post(path: String, body: JSONObject, bind: ((Call) -> Unit)? = null): JSONObject {
        blockedReason?.let { throw ProtocolFailure(it) }
        return try { cloudPost(client, path, body, token, bind) }
        catch (failure: ProtocolFailure) {
            if (failure.code == "RELAY_LOGIN_REQUIRED" || failure.code == "RELAY_FORBIDDEN") runCatching { onBlocked(failure.code) }
            throw failure
        }
    }
    fun lookupPairings(): List<PinTarget> {
        val response = post("/v1/relay/pairings/lookup", JSONObject())
        return validCloudResponse {
            val items = response.getJSONArray("items")
            (0 until items.length()).map { PinTarget.fromLookup(items.getJSONObject(it), this) }.filterNot { it.expired }
        }
    }
    internal fun transport(saved: JSONObject): PinnedTransport = transport(saved.getString("serviceId"), saved.getString("profileId"), saved.getString("spkiPin"))
    internal fun transport(serviceId: String, profileId: String, pin: String): PinnedTransport {
        blockedReason?.let { throw ProtocolFailure(it) }
        val target = JSONObject().put("role", "client").put("serviceId", serviceId).put("profileId", profileId)
        return PinnedTransport(null, pin, relay = RelaySocketFactory(client) { bind ->
            val result = post("/v1/relay/tickets", target, bind)
            validCloudResponse {
                require(result.opt("origin") == RELAY_ORIGIN)
                (result.get("ticket") as String).also { require(secret.matches(it)) }
            }
        })
    }

    companion object {
        internal fun restore(value: JSONObject, onBlocked: (String) -> Unit = {}): RelaySession? =
            if (value.opt("origin") == CLOUD_ORIGIN) RelaySession(value, onBlocked = onBlocked) else null

        internal fun exchange(grant: RelayGrant, client: OkHttpClient = cloud, bind: ((Call) -> Unit)? = null): RelaySession {
            val response = cloudPost(client, "/v1/auth/exchange", grant.body(), bind = bind)
            return validCloudResponse {
                require(response.opt("login") is String && response.opt("token") is String && response.opt("expiresAt") is String)
                val value = JSONObject(response, arrayOf("login", "token", "expiresAt")).put("origin", CLOUD_ORIGIN)
                RelaySession(value, client).also { require(it.login.isNotBlank() && !it.expired) }
            }
        }
    }
}

internal fun Throwable.relayFailure(): ProtocolFailure? = generateSequence(this) { it.cause }.take(12)
    .filterIsInstance<ProtocolFailure>().firstOrNull { it.code.startsWith("RELAY_") }

private val secret = Regex("[A-Za-z0-9_-]{43}")
private val cloud = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
    .apply { if (CLOUD_ORIGIN.startsWith("http://")) proxy(Proxy.NO_PROXY) }
    .retryOnConnectionFailure(false).callTimeout(8, TimeUnit.SECONDS).build()

private inline fun <T> validCloudResponse(read: () -> T): T = try { read() }
catch (_: Exception) { throw ProtocolFailure("RELAY_INVALID_RESPONSE") }

private fun cloudPost(client: OkHttpClient, path: String, body: JSONObject, token: String? = null, bind: ((Call) -> Unit)? = null): JSONObject {
    val request = Request.Builder().url(CLOUD_ORIGIN + path).post(body.toString().toRequestBody("application/json".toMediaType()))
    if (token != null) request.header("Authorization", "Bearer $token")
    try {
        val call = client.newCall(request.build())
        bind?.invoke(call)
        return call.execute().use { response ->
            if (!response.isSuccessful) throw ProtocolFailure(when (response.code) {
                401 -> if (token == null) "RELAY_LOGIN_FAILED" else "RELAY_LOGIN_REQUIRED"
                403 -> "RELAY_FORBIDDEN"
                429 -> "RELAY_RATE_LIMITED"
                in 500..599 -> "RELAY_UNAVAILABLE"
                else -> if (token == null && response.code == 400) "RELAY_LOGIN_FAILED" else "RELAY_INVALID_RESPONSE"
            })
            if (response.code == 204) return@use JSONObject()
            val bytes = response.peekBody(65537)
            if (bytes.contentLength() > 65536) throw ProtocolFailure("RELAY_INVALID_RESPONSE")
            validCloudResponse { JSONObject(bytes.string()) }
        }
    } catch (error: IOException) {
        val tls = error is javax.net.ssl.SSLHandshakeException || error is javax.net.ssl.SSLPeerUnverifiedException
        throw ProtocolFailure(if (tls) "RELAY_TLS_FAILED" else "RELAY_UNAVAILABLE", error)
    }
}
