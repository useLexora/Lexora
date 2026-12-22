package app.uselexora.mobile.network

import app.uselexora.mobile.protocol.ProtocolFailure
import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okio.BufferedSink
import org.json.JSONObject
import java.io.EOFException
import java.io.IOException
import java.net.SocketException
import java.net.SocketTimeoutException
import java.security.GeneralSecurityException
import java.time.Instant
import javax.net.ssl.SSLException
import javax.net.ssl.SSLHandshakeException

class RelaySession internal constructor(
    private val value: JSONObject,
    private val cloud: RelayCloud,
    owner: RelayTransports.Owner? = null,
    private val onBlocked: (String) -> Unit = {},
) {
    internal constructor(value: JSONObject, client: OkHttpClient? = null, owner: RelayTransports.Owner? = null, onBlocked: (String) -> Unit = {}) :
        this(value, cloudNetwork(client), owner, onBlocked)

    private val client get() = cloud.client
    init { if (value.opt("origin") != CLOUD_ORIGIN) throw ProtocolFailure("RELAY_LOGIN_REQUIRED") }
    private val owner = owner ?: RelayTransports().Owner(null) { true }
    val login = value.getString("login")
    private val token = value.getString("token").also { require(secret.matches(it)) }
    internal val expiresAt = Instant.parse(value.getString("expiresAt"))
    val expired: Boolean get() = !Instant.now().isBefore(expiresAt)
    val blockedReason: String? get() = if (expired) "RELAY_LOGIN_REQUIRED" else value.opt("blocked") as? String
    internal fun record(): JSONObject = JSONObject(value, arrayOf("origin", "login", "token", "expiresAt", "blocked"))
    internal fun sameToken(record: JSONObject): Boolean = record.opt("origin") == CLOUD_ORIGIN && record.opt("token") == token
    internal fun sameToken(session: RelaySession): Boolean = token == session.token
    internal val signedIn: Boolean get() = blockedReason != "RELAY_LOGIN_REQUIRED"
    internal fun signOut() {
        owner.revoke(this)
        cloudPost(client, "/v1/auth/logout", JSONObject(), token)
    }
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
            if (failure.code == "RELAY_LOGIN_REQUIRED" || failure.code == "RELAY_FORBIDDEN") {
                runCatching { onBlocked(failure.code) }
                owner.revoke(this, failure.code)
            }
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
        val permit = owner.permit(this)
        val sockets = RelaySocketFactory { bridge ->
            permit.open(bridge, cloud.transport, serviceId, profileId) { bind ->
                val result = post("/v1/relay/tickets", target, bind)
                validCloudResponse {
                    val origin = result.get("origin") as String
                    val ticket = result.get("ticket") as String
                    require(isTrustedRelayOrigin(origin) && secret.matches(ticket))
                    RelayTicket(origin, ticket)
                }
            }
        }
        return PinnedTransport(null, pin, relay = sockets, permit = permit).also(permit::attach)
    }

    companion object {
        internal fun restore(value: JSONObject, owner: RelayTransports.Owner? = null, onBlocked: (String) -> Unit = {}): RelaySession? =
            if (value.opt("origin") == CLOUD_ORIGIN) RelaySession(value, owner = owner, onBlocked = onBlocked) else null

        internal fun exchange(grant: RelayGrant, client: OkHttpClient? = null, bind: ((Call) -> Unit)? = null): RelaySession {
            val cloud = cloudNetwork(client)
            val response = cloudPost(cloud.client, "/v1/auth/exchange", grant.body(), bind = bind)
            return validCloudResponse {
                require(response.opt("login") is String && response.opt("token") is String && response.opt("expiresAt") is String)
                val value = JSONObject(response, arrayOf("login", "token", "expiresAt")).put("origin", CLOUD_ORIGIN)
                RelaySession(value, cloud).also { require(it.login.isNotBlank() && !it.expired) }
            }
        }
    }
}

internal fun Throwable.relayFailure(): ProtocolFailure? = generateSequence(this) { it.cause }.take(12)
    .filterIsInstance<ProtocolFailure>().firstOrNull { it.code.startsWith("RELAY_") }

private val secret = Regex("[A-Za-z0-9_-]{43}")
private val defaultCloud = lazy { RelayCloud() }
private fun cloudNetwork(client: OkHttpClient?) = if (client == null) defaultCloud.value else RelayCloud(client)
internal fun resetCloudConnections() {
    if (defaultCloud.isInitialized()) defaultCloud.value.networkChanged()
}

// Conscrypt may report a transport shutdown without a typed EOF/socket cause.
private val conscryptDisconnect = Regex(
    """(?:SSL handshake aborted: ssl=0x[0-9a-fA-F]+: I/O error during system call, )?""" +
        """(?:Connection closed by peer|Connection reset(?: by peer)?|Software caused connection abort|Broken pipe|Connection timed out)"""
)

internal fun Throwable.relayTransportFailure(): ProtocolFailure {
    val causes = generateSequence(this) { it.cause }.take(12).toList()
    causes.filterIsInstance<ProtocolFailure>().firstOrNull()?.let { return it }
    val tls = causes.filterIsInstance<SSLException>()
    val identityOrProtocol = causes.any { it is GeneralSecurityException } ||
        tls.any { it !is SSLHandshakeException && it.javaClass != SSLException::class.java }
    val root = causes.last()
    val disconnected = causes.any { it is EOFException || it is SocketException || it is SocketTimeoutException } ||
        tls.any { it is SSLHandshakeException } && (root is SSLHandshakeException || root.javaClass == IOException::class.java) &&
        conscryptDisconnect.matches(root.message.orEmpty())
    val code = if (identityOrProtocol || tls.isNotEmpty() && !disconnected) "RELAY_TLS_FAILED" else "RELAY_UNAVAILABLE"
    return ProtocolFailure(code, this)
}

private class CloudBody(value: JSONObject) : RequestBody() {
    private val bytes = value.toString().toByteArray()
    override fun contentType() = "application/json".toMediaType()
    override fun contentLength() = bytes.size.toLong()
    override fun isOneShot() = true
    override fun writeTo(sink: BufferedSink) { sink.write(bytes) }
}

private inline fun <T> validCloudResponse(read: () -> T): T = try { read() }
catch (_: Exception) { throw ProtocolFailure("RELAY_INVALID_RESPONSE") }

private fun cloudPost(client: OkHttpClient, path: String, body: JSONObject, token: String? = null, bind: ((Call) -> Unit)? = null): JSONObject {
    val request = Request.Builder().url(CLOUD_ORIGIN + path).post(CloudBody(body))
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
        throw error.relayTransportFailure()
    }
}
