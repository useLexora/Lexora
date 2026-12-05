package app.uselexora.mobile.notifications

import app.uselexora.mobile.protocol.ConversationTarget
import org.json.JSONObject

/** The input is an anchor only for a no-reply status card; it is never evidence that the result was read. */
internal fun locateResultNotification(target: ConversationTarget, run: JSONObject, supports: (String) -> Boolean,
    read: (String, JSONObject) -> JSONObject): JSONObject? {
    if (!supports("runs.getResultAnchor") || !supports("conversations.getMessageWindow")) return null
    if (run.optString("conversationId") != target.conversationId || run.optString("branchId") != target.branchId) return null
    val runId = run.getString("id")
    val anchor = read("runs.getResultAnchor", target.params().put("runId", runId))
    val id = anchor.getString("messageId")
    val window = read("conversations.getMessageWindow", target.params().put("messageId", id).put("limit", 50))
    if (window.optString("conversationId") != target.conversationId || window.optString("branchId") != target.branchId || window.optString("anchorMessageId") != id) return null
    val items = window.getJSONArray("items")
    val row = (0 until items.length()).map(items::getJSONObject).singleOrNull { it.optString("id") == id } ?: return null
    return window.takeIf { when (anchor.getString("kind")) {
        "final" -> row.optString("role") == "assistant" && row.optString("branchId") == target.branchId && row.optString("runId") == runId
        "status" -> row.optString("role") == "user" && run.optString("triggeringMessageId") == id
        else -> false
    } }
}
