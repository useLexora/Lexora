package app.uselexora.mobile.network

import app.uselexora.mobile.protocol.ProtocolFailure
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.Base64
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

internal class CoreTrust(private val expected: ByteArray?) : X509TrustManager {
    override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
    override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) { throw CertificateException("CLIENT_TLS_UNSUPPORTED") }
    override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
        val leaf = chain.firstOrNull() ?: throw CertificateException("TLS_IDENTITY_MISMATCH")
        leaf.checkValidity()
        if (expected != null && !MessageDigest.isEqual(expected, MessageDigest.getInstance("SHA-256").digest(leaf.publicKey.encoded)))
            throw CertificateException("TLS_IDENTITY_MISMATCH")
    }
    fun context(): SSLContext = SSLContext.getInstance("TLS").also { it.init(null, arrayOf(this), null) }
}

class PinnedTransport internal constructor(
    val endpoint: String?, pin: String, connectTimeoutSeconds: Long = 10,
    private val relay: RelaySocketFactory? = null, private val permit: RelayTransports.Permit? = null,
) {
    val usingRelay = relay != null
    internal fun usesSession(session: RelaySession): Boolean = !closed.get() && permit?.session?.sameToken(session.record()) == true
    private val origin = if (usingRelay) "https://127.0.0.1" else connectionEndpoint(requireNotNull(endpoint))
    private val client: OkHttpClient
    private val closed = java.util.concurrent.atomic.AtomicBoolean(false)
    init {
        val expected = Base64.getDecoder().decode(pin.removePrefix("sha256/"))
        require(expected.size == 32)
        val trust = CoreTrust(expected)
        val ssl = trust.context()
        client = OkHttpClient.Builder().sslSocketFactory(ssl.socketFactory, trust).followRedirects(false).followSslRedirects(false)
            .apply {
                if (relay == null) connectTimeout(connectTimeoutSeconds, TimeUnit.SECONDS)
                else socketFactory(relay).proxy(java.net.Proxy.NO_PROXY).retryOnConnectionFailure(false)
                    .connectTimeout(RelaySocketFactory.CONNECT_TIMEOUT_MS.toLong(), TimeUnit.MILLISECONDS)
            }
            .readTimeout(30, TimeUnit.SECONDS).pingInterval(15, TimeUnit.SECONDS).build()
    }
    fun request(path: String, method: String = "GET", body: ByteArray? = null, credential: String? = null, headers: Map<String, String> = emptyMap(), timeoutMs: Long? = null): Response {
        if (closed.get()) throw ProtocolFailure("CONNECTION_CLOSED")
        require(path.startsWith("/v1/") && !path.contains(".."))
        val request = Request.Builder().url(origin + path)
        if (credential != null) request.header("Authorization", "Bearer $credential")
        headers.forEach { (key, value) -> request.header(key, value) }
        request.method(method, body?.toRequestBody((headers["Content-Type"] ?: "application/json").toMediaType()))
        val call = client.newCall(request.build())
        timeoutMs?.let { call.timeout().timeout(it, TimeUnit.MILLISECONDS) }
        val response = try { call.execute() } catch (failure: java.io.IOException) {
            throw failure.relayFailure() ?: failure
        }
        if (response.code in 300..399) { response.close(); throw ProtocolFailure("REDIRECT_NOT_ALLOWED") }
        return response
    }
    fun json(path: String, value: JSONObject, credential: String? = null): JSONObject = request(path, "POST", value.toString().toByteArray(), credential).use { response ->
        val body = response.peekBody(65537)
        if (body.contentLength() > 65536) throw ProtocolFailure("PROTOCOL_INCOMPATIBLE")
        val result = try { JSONObject(body.string()) } catch (_: org.json.JSONException) { throw ProtocolFailure("PROTOCOL_INCOMPATIBLE") }
        if (!response.isSuccessful) throw ProtocolFailure(result.optString("error", "HTTP_${response.code}"))
        result
    }
    fun socket(path: String, credential: String, listener: WebSocketListener): WebSocket {
        if (closed.get()) throw ProtocolFailure("CONNECTION_CLOSED")
        require(path.startsWith("/v1/") && !path.contains(".."))
        return client.newWebSocket(Request.Builder().url(origin.replaceFirst("https://", "wss://") + path).header("Authorization", "Bearer $credential").build(), listener)
    }
    fun close() {
        if (!closed.compareAndSet(false, true)) return
        permit?.release()
        cleanup.execute {
            relay?.close()
            client.dispatcher.cancelAll()
            client.connectionPool.evictAll()
            client.dispatcher.executorService.shutdown()
        }
    }
    companion object {
        private val cleanup = java.util.concurrent.Executors.newSingleThreadExecutor { action -> Thread(action, "lexora-http-close").apply { isDaemon = true } }
    }
}
