package app.uselexora.mobile.notifications

import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import androidx.test.platform.app.InstrumentationRegistry
import app.uselexora.mobile.protocol.ConversationTarget
import org.junit.Assert.*
import org.junit.Test
import java.util.UUID

class AttentionIdentityInstrumentedTest {
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    @Test fun pendingIntentEqualityUsesTheObjectAndPartitionEvenWhenHashCodesCollide() {
        val partition = "fixture:${UUID.randomUUID()}"
        val first = TaskNotificationState(TaskNotificationKind.Question, "Aa", ConversationTarget("t", "b"), null, null, false, null)
        val other = first.copy(objectId = "BB", target = ConversationTarget("t", "other"))
        assertEquals(first.id.hashCode(), other.id.hashCode())
        val firstIntent = NotificationTarget.pending(context, partition, first)
        val otherIntent = NotificationTarget.pending(context, partition, other)
        val differentDevice = NotificationTarget.pending(context, "$partition-2", first)
        try {
            assertEquals(firstIntent, NotificationTarget.pending(context, partition, first))
            assertNotEquals(firstIntent, otherIntent)
            assertNotEquals(firstIntent, differentDevice)
        } finally { firstIntent.cancel(); otherIntent.cancel(); differentDevice.cancel() }
    }

    @Test fun openingBranchKeepsBothResultNotificationsUntilTheirOwnReceipt() {
        org.junit.Assume.assumeTrue(InstrumentationRegistry.getArguments().getString("isolatedResultRead") == "true" && android.os.Build.HARDWARE in setOf("goldfish", "ranchu"))
        val system = context.getSystemService(android.app.NotificationManager::class.java)
        assertTrue(system.areNotificationsEnabled())
        val partition = "fixture:${UUID.randomUUID()}"; val target = ConversationTarget(UUID.randomUUID().toString(), "branch")
        val notifier = MobileNotifier(context); notifier.ensureChannels()
        val items = listOf("A", "B", "Q").map { id -> TaskNotificationState(if (id == "Q") TaskNotificationKind.Question else TaskNotificationKind.Result, id, target, id, null, false, null) }
        fun active() = system.activeNotifications.filter { it.notification.extras.getString(NotificationTarget.EXTRA_PARTITION) == partition }
            .associateBy { it.notification.extras.getString(android.app.Notification.EXTRA_TITLE) }
        try {
            items.forEach { notifier.show(partition, it, NotificationSettingsSnapshot(), true, java.time.Instant.now()) }
            app.uselexora.mobile.MobileUiTestDriver.waitUntil { active().size == 3 }
            val result = active().getValue("A").notification
            assertEquals(0, result.flags and android.app.Notification.FLAG_AUTO_CANCEL)
            assertNotEquals(0, active().getValue("Q").notification.flags and android.app.Notification.FLAG_AUTO_CANCEL)
            val intent = android.content.Intent(NotificationTarget.ACTION).putExtras(result.extras)
            assertEquals("A", NotificationTarget.read(intent)?.getString("objectId"))
            notifier.clearConversation(target.conversationId, target.branchId, includeResults = false)
            app.uselexora.mobile.MobileUiTestDriver.waitUntil { active().keys == setOf("A", "B") }
            notifier.retract(partition, "result:A")
            app.uselexora.mobile.MobileUiTestDriver.waitUntil { active().keys == setOf("B") }
        } finally { items.forEach { notifier.retract(partition, it.id) } }
    }

    @Test fun restoredBaselineCarriesOnlyObjectKeysAndDoesNotCrossDevicePartitions() {
        val file = "test-attention-${UUID.randomUUID()}"
        val local = object : ContextWrapper(context) {
            override fun getApplicationContext(): Context = this
            override fun getSharedPreferences(name: String, mode: Int): SharedPreferences = baseContext.getSharedPreferences(file, mode)
        }
        try {
            val owner = "service\u0000profile\u0000generation\u0000device"
            val baseline = AttentionBaseline(setOf("approval:a", "question:q"), listOf("result:r"))
            NotificationLedger(local).save(owner, baseline)
            val restored = NotificationLedger(local)
            assertEquals(baseline, restored.read(owner))
            assertNull(restored.read("another-device"))
            assertEquals(baseline, restored.read(owner))
        } finally { context.deleteSharedPreferences(file) }
    }
}
