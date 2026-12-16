package app.uselexora.mobile

import android.accessibilityservice.AccessibilityService
import android.app.Notification
import android.app.NotificationManager
import android.content.Intent
import android.os.Build
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import app.uselexora.mobile.MobileUiTestDriver.clickTag
import app.uselexora.mobile.MobileUiTestDriver.exists
import app.uselexora.mobile.MobileUiTestDriver.waitUntil
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.protocol.MobileContentAdapter
import app.uselexora.mobile.protocol.ProductIdentity
import app.uselexora.mobile.storage.ReadCache
import app.uselexora.mobile.storage.SecretStore
import app.uselexora.mobile.ui.MobileAction
import app.uselexora.mobile.ui.MobileAppearance
import app.uselexora.mobile.ui.MobileTaskFilter
import app.uselexora.mobile.ui.WorkbenchListQuery
import app.uselexora.mobile.ui.MainActivity
import okhttp3.CertificatePinner
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.time.Instant
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger

class WorkbenchAttentionInstrumentedTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val automation get() = instrumentation.uiAutomation

    @Test fun categorizedPagesAndObjectNotificationsSurviveARealSocketReconnect() {
        assumeTrue(InstrumentationRegistry.getArguments().getString("isolatedWorkbench") == "true" && Build.HARDWARE in setOf("ranchu", "goldfish"))
        val store = SecretStore(context)
        val system = context.getSystemService(NotificationManager::class.java)
        assertTrue("Use a fresh emulator with notifications granted", system.areNotificationsEnabled())
        assertFalse("Refusing to replace a device identity", java.io.File(context.noBackupFilesDir, "device-identity.bin").exists())
        val schemas = MobileApplication.schemas(context)
        val fields = schemas.document.getJSONObject("initialize").getJSONObject("output").getJSONObject("properties").getJSONObject("limits").getJSONObject("properties")
        val limits = JSONObject().apply { fields.keys().forEach { put(it, fields.getJSONObject(it).get("const")) } }
        Core(limits).use { core ->
            try {
                store.write(core.credential)
                ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use {
                    waitUntil { core.ready && core.overviewReply != null && MobileUiTestDriver.existsTag("workbench-list") && exists("Fixture workstation") }
                    assertFalse(exists(mobileText(R.string.label_syncing_tasks)))
                    assertFalse(exists(mobileText(R.string.label_loading_tasks)))
                    core.releaseOverview()
                    waitUntil { core.overviewReady }
                    assertFalse(exists(mobileText(R.string.label_syncing_tasks)))
                    assertFalse(exists(mobileText(R.string.label_loading_tasks)))
                    assertTrue("Opening the workbench fetched task rows: ${core.pages}", core.pages.isEmpty())
                    val home = listOf("approvals" to "approvals", "questions" to "questions", "unread" to "unread", "marked" to "marked", "all-tasks" to "all")
                    for ((tag, filter) in home) {
                        clickTag("home-$tag")
                        waitUntil { exists("$filter 1") }
                        assertEquals("$filter:50:first", core.pages.last())
                        if (filter == "all") {
                            waitUntil(30000) {
                                if (exists("all 51")) true else { scroll(); false }
                            }
                            assertEquals(listOf("all:50:first", "all:50:after-50"), core.pages.filter { it.startsWith("all:") })
                        }
                        assertTrue(automation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK))
                        waitUntil { MobileUiTestDriver.existsTag("workbench-list") }
                    }
                    fun active() = system.activeNotifications.filter { it.notification.channelId == "lexora-action" }.associateBy { it.notification.extras.getString(Notification.EXTRA_TITLE) }
                    assertTrue(active().isEmpty())
                    core.publishQuestions()
                    waitUntil { active().keys == setOf("Question one", "Question two") }
                    val before = active()
                    assertNotEquals(before.getValue("Question one").notification.contentIntent, before.getValue("Question two").notification.contentIntent)
                    val connection = core.connections.get()
                    core.interrupt()
                    waitUntil(30000) { core.connections.get() > connection && active().keys == setOf("Question two", "Question three") }
                    val after = active()
                    assertEquals(before.getValue("Question two").postTime, after.getValue("Question two").postTime)
                    assertEquals(Notification.GROUP_ALERT_SUMMARY, after.getValue("Question three").notification.groupAlertBehavior)
                    assertFalse("Legacy subscription used: ${core.topics}", "taskIndex" in core.topics)
                    android.util.Log.i("WorkbenchEvidence", "pages=${core.pages}; topics=${core.topics}; connections=${core.connections}; initial=0; live=${before.keys}; reconnected=${after.keys}; survivingPostUnchanged=true; newObjectSilent=true")
                }
            } finally { store.clear() }
        }
    }

    @Test fun cachedTaskRemainsReadableFromTheOfflineListUntilTheNewSnapshotArrives() {
        assumeTrue(InstrumentationRegistry.getArguments().getString("isolatedWorkbench") == "true" && Build.HARDWARE in setOf("ranchu", "goldfish"))
        val store = SecretStore(context)
        assertFalse("Refusing to replace a device identity", java.io.File(context.noBackupFilesDir, "device-identity.bin").exists())
        val schemas = MobileApplication.schemas(context)
        val fields = schemas.document.getJSONObject("initialize").getJSONObject("output").getJSONObject("properties").getJSONObject("limits").getJSONObject("properties")
        val limits = JSONObject().apply { fields.keys().forEach { put(it, fields.getJSONObject(it).get("const")) } }
        val args = InstrumentationRegistry.getArguments()
        val theme = args.getString("cacheTheme", "light").also { require(it in setOf("light", "dark")) }
        val skin = args.getString("cacheSkin", "paper")
        val record = args.getString("cacheVideo") == "true"
        fun recordingGate(stage: String) {
            val marker = java.io.File(context.cacheDir, "cache-video-$stage")
            marker.delete()
            instrumentation.sendStatus(2, android.os.Bundle().apply { putString("cacheVideoStage", stage) })
            waitUntil(20000) { marker.exists() }
            marker.delete()
        }
        MobileAppearance.load(context)
        val previous = Triple(MobileAppearance.skinId, MobileAppearance.theme, MobileAppearance.language)
        fun capture(name: String, updating: Boolean = false) {
            if (updating) {
                waitUntil { MobileUiTestDriver.existsTag("header-sync-line") }
                android.os.SystemClock.sleep(620)
            } else assertFalse(MobileUiTestDriver.existsTag("header-sync-line"))
            if (args.getString("captureScreenshots") == "true") waitUntil(8000) {
                val bitmap = requireNotNull(automation.takeScreenshot())
                try {
                    val inkRows = (bitmap.height / 6 until bitmap.height * 3 / 5 step 8).count { y ->
                        val background = android.graphics.Color.red(bitmap.getPixel(3, y))
                        (bitmap.width / 16 until bitmap.width * 15 / 16 step 8).count { x ->
                            kotlin.math.abs(android.graphics.Color.red(bitmap.getPixel(x, y)) - background) >= 70
                        } >= 5
                    }
                    if (inkRows < 20) false else java.io.File(context.filesDir, "$skin-$name-$theme.png").outputStream().use { bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it) }
                } finally { bitmap.recycle() }
            }
        }
        Core(limits).use { core ->
            val notes = listOf(
                "周末植物观察手记" to "沿湖步道的三处停留点，适合慢慢记录。",
                "整理春季书单" to "先保留三本短篇集，通勤时也能接着读。",
                "窗边香草养护" to "把薄荷和迷迭香分开浇水，记下新叶变化。",
                "老街散步路线" to "从石桥向西走，留一点时间给路边的小店。",
                "调整晨间咖啡配方" to "试一杯更清爽的手冲，比较两种研磨度。",
                "画室开放日准备" to "纸张、铅笔与水彩已分类，还差几张桌签。",
                "夏夜观星笔记" to "先从辨认北斗七星开始，带一张空白星图。",
            )
            val now = Instant.now()
            val rows = notes.mapIndexed { index, (title, preview) -> core.task("all", index + 1)
                .put("modelSelection", JSONObject().put("providerId", "fixture").put("modelId", "nova-mini").put("reasoning", JSONObject.NULL).put("serviceTier", JSONObject.NULL))
                .put("title", title).put("previewText", preview).put("lastActivityAt", now.minusSeconds(60L * listOf(8, 27, 54, 95, 180, 320, 840)[index]).toString()) }
            val space = JSONObject().put("id", "field-notes").put("name", "自然手记").put("memoryScope", "space_only")
            val fieldRows = rows.filterIndexed { index, _ -> index % 2 == 0 }.onEach { it.put("spaceId", space.getString("id")) }
            val title = notes.first().first
            val topic = "conversation:all-1:branch"
            fun record(id: String, role: String, body: JSONObject, seconds: Long) = JSONObject().put("entity", "message").put("value", JSONObject()
                .put("id", id).put("role", role).put("runId", "walk").put("conversationId", "all-1").put("branchId", "branch")
                .put("body", body).put("createdAt", now.minusSeconds(seconds).toString()).put("resources", JSONArray()).also {
                    if (role == "assistant") it.put("author", JSONObject().put("id", "lexora").put("name", "Lexora"))
                })
            val question = "周末想沿湖散步，顺便记下植物的变化。沿路可以留意些什么？"
            val reply = "不妨把这次散步分成三站，每站挑一种植物，画下它最特别的地方。\n\n**第一站 · 湖边**\n看看垂柳的嫩叶，比较靠水和靠路两侧的枝条。\n\n**第二站 · 林间**\n在树荫下找一片蕨叶，记下叶尖是舒展还是蜷曲。\n\n**第三站 · 草坡**\n挑一小簇野花，只画轮廓和花瓣的颜色。回程再来看看，光线有什么不同。"
            val records = listOf(record("prompt", "user", JSONObject().put("kind", "user").put("content", JSONObject().put("kind", "editable").put("content", MobileContentAdapter.textContent(question))), 485),
                record("answer", "assistant", JSONObject().put("kind", "text").put("text", reply).put("interrupted", false).put("truncated", false), 480))
            val messageSchema = schemas.document.getJSONObject("topics").getJSONObject("conversation").getJSONObject("item")
            assertTrue("Cached message fixtures must satisfy the shipped schema", records.all { schemas.valid(it, messageSchema) })
            assertTrue(schemas.response("workbench.listTasks", JSONObject().put("items", JSONArray(rows)).put("nextCursor", JSONObject.NULL)))
            val owner = ProductIdentity.partition(core.credential)
            val cache = ReadCache(java.io.File(context.cacheDir, "product-read-v1"))
            core.acceptConnections = false
            core.conversationRecords = records
            core.taskRows = rows
            core.space = space
            try {
                store.write(core.credential)
                cache.write(owner, WorkbenchListQuery(null, MobileTaskFilter.All).cacheKey, rows)
                cache.write(owner, WorkbenchListQuery(space.getString("id"), MobileTaskFilter.All).cacheKey, fieldRows)
                cache.write(owner, topic, records)
                instrumentation.runOnMainSync {
                    MobileAppearance.selectSkin(context, skin); MobileAppearance.selectLanguage(context, "zh"); MobileAppearance.selectTheme(context, theme)
                    assertEquals(skin, MobileAppearance.skinId)
                }
                ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use { scenario ->
                    clickTag("home-all-tasks")
                    waitUntil { exists(title) && exists(notes[4].first) && exists(mobileText(R.string.label_search_local_tasks)) }
                    capture("02-list-offline")
                    MobileUiTestDriver.click(title)
                    waitUntil(30000) { MobileUiTestDriver.contains("垂柳的嫩叶") && MobileUiTestDriver.existsTag("header-reconnect-line") }
                    assertFalse(MobileUiTestDriver.existsTag("header-reconnect"))
                    assertTrue(MobileUiTestDriver.visibleText("nova-mini"))
                    assertFalse(MobileUiTestDriver.enabled("nova-mini"))
                    if (args.getString("captureScreenshots") == "true") android.os.SystemClock.sleep(620)
                    capture("01-task-reconnecting")
                    if (record) { recordingGate("offline"); android.os.SystemClock.sleep(4400) }
                    scenario.onActivity { it.handleAction(MobileAction.Disconnect, null) }
                    waitUntil { !MobileUiTestDriver.existsTag("header-reconnect-line") && MobileUiTestDriver.existsTag("header-reconnect") }
                    assertTrue(MobileUiTestDriver.visibleText("nova-mini"))
                    capture("01-task-offline")
                    if (record) android.os.SystemClock.sleep(1400)
                    core.acceptConnections = true
                    clickTag("header-reconnect")
                    waitUntil(30000) { core.conversationReply != null && MobileUiTestDriver.contains("垂柳的嫩叶") }
                    capture("03-task-updating", updating = true)
                    assertFalse(MobileUiTestDriver.existsTag("header-reconnect"))
                    assertFalse(MobileUiTestDriver.existsTag("header-reconnect-line"))
                    assertFalse(MobileUiTestDriver.visibleText(mobileText(R.string.mobile_showing_phone_content_updating)))
                    if (record) android.os.SystemClock.sleep(1500)
                    requireNotNull(core.conversationReply).invoke()
                    waitUntil { !MobileUiTestDriver.existsTag("header-sync-line") && MobileUiTestDriver.contains("垂柳的嫩叶") }
                    if (record) recordingGate("settled")
                    MobileUiTestDriver.click(mobileText(R.string.label_back))
                    waitUntil { core.pageReply != null && exists(title) && exists(mobileText(R.string.label_all_spaces)) }
                    capture("04-list-updating", updating = true)
                    assertFalse(MobileUiTestDriver.visibleText(mobileText(R.string.label_syncing_tasks)))
                    requireNotNull(core.pageReply).invoke()
                    waitUntil { !MobileUiTestDriver.existsTag("header-sync-line") && exists(notes[4].first) }
                    if (skin == "color-play") {
                        core.pageReply = null
                        clickTag("space-filter")
                        MobileUiTestDriver.click(space.getString("name"))
                        waitUntil { core.pageReply != null && exists(title) && exists(space.getString("name")) && !exists(notes[1].first) }
                        capture("05-list-filtered", updating = true)
                        requireNotNull(core.pageReply).invoke()
                        waitUntil { !MobileUiTestDriver.existsTag("header-sync-line") && exists(title) && !exists(notes[1].first) }
                        MobileUiTestDriver.click(mobileText(R.string.label_back))
                        waitUntil { MobileUiTestDriver.existsTag("workbench-list") && exists("书房工作站") }
                        capture("00-workbench")
                    }
                }
            } finally {
                store.clear()
                instrumentation.runOnMainSync {
                    MobileAppearance.selectSkin(context, previous.first); MobileAppearance.selectTheme(context, previous.second); MobileAppearance.selectLanguage(context, previous.third)
                }
            }
        }
    }

    private fun scroll() {
        val nodes = ArrayDeque<AccessibilityNodeInfo>()
        automation.rootInActiveWindow?.let(nodes::addLast)
        while (nodes.isNotEmpty()) {
            val n = nodes.removeFirst()
            if (n.isVisibleToUser && n.isScrollable && n.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)) return
            for (i in 0 until n.childCount) n.getChild(i)?.let(nodes::addLast)
        }
    }

    private class Core(private val limits: JSONObject) : AutoCloseable {
        private val cert = HeldCertificate.Builder().addSubjectAlternativeName("localhost").build()
        private val service = UUID.randomUUID().toString()
        private var server = MockWebServer()
        val connections = AtomicInteger()
        val topics = CopyOnWriteArrayList<String>()
        val pages = CopyOnWriteArrayList<String>()
        @Volatile var acceptConnections = true
        var conversationRecords: List<JSONObject>? = null
        @Volatile var conversationReply: (() -> Unit)? = null
        var taskRows: List<JSONObject>? = null
        var space: JSONObject? = null
        @Volatile var pageReply: (() -> Unit)? = null
        @Volatile private var channel: WebSocket? = null
        @Volatile private var attentionId = ""
        @Volatile var ready = false
        @Volatile var overviewReply: (() -> Unit)? = null
        @Volatile private var holdOverview = true
        @Volatile private var overviewId = ""
        @Volatile var overviewReady = false
        @Volatile private var reconnected = false
        val credential: JSONObject
        init {
            configure(0)
            credential = JSONObject().put("stage", "active").put("endpoint", "https://localhost:${server.port}")
                .put("spkiPin", CertificatePinner.pin(cert.certificate)).put("credential", "fixture-only").put("serviceId", service)
                .put("profileId", "profile").put("dataGeneration", "generation").put("deviceId", "device")
        }
        private fun configure(port: Int) {
            server.useHttps(HandshakeCertificates.Builder().heldCertificate(cert).build().sslSocketFactory(), false)
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                    "/v1/rpc" -> if (acceptConnections) MockResponse().withWebSocketUpgrade(listener()) else MockResponse().setResponseCode(503)
                    "/v1/device/profile" -> MockResponse().setBody("{}")
                    else -> MockResponse().setResponseCode(404)
                }
            }
            server.start(java.net.InetAddress.getByName("127.0.0.1"), port)
        }
        private fun question(key: String) = JSONObject().put("kind", "question").put("id", "question:$key").put("requestId", key)
            .put("conversationId", "same-task").put("branchId", "same-branch").put("title", "Question $key").put("occurredAt", Instant.now().toString())
        fun publishQuestions() {
            val changes = listOf("one", "two").map { JSONObject().put("kind", "upsert").put("value", question(it)) }
            assertTrue(channel!!.send(JSONObject().put("jsonrpc", "2.0").put("method", "sync.delta").put("params", JSONObject()
                .put("subscriptionId", attentionId).put("syncEpoch", "epoch").put("fromSeq", "0").put("toSeq", "1").put("changes", JSONArray(changes))).toString()))
        }
        fun releaseOverview() { holdOverview = false; checkNotNull(overviewReply).invoke() }
        fun interrupt() {
            val port = server.port
            reconnected = true
            server.close()
            server = MockWebServer()
            configure(port)
        }
        fun task(filter: String, i: Int): JSONObject {
            val stamp = "2025-05-01T10:00:00.000Z"
            return JSONObject().put("id", "$filter-$i").put("title", "$filter $i").put("buddyId", "actor").put("activeBranchId", "branch")
                .put("approvalPolicy", "policy").put("executionProfile", "read_only").put("spaceId", JSONObject.NULL).put("modelSelection", JSONObject.NULL)
                .put("createdAt", stamp).put("updatedAt", stamp).put("lastActivityAt", stamp).put("deletedAt", JSONObject.NULL).put("automationOccurrence", JSONObject.NULL)
                .put("activity", if (filter == "approvals") "awaiting_approval" else "idle").put("pendingQuestionCount", if (filter == "questions") 1 else 0)
                .put("unread", filter == "unread").put("revision", "1").put("titleRevision", "1")
        }
        private fun listener() = object : WebSocketListener() {
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(code, reason) }
            override fun onMessage(webSocket: WebSocket, text: String) {
                val frame = JSONObject(text)
                val p = frame.getJSONObject("params")
                val result = when (frame.getString("method")) {
                    "initialize" -> JSONObject().put("serviceId", service).put("profileId", "profile").put("dataGeneration", "generation")
                        .put("serviceInstanceId", "instance").put("deviceId", "device").put("connectionId", "c-${connections.incrementAndGet()}")
                        .put("clientSessionId", "session").put("protocol", JSONObject().put("major", 1).put("minor", 1)).put("phase", "ready")
                        .put("serverTime", Instant.now().toString()).put("limits", limits).put("capabilities", JSONArray(listOfNotNull("service.info", "workbench.listTasks", "attention.list", "spaces.list".takeIf { space != null }, "conversations.search".takeIf { taskRows != null })))
                    "service.info" -> JSONObject().put("name", if (taskRows == null) "Fixture workstation" else "书房工作站")
                    "spaces.list" -> JSONObject().put("items", JSONArray(listOfNotNull(space))).put("nextCursor", JSONObject.NULL)
                    "sync.subscribe" -> {
                        val topic = p.getString("topic"); topics.add(topic)
                        val items = if (topic == "taskAttention") {
                            attentionId = p.getString("subscriptionId"); channel = webSocket
                            JSONArray((if (reconnected) listOf("baseline", "two", "three") else listOf("baseline")).map(::question))
                        } else if (topic.startsWith("conversation:") && conversationRecords != null) JSONArray(conversationRecords) else {
                            overviewId = p.getString("subscriptionId")
                            val counts = taskRows?.let { rows ->
                                val scoped = space?.takeIf { topic.startsWith("workbenchOverview:space:") }?.getString("id")
                                JSONObject().put("all", rows.count { scoped == null || it.optString("spaceId") == scoped }).put("approvals", 0)
                                    .put("questions", 0).put("unread", 0).put("marked", 0).also { if (scoped != null) it.put("spaceId", scoped) }
                            } ?: JSONObject().put("all", 51).put("approvals", 1).put("questions", 1).put("unread", 1).put("marked", 1)
                            JSONArray().put(counts)
                        }
                        JSONObject().put("mode", "snapshot").put("subscriptionId", p.getString("subscriptionId")).put("items", items)
                            .put("cursor", JSONObject().put("syncEpoch", "epoch").put("seq", "0")).put("complete", true).put("nextCursor", JSONObject.NULL)
                    }
                    "sync.ack" -> {
                        if (attentionId == p.getString("subscriptionId")) ready = true
                        if (overviewId == p.getString("subscriptionId")) overviewReady = true
                        JSONObject().put("acknowledged", true)
                    }
                    "sync.unsubscribe" -> JSONObject().put("unsubscribed", true)
                    "workbench.listTasks" -> {
                        val filter = p.getString("filter"); val cursor = p.optString("cursor", "first")
                        pages.add("$filter:${p.getInt("limit")}:$cursor")
                        val cached = taskRows
                        if (cached != null) JSONObject().put("items", JSONArray(cached.filter { !p.has("spaceId") || it.opt("spaceId") == p.opt("spaceId") })).put("nextCursor", JSONObject.NULL)
                        else {
                            val rows = when { filter != "all" -> 1..1; cursor == "first" -> 1..50; else -> 51..51 }
                            JSONObject().put("items", JSONArray(rows.map { task(filter, it) })).put("nextCursor", if (filter == "all" && cursor == "first") "after-50" else JSONObject.NULL)
                        }
                    }
                    else -> JSONObject().put("items", JSONArray()).put("nextCursor", JSONObject.NULL)
                }
                val reply = JSONObject().put("jsonrpc", "2.0").put("id", frame.getString("id")).put("result", result).toString()
                when {
                    conversationRecords != null && p.optString("topic").startsWith("conversation:") -> conversationReply = { webSocket.send(reply) }
                    taskRows != null && frame.getString("method") == "workbench.listTasks" -> pageReply = { webSocket.send(reply) }
                    taskRows == null && holdOverview && p.optString("topic") == "workbenchOverview" -> overviewReply = { webSocket.send(reply) }
                    else -> webSocket.send(reply)
                }
            }
        }
        override fun close() = server.close()
    }
}
