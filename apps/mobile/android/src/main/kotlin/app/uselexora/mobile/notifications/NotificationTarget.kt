package app.uselexora.mobile.notifications

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import app.uselexora.mobile.network.ProductClient
import app.uselexora.mobile.protocol.ConversationTarget
import app.uselexora.mobile.ui.MainActivity
import org.json.JSONObject

internal object NotificationTarget {
    const val ACTION = "app.uselexora.mobile.action.OPEN_NOTIFICATION"
    const val EXTRA_PARTITION = "app.uselexora.mobile.extra.notification.partition"
    const val EXTRA_CONVERSATION = "app.uselexora.mobile.extra.notification.conversation"
    const val EXTRA_BRANCH = "app.uselexora.mobile.extra.notification.branch"
    const val EXTRA_KIND = "app.uselexora.mobile.extra.notification.kind"
    const val EXTRA_FAILED = "app.uselexora.mobile.extra.notification.failed"
    private const val EXTRA_OBJECT = "app.uselexora.mobile.extra.notification.object"

    fun extras(partition: String, item: TaskNotificationState) = Bundle().apply {
        putString(EXTRA_PARTITION, partition)
        putString(EXTRA_CONVERSATION, item.target.conversationId)
        putString(EXTRA_BRANCH, item.target.branchId)
        putString(EXTRA_KIND, item.kind.name)
        putString(EXTRA_OBJECT, item.objectId)
        putBoolean(EXTRA_FAILED, item.failed)
    }

    fun pending(context: Context, partition: String, item: TaskNotificationState): PendingIntent {
        val intent = Intent(context, MainActivity::class.java)
            .setAction(ACTION)
            .setData(Uri.Builder().scheme("lexora-notification").authority("attention").appendPath(partition).appendPath(item.id).build())
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            .putExtras(extras(partition, item))
        return PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    fun read(intent: Intent?): JSONObject? {
        if (intent == null || intent.action != ACTION) return null
        val partition = intent.getStringExtra(EXTRA_PARTITION)?.takeIf { it.isNotEmpty() } ?: return null
        val conversationId = intent.getStringExtra(EXTRA_CONVERSATION)?.takeIf { it.isNotEmpty() } ?: return null
        return JSONObject().put("partition", partition).put("conversationId", conversationId)
            .put("branchId", intent.getStringExtra(EXTRA_BRANCH).orEmpty())
            .put("kind", intent.getStringExtra(EXTRA_KIND).orEmpty())
            .put("objectId", intent.getStringExtra(EXTRA_OBJECT).orEmpty())
    }

    fun pendingAction(client: ProductClient, target: ConversationTarget, kind: String, objectId: String): JSONObject? {
        if (!client.supports("attention.list")) return null
        return AttentionActionLookup.pending(target, kind, objectId, client::call)
    }
}
