package app.uselexora.mobile.network

import app.uselexora.mobile.protocol.ApprovalReview
import app.uselexora.mobile.protocol.BrowserAccount
import app.uselexora.mobile.protocol.BrowserPrivateRequest
import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.protocol.ProtocolSchemas
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.future.await
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.util.concurrent.CompletableFuture

class BrowserPrivateResponses internal constructor(
    private val client: ProductClient,
    private val schemas: ProtocolSchemas,
    private val reviewed: JSONObject,
    private val current: () -> Boolean,
) {
    private fun supported(method: String) = client.supports(method) && schemas.document.getJSONObject("methods").optJSONObject(method)?.opt("command") == false
    internal val available get() = current() && client.supports("approvals.resolve") && supported(RESPOND)
    internal val canListAccounts get() = available && supported(ACCOUNTS)

    private fun verify(request: BrowserPrivateRequest, latest: JSONObject) {
        if (!available || request != ApprovalReview.privateRequest(latest, client.serverNow())) throw ProtocolFailure("REVIEW_CHANGED")
    }

    private fun refresh(request: BrowserPrivateRequest): JSONObject {
        if (!available) throw ProtocolFailure("NOT_AUTHORIZED")
        val latest = client.callValue("approvals.get", JSONObject().put("approvalId", request.approvalId)) as? JSONObject ?: throw ProtocolFailure("OBJECT_DELETED")
        return ApprovalDocuments.attach(latest, reviewed).also { verify(request, it) }
    }

    internal suspend fun accounts(request: BrowserPrivateRequest): List<BrowserAccount> = withContext(Dispatchers.IO) {
        if (!request.interaction.allowsAccounts || !canListAccounts) throw ProtocolFailure("NOT_AUTHORIZED")
        val latest = refresh(request)
        val result = client.call(ACCOUNTS, request.reference())
        verify(request, latest)
        request.accounts(result)
    }

    internal suspend fun respond(
        request: BrowserPrivateRequest,
        account: BrowserAccount?,
        readPassword: () -> String,
        onSending: () -> Unit,
    ): Boolean {
        val latest = withContext(Dispatchers.IO) { refresh(request) }
        verify(request, latest)
        return sendNow(request, account, readPassword, onSending).await()
    }

    private fun sendNow(
        request: BrowserPrivateRequest,
        account: BrowserAccount?,
        readPassword: () -> String,
        onSending: () -> Unit,
    ): CompletableFuture<Boolean> {
        if (account != null && !canListAccounts) throw ProtocolFailure("NOT_AUTHORIZED")
        val params = if (account == null) request.passwordParams(readPassword()) else request.accountParams(account)
        client.validateRequest(RESPOND, params)
        onSending()
        return client.exchangeAsync(RESPOND, params).thenApply { result ->
            if (result !is JSONObject || !schemas.response(RESPOND, result)) throw ProtocolFailure("PROTOCOL_INCOMPATIBLE")
            result.getBoolean("accepted")
        }
    }

    private companion object {
        const val RESPOND = "browser.respondPrivate"
        const val ACCOUNTS = "browser.privateAccounts"
    }
}
