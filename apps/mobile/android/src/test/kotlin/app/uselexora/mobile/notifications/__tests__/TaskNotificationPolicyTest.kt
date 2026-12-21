package app.uselexora.mobile.notifications

import app.uselexora.mobile.protocol.ConversationTarget
import app.uselexora.mobile.protocol.ProductProjection
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.time.Instant

class TaskNotificationPolicyTest {
    private val now = Instant.parse("2026-01-01T12:00:00Z")
    private val empty = AttentionBaseline(emptySet(), emptyList())
    private fun item(kind: TaskNotificationKind, key: String, branch: String = "main") = TaskNotificationState(kind, key,
        ConversationTarget("same-task", branch), "Private title", null, false, if (kind == TaskNotificationKind.Question) null else now.plusSeconds(60))
    private val a = item(TaskNotificationKind.Approval, "a")
    private val b = item(TaskNotificationKind.Approval, "b", "other")
    private val q = item(TaskNotificationKind.Question, "a")
    private val result = item(TaskNotificationKind.Result, "r")
    private fun update(previous: AttentionBaseline?, vararg items: TaskNotificationState, snapshot: Boolean = false,
        prefs: NotificationPreferences = NotificationPreferences(), quiet: Boolean = false, muted: Set<String> = emptySet(), viewing: ConversationTarget? = null) =
        TaskNotificationPolicy.evaluate(previous, items.toList(), snapshot, prefs, quiet, muted, viewing, now)

    @Test fun firstCompleteSnapshotIsOnlyABaselineEvenForRecentResults() {
        val initial = update(null, a, result, snapshot = true)
        assertTrue(initial.show.isEmpty())
        assertEquals(setOf(a.id, result.id), initial.next.active)
        assertEquals(listOf(b), update(initial.next, a, result, b).show)
    }

    @Test fun reconnectRetractsOfflineResolutionsShowsOnlyStillActiveNewObjectsSilentlyThenAlertsLive() {
        val online = update(empty, a, result)
        val reconnect = update(online.next, b, snapshot = true)
        assertEquals(setOf(a.id, result.id), reconnect.retract)
        assertEquals(listOf(b), reconnect.show)
        assertTrue(reconnect.silent)
        val handedOff = update(reconnect.next, b, snapshot = true)
        assertTrue(handedOff.show.isEmpty())
        assertEquals(setOf(b.id), handedOff.retain)
        val live = update(handedOff.next, b, q)
        assertEquals(listOf(q), live.show)
        assertFalse(live.silent)
    }

    @Test fun removingOneObjectNeverRetractsItsSiblingsAndEditsDoNotRenotify() {
        val opened = update(empty, a, b, q)
        assertEquals(3, opened.show.map { it.id }.toSet().size)
        val remaining = update(opened.next, b.copy(title = "renamed"), q)
        assertEquals(setOf(a.id), remaining.retract)
        assertTrue(remaining.show.isEmpty())
        assertEquals(setOf(b.id, q.id), remaining.retain)
        assertTrue(update(remaining.next, b, q).retract.isEmpty())
    }

    @Test fun sharedReadRetractsNotifiedResultAndMarkingSameRunUnreadDoesNotRepeat() {
        val online = update(empty, result)
        val read = update(online.next)
        assertEquals(setOf(result.id), read.retract)
        assertTrue(update(read.next, result).show.isEmpty())
        assertEquals(listOf(result.copy(objectId = "new-run")), update(read.next, result.copy(objectId = "new-run")).show)
        val oldLedger = TaskNotificationPolicy.evaluate(empty, listOf(result), false, NotificationPreferences(), false,
            emptySet(), null, now, previouslyNotifiedResult = { true })
        assertTrue(oldLedger.show.isEmpty())
        assertTrue(update(oldLedger.next).retract.contains(result.id))
    }

    @Test fun quietMutedViewingAndDisabledEventsAreNotReplayedAfterPreferencesChange() {
        val quiet = update(empty, a, quiet = true)
        assertTrue(quiet.show.isEmpty())
        assertTrue(update(quiet.next, a).show.isEmpty())
        assertEquals(setOf(a.id), update(quiet.next, quiet = true).retract)
        assertTrue(update(empty, a, muted = setOf("same-task")).show.isEmpty())
        assertEquals(listOf(b), update(empty, a, b, viewing = a.target).show)
        assertTrue(update(empty, a, q, result.copy(failed = true), prefs = NotificationPreferences(approvals = false, questions = false, failed = false)).show.isEmpty())
        assertEquals(listOf(result), update(empty, result, prefs = NotificationPreferences(failed = false)).show)
    }

    @Test fun expiredObjectsAreNotRepostedEvenWithAnOutstandingCoreSnapshot() {
        val old = result.copy(expiresAt = now)
        val expired = update(update(empty, old.copy(expiresAt = now.plusSeconds(1))).next, old, a.copy(expiresAt = now.minusMillis(1)), snapshot = true)
        assertTrue(expired.show.isEmpty())
        assertTrue(expired.retain.isEmpty())
        assertEquals(setOf(old.id), expired.retract)
    }

    @Test fun productProjectionUsesObjectIdsAndRealBranchNotAnIndexSummary() {
        val topic = "taskAttention"
        fun question(id: String, branch: String) = JSONObject().put("id", "question:$id").put("kind", "question")
            .put("requestId", id).put("conversationId", "t").put("branchId", branch).put("title", JSONObject.NULL).put("occurredAt", now.toString())
        val view = ProductProjection()
        view.snapshot(topic, listOf(question("1", "foo"), question("2", "bar")))
        view.apply(topic, listOf(JSONObject().put("kind", "remove").put("id", "question:1"),
            JSONObject().put("kind", "upsert").put("value", question("3", "baz"))))
        val items = view.view().map(TaskNotificationState::from)
        assertEquals(setOf("2" to "bar", "3" to "baz"), items.map { it.objectId to it.target.branchId }.toSet())
        assertTrue(items.all { it.title == null && it.preview == null })
    }
}
