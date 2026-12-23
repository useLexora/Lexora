package app.uselexora.mobile.protocol

import org.json.JSONObject
import java.net.URI

internal sealed interface BrowserInteraction {
    val origin: String

    data class Certificate(override val origin: String, val error: String, val fingerprint: String) : BrowserInteraction
    data class Password(
        override val origin: String,
        val requestId: String,
        val privateMode: Boolean,
        val certificate: Certificate?,
    ) : BrowserInteraction {
        val allowsAccounts get() = origin.startsWith("https://") && certificate == null && !privateMode
    }

    companion object {
        private val passwordFields = setOf("kind", "origin", "requestId", "privateMode", "certificate", "sessionId")
        private val certificateError = Regex("ERR_CERT_[A-Z0-9_]{1,80}")
        private val certificateFingerprint = Regex("[0-9a-fA-F]{64}")

        private fun origin(value: JSONObject): String? {
            val text = value.opt("origin") as? String ?: return null
            if (text.length > 4096) return null
            val uri = runCatching { URI(text) }.getOrNull() ?: return null
            val host = uri.host?.lowercase() ?: return null
            val defaultPort = when (uri.scheme) { "http" -> 80; "https" -> 443; else -> return null }
            val port = when (uri.port) { -1, defaultPort -> ""; in 0..65535 -> ":${uri.port}"; else -> return null }
            return text.takeIf { it == "${uri.scheme}://$host$port" }
        }

        private fun certificate(value: JSONObject): Certificate? {
            if (value.opt("kind") != "certificate" || value.length() != 4) return null
            val origin = origin(value)?.takeIf { it.startsWith("https://") } ?: return null
            val error = value.opt("error") as? String ?: return null
            val fingerprint = value.opt("fingerprint") as? String ?: return null
            if (!error.matches(certificateError) || !fingerprint.matches(certificateFingerprint)) return null
            return Certificate(origin, error, fingerprint)
        }

        fun parse(document: JSONObject): BrowserInteraction? {
            if (document.length() != 4 || document.opt("kind") != "browser" ||
                (document.opt("toolName") as? String).isNullOrBlank() || document.optJSONObject("arguments")?.length() != 0
            ) return null
            val value = document.optJSONObject("browserInteraction") ?: return null
            if (value.opt("kind") == "certificate") return certificate(value)
            if (value.opt("kind") != "password") return null
            val origin = origin(value) ?: return null
            val requestId = value.uuid("requestId") ?: return null
            val privateMode = value.opt("privateMode") as? Boolean ?: return null
            val certificate = if (value.has("certificate")) {
                value.optJSONObject("certificate")?.let(::certificate)?.takeIf { it.origin == origin } ?: return null
            } else null
            if (value.has("sessionId") && value.uuid("sessionId") == null) return null
            if (value.keys().asSequence().any { it !in passwordFields }) return null
            return Password(origin, requestId, privateMode, certificate)
        }
    }
}

private val uuidPattern = Regex("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff")
private fun JSONObject.uuid(key: String) = (opt(key) as? String)?.takeIf(uuidPattern::matches)

internal class BrowserAccount(val id: String, val username: String)

internal data class BrowserPrivateRequest(
    val approvalId: String,
    val runId: String,
    val reviewVersion: String,
    val interaction: BrowserInteraction.Password,
) {
    fun reference(): JSONObject = JSONObject().put("approvalId", approvalId).put("runId", runId).put("reviewVersion", reviewVersion)

    fun accounts(result: JSONObject): List<BrowserAccount> {
        require(interaction.allowsAccounts)
        val values = result.getJSONArray("accounts")
        val ids = mutableSetOf<String>()
        return List(values.length()) { index ->
            val account = values.getJSONObject(index)
            val id = account.uuid("id") ?: throw ProtocolFailure("PROTOCOL_INCOMPATIBLE")
            val username = account.opt("username") as? String ?: throw ProtocolFailure("PROTOCOL_INCOMPATIBLE")
            if (!ids.add(id)) throw ProtocolFailure("PROTOCOL_INCOMPATIBLE")
            BrowserAccount(id, username)
        }
    }

    fun passwordParams(password: String): JSONObject {
        require(password.length in 1..MAX_PASSWORD_LENGTH)
        return reference().put("reply", JSONObject().put("kind", "password").put("password", password))
    }

    fun accountParams(account: BrowserAccount): JSONObject {
        require(interaction.allowsAccounts)
        return reference().put("reply", JSONObject().put("kind", "account").put("id", account.id))
    }

    companion object {
        const val MAX_PASSWORD_LENGTH = 4096
    }
}
