package app.uselexora.mobile.protocol

import org.json.JSONObject
import java.net.URLDecoder
import java.net.URLEncoder

private fun encodeTopicId(value: String) = URLEncoder.encode(value, "UTF-8").replace("+", "%20")
    .replace("%21", "!").replace("%27", "'").replace("%28", "(").replace("%29", ")").replace("%7E", "~")

internal fun workbenchOverviewTopic(spaceId: String?) = when (spaceId) {
    null -> "workbenchOverview"
    "" -> "workbenchOverview:unassigned"
    else -> "workbenchOverview:space:${encodeTopicId(spaceId)}"
}

internal fun conversationWireTopic(name: String, supports: (String) -> Boolean): String {
    if (!name.startsWith("conversation:")) return name
    val prefix = when {
        supports("conversations.getTurnWindow") -> "conversationTurns"
        supports("conversations.getRecentWindow") -> "conversationWindow"
        else -> return name
    }
    return "$prefix:${name.substringAfter(':')}"
}

data class ConversationTarget(val conversationId: String, val branchId: String) {
    val localKey get() = "conversation:$conversationId:$branchId"
    val topic get() = "conversation:${encodeTopicId(conversationId)}:${encodeTopicId(branchId)}"
    fun params() = JSONObject().put("conversationId", conversationId).put("branchId", branchId)
    fun draftScope() = params().put("kind", "conversation_branch")
    fun history(messageId: String, kind: HistorySource.Kind) = HistorySource(this, messageId, kind)
    companion object {
        fun fromTask(task: JSONObject) = ConversationTarget(task.getString("id"), task.getString("activeBranchId"))
        fun fromTarget(value: JSONObject) = ConversationTarget(value.getString("conversationId"), value.getString("branchId"))
        fun fromTopic(topic: String): ConversationTarget? {
            if (topic == "taskIndex" || topic.substringBefore(':') == "workbenchOverview") return null
            val parts = topic.split(':')
            if (parts.size != 3 || parts[0] != "conversation") throw ProtocolFailure("DRAFT_CONFLICT")
            return ConversationTarget(decode(parts[1]), decode(parts[2])).also {
                if (it.conversationId.isEmpty() || it.branchId.isEmpty()) throw ProtocolFailure("DRAFT_CONFLICT")
            }
        }
        private fun decode(value: String) = URLDecoder.decode(value.replace("+", "%2B"), "UTF-8")
    }
}

internal data class LocatedMessage(val window: JSONObject, val anchor: JSONObject)

internal fun ConversationTarget.locateMessage(messageId: String, supports: (String) -> Boolean,
    read: (String, JSONObject) -> JSONObject): LocatedMessage? {
    fun locate(window: JSONObject): LocatedMessage? {
        val items = window.getJSONArray("items")
        val row = (0 until items.length()).asSequence().map(items::getJSONObject).singleOrNull { it.optString("id") == messageId } ?: return null
        if (row.optString("conversationId") != conversationId) return null
        return LocatedMessage(window, row)
    }
    val target = params().put("messageId", messageId)
    if (supports("conversations.getTurnWindow")) {
        if (supports("conversations.getTurnWindowAt")) return locate(read("conversations.getTurnWindowAt", target))
        locate(read("conversations.getTurnWindow", params()))?.let { return it }
    }
    if (!supports("conversations.getMessageWindow")) return null
    val window = read("conversations.getMessageWindow", target.put("limit", 50))
    if (window.optString("conversationId") != conversationId || window.optString("branchId") != branchId || window.optString("anchorMessageId") != messageId) return null
    return locate(window)
}

data class HistorySource(val conversation: ConversationTarget, val messageId: String, val kind: Kind) {
    enum class Kind(val key: String, val wire: String, val messageField: String) {
        Edit("message-edit", "message_edit", "userMessageId"),
        Followup("message-followup", "message_followup", "assistantMessageId"),
    }
    val localKey get() = "${kind.key}:${conversation.conversationId}:${conversation.branchId}:$messageId"
    fun draftScope() = conversation.params().put("kind", kind.wire).put(kind.messageField, messageId)
    companion object {
        fun fromScope(value: JSONObject): HistorySource? {
            val kind = Kind.entries.firstOrNull { it.wire == value.optString("kind") } ?: return null
            return HistorySource(ConversationTarget.fromTarget(value), value.getString(kind.messageField), kind)
        }
    }
}
