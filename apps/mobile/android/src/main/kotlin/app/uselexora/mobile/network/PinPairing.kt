package app.uselexora.mobile.network

import app.uselexora.mobile.protocol.ProtocolFailure
import okhttp3.CertificatePinner
import okhttp3.OkHttpClient
import org.json.JSONObject
import java.net.InetSocketAddress
import java.net.URI
import java.time.Instant
import javax.net.ssl.SSLSocket

class PinTarget private constructor(
    val spkiPin: String,
    val endpoint: String? = null,
    val serviceId: String? = null,
    val profileId: String? = null,
    val expiresAt: Instant? = null,
    private val ticketId: String? = null,
    internal val relay: RelaySession? = null,
) {
    val fingerprint = spkiPin.removePrefix("sha256/").take(12)
    val expired: Boolean get() = expiresAt?.let { !Instant.now().isBefore(it) } == true

    internal fun exchange(confirmedFingerprint: String, pin: String): JSONObject {
        if (confirmedFingerprint != fingerprint) throw ProtocolFailure("TLS_IDENTITY_MISMATCH")
        if (!pin.matches(Regex("[0-9]{8}"))) throw ProtocolFailure("PIN_INVALID")
        if (expired) throw ProtocolFailure("PIN_UNAVAILABLE")
        val transport = relay?.transport(requireNotNull(serviceId), requireNotNull(profileId), spkiPin) ?: PinnedTransport(endpoint, spkiPin)
        val qr = try { transport.json("/v1/pairing/pin", JSONObject().put("pin", pin)) }
        catch (failure: ProtocolFailure) {
            throw when (failure.code) {
                "INVALID_REQUEST" -> ProtocolFailure("PIN_INVALID")
                "PAIRING_UNAVAILABLE", "PAIRING_USED" -> ProtocolFailure("PIN_UNAVAILABLE")
                "LIMIT_EXCEEDED" -> ProtocolFailure("PIN_RATE_LIMITED")
                else -> failure
            }
        } finally { transport.close() }
        if (qr.optString("spkiPin") != spkiPin || relay != null && (
                qr.optInt("version") != 3 || qr.optString("serviceId") != serviceId || qr.optString("profileId") != profileId ||
                    qr.opt("relayOrigin") != CLOUD_ORIGIN || ticketId != null && qr.optString("ticketId") != ticketId
                )) throw ProtocolFailure("TLS_IDENTITY_MISMATCH")
        return qr
    }

    internal companion object {
        fun fromEndpoint(endpoint: String, pin: String) = PinTarget(pin, endpoint = endpoint)
        fun fromLookup(item: JSONObject, relay: RelaySession): PinTarget {
            fun field(key: String) = (item.get(key) as String).also { require(it.isNotBlank() && it.length <= 256 && it.none(Char::isISOControl)) }
            val pin = field("spkiPin")
            require(pin.matches(Regex("sha256/[A-Za-z0-9+/]{43}=")))
            return PinTarget(pin, serviceId = field("serviceId"), profileId = field("profileId"), expiresAt = Instant.parse(field("expiresAt")),
                ticketId = if (item.has("ticketId")) field("ticketId") else null, relay = relay)
        }
    }
}

private val ipVerifier = OkHttpClient().hostnameVerifier

fun probePairingEndpoint(address: String): PinTarget {
    val input = address.trim()
    val addressWithScheme = if ("://" in input) input else "https://$input"
    val endpoint = connectionEndpoint(addressWithScheme)
    val uri = URI(addressWithScheme)
    val host = uri.host.removeSurrounding("[", "]")
    val ipv4 = host.split('.').let { parts -> parts.size == 4 && parts.all { it.toIntOrNull() in 0..255 && it.toInt().toString() == it } }
    val ipv6 = ':' in host && host.all { it in "0123456789abcdefABCDEF:." }
    if (uri.port < 1 || !ipv4 && !ipv6) throw ProtocolFailure("INVALID_ENDPOINT")
    val factory = CoreTrust(null).context().socketFactory
    return (factory.createSocket() as SSLSocket).use { socket ->
        socket.soTimeout = 5000
        socket.connect(InetSocketAddress(host, uri.port), 5000)
        socket.startHandshake()
        if (!ipVerifier.verify(host, socket.session)) throw ProtocolFailure("TLS_IDENTITY_MISMATCH")
        val certificate = socket.session.peerCertificates.first()
        PinTarget.fromEndpoint(endpoint, CertificatePinner.pin(certificate))
    }
}
