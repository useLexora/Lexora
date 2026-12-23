package app.uselexora.mobile.notifications

import app.uselexora.mobile.protocol.ConversationTarget
import app.uselexora.mobile.protocol.locateMessage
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
                    JSONObject().put("items", JSONArray().put(row)).put("groups", JSONArray().put(JSONObject().put("id", "tools-A")))
                        .put("runs", JSONArray().put(run)).put("nextCursor", "earlier-turns")
                }
            }
            assertEquals(identity, result?.anchor?.getString("id"))
            assertEquals("tools-A", result?.window?.getJSONArray("groups")?.getJSONObject(0)?.getString("id"))
            assertEquals(listOf("runs.getResultAnchor", "conversations.getTurnWindowAt"), calls)
        }
    }

    @Test fun olderCoreUsesTheTurnPageOnlyWhenItContainsTheRequestedMessage() {
        val recent = JSONObject().put("items", JSONArray().put(target.params().put("id", "B"))).put("groups", JSONArray())
        val earlier = target.params().put("anchorMessageId", "A").put("items", JSONArray().put(target.params().put("id", "A")))
        fun locate(id: String) = target.locateMessage(id, { it != "conversations.getTurnWindowAt" }) { method, params ->
            when (method) {
                "conversations.getTurnWindow" -> recent
                "conversations.getMessageWindow" -> { assertEquals("A", params.getString("messageId")); earlier }
                else -> error(method)
            }
        }
        assertSame(recent, locate("B")?.window)
        assertSame(earlier, locate("A")?.window)
    }

    @Test fun wrongBranchOldHostAndWrongWindowNeverBorrowADestination() {
        assertNull(locateResultNotification(ConversationTarget("task", "other"), run, { true }) { _, _ -> error("unexpected call") })
        assertNull(locateResultNotification(target, run, { it != "runs.getResultAnchor" }) { _, _ -> error("unexpected call") })
        assertNull(locateResultNotification(target, run, { true }) { method, _ ->
            if (method == "runs.getResultAnchor") JSONObject().put("kind", "final").put("messageId", "final-A")
            else JSONObject().put("items", JSONArray().put(target.params().put("id", "final-A").put("role", "assistant").put("runId", "B")))
        })
    }
}
