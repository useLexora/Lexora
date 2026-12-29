package app.uselexora.mobile

import app.uselexora.mobile.protocol.DraftContext
import app.uselexora.mobile.protocol.MobileContentAdapter
import android.accessibilityservice.AccessibilityService
import android.content.ContentValues
import android.content.Intent
import android.os.Build
import android.widget.EditText
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import app.uselexora.mobile.protocol.ProductIdentity
import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.storage.DeviceRegistry
import app.uselexora.mobile.storage.LocalStore
import app.uselexora.mobile.storage.SecretStore
import app.uselexora.mobile.storage.TransferStore
import app.uselexora.mobile.ui.MainActivity
import app.uselexora.mobile.ui.MobileAction
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class AttachmentComposerInstrumentedTest {
    private val driver = MobileUiTestDriver
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    private fun transfer(owner: String, scope: String, inputId: String, state: String, name: String): JSONObject {
        val id = UUID.randomUUID().toString()
        val photo = state == "captured"
        val file = JSONObject().put("name", name).put("mimeType", if (photo) "image/jpeg" else "text/plain")
        return JSONObject().put("id", id).put("partition", owner).put("scope", scope).put("targetScope", DraftContext.target(scope))
            .put("inputId", inputId).put("kind", if (photo) "capture" else "upload").put("state", state).put("file", file).apply {
                if (state == "prepareFailed") put("failureCode", "RESOURCE_UNAVAILABLE") else {
                    val directory = File(context.filesDir, if (photo) "capture" else "staging").apply { mkdirs() }
                    val source = File(directory, if (photo) "$id.jpg" else id).apply { writeText("本机副本 $id") }
                    file.put("sizeBytes", source.length()); put("path", source.absolutePath)
                }
                if (state == "receiving") put("uploadId", UUID.randomUUID().toString()).put("confirmedBytes", 2)
            }
    }

    @Test fun interruptedUploadPhotoAndPreparationFailureBlockTextUntilExplicitRemoval() {
        val scope = "conversation:task-3:branch-3"
        val owner = "fixture:service:profile:generation:device"
        val body = "等待附件的输入 ${UUID.randomUUID()}"
        val records = mutableListOf<JSONObject>()
        val uploadCommand = UUID.randomUUID().toString()
        val sendCommand = UUID.randomUUID().toString()
        LocalStore(context).use { store -> TransferStore(context).use { transfers ->
            val draft = store.edit(owner, scope, JSONObject().put("content", MobileContentAdapter.textContent(body)))
            val inputId = draft.value.getString("inputId")
            val existingCommands = store.outbox(owner).map { it.id }.toSet()
            try {
                ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java).putExtra("fixture", true)).use { scenario ->
                    driver.clickTag("home-all-tasks")
                    driver.waitUntil { driver.existsTag("task-list") }
                    driver.openTask("任务 3 · 中文输入与恢复 😀")
                    driver.waitUntil { driver.composerText() == body && driver.enabled("发送") }
                    for ((state, name, label) in listOf(Triple("receiving", "接收中.txt", "上传已中断"),
                        Triple("captured", "待添加.jpg", "照片待添加"), Triple("prepareFailed", "丢失的资料.txt", "准备失败"))) {
                        val pending = transfer(owner, scope, inputId, state, name).also { records.add(it); transfers.save(it) }
                        val source = pending.optString("path").takeIf(String::isNotEmpty)?.let(::File)
                        val original = source?.readBytes()
                        val remove = "移除附件 $name"
                        if (state == "receiving") {
                            store.queue(owner, "uploads.complete", JSONObject().put("commandId", uploadCommand)
                                .put("intent", JSONObject().put("uploadId", pending.getString("uploadId"))),
                                JSONObject().put("kind", "transfer").put("scope", scope).put("transferId", pending.getString("id")))
                            store.mark(uploadCommand, "unknown")
                        }
                        scenario.recreate()
                        driver.waitUntil { driver.composerText() == body && driver.enabled(remove) && driver.exists("发送") }
                        assertFalse(driver.enabled("发送"))
                        assertTrue(driver.contains(label))
                        if (state == "captured") {
                            val current = store.draft(owner, scope)!!
                            val rejected = assertThrows(ProtocolFailure::class.java) {
                                store.queue(owner, "chat.submitInput", JSONObject().put("commandId", sendCommand).put("intent", JSONObject()
                                    .put("input", JSONObject().put("inputId", inputId).put("content", current.value.getJSONObject("content")))),
                                    JSONObject().put("kind", "submit").put("scope", scope).put("editSequence", current.editSequence))
                            }
                            assertEquals("ATTACHMENTS_NOT_READY", rejected.code)
                            scenario.onActivity { activity ->
                                store.queue(owner, "chat.startTurn", JSONObject().put("commandId", sendCommand),
                                    JSONObject().put("kind", "send").put("scope", scope).put("editSequence", current.editSequence))
                                store.mark(sendCommand, "unknown")
                                activity.handleAction(MobileAction.RemoveAttachment, JSONObject().put("id", "transfer:${pending.getString("id")}"))
                            }
                            driver.waitUntil { driver.exists(name) && !driver.enabled(remove) }
                            scenario.recreate()
                            driver.waitUntil { driver.composerText() == body && driver.exists(name) }
                            assertFalse(driver.enabled(remove))
                            assertFalse(driver.enabled("发送"))
                            assertArrayEquals(original, source!!.readBytes())
                            assertEquals("unknown", store.outbox(owner).single { it.id == sendCommand }.state)
                            store.mark(sendCommand, "rejected")
                            scenario.recreate()
                            driver.waitUntil { driver.enabled(remove) }
                        }
                        if (state == "prepareFailed") {
                            driver.click(name)
                            driver.waitUntil { driver.enabled("重新选择文件") }
                            driver.click("重新选择文件")
                            val automation = InstrumentationRegistry.getInstrumentation().uiAutomation
                            driver.waitUntil { automation.rootInActiveWindow?.packageName?.toString()?.endsWith(".documentsui") == true }
                            assertTrue(automation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK))
                            driver.waitUntil { driver.composerText() == body && driver.enabled(remove) }
                            assertTrue(driver.contains(label))
                            assertFalse(driver.enabled("发送"))
                            assertEquals(inputId, store.draft(owner, scope)!!.value.getString("inputId"))
                            assertEquals(listOf(pending.getString("id")), store.pendingAttachments(store.draft(owner, scope)!!, transfers).map { it.getString("id") })
                        }
                        driver.click(remove)
                        driver.waitUntil { driver.composerText() == body && driver.enabled("发送") && !driver.existsTag("attachment-list") }
                        if (state == "receiving") transfers.save(JSONObject(pending.toString()).put("confirmedBytes", 4))
                        scenario.recreate()
                        driver.waitUntil { driver.composerText() == body && driver.enabled("发送") }
                        assertFalse(driver.existsTag("attachment-list"))
                        if (source != null) assertArrayEquals(original, source.readBytes())
                        assertEquals("unknown", store.outbox(owner).single { it.id == uploadCommand }.state)
                    }
                    assertEquals(existingCommands + setOf(uploadCommand, sendCommand), store.outbox(owner).map { it.id }.toSet())
                }
            } finally {
                for (id in listOf(uploadCommand, sendCommand)) store.writableDatabase.delete("outbox", "partition=? AND id=?", arrayOf(owner, id))
                store.writableDatabase.delete("drafts", "partition=? AND scope=?", arrayOf(owner, scope))
                for (record in records) {
                    store.writableDatabase.delete("removed_attachments", "partition=? AND transfer_id=?", arrayOf(owner, record.getString("id")))
                    transfers.writableDatabase.delete("transfers", "partition=? AND id=?", arrayOf(owner, record.getString("id")))
                    record.optString("path").takeIf(String::isNotEmpty)?.let { File(it).delete() }
                }
            }
        } }
    }

    @Test fun pairedOfflineRemovalDoesNotResurrectOrConsumeTheReadyAttachment() {
        assumeTrue("Requires an isolated emulator", Build.HARDWARE in setOf("ranchu", "goldfish"))
        val secret = SecretStore(context)
        val devices = DeviceRegistry(secret)
        assertTrue("Use an empty emulator profile", devices.savedDevices().isEmpty() && devices.pending() == null)
        val token = UUID.randomUUID().toString()
        val identity = JSONObject().put("stage", "active").put("endpoint", "https://127.0.0.1:1")
            .put("spkiPin", "sha256/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=").put("credential", "offline-test")
            .put("serviceId", token).put("profileId", "test").put("deviceId", "test").put("dataGeneration", "test")
        val owner = ProductIdentity.partition(identity)
        val scope = DraftContext.newTaskKey(null)
        val inputId = UUID.randomUUID().toString()
        val binding = UUID.randomUUID().toString()
        val body = "离线的正文 $token"
        val pending = transfer(owner, scope, inputId, "staged", "等待.txt")
        val ready = transfer(owner, scope, inputId, "ready", "保留.txt").put("resourceId", binding)
        val files = listOf(pending, ready).associate { record -> File(record.getString("path")).let { it to it.readBytes() } }
        LocalStore(context).use { store -> TransferStore(context).use { transfers ->
            try {
                transfers.save(pending); transfers.save(ready)
                store.edit(owner, scope, JSONObject().put("inputId", inputId)
                    .put("content", MobileContentAdapter.textContent(body).put("panelResourceIds", JSONArray(listOf(binding)))))
                secret.write(identity)
                ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use { scenario ->
                    driver.clickTag("new-task")
                    driver.waitUntil { driver.composerText() == body && driver.existsTag("send") }
                    assertFalse(driver.enabled("发送"))
                    driver.clickTag("composer-attach")
                    driver.waitUntil { driver.enabled("移除附件 等待.txt") && driver.contains("等待连接") && driver.exists("保留.txt") }
                    driver.click("移除附件 等待.txt")
                    driver.waitUntil { driver.exists("保留.txt") && !driver.exists("等待.txt") }
                    assertTrue(InstrumentationRegistry.getInstrumentation().uiAutomation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK))
                    driver.waitUntil { !driver.exists("添加到输入") && driver.composerText() == body && driver.existsTag("composer-attach") }
                    scenario.recreate()
                    driver.waitUntil { driver.composerText() == body && driver.exists("保留.txt") }
                    driver.clickTag("composer-attach")
                    driver.waitUntil { driver.enabled("移除附件 保留.txt") }
                    assertFalse(driver.exists("等待.txt"))
                    val restored = store.draft(owner, scope)!!.value
                    assertEquals(inputId, restored.getString("inputId"))
                    assertEquals(JSONArray(listOf(binding)).toString(), restored.getJSONObject("content").getJSONArray("panelResourceIds").toString())
                    assertEquals(body, MobileContentAdapter.text(restored.getJSONObject("content")))
                    assertTrue(store.outbox(owner).isEmpty())
                    for ((file, original) in files) assertArrayEquals(original, file.readBytes())
                }
            } finally {
                assertTrue(secret.clearIfMatches(identity))
                store.writableDatabase.delete("removed_attachments", "partition=?", arrayOf(owner))
                store.writableDatabase.delete("drafts", "partition=? AND scope=?", arrayOf(owner, scope))
                for (record in listOf(pending, ready)) transfers.writableDatabase.delete("transfers", "partition=? AND id=?", arrayOf(owner, record.getString("id")))
                files.keys.forEach { it.delete() }
            }
        } }
    }

    @Test fun attachmentRemovalPreservesTextFilesOtherPartitionsAndPendingSubmission() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val token = UUID.randomUUID().toString()
        val partition = "fixture:service:profile:generation:device"
        val otherPartition = "attachment-other-$token"
        val scope = DraftContext.newTaskKey(null)
        val legacyScope = "draft:legacy-$token"
        val inputId = UUID.randomUUID().toString()
        val body = "附件草稿 $token 中文😀"
        val otherBody = "另一个服务的输入 $token"
        val commandId = UUID.randomUUID().toString()
        val records = mutableListOf<JSONObject>()
        val createdFiles = mutableListOf<File>()
        LocalStore(context).use { store -> TransferStore(context).use { transfers ->
            fun attachment(owner: String, name: String, resourceId: String = UUID.randomUUID().toString()): JSONObject {
                val id = UUID.randomUUID().toString()
                val file = File(File(context.filesDir, "staging").apply { mkdirs() }, id)
                    .apply { writeText("真实手机副本 · $name · $token"); createdFiles.add(this) }
                return JSONObject().put("id", id).put("partition", owner).put("scope", scope).put("inputId", inputId)
                    .put("kind", "upload").put("state", "adopted").put("path", file.absolutePath).put("resourceId", resourceId)
                    .put("file", JSONObject().put("name", name).put("mimeType", "text/plain").put("size", file.length()))
                    .also { transfers.save(it); records.add(it) }
            }
            fun value(text: String, resources: List<JSONObject>) = JSONObject().put("inputId", inputId)
                .put("content", MobileContentAdapter.textContent(text).put("panelResourceIds", JSONArray(resources.map { it.getString("resourceId") })))
            fun ids(owner: String): List<String> = store.draft(owner, scope)!!.value.getJSONObject("content").getJSONArray("panelResourceIds")
                .let { values -> (0 until values.length()).map { values.getString(it) } }
            try {
                val removed = attachment(partition, "要移除的资料.txt")
                val retained = attachment(partition, "继续保留的资料.txt")
                val other = attachment(otherPartition, "其他服务的资料.txt", removed.getString("resourceId"))
                store.edit(partition, scope, value(body, listOf(removed, retained)))
                val untouched = store.edit(otherPartition, scope, value(otherBody, listOf(other)))
                store.edit(partition, legacyScope, value("未打开的旧草稿 $token", emptyList()))
                for (target in listOf(scope, legacyScope)) {
                    val legacy = store.draft(partition, target)!!.value.apply { remove("inputId") }
                    assertEquals(1, store.writableDatabase.update("drafts", ContentValues().apply { put("value", legacy.toString()) }, "partition=? AND scope=?", arrayOf(partition, target)))
                }
                val untouchedLegacy = store.draft(partition, legacyScope)!!
                assertFalse(store.draft(partition, scope)!!.value.has("inputId"))
                assertFalse(untouchedLegacy.value.has("inputId"))
                fun assertLegacyUntouched() {
                    val current = store.draft(partition, legacyScope)!!
                    assertFalse(current.value.has("inputId"))
                    assertEquals(untouchedLegacy.value.toString(), current.value.toString())
                    assertEquals(untouchedLegacy.editSequence, current.editSequence)
                }
                val contents = createdFiles.associateWith { it.readText() }
                ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java).putExtra("fixture", true)).use { scenario ->
                    fun input(): String {
                        var text = ""
                        scenario.onActivity { text = it.findViewById<EditText>(MainActivity.INPUT_ID)?.text?.toString().orEmpty() }
                        return text
                    }
                    MobileUiTestDriver.openUnassignedNewTask()
                    MobileUiTestDriver.waitUntil { input() == body && MobileUiTestDriver.exists("要移除的资料.txt") }
                    assertTrue(MobileUiTestDriver.enabled("移除附件 要移除的资料.txt"))
                    assertFalse(MobileUiTestDriver.exists("其他服务的资料.txt"))
                    MobileUiTestDriver.click("移除附件 要移除的资料.txt")
                    MobileUiTestDriver.waitUntil { ids(partition) == listOf(retained.getString("resourceId")) && !MobileUiTestDriver.exists("要移除的资料.txt") }
                    assertEquals(body, input())
                    assertTrue(store.draft(partition, scope)!!.value.getString("inputId").isNotBlank())
                    assertLegacyUntouched()
                    assertEquals(body, MobileContentAdapter.text(store.draft(partition, scope)!!.value.getJSONObject("content")))
                    assertEquals(untouched.value.toString(), store.draft(otherPartition, scope)!!.value.toString())
                    assertEquals(untouched.editSequence, store.draft(otherPartition, scope)!!.editSequence)
                    for ((file, text) in contents) assertEquals(text, file.readText())
                    assertEquals("adopted", transfers.list(partition).single { it.getString("id") == removed.getString("id") }.getString("state"))

                    MobileUiTestDriver.openUnassignedNewTask()
                    MobileUiTestDriver.waitUntil { input() == body && MobileUiTestDriver.exists("继续保留的资料.txt") }
                    scenario.recreate()
                    MobileUiTestDriver.waitUntil { input() == body && MobileUiTestDriver.exists("继续保留的资料.txt") }
                    assertFalse(MobileUiTestDriver.exists("要移除的资料.txt"))
                    assertTrue(MobileUiTestDriver.enabled("移除附件 继续保留的资料.txt"))
                    val draft = store.draft(partition, scope)!!
                    store.queue(partition, "chat.submitInput", JSONObject().put("commandId", commandId)
                        .put("intent", JSONObject().put("input", JSONObject().put("inputId", draft.value.getString("inputId")).put("content", JSONObject(draft.value.getJSONObject("content").toString())))),
                        JSONObject().put("kind", "submit").put("scope", scope).put("editSequence", draft.editSequence))
                    store.mark(commandId, "unknown")
                    scenario.recreate()
                    MobileUiTestDriver.waitUntil { input() == body && MobileUiTestDriver.exists("继续保留的资料.txt") }
                    assertFalse(MobileUiTestDriver.exists("移除附件 继续保留的资料.txt"))
                    assertEquals(listOf(retained.getString("resourceId")), ids(partition))
                    assertTrue(store.hasPendingDraftCommand(store.draft(partition, scope)!!))
                    assertEquals("unknown", store.outbox(partition).single { it.id == commandId }.state)
                    assertLegacyUntouched()
                    assertEquals(untouched.value.toString(), store.draft(otherPartition, scope)!!.value.toString())
                    for ((file, text) in contents) assertEquals(text, file.readText())
                }
            } finally {
                store.writableDatabase.delete("outbox", "id=? AND partition=?", arrayOf(commandId, partition))
                for (owner in listOf(partition, otherPartition)) store.writableDatabase.delete("drafts", "partition=? AND scope=?", arrayOf(owner, scope))
                store.writableDatabase.delete("drafts", "partition=? AND scope=?", arrayOf(partition, legacyScope))
                for (record in records) {
                    val target = arrayOf(record.getString("id"), record.getString("partition"))
                    store.writableDatabase.delete("removed_attachments", "transfer_id=? AND partition=?", target)
                    transfers.writableDatabase.delete("transfers", "id=? AND partition=?", target)
                }
                createdFiles.forEach { it.delete() }
            }
        } }
    }
}
