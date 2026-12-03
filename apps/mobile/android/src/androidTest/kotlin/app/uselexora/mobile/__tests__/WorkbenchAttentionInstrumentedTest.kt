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
import app.uselexora.mobile.storage.SecretStore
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
                    "/v1/rpc" -> MockResponse().withWebSocketUpgrade(listener())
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
        private fun task(filter: String, i: Int): JSONObject {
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
                        .put("serverTime", Instant.now().toString()).put("limits", limits).put("capabilities", JSONArray(listOf("service.info", "workbench.listTasks", "attention.list")))
                    "service.info" -> JSONObject().put("name", "Fixture workstation")
                    "sync.subscribe" -> {
                        val topic = p.getString("topic"); topics.add(topic)
                        val items = if (topic == "taskAttention") {
                            attentionId = p.getString("subscriptionId"); channel = webSocket
                            JSONArray((if (reconnected) listOf("baseline", "two", "three") else listOf("baseline")).map(::question))
                        } else {
                            overviewId = p.getString("subscriptionId")
                            JSONArray().put(JSONObject().put("all", 51).put("approvals", 1).put("questions", 1).put("unread", 1).put("marked", 1))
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
                        val rows = when { filter != "all" -> 1..1; cursor == "first" -> 1..50; else -> 51..51 }
                        JSONObject().put("items", JSONArray(rows.map { task(filter, it) })).put("nextCursor", if (filter == "all" && cursor == "first") "after-50" else JSONObject.NULL)
                    }
                    else -> JSONObject().put("items", JSONArray()).put("nextCursor", JSONObject.NULL)
                }
                val reply = JSONObject().put("jsonrpc", "2.0").put("id", frame.getString("id")).put("result", result).toString()
                if (holdOverview && p.optString("topic") == "workbenchOverview") overviewReply = { webSocket.send(reply) } else webSocket.send(reply)
            }
        }
        override fun close() = server.close()
    }
}
