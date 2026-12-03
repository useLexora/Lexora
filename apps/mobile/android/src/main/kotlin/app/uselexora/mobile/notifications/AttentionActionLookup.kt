package app.uselexora.mobile.notifications

import app.uselexora.mobile.protocol.ConversationTarget
import app.uselexora.mobile.protocol.ProtocolFailure
import org.json.JSONObject

internal object AttentionActionLookup {
    fun pending(target: ConversationTarget, kind: String, objectId: String, read: (String, JSONObject) -> JSONObject): JSONObject? {
        val type = TaskNotificationKind.entries.find { it.name == kind } ?: return null
        if (objectId.isEmpty() || type == TaskNotificationKind.Result) return null
        fun sameTarget(value: JSONObject) = value.optString("conversationId") == target.conversationId && value.optString("branchId") == target.branchId
        val field = if (type == TaskNotificationKind.Approval) "approvalId" else "requestId"
        find("attention.list", JSONObject().put("conversationId", target.conversationId), read) {
            it.optString("id") == "${type.tag}:$objectId" && it.optString(field) == objectId && it.optString("kind") == type.tag && sameTarget(it)
        } ?: return null
        if (type == TaskNotificationKind.Approval) return JSONObject().put("id", objectId)
        return find("questions.list", target.params(), read) { it.optString("id") == objectId && sameTarget(it) }?.takeIf { it.optString("status") == "pending" }
    }

    private fun find(method: String, params: JSONObject, read: (String, JSONObject) -> JSONObject, matches: (JSONObject) -> Boolean): JSONObject? {
        val seen = mutableSetOf<String>()
        var cursor: String? = null
        do {
            val page = read(method, params.put("cursor", cursor ?: JSONObject.NULL))
            val items = page.getJSONArray("items")
            for (index in 0 until items.length()) items.getJSONObject(index).let { if (matches(it)) return it }
            cursor = page.opt("nextCursor") as? String
            if (cursor != null && !seen.add(cursor)) throw ProtocolFailure("SYNC_INVALID")
        } while (cursor != null)
        return null
    }
}
