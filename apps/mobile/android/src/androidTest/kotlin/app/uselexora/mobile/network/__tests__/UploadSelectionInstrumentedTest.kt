package app.uselexora.mobile.network

import android.net.Uri
import androidx.core.content.FileProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import app.uselexora.mobile.BuildConfig
import app.uselexora.mobile.protocol.MobileContentAdapter
import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.protocol.ProtocolSchemas
import app.uselexora.mobile.storage.ComposerMemory
import app.uselexora.mobile.storage.LocalFiles
import app.uselexora.mobile.storage.LocalStore
import app.uselexora.mobile.storage.PhotoStore
import app.uselexora.mobile.storage.TransferStore
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class UploadSelectionInstrumentedTest {
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private val target get() = JSONObject().put("kind", "global")
    private fun connection() = MobileConnection(context, ProtocolSchemas(JSONObject(context.assets.open("protocol-schema.json").bufferedReader().use { it.readText() })), BuildConfig.VERSION_NAME)
    private fun provider(name: String) = Uri.parse("content://app.uselexora.mobile.dev.test.file-workflow/$name")
    private fun slot(store: LocalStore, transfers: TransferStore, owner: String, scope: String, inputId: String): JSONObject =
        store.publishAttachment(owner, scope, inputId) {
            JSONObject().put("kind", "upload").put("state", "preparing").put("id", store.newId()).put("inputId", it)
                .put("partition", owner).put("scope", scope).put("targetScope", target).put("file", JSONObject().put("name", "file")).also(transfers::save)
        }

    @Test fun preparationFailureSurvivesReopenAndOnlyTheOriginalSelectionCanBeRetried() {
        val owner = "fixture-${UUID.randomUUID()}"; val scope = "global"
        lateinit var id: String; lateinit var inputId: String
        LocalStore(context).use { store -> TransferStore(context).use { transfers ->
            inputId = store.inputId(owner, scope); id = slot(store, transfers, owner, scope, inputId).getString("id")
            val files = MobileFiles(context, transfers, store, connection())
            assertEquals("LOCAL_FILE_FAILED", assertThrows(ProtocolFailure::class.java) { files.stage(provider("missing"), owner, scope, target, inputId, id) }.code)
            val failed = transfers.get(id)!!
            assertEquals("prepareFailed", failed.getString("state")); assertEquals("LOCAL_FILE_FAILED", failed.getString("failureCode"))
            assertEquals("fixture.txt", failed.getJSONObject("file").getString("name")); assertFalse(failed.has("path"))
            assertTrue(LocalFiles(context, transfers, store).list().none { it.record.optString("id") == id })
        } }
        LocalStore(context).use { store -> TransferStore(context).use { transfers ->
            val files = MobileFiles(context, transfers, store, connection())
            assertEquals("SOURCE_CHANGED", assertThrows(ProtocolFailure::class.java) { files.stage(provider("source"), owner, scope, target, "different-input", id) }.code)
            val staged = files.stage(provider("source"), owner, scope, target, inputId, id)
            try {
                assertEquals(id, staged.getString("id")); assertFalse(staged.has("failureCode")); assertEquals("staged", staged.getString("state"))
                assertEquals("原附件😀", File(staged.getString("path")).readText())
                val next = slot(store, transfers, owner, scope, inputId).getString("id")
                store.removePendingAttachment(store.draft(owner, scope)!!, next, transfers)
                assertEquals("ATTACHMENT_REMOVED", assertThrows(ProtocolFailure::class.java) { files.stage(provider("source"), owner, scope, target, inputId, next) }.code)
                assertFalse(transfers.get(next)!!.has("path")); assertEquals(2, transfers.list(owner).size)
            } finally { File(staged.getString("path")).delete() }
        } }
    }

    @Test fun captureWithdrawnAtStagedHandoffKeepsPhotoAndCannotRepublish() {
        val owner = "capture-${UUID.randomUUID()}"; val scope = "global"
        LocalStore(context).use { store -> TransferStore(context).use { transfers ->
            val photos = PhotoStore(context, transfers); val files = MobileFiles(context, transfers, store, connection())
            val inputId = store.inputId(owner, scope)
            val capture = photos.create(JSONObject().put("partition", owner).put("inputId", inputId).put("scope", scope).put("targetScope", target))
            val source = photos.file(capture); val bytes = byteArrayOf(12, 24, 36); source.writeBytes(bytes)
            val stop = TransferStore.observe { partition ->
                if (partition == owner && transfers.list(owner).any { it.optString("sourceCaptureId") == capture.getString("id") }) {
                    store.removePendingAttachment(store.draft(owner, scope)!!, capture.getString("id"), transfers)
                }
            }
            try {
                assertEquals("ATTACHMENT_REMOVED", assertThrows(ProtocolFailure::class.java) { files.stageCapture(capture) }.code)
                stop()
                val upload = transfers.list(owner).single { it.getString("kind") == "upload" }
                assertArrayEquals(bytes, source.readBytes()); assertArrayEquals(bytes, File(upload.getString("path")).readBytes())
                assertFalse(store.attachmentSelected(owner, inputId, upload.getString("id")))
                assertEquals("ATTACHMENT_REMOVED", assertThrows(ProtocolFailure::class.java) { files.stageCapture(capture) }.code)
            } finally { stop(); source.delete(); transfers.list(owner).filter { it.optString("kind") == "upload" }.forEach { File(it.getString("path")).delete() } }
        } }
    }

    @Test fun restartBindsOnlySelectedReadyResourcesAndNeverReattachesAfterDetach() {
        val owner = "binding-${UUID.randomUUID()}"; val scope = "global"
        lateinit var id: String; lateinit var removed: String; lateinit var inputId: String
        LocalStore(context).use { store -> TransferStore(context).use { transfers ->
            val draft = store.edit(owner, scope, JSONObject().put("content", MobileContentAdapter.textContent("keep")))
            inputId = draft.value.getString("inputId")
            fun pending(resource: String): String {
                val transfer = slot(store, transfers, owner, scope, inputId)
                transfers.save(transfer.put("resourceId", resource).put("state", "ready").put("bindingPending", true))
                return transfer.getString("id")
            }
            id = pending("selected"); removed = pending("withdrawn"); store.removePendingAttachment(draft, removed, transfers)
        } }
        LocalStore(context).use { store -> TransferStore(context).use { transfers ->
            val files = MobileFiles(context, transfers, store, connection()); files.recoverBindings(owner); files.recoverBindings(owner)
            fun panel() = store.draft(owner, scope)!!.value.getJSONObject("content").getJSONArray("panelResourceIds").toString()
            assertEquals("[\"selected\"]", panel()); assertFalse(transfers.get(id)!!.has("bindingPending"))
            ComposerMemory(store, transfers).detach(owner, scope, inputId, "selected")
            transfers.save(transfers.get(id)!!.put("bindingPending", true)); files.recoverBindings(owner)
            assertEquals("[]", panel()); assertTrue(store.attachmentRemoved(owner, inputId, id)); assertFalse(store.attachmentCleanupRequested(owner, inputId, id))
        } }
    }

}

internal class LiveUploadSelection(private val connection: MobileConnection, private val client: ProductClient) {
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private val target get() = JSONObject().put("kind", "global")

    fun unknownReceiptRetainsBytes() {
        val identity = client.identity!!
        val owner = identity.partition; val scope = "draft:${UUID.randomUUID()}"
        LocalStore(context).use { store -> TransferStore(context).use { transfers ->
            val files = MobileFiles(context, transfers, store, connection); val inputId = store.inputId(owner, scope)
            val record = files.stage(Uri.parse("content://app.uselexora.mobile.dev.test.file-workflow/source"), owner, scope, target, inputId); val id = record.getString("id")
            val envelope = JSONObject().put("commandId", store.newId()).put("dataGeneration", identity.dataGeneration)
                .put("expectedServiceInstanceId", identity.serviceInstanceId).put("intent", JSONObject().put("inputId", inputId).put("file", record.getJSONObject("file")))
            val effect = JSONObject().put("kind", "transfer").put("transferId", id).put("scope", scope)
            val item = store.queue(owner, "uploads.stage", envelope, effect); store.mark(item.id, "unknown")
            store.removePendingAttachment(store.draft(owner, scope)!!, id, transfers)
            assertEquals("COMMAND_RESULT_UNKNOWN", assertThrows(ProtocolFailure::class.java) { files.reconcileRemoved(client) }.code)
            assertEquals("原附件😀", File(record.getString("path")).readText()); assertFalse(transfers.get(id)!!.optBoolean("removalSettled"))
            val remoteId = client.call("uploads.stage", envelope).getJSONObject("receipt").getJSONObject("result").getString("uploadId")
            files.reconcileRemoved(client)
            assertEquals("cancelled", client.call("uploads.get", JSONObject().put("uploadId", remoteId)).getString("state"))
            assertFalse(File(record.getString("path")).exists()); assertTrue(transfers.get(id)!!.getBoolean("removalSettled"))
        } }
    }

    fun withdrawalStopsUploadAndReadyDetachRetainsCopy() {
        val owner = client.identity!!.partition; val scope = "draft:${UUID.randomUUID()}"
        val source = File(File(context.filesDir, "exports").apply { mkdirs() }, "fixture-${UUID.randomUUID()}.bin")
        try { LocalStore(context).use { store -> TransferStore(context).use { transfers ->
            val files = MobileFiles(context, transfers, store, connection)
            val draft = store.edit(owner, scope, JSONObject().put("content", MobileContentAdapter.textContent("keep")))
            val inputId = draft.value.getString("inputId"); val intent = JSONObject().put("inputId", inputId)
            source.writeBytes(ByteArray(MobileFiles.CHUNK_BYTES + 128) { 42 })
            fun stage() = files.stage(FileProvider.getUriForFile(context, "${context.packageName}.files", source), owner, scope, target, inputId)
            val transfer = stage(); val id = transfer.getString("id")
            val stop = TransferStore.observe { partition ->
                if (partition == owner && transfers.get(id)?.optLong("confirmedBytes") == MobileFiles.CHUNK_BYTES.toLong() && !store.attachmentRemoved(owner, inputId, id))
                    store.removePendingAttachment(store.draft(owner, scope)!!, id, transfers)
            }
            try { assertEquals("ATTACHMENT_REMOVED", assertThrows(ProtocolFailure::class.java) { files.upload(client, transfer, intent) }.code) }
            finally { stop() }
            val uploaded = transfers.get(id)!!; val get = JSONObject().put("uploadId", uploaded.getString("uploadId"))
            assertEquals(MobileFiles.CHUNK_BYTES.toLong(), client.call("uploads.get", get).getLong("confirmedBytes")); assertTrue(File(uploaded.getString("path")).exists())
            files.reconcileRemoved(client)
            assertEquals("cancelled", client.call("uploads.get", get).getString("state")); assertFalse(File(uploaded.getString("path")).exists())
            source.writeText("retained"); val ready = stage()
            try {
                val resource = files.upload(client, ready, intent).getJSONObject("result").getString("resourceId")
                val remote = JSONObject().put("uploadId", transfers.get(ready.getString("id"))!!.getString("uploadId"))
                ComposerMemory(store, transfers).detach(owner, scope, inputId, resource)
                files.reconcileRemoved(client); files.recoverBindings(owner)
                assertEquals("ready", client.call("uploads.get", remote).getString("state")); assertEquals("retained", File(ready.getString("path")).readText())
                assertEquals(0, store.draft(owner, scope)!!.value.getJSONObject("content").getJSONArray("panelResourceIds").length())
            } finally { files.cancel(client, ready) }
        } } } finally { source.delete() }
    }
}
