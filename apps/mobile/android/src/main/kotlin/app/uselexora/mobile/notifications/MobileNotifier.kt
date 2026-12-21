package app.uselexora.mobile.notifications

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.service.notification.StatusBarNotification
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import org.json.JSONArray
import java.time.Duration
import java.time.Instant

internal class MobileNotifier(private val context: Context) {
    private val manager = NotificationManagerCompat.from(context)

    fun ensureChannels() {
        val system = context.getSystemService(NotificationManager::class.java) ?: return
        system.createNotificationChannel(NotificationChannel(CHANNEL_WATCH, mobileText(R.string.notification_channel_watch), NotificationManager.IMPORTANCE_LOW).apply {
            description = mobileText(R.string.notification_channel_watch_description)
            setShowBadge(false)
            enableVibration(false)
            setSound(null, null)
        })
        system.createNotificationChannel(NotificationChannel(CHANNEL_ACTION, mobileText(R.string.notification_channel_action), NotificationManager.IMPORTANCE_HIGH).apply {
            description = mobileText(R.string.notification_channel_action_description)
        })
        system.createNotificationChannel(NotificationChannel(CHANNEL_RESULT, mobileText(R.string.notification_channel_result), NotificationManager.IMPORTANCE_DEFAULT).apply {
            description = mobileText(R.string.notification_channel_result_description)
        })
    }

    fun post(id: Int, notification: Notification, tag: String? = null) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
        manager.notify(tag, id, notification)
    }

    fun show(partition: String, event: TaskNotificationState, settings: NotificationSettingsSnapshot, silent: Boolean, now: Instant) {
        if (!manager.areNotificationsEnabled()) return
        val channel = if (event.kind == TaskNotificationKind.Result) CHANNEL_RESULT else CHANNEL_ACTION
        val title = if (settings.showTitle) event.title ?: mobileText(R.string.notification_untitled) else mobileText(R.string.notification_generic_title)
        val label = when (event.kind) {
            TaskNotificationKind.Approval -> mobileText(R.string.notification_kind_approval)
            TaskNotificationKind.Question -> mobileText(R.string.notification_kind_question)
            TaskNotificationKind.Result -> if (event.failed) mobileText(R.string.notification_kind_failed) else mobileText(R.string.notification_kind_completed)
        }
        val body = if (event.kind == TaskNotificationKind.Result && settings.showPreview && !event.preview.isNullOrBlank()) "$label\n${event.preview}" else label
        val publicVersion = NotificationCompat.Builder(context, channel)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(mobileText(R.string.notification_generic_title))
            .setContentText(label)
            .build()
        val notification = NotificationCompat.Builder(context, channel)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setCategory(if (event.kind == TaskNotificationKind.Result) NotificationCompat.CATEGORY_STATUS else NotificationCompat.CATEGORY_MESSAGE)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(publicVersion)
            .setAutoCancel(event.kind != TaskNotificationKind.Result)
            .setOnlyAlertOnce(true)
            .setShowWhen(true)
            .setWhen(System.currentTimeMillis())
            .setGroup(GROUP)
            .setSilent(silent)
            .addExtras(NotificationTarget.extras(partition, event))
            .apply { event.expiresAt?.let { setTimeoutAfter(Duration.between(now, it).toMillis().coerceAtLeast(1)) } }
            .setContentIntent(NotificationTarget.pending(context, partition, event))
            .build()
        post(TASK_ID, notification, tag(partition, event.id))
    }

    fun retract(partition: String, id: String) = manager.cancel(tag(partition, id), TASK_ID)

    fun reconcile(partition: String, retain: Set<String>) {
        val tags = retain.mapTo(mutableSetOf()) { tag(partition, it) }
        clearMatching { it.tag !in tags }
    }

    fun clearOtherOwners(partition: String) = clearMatching { active ->
        active.notification.extras.getString(NotificationTarget.EXTRA_PARTITION)?.let { it != partition } == true
    }

    fun clearConversation(conversationId: String, branchId: String? = null, includeResults: Boolean = true) = clearMatching { active ->
        val extras = active.notification.extras
        if (!includeResults && (extras.getString(NotificationTarget.EXTRA_KIND) == TaskNotificationKind.Result.name || active.tag.endsWith(":" + TaskNotificationKind.Result.tag))) return@clearMatching false
        (extras.getString(NotificationTarget.EXTRA_CONVERSATION) == conversationId &&
            (branchId == null || extras.getString(NotificationTarget.EXTRA_BRANCH) == branchId)) ||
            TaskNotificationKind.entries.any { active.tag == "$TAG_PREFIX$conversationId:${it.tag}" }
    }

    fun clearKinds(kinds: Set<TaskNotificationKind>) {
        if (kinds.isEmpty()) return
        clearMatching { active -> kinds.any { kind ->
            active.notification.extras.getString(NotificationTarget.EXTRA_KIND) == kind.name || active.tag.endsWith(":" + kind.tag)
        } }
    }

    fun clearResults(failed: Boolean) = clearMatching { active ->
        val extras = active.notification.extras
        (extras.getString(NotificationTarget.EXTRA_KIND) == TaskNotificationKind.Result.name && extras.getBoolean(NotificationTarget.EXTRA_FAILED) == failed) ||
            active.tag.endsWith(":" + TaskNotificationKind.Result.tag)
    }

    fun clearAll() = clearMatching { true }

    private fun clearMatching(matches: (StatusBarNotification) -> Boolean) {
        runCatching { manager.activeNotifications.filter { it.tag?.startsWith(TAG_PREFIX) == true && matches(it) }.forEach { manager.cancel(it.tag, it.id) } }
    }

    fun presentCount(): Int = runCatching { manager.activeNotifications.count { it.tag?.startsWith(TAG_PREFIX) == true } }.getOrDefault(0)

    private fun tag(partition: String, id: String) = TAG_PREFIX + JSONArray(listOf(partition, id)).toString()

    companion object {
        const val CHANNEL_WATCH = "lexora-watch"
        const val CHANNEL_ACTION = "lexora-action"
        const val CHANNEL_RESULT = "lexora-result"
        private const val GROUP = "lexora-tasks"
        private const val TAG_PREFIX = "lexora-task:"
        private const val TASK_ID = 1
    }
}
