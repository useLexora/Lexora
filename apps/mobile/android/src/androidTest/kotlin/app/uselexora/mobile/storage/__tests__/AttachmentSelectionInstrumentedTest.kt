package app.uselexora.mobile.storage

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import app.uselexora.mobile.protocol.MobileContentAdapter
import app.uselexora.mobile.protocol.ProtocolFailure
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

@RunWith(AndroidJUnit4::class)
class AttachmentSelectionInstrumentedTest {
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private val partition = "attachment-test-${UUID.randomUUID()}"
    private val scope = "global"
    private fun draft(store: LocalStore, text: String = "keep") = store.edit(partition, scope, JSONObject().put("content", MobileContentAdapter.textContent(text)))
    private fun transfer(draft: LocalDraft, state: String, kind: String = "upload"): JSONObject = JSONObject()
        .put("id", UUID.randomUUID().toString()).put("kind", kind).put("state", state).put("partition", partition)
        .put("scope", draft.scope).put("inputId", draft.value.optString("inputId")).put("file", JSONObject().put("name", "example.txt"))
    private fun queue(store: LocalStore, draft: LocalDraft): OutboxItem = store.queue(partition, "chat.submitInput",
        JSONObject().put("commandId", store.newId()).put("intent", JSONObject().put("input", JSONObject(draft.value.toString()))),
        JSONObject().put("kind", "submit").put("scope", draft.scope).put("editSequence", draft.editSequence).put("bodySequence", draft.bodySequence).put("untilDecided", true))
    private fun code(expected: String, action: () -> Unit) = assertEquals(expected, assertThrows(ProtocolFailure::class.java) { action() }.code)
    private fun withStores(action: (LocalStore, LocalStore, TransferStore) -> Unit) {
        LocalStore(context).use { writer -> LocalStore(context).use { reader -> TransferStore(context).use { transfers ->
            try { action(writer, reader, transfers) } finally {
                for (table in listOf("outbox", "submitted_resources", "removed_attachments", "drafts"))
                    writer.writableDatabase.delete(table, "partition=?", arrayOf(partition))
                transfers.writableDatabase.delete("transfers", "partition=?", arrayOf(partition))
            }
        } } }
    }

    @Test fun pickerBatchIsDurableBeforeItsOnlyNotificationAndFailureLeavesNoPrefix() = withStores { writer, _, transfers ->
        val input = draft(writer)
        val selected = listOf(transfer(input, "preparing"), transfer(input, "preparing"))
        TransferStore(context).use { observer ->
            val snapshots = mutableListOf<Set<String>>()
            val stop = TransferStore.observe { owner -> if (owner == partition) snapshots.add(observer.list(owner).map { it.getString("id") }.toSet()) }
            try {
                val invalid = JSONObject(selected.last().toString()).apply { remove("id") }
                assertThrows(org.json.JSONException::class.java) { transfers.saveAll(listOf(selected.first(), invalid)) }
                assertTrue(observer.list(partition).isEmpty()); assertTrue(snapshots.isEmpty())
                transfers.saveAll(selected)
                assertEquals(listOf(selected.map { it.getString("id") }.toSet()), snapshots)
            } finally { stop() }
        }
    }

    @Test fun publicationAndSubmissionAcrossInstancesShareTheDraftWriteBoundaryButNotTheFileLock() = withStores { writer, sender, transfers ->
        val initial = draft(writer)
        val inputId = initial.value.getString("inputId")
        val record = transfer(initial, "preparing")
        val entered = CountDownLatch(1)
        val submitStarted = CountDownLatch(1)
        val pool = Executors.newFixedThreadPool(2)
        try {
            val publish = pool.submit { writer.publishAttachment(partition, scope, inputId) {
                entered.countDown()
                assertTrue(submitStarted.await(5, TimeUnit.SECONDS))
                transfers.save(record)
            } }
            val rejected = pool.submit {
                assertTrue(entered.await(5, TimeUnit.SECONDS))
                submitStarted.countDown()
                code("ATTACHMENTS_NOT_READY") { queue(sender, initial) }
            }
            publish.get(8, TimeUnit.SECONDS); rejected.get(8, TimeUnit.SECONDS)
            for (state in listOf("prepareFailed", "staged", "receiving", "failed", "interrupted")) {
                transfers.save(record.put("state", state))
                code("ATTACHMENTS_NOT_READY") { queue(sender, initial) }
            }
            synchronized(TransferStore.fileLock) {
                pool.submit { sender.removePendingAttachment(initial, record.getString("id"), transfers) }.get(5, TimeUnit.SECONDS)
            }
            assertTrue(sender.outbox(partition).isEmpty())
            assertTrue(writer.attachmentCleanupRequested(partition, inputId, record.getString("id")))
            val item = queue(sender, initial)
            val next = transfer(initial, "preparing")
            writer.publishAttachment(partition, scope, inputId) { transfers.save(next) }
            transfers.save(next.put("state", "ready").put("resourceId", "later").put("bindingPending", true))
            assertTrue(writer.attachSelected(partition, inputId, next.getString("id"), "later"))
            sender.resolve(item, JSONObject().put("decision", "accepted").put("result", JSONObject()).put("target",
                JSONObject().put("conversationId", "task").put("branchId", "branch")))
            val remaining = sender.draft(partition, "conversation:task:branch")!!.value.getJSONObject("content")
            assertEquals("", MobileContentAdapter.text(remaining)); assertEquals("later", remaining.getJSONArray("panelResourceIds").getString(0))
        } finally { pool.shutdownNow() }
    }

    @Test fun crashWindowsAndStaleSnapshotsNeverSendTheWrongSetAndRemovalKeepsTheOriginal() = withStores { writer, sender, transfers ->
        val blank = draft(writer)
        val inputId = blank.value.getString("inputId")
        val original = File.createTempFile("attachment-", ".txt", context.cacheDir).apply { writeText("private copy") }
        try {
            val record = transfer(blank, "ready").put("bindingPending", true).put("resourceId", "r").put("path", original.path)
            val id = record.getString("id")
            transfers.save(record)
            code("ATTACHMENTS_NOT_READY") { queue(sender, blank) }
            assertTrue(writer.attachSelected(partition, inputId, id, "r"))
            assertTrue(sender.pendingAttachments(sender.draft(partition, scope)!!, transfers).isEmpty())
            code("ATTACHMENTS_NOT_READY") { queue(sender, blank) }
            val bound = sender.draft(partition, scope)!!
            val item = queue(sender, bound)
            code("LOCAL_FILE_IN_USE") { writer.removePendingAttachment(blank, id, transfers) }
            assertFalse(writer.attachmentRemoved(partition, inputId, id))
            writer.resolve(item, JSONObject().put("decision", "rejected"))
            val upload = writer.queue(partition, "uploads.complete", JSONObject().put("commandId", writer.newId()),
                JSONObject().put("kind", "transfer").put("scope", scope).put("transferId", id))
            writer.mark(upload.id, "unknown")
            writer.removePendingAttachment(blank, id, transfers)
            transfers.save(JSONObject(record.toString()))
            LocalStore(context).use { reopened ->
                code("ATTACHMENTS_NOT_READY") { queue(reopened, bound) }
                assertTrue(reopened.attachmentRemoved(partition, inputId, id))
                assertFalse(reopened.attachmentCleanupRequested(partition, inputId, id))
                assertFalse(reopened.attachSelected(partition, inputId, id, "r"))
                assertFalse(reopened.attachmentSelected(partition, inputId, id))
                val actual = reopened.draft(partition, scope)!!
                assertEquals("keep", MobileContentAdapter.text(actual.value.getJSONObject("content")))
                assertTrue(reopened.pendingAttachments(actual, transfers).isEmpty())
                queue(reopened, actual)
            }
            assertEquals("private copy", original.readText()); assertEquals("ready", transfers.get(id)!!.getString("state"))
        } finally { original.delete() }
    }

    @Test fun legacyScopeOwnersDetachedReadyRowsAndChildrenOfRemovedCapturesDoNotResurrectInputs() = withStores { writer, reader, transfers ->
        val initial = draft(writer, "")
        val inputId = initial.value.getString("inputId")
        val legacy = transfer(initial, "ready").put("resourceId", "previously-detached")
        transfers.save(legacy)
        assertTrue(writer.pendingAttachments(initial, transfers).isEmpty())
        assertFalse(reader.attachmentSelected(partition, inputId, legacy.getString("id")))
        val photo = transfer(initial, "captured", "capture").apply { remove("inputId") }
        transfers.save(photo)
        assertEquals(photo.getString("id"), reader.pendingAttachments(initial, transfers).single().getString("id"))
        val child = transfer(initial, "staged").put("sourceCaptureId", photo.getString("id"))
        transfers.save(child)
        assertEquals(child.getString("id"), reader.pendingAttachments(initial, transfers).single().getString("id"))
        reader.removePendingAttachment(initial, photo.getString("id"), transfers)
        val next = draft(writer)
        assertNotEquals(inputId, next.value.getString("inputId"))
        transfers.save(photo.put("state", "captured"))
        val lateChild = transfer(next, "ready").put("resourceId", "late").put("bindingPending", true).put("sourceCaptureId", photo.getString("id"))
        transfers.save(lateChild)
        assertTrue(reader.attachmentRemoved(partition, "", photo.getString("id")))
        assertTrue(reader.attachmentCleanupRequested(partition, next.value.getString("inputId"), lateChild.getString("id")))
        assertTrue(reader.pendingAttachments(next, transfers).isEmpty())
        assertFalse(reader.attachSelected(partition, next.value.getString("inputId"), lateChild.getString("id"), "late"))
        assertNull(ComposerMemory(reader, transfers).save(partition, scope, ComposerEdit("", null, null, null, null)))
    }

    @Test fun detachingAReadyReferenceAlsoRejectsALateReplacement() = withStores { writer, reader, transfers ->
        val initial = draft(writer)
        val inputId = initial.value.getString("inputId")
        val record = transfer(initial, "ready").put("resourceId", "original").put("bindingPending", true)
        val id = record.getString("id")
        transfers.save(record); assertTrue(writer.attachSelected(partition, inputId, id, "original"))
        transfers.save(record.put("state", "receiving").put("replacedResourceId", "original").apply { remove("resourceId") })
        ComposerMemory(reader, transfers).detach(partition, scope, inputId, "original")
        transfers.save(record.put("state", "ready").put("resourceId", "replacement"))
        assertFalse(writer.attachSelected(partition, inputId, id, "replacement", "original"))
        assertFalse(reader.attachmentSelected(partition, inputId, id))
        assertFalse(reader.attachmentCleanupRequested(partition, inputId, id))
        queue(writer, writer.draft(partition, scope)!!)
    }
}
