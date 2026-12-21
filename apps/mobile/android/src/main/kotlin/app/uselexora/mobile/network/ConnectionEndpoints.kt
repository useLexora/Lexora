package app.uselexora.mobile.network

import app.uselexora.mobile.protocol.ProtocolFailure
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
    if (uri.scheme != "https" || uri.host.isNullOrEmpty() || uri.userInfo != null || uri.rawQuery != null || uri.rawFragment != null || !(uri.path.isNullOrEmpty() || uri.path == "/") || (uri.port != -1 && uri.port !in 1..65535)) throw ProtocolFailure("INVALID_ENDPOINT")
    return uri.toASCIIString().trimEnd('/')
}

internal fun JSONObject.connectionEndpoints(): List<String> =
    listOfNotNull(getString("endpoint"), optString("alternateEndpoint").takeIf(String::isNotEmpty))
        .map(::connectionEndpoint).distinct()

internal fun JSONArray.serviceEndpoints(): List<String> {
    if (length() !in 1..2) throw ProtocolFailure("PROTOCOL_INCOMPATIBLE")
    return (0 until length()).map { connectionEndpoint(getString(it)) }.distinct()
}

internal fun JSONObject.saveEndpoints(endpoint: String, available: List<String>): JSONObject = apply {
    put("endpoint", endpoint)
    val alternate = available.firstOrNull { it != endpoint }
    if (alternate == null) remove("alternateEndpoint") else put("alternateEndpoint", alternate)
}

private fun Throwable.canTryAlternateEndpoint(): Boolean {
    val failure = if (this is ExecutionException) cause else this
    return failure is IOException || failure is TimeoutException ||
        failure is ProtocolFailure && failure.code in setOf("SERVICE_UNREACHABLE", "TLS_IDENTITY_MISMATCH")
}

internal fun <T> tryConnectionEndpoints(endpoints: List<String>, connect: (String) -> T): T {
    var failure: Exception? = null
    for (endpoint in endpoints) {
        try { return connect(endpoint) } catch (error: Exception) {
            if (!error.canTryAlternateEndpoint()) throw error
            if (failure == null) failure = error
        }
    }
    throw failure ?: ProtocolFailure("SERVICE_UNREACHABLE")
}

private const val ALTERNATE_DELAY_MS = 300L
private val dialing = Executors.newFixedThreadPool(2)

internal fun connectVerifiedEndpoint(endpoints: List<String>, open: (String) -> ProductClient, verify: (ProductClient) -> Unit): ProductClient {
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
        if (second.exceptionOrNull()?.canTryAlternateEndpoint() == true) throw failure
        return second.getOrThrow().also { selected = it }
    } finally {
        for ((client, attempt) in attempts) {
            if (client === selected) continue
            attempt.cancel(true)
            client.close()
        }
    }
}
