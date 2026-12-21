package app.uselexora.mobile

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import app.uselexora.mobile.notifications.TaskNotificationState
import app.uselexora.mobile.protocol.ConversationTarget
import app.uselexora.mobile.protocol.ProductProjection
import app.uselexora.mobile.protocol.ProductSubscription
import app.uselexora.mobile.protocol.ProtocolSchemas
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class AttentionSubscriptionInstrumentedTest {
    @Test fun pagedAttentionAndReconnectPreserveIndependentNotificationTargets() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val schemas = ProtocolSchemas(JSONObject(context.assets.open("protocol-schema.json").bufferedReader().use { it.readText() }))
        val root = ConversationTarget("task", "root")
        val fork = ConversationTarget("task", "fork")
        val occurred = "2026-01-01T00:00:00.000Z"
        fun item(kind: String, id: String, target: ConversationTarget) = target.params().put("kind", kind).put("id", "$kind:$id")
            .put("title", JSONObject.NULL).put("occurredAt", occurred).apply {
                if (kind == "approval") put("approvalId", id).put("expiresAt", "2099-01-01T00:00:00.000Z") else put("requestId", id)
            }
        val approval = item("approval", "shared-id", root)
        val sibling = item("question", "shared-id", fork)
        val added = item("question", "new", root)
        val settled = List(2) { CompletableFuture<Unit>() }
        SyntheticProductService(schemas, listOf("attention.list")) { call ->
            val index = call.connection - 1
            val id = call.params.getString("subscriptionId")
            fun page(value: JSONObject, next: String?) = JSONObject().put("subscriptionId", id).put("mode", "snapshot")
                .put("cursor", JSONObject().put("syncEpoch", "attention").put("seq", if (index == 0) "0" else "1"))
                .put("items", JSONArray().put(value)).put("complete", next == null).put("nextCursor", next ?: JSONObject.NULL)
            when (call.method) {
                "sync.subscribe" -> if (call.params.optString("topic") == "taskAttention") {
                    call.reply(if (index == 0) page(approval, "attention-page-2") else page(sibling, null))
                } else settled[index].completeExceptionally(AssertionError("Unexpected topic: ${call.params}"))
                "sync.snapshotPage" -> if (index == 0 && call.params.optString("cursor") == "attention-page-2") {
                    call.reply(page(sibling, null))
                    val changes = JSONArray().put(JSONObject().put("kind", "remove").put("id", "approval:shared-id"))
                        .put(JSONObject().put("kind", "upsert").put("value", added))
                    call.notify("sync.delta", JSONObject().put("subscriptionId", id).put("syncEpoch", "attention")
                        .put("fromSeq", "0").put("toSeq", "1").put("changes", changes))
                } else settled[index].completeExceptionally(AssertionError("Unexpected page: ${call.params}"))
                "sync.ack" -> {
                    call.reply(JSONObject().put("acknowledged", true))
                    if (call.params.getString("seq") == "1") settled[index].complete(Unit)
                }
                "sync.unsubscribe" -> call.reply(JSONObject().put("unsubscribed", true))
                else -> settled[index].completeExceptionally(AssertionError("Unexpected request: ${call.method}"))
            }
        }.use { service ->
            val view = ProductProjection()
            val targets = CopyOnWriteArrayList<Map<String, ConversationTarget>>()
            fun record() { targets.add(view.view().map(TaskNotificationState::from).associate { it.id to it.target }) }
            repeat(2) { index ->
                val client = service.connect()
                val subscription = ProductSubscription(client, schemas,
                    snapshot = { topic, items -> view.snapshot(topic, items); record() },
                    changes = { topic, changes -> view.apply(topic, changes); record() },
                    state = {}, failure = { settled[index].completeExceptionally(it) })
                try {
                    subscription.subscribe("taskAttention")
                    settled[index].get(10, TimeUnit.SECONDS)
                } finally { subscription.close(); client.close() }
            }
            assertEquals(listOf(
                mapOf("approval:shared-id" to root, "question:shared-id" to fork),
                mapOf("question:shared-id" to fork, "question:new" to root),
                mapOf("question:shared-id" to fork),
            ), targets.toList())
        }
    }
}
