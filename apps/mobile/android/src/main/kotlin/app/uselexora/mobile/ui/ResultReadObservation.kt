package app.uselexora.mobile.ui

import app.uselexora.mobile.protocol.ConversationTarget
import org.json.JSONObject
import java.util.UUID

/** Evidence for one reader projection. Never upgrade its revision after a visibility report. */
internal data class ResultReadObservation(
    val target: ConversationTarget,
    val readRevision: String,
    val exactCommand: Boolean,
    val latestUnread: String?,
    val notificationRun: String?,
    val visit: Long = 0L,
    val token: String = UUID.randomUUID().toString(),
) {
    val method get() = if (exactCommand) ACKNOWLEDGE else SET_READ
    val onlyRun get() = notificationRun ?: latestUnread.takeUnless { exactCommand }

    fun accepts(runId: String) = (notificationRun == null || notificationRun == runId) && (exactCommand || latestUnread == runId)

    fun matches(run: JSONObject?, runId: String) = run != null && run.optString("id") == runId &&
        run.optString("conversationId") == target.conversationId && run.optString("branchId") == target.branchId &&
        run.optString("executionKind") == "root" && run.optString("purpose") != "conversation.compaction" &&
        run.optString("status") in setOf("completed", "failed")

    fun acknowledgeVisible(runId: String, message: JSONObject?, projected: JSONObject?, transcript: JSONObject?,
        stillVisible: () -> Boolean, supports: (String) -> Boolean, read: (String, JSONObject) -> Any,
        submit: (String, JSONObject) -> JSONObject): JSONObject? {
        if (!accepts(runId) || !supports(method) || !stillVisible()) return null
        val run = projected ?: (if (message != null && supports("runs.get")) read("runs.get", JSONObject().put("runId", runId)) as? JSONObject else null)
        if (!matches(run, runId)) return null
        // In a partial page its last assistant message may be narration, not the published result.
        val messageId = message?.getString("id")
        val proven = when {
            supports("runs.getResultAnchor") -> {
                val anchor = read("runs.getResultAnchor", target.params().put("runId", runId)) as JSONObject
                if (messageId == null) anchor.optString("kind") == "status"
                else anchor.optString("kind") == "final" && anchor.optString("messageId") == messageId
            }
            message == null -> run?.optString("status") == "failed"
            supports("conversations.getReplyTarget") -> (read("conversations.getReplyTarget", target.params().put("messageId", messageId)) as JSONObject).opt("resultRunId") == runId
            else -> confirmedLegacyReply(message, run, transcript)
        }
        return if (proven && stillVisible()) submit(method, intent(runId)) else null
    }

    fun intent(runId: String): JSONObject {
        require(accepts(runId))
        return JSONObject().put("conversationId", target.conversationId).put("resultRunId", runId)
            .put("readRevision", readRevision).apply { if (!exactCommand) put("read", true) }
    }

    companion object {
        const val ACKNOWLEDGE = "taskMarks.acknowledgeRunResult"
        const val SET_READ = "taskMarks.setRead"
    }
}
