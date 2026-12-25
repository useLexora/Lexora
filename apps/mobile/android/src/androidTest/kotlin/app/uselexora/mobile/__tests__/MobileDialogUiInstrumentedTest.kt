package app.uselexora.mobile

import android.accessibilityservice.AccessibilityServiceInfo
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Rect
import android.os.Bundle
import android.view.View
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.network.PinnedTransport
import app.uselexora.mobile.network.ProductClient
import app.uselexora.mobile.protocol.ProtocolSchemas
import app.uselexora.mobile.storage.LocalStore
import app.uselexora.mobile.ui.ApprovalDialog
import app.uselexora.mobile.ui.MainActivity
import app.uselexora.mobile.ui.MobileAction
import app.uselexora.mobile.ui.MobileAppearance
import app.uselexora.mobile.ui.MobileQuestions
import okhttp3.CertificatePinner
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.time.Instant
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

@RunWith(AndroidJUnit4::class)
class MobileDialogUiInstrumentedTest {
    @Test fun questionAndApprovalDialogsStayCompactAndAdaptAcrossSkins() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val schemas = ProtocolSchemas(JSONObject(context.assets.open("protocol-schema.json").bufferedReader().use { it.readText() }))
        val worker = Executors.newSingleThreadExecutor()
        val originalSkin = MobileAppearance.skinId
        val originalTheme = MobileAppearance.theme
        val originalLanguage = MobileAppearance.language
        val prefs = context.getSharedPreferences("question-inputs", android.content.Context.MODE_PRIVATE)
        val screenHeight = context.resources.displayMetrics.heightPixels
        val screenWidth = context.resources.displayMetrics.widthPixels

        QuestionFixture(schemas).use { fixture ->
            LocalStore(context).use { store ->
                val key = "${fixture.client.identity!!.partition}:${fixture.question.getString("id")}"
                try {
                    ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java).putExtra("fixture", true)).use { scenario ->
                        lateinit var questions: MobileQuestions
                        val ready = AtomicBoolean(false)
                        scenario.onActivity { activity ->
                            MobileAppearance.selectLanguage(context, "zh")
                            questions = MobileQuestions(
                                activity, store, schemas,
                                work = { action -> worker.execute(action) },
                                ui = { action -> activity.runOnUiThread(action) },
                                changed = { if (it.isNotEmpty()) ready.set(true) },
                                notice = {},
                            )
                            questions.bind(fixture.client, "task", "branch")
                        }
                        MobileUiTestDriver.waitUntil { ready.get() }

                        val variants = listOf(
                            Triple("color-play", "light", "color-play-light"),
                            Triple("color-play", "dark", "color-play-dark"),
                            Triple("mecha-armor", "light", "mecha-armor-light"),
                            Triple("mecha-armor", "dark", "mecha-armor-dark"),
                            Triple("paper", "light", "paper-light"),
                            Triple("paper", "dark", "paper-dark"),
                        )

                        for ((skin, mode, slug) in variants) {
                            prefs.edit().remove(key).commit()
                            scenario.onActivity {
                                MobileAppearance.selectSkin(context, skin)
                                MobileAppearance.selectTheme(context, mode)
                                questions.show(fixture.question)
                            }
                            MobileUiTestDriver.waitUntil { MobileUiTestDriver.exists(mobileText(R.string.question_submit)) }
                            val rootBounds = Rect()
                            instrumentation.uiAutomation.rootInActiveWindow?.getBoundsInScreen(rootBounds)
                            assertTrue("Question dialog should not fill full screen height: $rootBounds vs $screenHeight", rootBounds.height() < (screenHeight * 0.92f).toInt())
                            assertTrue("Question dialog width should be bounded: $rootBounds vs $screenWidth", rootBounds.width() <= screenWidth)

                            assertFalse(MobileUiTestDriver.enabled(mobileText(R.string.question_submit)))
                            MobileUiTestDriver.click("连接恢复（建议）")
                            MobileUiTestDriver.waitUntil { isChecked("连接恢复") }
                            assertTrue(MobileUiTestDriver.enabled(mobileText(R.string.question_submit)))
                            setAnswerText("优先保留离线草稿")
                            MobileUiTestDriver.waitUntil { MobileUiTestDriver.contains("优先保留离线草稿") }
                            capture("dialog-question-$slug.png")
                            MobileUiTestDriver.click(mobileText(R.string.question_later))
                            MobileUiTestDriver.waitUntil { !MobileUiTestDriver.exists(mobileText(R.string.question_submit)) }
                        }

                        val now = Instant.parse("2035-01-01T00:00:00Z")
                        val body = JSONObject().put("kind", "shell").put("toolName", "shell").put("arguments", JSONObject().put("command", "git status --short"))
                        val approval = JSONObject().put("summary", "执行仓库状态检查").put("kind", "shell").put("runId", "run-skin").put("status", "pending")
                            .put("review", JSONObject().put("contentVersion", 1).put("complete", true).put("persistentEffect", false).put("localManagementRequired", false)
                                .put("expiresAt", now.plusSeconds(60).toString()).put("reviewVersion", "a".repeat(64)).put("allowedDecisions", JSONArray(listOf("approved", "denied")))
                                .put("document", JSONObject().put("format", "json").put("text", body.toString())))

                        for ((skin, mode, slug) in listOf(
                            Triple("color-play", "light", "color-play-light"),
                            Triple("mecha-armor", "dark", "mecha-armor-dark"),
                            Triple("paper", "light", "paper-light"),
                        )) {
                            var session: ApprovalDialog.Session? = null
                            scenario.onActivity { activity ->
                                MobileAppearance.selectSkin(context, skin)
                                MobileAppearance.selectTheme(context, mode)
                                session = ApprovalDialog.show(activity, approval, { now }, {}, taskTitle = "移动端弹窗优化")
                            }
                            MobileUiTestDriver.waitUntil { MobileUiTestDriver.contains("git status --short") }
                            val bounds = Rect()
                            instrumentation.uiAutomation.rootInActiveWindow?.getBoundsInScreen(bounds)
                            assertTrue("Approval dialog should not fill full screen height: $bounds vs $screenHeight", bounds.height() < (screenHeight * 0.92f).toInt())
                            capture("dialog-approval-$slug.png")
                            scenario.onActivity { session?.close() }
                            MobileUiTestDriver.waitUntil { !MobileUiTestDriver.contains("git status --short") }
                        }

                        scenario.onActivity { questions.close() }
                    }
                } finally {
                    prefs.edit().remove(key).commit()
                    instrumentation.runOnMainSync {
                        MobileAppearance.selectSkin(context, originalSkin)
                        MobileAppearance.selectTheme(context, originalTheme)
                        MobileAppearance.selectLanguage(context, originalLanguage)
                    }
                    worker.shutdown()
                    assertTrue(worker.awaitTermination(10, TimeUnit.SECONDS))
                }
            }
        }
    }

    @Test fun keyboardKeepsQuestionActionsAndUnderlyingComposerInPlace() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val automation = instrumentation.uiAutomation
        val originalFlags = automation.serviceInfo.flags
        val schemas = MobileApplication.schemas(context)
        QuestionFixture(schemas).use { fixture ->
            LocalStore(context).use { store ->
                val question = JSONObject(fixture.question.toString()).put("id", UUID.randomUUID().toString())
                val key = "${fixture.client.identity!!.partition}:${question.getString("id")}"
                try {
                    automation.serviceInfo = automation.serviceInfo.apply { flags = flags or AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS }
                    ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java).putExtra("fixture", true)).use { scenario ->
                        val ready = AtomicBoolean()
                        lateinit var questions: MobileQuestions
                        lateinit var composer: View
                        scenario.onActivity { activity ->
                            activity.handleAction(MobileAction.NewTask, null)
                            questions = MobileQuestions(activity, store, schemas, work = { error("Unexpected submission") },
                                ui = { activity.runOnUiThread(it) }, changed = { ready.set(it.isNotEmpty()) }, notice = {})
                            questions.bind(fixture.client, "task", "branch")
                        }
                        fun composerY(): Int {
                            val xy = IntArray(2)
                            instrumentation.runOnMainSync { composer.getLocationOnScreen(xy) }
                            return xy[1]
                        }
                        fun keyboardTop(): Int? = automation.windows.firstOrNull { it.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD }
                            ?.let { Rect().apply { it.getBoundsInScreen(this) }.top }
                        fun field() = findNode { it.isVisibleToUser && it.isFocused && it.className == "android.widget.EditText" }
                        MobileUiTestDriver.waitUntil { ready.get() && MobileUiTestDriver.existsTag("composer-compact") }
                        scenario.onActivity { composer = it.findViewById(MainActivity.INPUT_ID) }
                        val before = composerY()
                        val title = mobileText(R.string.confirm_question, "Lexora")
                        val submit = mobileText(R.string.question_submit)
                        fun verifyEditing() {
                            scenario.onActivity { questions.show(question) }
                            MobileUiTestDriver.waitUntil { MobileUiTestDriver.exists(submit) }
                            if (question.getJSONArray("questions").length() > 1) MobileUiTestDriver.click("改短")
                            else MobileUiTestDriver.waitUntil {
                                findNode { it.isVisibleToUser && it.className == "android.widget.EditText" }?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true
                            }
                            MobileUiTestDriver.waitUntil { keyboardTop() != null && field() != null }
                            automation.waitForIdle(250, 5000)
                            val header = requireNotNull(MobileUiTestDriver.bounds(title))
                            val footer = requireNotNull(MobileUiTestDriver.bounds(submit))
                            assertTrue("$footer overlaps keyboard ${keyboardTop()}", footer.bottom <= requireNotNull(keyboardTop()))
                            for (answer in listOf("输入", "输入第一行\n继续写第二行\n第三行\n第四行", "改短")) {
                                setAnswerText(answer, focused = true)
                                MobileUiTestDriver.waitUntil { field()?.text?.toString() == answer }
                                automation.waitForIdle(250, 5000)
                                val geometry = "lines=${answer.lines().size} ime=${keyboardTop()}"
                                assertEquals(geometry, header.top, MobileUiTestDriver.bounds(title)?.top)
                                assertEquals(geometry, footer.bottom, MobileUiTestDriver.bounds(submit)?.bottom)
                                assertEquals(geometry, before, composerY())
                                val bounds = Rect().apply { requireNotNull(field()).getBoundsInScreen(this) }
                                assertTrue("$bounds outside question body", bounds.top >= header.bottom && bounds.bottom <= footer.top)
                            }
                            MobileUiTestDriver.click(mobileText(R.string.question_later))
                            MobileUiTestDriver.waitUntil { keyboardTop() == null && !MobileUiTestDriver.exists(submit) }
                        }
                        try {
                            verifyEditing()
                            val first = JSONObject().put("id", "first").put("kind", "text").put("question", "还有什么补充？").put("options", JSONArray())
                            question.put("questions", JSONArray().put(first).put(question.getJSONArray("questions").getJSONObject(0)))
                            verifyEditing()
                        } finally { scenario.onActivity { questions.close() } }
                    }
                } finally {
                    automation.serviceInfo = automation.serviceInfo.apply { flags = originalFlags }
                    context.getSharedPreferences("question-inputs", android.content.Context.MODE_PRIVATE).edit().remove(key).commit()
                }
            }
        }
    }

    private fun isChecked(label: String): Boolean = findNode {
        it.isVisibleToUser && it.className?.toString() == "android.widget.CheckBox" && it.text?.toString()?.startsWith(label) == true
    }?.isChecked == true

    private fun setAnswerText(value: String, focused: Boolean = false) = MobileUiTestDriver.waitUntil {
        val edit = findNode { it.isVisibleToUser && (!focused || it.isFocused) && it.className?.toString() == "android.widget.EditText" } ?: return@waitUntil false
        edit.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value) })
    }

    private fun findNode(predicate: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo? {
        val root = InstrumentationRegistry.getInstrumentation().uiAutomation.rootInActiveWindow ?: return null
        val queue = ArrayDeque<AccessibilityNodeInfo>().apply { add(root) }
        var visited = 0
        while (queue.isNotEmpty() && visited++ < 10000) {
            val current = queue.removeFirst()
            if (predicate(current)) return current
            repeat(current.childCount) { current.getChild(it)?.let(queue::addLast) }
        }
        return null
    }

    private fun capture(name: String) {
        if (InstrumentationRegistry.getArguments().getString("captureScreenshots") != "true") return
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        instrumentation.uiAutomation.waitForIdle(300, 5000)
        instrumentation.uiAutomation.takeScreenshot()?.let { bitmap ->
            File(instrumentation.targetContext.externalCacheDir, name).outputStream().use {
                bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)
            }
            bitmap.recycle()
        }
    }

    private class QuestionFixture(private val schemas: ProtocolSchemas) : AutoCloseable {
        private val token = UUID.randomUUID().toString()
        private val certificate = HeldCertificate.Builder().addSubjectAlternativeName("localhost").build()
        private val server = MockWebServer().apply {
            useHttps(HandshakeCertificates.Builder().heldCertificate(certificate).build().sslSocketFactory(), false)
            start()
        }
        val question = JSONObject()
            .put("id", "request-ui")
            .put("conversationId", "task")
            .put("branchId", "branch")
            .put("runId", "run")
            .put("buddyName", "Lexora")
            .put("status", "pending")
            .put("createdAt", "2026-11-09T00:00:00.000Z")
            .put("resolvedAt", JSONObject.NULL)
            .put("response", JSONObject.NULL)
            .put(
                "questions",
                JSONArray().put(
                    JSONObject()
                        .put("id", "scope")
                        .put("question", "本次优化希望优先覆盖哪些场景？")
                        .put("kind", "multiple")
                        .put(
                            "options",
                            JSONArray()
                                .put(JSONObject().put("id", "connection").put("label", "连接恢复").put("description", "断线重连后保留草稿并自动同步。").put("recommended", true))
                                .put(JSONObject().put("id", "files").put("label", "文件操作").put("description", "支持预览、下载与副本清理。").put("recommended", false)),
                        ),
                ),
            )
        val client: ProductClient

        init {
            server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(code, reason) }
                override fun onMessage(socket: WebSocket, text: String) {
                    val request = JSONObject(text)
                    val params = request.getJSONObject("params")
                    fun reply(value: JSONObject) {
                        socket.send(JSONObject().put("jsonrpc", "2.0").put("id", request.getString("id")).put("result", value).toString())
                    }
                    when (request.getString("method")) {
                        "initialize" -> reply(identity())
                        "sync.subscribe" -> reply(
                            JSONObject()
                                .put("subscriptionId", params.getString("subscriptionId"))
                                .put("mode", "snapshot")
                                .put("cursor", JSONObject().put("syncEpoch", "epoch").put("seq", "0"))
                                .put("items", JSONArray().put(question))
                                .put("complete", true)
                                .put("nextCursor", JSONObject.NULL),
                        )
                        "sync.ack" -> reply(JSONObject().put("acknowledged", true))
                        "sync.unsubscribe" -> reply(JSONObject().put("unsubscribed", true))
                    }
                }
            }))
            client = ProductClient(PinnedTransport(server.url("/").toString().trimEnd('/'), CertificatePinner.pin(certificate.certificate)), "fixture-only", schemas)
            client.connect(BuildConfig.VERSION_NAME)
        }

        private fun identity(): JSONObject {
            val result = JSONObject()
            for (key in listOf("serviceId", "profileId", "dataGeneration", "serviceInstanceId", "connectionId", "clientSessionId", "deviceId")) {
                result.put(key, "$token-$key")
            }
            val limits = JSONObject()
            val properties = schemas.document.getJSONObject("initialize").getJSONObject("output").getJSONObject("properties").getJSONObject("limits").getJSONObject("properties")
            for (key in properties.keys()) limits.put(key, properties.getJSONObject(key).get("const"))
            return result
                .put("protocol", JSONObject().put("major", 1).put("minor", 1))
                .put("phase", "ready")
                .put("serverTime", Instant.now().toString())
                .put("capabilities", JSONArray(listOf("questions.list", "questions.answer", "questions.cancel", "questions.retry")))
                .put("limits", limits)
        }

        override fun close() {
            client.close()
            server.close()
        }
    }
}
