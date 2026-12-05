package app.uselexora.mobile.ui

import app.uselexora.mobile.protocol.ConversationTarget
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class ResultReadObservationTest {
    private val observed = ResultReadObservation(ConversationTarget("task", "branch"), "7", true, "B", null)
    private fun run() = JSONObject().put("id", "A").put("status", "failed").put("branchId", "branch")
        .put("executionKind", "root").put("conversationId", "task").put("purpose", "chat")

    @Test fun historicalEvidenceNeverBorrowsLatestResultOrManualReadSemantics() {
        for (latest in listOf("B", null)) {
            val sample = observed.copy(latestUnread = latest)
            assertNull(sample.onlyRun)
            val intent = sample.intent("A")
            assertEquals("taskMarks.acknowledgeRunResult", sample.method)
            assertEquals("A", intent.getString("resultRunId"))
            assertEquals("7", intent.getString("readRevision"))
            assertFalse(intent.has("read"))
        }
    }

    @Test fun resultTapStaysBoundToItsRunAndLegacyHostOnlyConfirmsTheObservedLatestUnread() {
        val tap = observed.copy(notificationRun = "A")
        assertTrue(tap.accepts("A")); assertFalse(tap.accepts("B")); assertEquals("A", tap.onlyRun)
        val legacy = observed.copy(exactCommand = false)
        assertEquals("taskMarks.setRead", legacy.method); assertTrue(legacy.intent("B").getBoolean("read"))
        assertFalse(legacy.accepts("A")); assertFalse(legacy.copy(notificationRun = "A").accepts("B"))
        assertFalse(legacy.copy(latestUnread = null).accepts("B"))
    }

    @Test fun readerOnlyWrongMessageAndLostVisibilityNeverSubmit() {
        for (mode in listOf("reader-only", "narration", "left-screen", "reconnected", "failed-card", "accepted")) {
            val sent = mutableListOf<JSONObject>()
            var stillCurrent = true
            val msg = if (mode == "failed-card") null else JSONObject().put("id", "final-A")
            observed.acknowledgeVisible("A", msg, run(), null, { stillCurrent }, { mode != "reader-only" }, { method, params ->
                assertEquals("runs.getResultAnchor", method); assertEquals("A", params.getString("runId"))
                if (mode == "left-screen" || mode == "reconnected") stillCurrent = false
                JSONObject().put("kind", if (mode == "failed-card") "status" else "final").put("messageId", if (mode == "narration") "other" else "final-A")
            }, { method, intent -> assertEquals(observed.method, method); sent.add(intent); JSONObject() })
            assertEquals(mode, if (mode in setOf("failed-card", "accepted")) 1 else 0, sent.size)
        }
    }

    @Test fun scopeAndTerminalStatusMustBelongToThisRunNotItsConversationOrParent() {
        assertTrue(observed.matches(run(), "A")); assertTrue(observed.matches(run().put("status", "completed"), "A"))
        assertFalse(observed.matches(null, "A")); assertFalse(observed.matches(run(), "B"))
        for ((field, value) in listOf("conversationId" to "other", "branchId" to "other", "executionKind" to "actor_child", "purpose" to "conversation.compaction", "status" to "running", "status" to "cancelled"))
            assertFalse(observed.matches(run().put(field, value), "A"))
    }
}
