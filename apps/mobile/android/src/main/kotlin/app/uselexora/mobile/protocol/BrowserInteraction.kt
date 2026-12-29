package app.uselexora.mobile.protocol

import org.json.JSONObject
import java.net.URI

internal enum class BrowserInputMode(val kind: String) { Password("password"), Login("login"), Otp("otp") }

internal sealed interface BrowserInteraction {
    val origin: String

    data class Certificate(override val origin: String, val error: String, val fingerprint: String) : BrowserInteraction
    data class Password(
        override val origin: String,
        val requestId: String,
        val privateMode: Boolean,
        val certificate: Certificate?,
        val mode: BrowserInputMode,
        val submit: Boolean,
        val allowReuse: Boolean,
    ) : BrowserInteraction {
        val allowsAccounts get() = mode != BrowserInputMode.Otp && origin.startsWith("https://") && certificate == null && !privateMode
    }

    companion object {
        private val passwordFields = setOf("kind", "origin", "requestId", "privateMode", "certificate", "sessionId", "mode", "submit", "allowReuse")
        private val certificateError = Regex("ERR_CERT_[A-Z0-9_]{1,80}")
        private val certificateFingerprint = Regex("[0-9a-fA-F]{64}")

        internal fun origin(value: JSONObject): String? {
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
            val mode = if (value.has("mode")) {
                BrowserInputMode.entries.firstOrNull { it.kind == value.opt("mode") } ?: return null
            } else BrowserInputMode.Password
            val submit = if (value.has("submit")) value.opt("submit") as? Boolean ?: return null else false
            val allowReuse = if (value.has("allowReuse")) value.opt("allowReuse") as? Boolean ?: return null else false
            val request = Password(origin, requestId, privateMode, certificate, mode, submit, allowReuse)
            if (allowReuse && (mode != BrowserInputMode.Login || !request.allowsAccounts)) return null
            return request
        }
    }
}

private val uuidPattern = Regex("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff")
private fun JSONObject.uuid(key: String) = (opt(key) as? String)?.takeIf(uuidPattern::matches)

internal class BrowserAccount(val id: String, val username: String)

private fun CharSequence.trimBrowserUsername() = trim { it in '\t'..'\r' || it == '\uFEFF' || Character.isSpaceChar(it) }

internal enum class BrowserInputField(val limit: Int) {
    Username(320), Password(4096), Code(128);

    fun accepts(value: CharSequence): Boolean {
        if ('\r' in value || '\n' in value) return false
        val length = if (this == Username) value.trimBrowserUsername().length else value.length
        return length in 1..limit
    }
}

internal sealed class BrowserPrivateReply(val submit: Boolean) {
    class Password(val password: CharSequence, submit: Boolean = false) : BrowserPrivateReply(submit)
    class Login(val username: CharSequence, val password: CharSequence, submit: Boolean = false) : BrowserPrivateReply(submit)
    class Otp(val code: CharSequence, submit: Boolean = false) : BrowserPrivateReply(submit)
    class Account(val account: BrowserAccount, val reuse: Boolean = false, submit: Boolean = false) : BrowserPrivateReply(submit)
}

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

    fun params(reply: BrowserPrivateReply): JSONObject {
        require(reply.submit == interaction.submit)
        val mode = interaction.mode
        val value = JSONObject()
        when (reply) {
            is BrowserPrivateReply.Password -> {
                require(mode == BrowserInputMode.Password && BrowserInputField.Password.accepts(reply.password))
                value.put("kind", mode.kind).put("password", reply.password.toString())
            }
            is BrowserPrivateReply.Login -> {
                require(mode == BrowserInputMode.Login && BrowserInputField.Username.accepts(reply.username) && BrowserInputField.Password.accepts(reply.password))
                value.put("kind", mode.kind).put("username", reply.username.trimBrowserUsername().toString()).put("password", reply.password.toString())
            }
            is BrowserPrivateReply.Otp -> {
                require(mode == BrowserInputMode.Otp && BrowserInputField.Code.accepts(reply.code))
                value.put("kind", mode.kind).put("code", reply.code.toString())
            }
            is BrowserPrivateReply.Account -> {
                require(interaction.allowsAccounts && uuidPattern.matches(reply.account.id))
                require(!reply.reuse || (interaction.allowReuse && mode == BrowserInputMode.Login))
                value.put("kind", "account").put("id", reply.account.id)
                if (mode == BrowserInputMode.Login) value.put("mode", mode.kind)
                if (reply.reuse) value.put("reuse", true)
            }
        }
        if (reply.submit) value.put("submit", true)
        return reference().put("reply", value)
    }
}
