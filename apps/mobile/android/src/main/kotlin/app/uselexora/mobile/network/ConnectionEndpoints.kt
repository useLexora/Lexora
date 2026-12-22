package app.uselexora.mobile.network

import app.uselexora.mobile.BuildConfig
import app.uselexora.mobile.protocol.ProtocolFailure
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.URI
import java.util.concurrent.ExecutionException
import java.util.concurrent.ExecutorCompletionService
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

internal fun connectionEndpoint(value: String): String {
    val uri = try { URI(value.trim()) } catch (error: Exception) { throw ProtocolFailure("INVALID_ENDPOINT", error) }
    if (!uri.scheme.equals("https", ignoreCase = true) || uri.host.isNullOrEmpty() || uri.userInfo != null || uri.rawQuery != null || uri.rawFragment != null || !(uri.rawPath.isNullOrEmpty() || uri.rawPath == "/") || uri.rawAuthority.endsWith(':') || (uri.port != -1 && uri.port !in 1..65535)) throw ProtocolFailure("INVALID_ENDPOINT")
    return uri.toASCIIString().toHttpUrlOrNull()?.toString()?.trimEnd('/') ?: throw ProtocolFailure("INVALID_ENDPOINT")
}

internal fun JSONObject.connectionEndpoints(): List<String> =
    listOf("endpoint", "alternateEndpoint").filter(::has).map { connectionEndpoint(getString(it)) }.distinct()

internal const val CLOUD_ORIGIN = BuildConfig.CLOUD_ORIGIN
internal const val RELAY_ORIGIN = BuildConfig.RELAY_ORIGIN
private val officialRelayNode = Regex("""https://[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?\.relay\.uselexora\.app""")

internal fun isTrustedRelayOrigin(origin: String, configured: String = RELAY_ORIGIN): Boolean =
    origin == configured || configured == "https://relay.uselexora.app" && officialRelayNode.matches(origin)

internal fun JSONObject.relayOrigin(): String? {
    if (!has("relayOrigin")) return null
    if (opt("relayOrigin") != CLOUD_ORIGIN) throw ProtocolFailure("RELAY_ORIGIN_MISMATCH")
    return CLOUD_ORIGIN
}

internal fun JSONArray.serviceEndpoints(): List<String> {
    if (length() > 2) throw ProtocolFailure("PROTOCOL_INCOMPATIBLE")
    return (0 until length()).map { connectionEndpoint(getString(it)) }.distinct()
}

internal fun JSONObject.saveEndpoints(preferred: String?, available: List<String>): JSONObject = apply {
    if (available.isEmpty()) return@apply
    val primary = preferred?.takeIf { it in available } ?: available.first()
    put("endpoint", primary)
    put("alternateEndpoint", available.firstOrNull { it != primary })
}

internal inline fun <T> connectSavedRoutes(
    endpoints: List<String>, scanned: JSONObject?, account: RelaySession?, restoreError: Throwable? = null,
    direct: () -> T, relay: (RelaySession) -> T,
): T {
    val unavailable = try { return direct() } catch (failure: Exception) {
        if (!failure.canUseRelay()) throw failure
        failure
    }
    if (account == null) {
        if (restoreError != null && (endpoints.isEmpty() || scanned != null)) throw ProtocolFailure("RELAY_CREDENTIAL_UNAVAILABLE")
        if (scanned?.relayOrigin() != null) throw ProtocolFailure("RELAY_LOGIN_REQUIRED")
        if (endpoints.isEmpty()) throw ProtocolFailure("RELAY_DISABLED")
        throw unavailable
    }
    try { return relay(account) } catch (failure: Exception) {
        val code = failure.relayFailure()?.code
        if (scanned == null && endpoints.isNotEmpty() && (code == "RELAY_LOGIN_REQUIRED" || code == "RELAY_FORBIDDEN")) throw unavailable
        throw failure
    }
}

internal fun Throwable.canUseRelay(): Boolean {
    val causes = generateSequence(this) { it.cause }.take(12).toList()
    if (causes.any { it is javax.net.ssl.SSLPeerUnverifiedException || it is java.security.cert.CertificateException }) return false
    return causes.filterIsInstance<ProtocolFailure>().firstOrNull()?.code?.let { it == "SERVICE_UNREACHABLE" } ?: canTryAlternateEndpoint()
}

internal fun Throwable.canTryAlternateEndpoint(): Boolean {
    val failure = if (this is ExecutionException) cause else this
    return failure is IOException || failure is TimeoutException ||
        failure is ProtocolFailure && failure.code in setOf("SERVICE_UNREACHABLE", "TLS_IDENTITY_MISMATCH")
}

internal fun <T> tryConnectionEndpoints(endpoints: List<String>, connect: (String) -> T): T {
    var failure: Exception? = null
    for (endpoint in endpoints) {
        try { return connect(endpoint) } catch (error: Exception) {
            if (!error.canTryAlternateEndpoint()) throw error
            if (failure == null || !error.canUseRelay()) failure = error
        }
    }
    throw failure ?: ProtocolFailure("SERVICE_UNREACHABLE")
}

private const val ALTERNATE_DELAY_MS = 300L
private val dialing = Executors.newFixedThreadPool(2)

internal fun connectVerifiedEndpoint(endpoints: List<String>, open: (String) -> ProductClient, verify: (ProductClient) -> Unit): ProductClient {
    if (endpoints.isEmpty()) throw ProtocolFailure("SERVICE_UNREACHABLE")
    val primary = open(endpoints.first())
    if (endpoints.size == 1) {
        try { return primary.also(verify) } catch (failure: Throwable) { primary.close(); throw failure }
    }
    val completed = ExecutorCompletionService<Result<ProductClient>>(dialing)
    val attempts = mutableMapOf<ProductClient, Future<*>>()
    fun start(client: ProductClient) {
        attempts[client] = completed.submit { runCatching { client.also(verify) } }
    }
    var selected: ProductClient? = null
    try {
        start(primary)
        val early = completed.poll(ALTERNATE_DELAY_MS, TimeUnit.MILLISECONDS)
        if (early == null) start(open(endpoints.last()))
        val first = (early ?: completed.take()).get()
        val failure = first.exceptionOrNull()
        if (failure == null) return first.getOrThrow().also { selected = it }
        if (!failure.canTryAlternateEndpoint()) throw failure
        if (early != null) start(open(endpoints.last()))
        val second = completed.take().get()
        if (second.exceptionOrNull()?.canUseRelay() == true) throw failure
        return second.getOrThrow().also { selected = it }
    } finally {
        for ((client, attempt) in attempts) {
            if (client === selected) continue
            attempt.cancel(true)
            client.close()
        }
    }
}
