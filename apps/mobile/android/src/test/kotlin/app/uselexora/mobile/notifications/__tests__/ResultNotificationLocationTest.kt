package app.uselexora.mobile.notifications

import app.uselexora.mobile.protocol.ConversationTarget
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class ResultNotificationLocationTest {
    private val target = ConversationTarget("task", "branch")
    private val run = target.params().put("id", "A").put("triggeringMessageId", "input-A")

    @Test fun historicalResultWindowUsesTheVerifiedFinalNotItsPrecedingInputOrTheLatestB() {
        for (kind in listOf("final", "status")) {
            val identity = if (kind == "final") "final-A" else "input-A"
            val calls = mutableListOf<String>()
            val result = locateResultNotification(target, run, { true }) { method, params ->
                calls.add(method)
                assertEquals("branch", params.getString("branchId")); assertEquals("task", params.getString("conversationId"))
                if (method == "runs.getResultAnchor") {
                    assertEquals("A", params.getString("runId")); JSONObject().put("kind", kind).put("messageId", identity)
                } else {
                    assertEquals(identity, params.getString("messageId"))
                    val row = target.params().put("id", identity).put("role", if (kind == "final") "assistant" else "user").put("runId", if (kind == "final") "A" else JSONObject.NULL)
                    target.params().put("anchorMessageId", identity).put("items", JSONArray().put(row))
                }
            }
            assertEquals(identity, result?.getString("anchorMessageId"))
            assertEquals(listOf("runs.getResultAnchor", "conversations.getMessageWindow"), calls)
        }
    }

    @Test fun wrongBranchOldHostAndWrongWindowNeverBorrowADestination() {
        assertNull(locateResultNotification(ConversationTarget("task", "other"), run, { true }) { _, _ -> error("unexpected call") })
        assertNull(locateResultNotification(target, run, { it != "runs.getResultAnchor" }) { _, _ -> error("unexpected call") })
        assertNull(locateResultNotification(target, run, { true }) { method, _ ->
            if (method == "runs.getResultAnchor") JSONObject().put("kind", "final").put("messageId", "final-A")
            else target.params().put("anchorMessageId", "final-B")
        })
    }
}
