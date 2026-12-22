package app.uselexora.mobile.network

import app.uselexora.mobile.protocol.ProtocolFailure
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

class RelaySession internal constructor(
    private val value: JSONObject,
    private val client: OkHttpClient = cloud,
    private val owner: RelayTransports.Owner? = null,
    private val onBlocked: (String) -> Unit = {},
) {
    init { if (value.opt("origin") != CLOUD_ORIGIN) throw ProtocolFailure("RELAY_LOGIN_REQUIRED") }
    val login = value.getString("login")
    private val token = value.getString("token").also { require(secret.matches(it)) }
    internal val expiresAt = Instant.parse(value.getString("expiresAt"))
    val expired: Boolean get() = !Instant.now().isBefore(expiresAt)
    val blockedReason: String? get() = if (expired) "RELAY_LOGIN_REQUIRED" else value.opt("blocked") as? String
    internal fun record(): JSONObject = JSONObject(value, arrayOf("origin", "login", "token", "expiresAt", "blocked"))
    internal fun sameToken(record: JSONObject): Boolean = record.opt("origin") == CLOUD_ORIGIN && record.opt("token") == token
    internal val signedIn: Boolean get() = blockedReason != "RELAY_LOGIN_REQUIRED"
    internal fun signOut() { cloudPost(client, "/v1/auth/logout", JSONObject(), token) }
    internal fun checkSignIn(): Boolean {
        if (!signedIn) return false
        return try {
            checkRelayAccess()
            true
        } catch (failure: ProtocolFailure) {
            failure.code != "RELAY_LOGIN_REQUIRED"
        }
    }
    internal fun checkRelayAccess(bind: ((Call) -> Unit)? = null) = authenticated {
        if (!signedIn) throw ProtocolFailure("RELAY_LOGIN_REQUIRED")
        val response = cloudPost(client, "/v1/auth/me", JSONObject(), token, bind)
        val paused = validCloudResponse {
            require(response.opt("login") == login && Instant.parse(response.getString("expiresAt")) == expiresAt)
            response.get("relayPaused") as Boolean
        }
        if (paused) throw ProtocolFailure("RELAY_FORBIDDEN")
    }

    private fun post(path: String, body: JSONObject, bind: ((Call) -> Unit)? = null): JSONObject {
        blockedReason?.let { throw ProtocolFailure(it) }
        return authenticated { cloudPost(client, path, body, token, bind) }
    }
    private inline fun <T> authenticated(operation: () -> T): T {
        return try { operation() }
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
        val permit = owner?.permit(this)
        val sockets = RelaySocketFactory(client) { bind ->
            val result = post("/v1/relay/tickets", target) { call ->
                bind(call)
                permit?.check()
            }
            permit?.check()
            validCloudResponse {
                val origin = result.get("origin") as String
                val ticket = result.get("ticket") as String
                require(isTrustedRelayOrigin(origin) && secret.matches(ticket))
                RelayTicket(origin, ticket)
            }
        }
        return PinnedTransport(null, pin, relay = sockets, permit = permit).also { permit?.attach(it) }
    }

    companion object {
        internal fun restore(value: JSONObject, owner: RelayTransports.Owner? = null, onBlocked: (String) -> Unit = {}): RelaySession? =
            if (value.opt("origin") == CLOUD_ORIGIN) RelaySession(value, owner = owner, onBlocked = onBlocked) else null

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
