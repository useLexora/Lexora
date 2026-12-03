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
