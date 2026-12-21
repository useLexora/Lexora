package app.uselexora.mobile.network

import okhttp3.HttpUrl.Companion.toHttpUrl
import org.json.JSONObject
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

internal sealed interface RelayReply {
    object Denied : RelayReply
    object Expired : RelayReply
}

internal class RelayGrant(private val redirect: String, private val code: String, private val verifier: String) : RelayReply {
    fun body(): JSONObject = JSONObject().put("client_id", "android").put("redirect_uri", redirect)
        .put("code", code).put("code_verifier", verifier).put("model", androidDeviceModel())
}

internal class RelayAuthorization(applicationId: String, private val startedAt: Long) {
    init { require(applicationId in setOf("app.uselexora.mobile", "app.uselexora.mobile.dev", "app.uselexora.mobile.benchmark")) }
    private val redirect = "$applicationId://relay/callback"
    private val state = nonce()
    private val verifier = nonce()
    private var closed = false
    val url = "$CLOUD_ORIGIN/v1/auth/authorize".toHttpUrl().newBuilder()
        .addQueryParameter("client_id", "android")
        .addQueryParameter("redirect_uri", redirect)
        .addQueryParameter("state", state)
        .addQueryParameter("code_challenge", encoder.encodeToString(MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray(Charsets.US_ASCII))))
        .addQueryParameter("code_challenge_method", "S256").build()

    fun remainingMs(now: Long) = if (now < startedAt) 0L else (TIMEOUT_MS - (now - startedAt)).coerceAtLeast(0L)
    fun expired(now: Long) = remainingMs(now) == 0L
    fun cancel() { closed = true }

    fun receive(uri: String, now: Long): RelayReply? {
        if (closed || uri.length > 256 || !uri.startsWith("$redirect?")) return null
        val fields = uri.substringAfter('?').split('&')
        if (fields.size != 2 || "state=$state" !in fields) return null
        val result = fields.firstOrNull { it != "state=$state" } ?: return null
        val reply = when {
            result == "error=access_denied" -> RelayReply.Denied
            codeField.matches(result) -> RelayGrant(redirect, result.substringAfter('='), verifier)
            else -> return null
        }
        closed = true
        return if (expired(now)) RelayReply.Expired else reply
    }

    companion object {
        const val TIMEOUT_MS = 5 * 60 * 1000L
        private val random = SecureRandom()
        private val encoder = Base64.getUrlEncoder().withoutPadding()
        private val codeField = Regex("code=[A-Za-z0-9_-]{43}")
        private fun nonce() = encoder.encodeToString(ByteArray(32).also(random::nextBytes))
    }
}
