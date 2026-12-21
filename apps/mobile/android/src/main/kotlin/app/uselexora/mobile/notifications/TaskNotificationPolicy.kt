package app.uselexora.mobile.notifications

import app.uselexora.mobile.protocol.ConversationTarget
import org.json.JSONObject
import java.time.Instant

internal enum class TaskNotificationKind(val tag: String) {
    Approval("approval"), Question("question"), Result("result"),
}

internal data class TaskNotificationState(
    val kind: TaskNotificationKind,
    val objectId: String,
    val target: ConversationTarget,
    val title: String?,
    val preview: String?,
    val failed: Boolean,
    val expiresAt: Instant?,
) {
    val id = "${kind.tag}:$objectId"

    companion object {
        fun from(item: JSONObject): TaskNotificationState {
            val kind = TaskNotificationKind.entries.first { it.tag == item.getString("kind") }
            val objectId = item.getString(when (kind) {
                TaskNotificationKind.Approval -> "approvalId"
                TaskNotificationKind.Question -> "requestId"
                TaskNotificationKind.Result -> "resultRunId"
            })
            val expires = when (kind) {
                TaskNotificationKind.Approval -> Instant.parse(item.getString("expiresAt"))
                TaskNotificationKind.Result -> Instant.parse(item.getString("occurredAt")).plusSeconds(600)
                TaskNotificationKind.Question -> null
            }
            return TaskNotificationState(kind, objectId, ConversationTarget.fromTarget(item), item.opt("title") as? String,
                item.opt("previewText") as? String, item.optString("status") == "failed", expires).also {
                require(it.id == item.getString("id"))
            }
        }
    }
}

internal data class AttentionBaseline(val active: Set<String>, val recent: List<String>) {
    fun advance(ids: Set<String>): AttentionBaseline = if (active == ids) this else
        AttentionBaseline(ids, ((recent - ids) + (active - ids)).distinct().takeLast(400))
}

internal data class AttentionUpdate(
    val next: AttentionBaseline,
    val retain: Set<String>,
    val retract: Set<String>,
    val show: List<TaskNotificationState>,
    val silent: Boolean,
)

internal object TaskNotificationPolicy {
    fun evaluate(previous: AttentionBaseline?, items: List<TaskNotificationState>, snapshot: Boolean,
        preferences: NotificationPreferences, quiet: Boolean, muted: Set<String>, viewing: ConversationTarget?,
        now: Instant, previouslyNotifiedResult: (TaskNotificationState) -> Boolean = { false }): AttentionUpdate {
        val ids = items.mapTo(mutableSetOf()) { it.id }
        val eligible = items.filter { item ->
            (item.expiresAt == null || item.expiresAt > now) && item.target.conversationId !in muted && when (item.kind) {
                TaskNotificationKind.Approval -> preferences.approvals
                TaskNotificationKind.Question -> preferences.questions
                TaskNotificationKind.Result -> if (item.failed) preferences.failed else preferences.completed
            }
        }
        val retain = eligible.mapTo(mutableSetOf()) { it.id }
        val show = if (previous == null || quiet) emptyList() else eligible.filter {
            it.id !in previous.active && it.id !in previous.recent && it.target != viewing &&
                (it.kind != TaskNotificationKind.Result || !previouslyNotifiedResult(it))
        }
        return AttentionUpdate(previous?.advance(ids) ?: AttentionBaseline(ids, emptyList()), retain,
            previous?.active.orEmpty() - retain, show, silent = snapshot)
    }
}
