package app.uselexora.mobile

import app.uselexora.mobile.protocol.MobileContentAdapter
import android.content.Intent
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import android.widget.EditText
import androidx.core.content.FileProvider
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import app.uselexora.mobile.network.MobileConnection
import app.uselexora.mobile.network.MobileFiles
import app.uselexora.mobile.protocol.DraftContext
import app.uselexora.mobile.protocol.CommandOutbox
import app.uselexora.mobile.storage.TransferStore
import app.uselexora.mobile.protocol.ProtocolSchemas
import app.uselexora.mobile.storage.LocalStore
import app.uselexora.mobile.ui.MainActivity
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@RunWith(AndroidJUnit4::class)
class HistoryInstrumentedTest {
    @Test fun restoredHistoryInputsForkFromTheirExactSourcesWithoutChangingOriginalBranches() {
        val token = InstrumentationRegistry.getArguments().getString("historyToken")
        assumeTrue(token?.matches(Regex("[a-f0-9-]{36}")) == true)
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val config = JSONObject(ParcelFileDescriptor.AutoCloseInputStream(instrumentation.uiAutomation.executeShellCommand("cat /data/local/tmp/lexora-history-$token.json")).bufferedReader().use { it.readText() })
        val schemas = ProtocolSchemas(JSONObject(context.assets.open("protocol-schema.json").bufferedReader().use { it.readText() }))
        val connection = MobileConnection(context, schemas, BuildConfig.VERSION_NAME)
        connection.pair(config.getJSONObject("pairing").toString())
        val client = connection.connect()!!
        val partition = client.identity!!.partition
        val conversationId = config.getString("conversationId")
        val originalBranch = config.getString("originalBranchId")
        fun marker(stage: String) = File(context.filesDir, "history-$token-$stage.json")
        fun signal(stage: String, value: JSONObject = JSONObject()) { marker(stage).writeText(value.toString()) }
        fun awaitSignal(stage: String) = waitFor(60000) { marker(stage).isFile }
        fun capture(stage: String) {
            instrumentation.uiAutomation.waitForIdle(300, 5000)
            instrumentation.uiAutomation.takeScreenshot()?.let { bitmap ->
                File(context.filesDir, "history-$token-$stage.png").outputStream().use { bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it) }
                bitmap.recycle()
            }
        }
        fun task() = client.call("conversations.get", JSONObject().put("conversationId", conversationId))
        fun messages(branchId: String) = client.call("conversations.listMessages", JSONObject().put("conversationId", conversationId).put("branchId", branchId)).getJSONArray("items").let { values -> (0 until values.length()).map { values.getJSONObject(it) } }
        fun replyTarget(text: String): JSONObject {
            val branches = client.call("conversations.listBranches", JSONObject().put("conversationId", conversationId)).getJSONArray("items")
            val (branchId, reply) = (0 until branches.length()).mapNotNull { index ->
                val id = branches.getJSONObject(index).getString("id")
                messages(id).singleOrNull { it.optString("role") == "assistant" && it.getJSONObject("body").optString("text").contains(text) }?.let { id to it }
            }.single()
            return JSONObject().put("conversationId", conversationId).put("branchId", branchId).put("runId", reply.getString("runId"))
        }
        fun released(id: String) = client.call("runs.getExecutionState", JSONObject().put("runId", id)).getString("resources") == "released"
        try { LocalStore(context).use { store ->
            ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use { scenario ->
                fun openReplyMenu(text: String) = MobileUiTestDriver.openReplyMenu(scenario, text)
                fun input(value: String) { scenario.onActivity { it.findViewById<EditText>(MainActivity.INPUT_ID).setText(value) } }
                fun inputIs(value: String): Boolean { var actual = ""; scenario.onActivity { actual = it.findViewById<EditText>(MainActivity.INPUT_ID)?.text?.toString().orEmpty() }; return actual == value }
                waitFor { MobileUiTestDriver.existsTag("home-all-tasks") && text(" · 已连接") }
                MobileUiTestDriver.clickTag("home-all-tasks")
                MobileUiTestDriver.setTextTag("task-search", "历史回复 1")
                waitFor { MobileUiTestDriver.existsTag("search-results") && text("历史回复 1") }
                MobileUiTestDriver.clickContaining("历史回复 1 😀")
                waitFor { text("回到最新") && text("历史回复 1") }
                assertEquals(originalBranch, task().getString("activeBranchId"))
                assertEquals(2, messages(originalBranch).count { it.optString("role") == "assistant" })
                click("回到最新")
                waitFor { text("历史回复 2") }
                input("原分支保留输入")
                val originalScope = "conversation:$conversationId:$originalBranch"
                waitFor { store.draft(partition, originalScope)?.value?.getJSONObject("content")?.let { MobileContentAdapter.text(it) } == "原分支保留输入" }
                val source = messages(originalBranch).single { it.optString("role") == "assistant" && it.getJSONObject("body").optString("text").contains("历史回复 1") }
                openReplyMenu("历史回复 1 😀")
                waitFor { text("从这条回复继续") }
                assertFalse(text("跳转到分支"))
                click("从这条回复继续")
                waitFor { text("接续选中的历史回复") && inputIs("") }
                input("从第一条回复继续 😀")
                val followupScope = "message-followup:$conversationId:$originalBranch:${source.getString("id")}"
                waitFor { store.draft(partition, followupScope)?.value?.getJSONObject("content")?.let { MobileContentAdapter.text(it) } == "从第一条回复继续 😀" }
                TransferStore(context).use { transfers ->
                    val files = MobileFiles(context, transfers, store, connection)
                    val file = File(File(context.filesDir, "exports").apply { mkdirs() }, "history-$token.png").apply {
                        writeBytes(android.util.Base64.decode("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAFElEQVR4AQEJAPb/AP8AAP8AAP//D/kD/aYucFEAAAAASUVORK5CYII=", android.util.Base64.DEFAULT))
                    }
                    val transfer = try {
                        files.stage(FileProvider.getUriForFile(context, "${context.packageName}.files", file), partition, followupScope, DraftContext.target(followupScope))
                    } finally { file.delete() }
                    assertEquals("accepted", files.upload(client, transfer, JSONObject().put("inputId", store.inputId(partition, followupScope))).getString("decision"))
                }
                val before = store.outbox(partition).size
                scenario.recreate()
                waitFor { MobileUiTestDriver.enabled("发送") && text("接续选中的历史回复") && inputIs("从第一条回复继续 😀") }
                assertEquals(before, store.outbox(partition).size)
                click("发送")
                waitFor { text("历史回复 3") }
                val followupTarget = replyTarget("历史回复 3")
                assertNotEquals(originalBranch, followupTarget.getString("branchId"))
                waitFor { released(followupTarget.getString("runId")) }
                longClickContaining("从第一条回复继续"); click("编辑")
                waitFor { text("正在编辑历史输入") && inputIs("从第一条回复继续 😀") }
                val originalInput = messages(followupTarget.getString("branchId")).single { it.optString("role") == "user" && it.getJSONArray("resources").length() == 1 }
                val originalFile = originalInput.getJSONArray("resources").getJSONObject(0)
                val editScope = "message-edit:$conversationId:${followupTarget.getString("branchId")}:${originalInput.getString("id")}"
                val removeFile = "移除附件 ${originalFile.getString("name")}"
                waitFor { MobileUiTestDriver.exists(removeFile) }
                MobileUiTestDriver.setComposerText("编辑后的接续输入 😀")
                click("返回普通输入")
                waitFor { inputIs("") && !text("返回普通输入") }
                longClickContaining("从第一条回复继续"); click("编辑")
                waitFor { inputIs("编辑后的接续输入 😀") && MobileUiTestDriver.exists(removeFile) }
                val edit = store.draft(partition, editScope)!!
                edit.value.getJSONObject("content").getJSONArray("panelResourceIds").put(store.newId())
                store.edit(partition, editScope, edit.value)
                scenario.recreate()
                waitFor { MobileUiTestDriver.enabled("发送") && MobileUiTestDriver.exists(removeFile) && inputIs("编辑后的接续输入 😀") }
                click("发送")
                waitFor { text("发送失败") && MobileUiTestDriver.enabled("发送") }
                assertTrue(inputIs("编辑后的接续输入 😀"))
                assertTrue(MobileUiTestDriver.exists(removeFile))
                assertTrue(store.pendingOutbox(partition).none { it.inputScope == editScope })
                click("移除附件 已附加文件")
                waitFor { !MobileUiTestDriver.exists("移除附件 已附加文件") && MobileUiTestDriver.enabled("发送") }
                click("发送")
                waitFor { text("历史回复 4") && !text("返回普通输入") && inputIs("") }
                capture("edited")
                val editTarget = replyTarget("历史回复 4")
                assertNotEquals(followupTarget.getString("branchId"), editTarget.getString("branchId"))
                waitFor { released(editTarget.getString("runId")) }
                val editedInput = messages(editTarget.getString("branchId")).single { it.optString("role") == "user" && it.getJSONArray("resources").length() == 1 }
                val editedFile = editedInput.getJSONArray("resources").getJSONObject(0)
                assertEquals("image/png", editedFile.getString("mimeType"))
                assertEquals(originalFile.getString("name"), editedFile.getString("name"))
                assertEquals(originalFile.getString("revision"), editedFile.getString("revision"))
                assertNotEquals(originalFile.getString("resourceId"), editedFile.getString("resourceId"))
                assertEquals(originalInput.toString(), messages(followupTarget.getString("branchId")).single { it.getString("id") == originalInput.getString("id") }.toString())
                assertTrue(messages(followupTarget.getString("branchId")).any { it.getJSONObject("body").optString("kind") == "user" && MobileContentAdapter.text(it.getJSONObject("body").getJSONObject("content")) == "从第一条回复继续 😀" })
                openReplyMenu("历史回复 4 😀"); click("重新生成这条回复")
                waitFor { text("历史回复 5") }
                val regeneration = store.outbox(partition).single { it.method == "chat.regenerateAssistant" }
                val regenerated = regeneration.receipt!!
                assertEquals(regenerated.toString(), CommandOutbox(store).retry(client, regeneration).toString())
                val regeneratedTarget = regenerated.getJSONObject("target")
                waitFor { released(regeneratedTarget.getString("runId")) }
                assertNotEquals(editTarget.getString("branchId"), regeneratedTarget.getString("branchId"))
                signal("regenerated", regeneratedTarget)
                awaitSignal("original-active")
                waitFor { task().getString("activeBranchId") == originalBranch }
                scenario.recreate()
                waitFor { text("历史回复 5") && inputIs("") }
                openReplyMenu("历史回复 5 😀")
                waitFor { text("当前 2/2") }
                MobileUiTestDriver.setComposerText("1")
                click("跳转")
                waitFor { text("历史回复 4 😀") && inputIs("") }
                assertEquals(originalBranch, task().getString("activeBranchId"))
                MobileUiTestDriver.selectBranch(scenario, "历史回复 4 😀", BranchStep.Next, "历史回复 5 😀", "")
                MobileUiTestDriver.selectBranch(scenario, "历史回复 5 😀", BranchStep.Previous, "历史回复 4 😀", "")
                MobileUiTestDriver.selectBranch(scenario, "编辑后的接续输入 😀", BranchStep.Previous, "历史回复 3 😀", "")
                MobileUiTestDriver.selectBranch(scenario, "从第一条回复继续 😀", BranchStep.Previous, "历史回复 2 😀", "原分支保留输入")
                val preserved = listOf(originalBranch, followupTarget.getString("branchId"), editTarget.getString("branchId"), regeneratedTarget.getString("branchId")).associateWith { branch -> messages(branch).map { it.toString() } }
                longClickContaining("后续输入不应进入历史续写"); click("编辑")
                waitFor { inputIs("后续输入不应进入历史续写") }
                input("默认分支改变仍从原来源编辑")
                signal("source-edit-ready")
                awaitSignal("branch-changed")
                waitFor { task().getString("activeBranchId") == regeneratedTarget.getString("branchId") }
                click("发送")
                waitFor { text("历史回复 6") }
                val independentTarget = replyTarget("历史回复 6")
                assertNotEquals(originalBranch, independentTarget.getString("branchId"))
                assertNotEquals(regeneratedTarget.getString("branchId"), independentTarget.getString("branchId"))
                waitFor { released(independentTarget.getString("runId")) }
                preserved.forEach { (branch, snapshot) -> assertEquals(snapshot, messages(branch).map { it.toString() }) }
                assertEquals("原分支保留输入", MobileContentAdapter.text(store.draft(partition, originalScope)!!.value.getJSONObject("content")))
                longClickContaining("默认分支改变仍从原来源编辑"); click("编辑")
                waitFor { inputIs("默认分支改变仍从原来源编辑") }
                input("任务已删除时必须保留的编辑")
                waitFor { store.drafts().any { it.partition == partition && MobileContentAdapter.text(it.value.getJSONObject("content")) == "任务已删除时必须保留的编辑" } }
                val staleDraft = store.drafts().single { it.partition == partition && MobileContentAdapter.text(it.value.getJSONObject("content")) == "任务已删除时必须保留的编辑" }
                val beforeDeletion = store.outbox(partition).size
                signal("delete-ready", independentTarget)
                awaitSignal("task-deleted")
                waitFor { !MobileUiTestDriver.enabled("发送") }
                assertEquals(beforeDeletion, store.outbox(partition).size)
                assertTrue(inputIs("任务已删除时必须保留的编辑"))
                val rejection = app.uselexora.mobile.protocol.MobileInputCommands(store).submit(client, staleDraft, app.uselexora.mobile.protocol.DraftContext.target(staleDraft.scope), "chat.editUserMessage")
                assertEquals("rejected", rejection.getString("decision"))
                assertEquals("SOURCE_CHANGED", rejection.getString("errorCode"))
                assertEquals(rejection.toString(), client.call("commands.get", JSONObject().put("dataGeneration", client.identity!!.dataGeneration).put("commandId", rejection.getString("commandId"))).getJSONObject("receipt").toString())
                assertTrue(store.outbox(partition).none { it.id == rejection.getString("commandId") })
                assertTrue(inputIs("任务已删除时必须保留的编辑"))
                assertEquals("原分支保留输入", MobileContentAdapter.text(store.draft(partition, originalScope)!!.value.getJSONObject("content")))
                signal("done", JSONObject().put("sourceMessageId", source.getString("id")).put("followup", followupTarget).put("edit", editTarget).put("regenerate", regeneratedTarget).put("independentEdit", independentTarget).put("deletedSourceRejection", rejection).put("originalInputPreserved", true).put("recreationPreservesTarget", true).put("independentBranchEditAccepted", true).put("deletedSourceUiBlocked", true))
                capture("branches")
            }
        } } finally { client.close(); connection.description()?.let { connection.logout(it) } }
    }
    private fun text(value: String) = MobileUiTestDriver.contains(value)
    private fun click(value: String) = MobileUiTestDriver.click(value)
    private fun longClickContaining(value: String) = MobileUiTestDriver.longClick(value)
    private fun waitFor(timeout: Long = 20000, condition: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + timeout
        while (SystemClock.uptimeMillis() < deadline) { if (condition()) return; SystemClock.sleep(50) }
        fun labels(node: AccessibilityNodeInfo?): List<String> = if (node == null) emptyList() else listOfNotNull(node.text?.toString()) + (0 until node.childCount).flatMap { labels(node.getChild(it)) }
        if (!condition()) MobileUiTestDriver.fail("History workflow did not converge: ${labels(InstrumentationRegistry.getInstrumentation().uiAutomation.rootInActiveWindow)}")
    }
}
