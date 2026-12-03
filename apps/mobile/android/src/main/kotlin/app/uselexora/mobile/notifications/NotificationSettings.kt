package app.uselexora.mobile.notifications

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

internal data class NotificationSettingsSnapshot(
    val watchEnabled: Boolean = true,
    val approvals: Boolean = true,
    val questions: Boolean = true,
    val completed: Boolean = true,
    val failed: Boolean = true,
    val quietHoursEnabled: Boolean = false,
    val quietStart: String = "22:00",
    val quietEnd: String = "07:00",
    val showTitle: Boolean = true,
    val showPreview: Boolean = false,
) {
    fun preferences(): NotificationPreferences = NotificationPreferences(approvals, questions, completed, failed,
        quietHoursEnabled, quietStart, quietEnd)
}

internal class NotificationSettings(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences("notifications", Context.MODE_PRIVATE)
    private val notifier by lazy { MobileNotifier(context.applicationContext) }

    fun read(): NotificationSettingsSnapshot = NotificationSettingsSnapshot(
        watchEnabled = prefs.getBoolean(KEY_WATCH, true),
        approvals = prefs.getBoolean(KEY_APPROVALS, true),
        questions = prefs.getBoolean(KEY_QUESTIONS, true),
        completed = prefs.getBoolean(KEY_COMPLETED, true),
        failed = prefs.getBoolean(KEY_FAILED, true),
        quietHoursEnabled = prefs.getBoolean(KEY_QUIET_ENABLED, false),
        quietStart = NotificationPolicy.normalizeTime(prefs.getString(KEY_QUIET_START, null)) ?: "22:00",
        quietEnd = NotificationPolicy.normalizeTime(prefs.getString(KEY_QUIET_END, null)) ?: "07:00",
        showTitle = prefs.getBoolean(KEY_SHOW_TITLE, true),
        showPreview = prefs.getBoolean(KEY_SHOW_PREVIEW, false),
    )

    fun setWatchEnabled(value: Boolean) = prefs.edit().putBoolean(KEY_WATCH, value).apply()
    fun setApprovals(value: Boolean) = prefs.edit().putBoolean(KEY_APPROVALS, value).apply()
    fun setQuestions(value: Boolean) = prefs.edit().putBoolean(KEY_QUESTIONS, value).apply()
    fun setCompleted(value: Boolean) {
        prefs.edit().putBoolean(KEY_COMPLETED, value).apply()
        if (!value) notifier.clearResults(failed = false)
    }
    fun setFailed(value: Boolean) {
        prefs.edit().putBoolean(KEY_FAILED, value).apply()
        if (!value) notifier.clearResults(failed = true)
    }
    fun setQuietHoursEnabled(value: Boolean) = prefs.edit().putBoolean(KEY_QUIET_ENABLED, value).apply()
    fun setShowTitle(value: Boolean) {
        prefs.edit().putBoolean(KEY_SHOW_TITLE, value).apply()
        if (!value) notifier.clearAll()
    }
    fun setShowPreview(value: Boolean) {
        prefs.edit().putBoolean(KEY_SHOW_PREVIEW, value).apply()
        if (!value) notifier.clearKinds(setOf(TaskNotificationKind.Result))
    }

    fun setQuietStart(value: String) {
        val normalized = NotificationPolicy.normalizeTime(value) ?: return
        prefs.edit().putString(KEY_QUIET_START, normalized).apply()
    }

    fun setQuietEnd(value: String) {
        val normalized = NotificationPolicy.normalizeTime(value) ?: return
        prefs.edit().putString(KEY_QUIET_END, normalized).apply()
    }

    fun isMuted(partition: String, conversationId: String): Boolean = prefs.getStringSet(KEY_MUTED, emptySet()).orEmpty().contains(taskKey(partition, conversationId))

    fun setMuted(partition: String, conversationId: String, muted: Boolean) {
        val keys = prefs.getStringSet(KEY_MUTED, emptySet()).orEmpty().toMutableSet()
        val key = taskKey(partition, conversationId)
        if (muted) {
            if (keys.size >= MUTE_LIMIT && key !in keys) return
            keys.add(key)
        } else {
            keys.remove(key)
        }
        prefs.edit().putStringSet(KEY_MUTED, keys).apply()
    }

    fun mutedConversationIds(partition: String): Set<String> {
        val prefix = taskPrefix(partition)
        return prefs.getStringSet(KEY_MUTED, emptySet()).orEmpty()
            .filter { it.startsWith(prefix) }
            .map { it.removePrefix(prefix) }
            .filter { it.isNotEmpty() }
            .toSet()
    }

    companion object {
        private const val KEY_WATCH = "watch"
        private const val KEY_APPROVALS = "approvals"
        private const val KEY_QUESTIONS = "questions"
        private const val KEY_COMPLETED = "completed"
        private const val KEY_FAILED = "failed"
        private const val KEY_QUIET_ENABLED = "quietEnabled"
        private const val KEY_QUIET_START = "quietStart"
        private const val KEY_QUIET_END = "quietEnd"
        private const val KEY_SHOW_TITLE = "showTitle"
        private const val KEY_SHOW_PREVIEW = "showPreview"
        private const val KEY_MUTED = "muted"
        private const val MUTE_LIMIT = 200

        internal fun taskPrefix(partition: String): String = partition.replace('\u0000', '/') + "|"
        internal fun taskKey(partition: String, conversationId: String): String = taskPrefix(partition) + conversationId
    }
}

internal class NotificationLedger(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences("notification-ledger", Context.MODE_PRIVATE)
    private val legacyRuns by lazy { prefs.getString("runs", "").orEmpty().split('\n').toSet() }
    private var owner: String? = null
    private var baseline: AttentionBaseline? = null

    fun previouslyNotified(partition: String, item: TaskNotificationState): Boolean =
        "${NotificationSettings.taskPrefix(partition)}${item.target.conversationId}\u0000${item.objectId}" in legacyRuns

    fun read(partition: String): AttentionBaseline? {
        if (partition == owner) return baseline
        owner = partition
        baseline = prefs.getString(KEY, null)?.let { raw -> runCatching {
            val data = JSONObject(raw)
            if (data.getString("owner") == partition) AttentionBaseline(strings(data.getJSONArray("active")).toSet(), strings(data.getJSONArray("recent"))) else null
        }.getOrNull() }
        return baseline
    }

    fun save(partition: String, next: AttentionBaseline) {
        if (owner == partition && baseline == next) return
        owner = partition
        baseline = next
        val data = JSONObject().put("owner", partition).put("active", JSONArray(next.active)).put("recent", JSONArray(next.recent))
        prefs.edit().putString(KEY, data.toString()).apply()
    }

    private fun strings(values: JSONArray) = (0 until values.length()).map { values.getString(it) }

    companion object { private const val KEY = "attention-baseline-v1" }
}
