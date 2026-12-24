package app.uselexora.mobile

import android.content.Intent
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import app.uselexora.mobile.network.MobileConnection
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
class DesktopBrowserInstrumentedTest {
    private val driver = MobileUiTestDriver
    private val automation get() = InstrumentationRegistry.getInstrumentation().uiAutomation
    private val password = "网站密码（此手机不保存）"
    private val consent = "同意提交此网站的登录表单"
    private val submit = "填入并提交"

    // The shared timeout diagnostic saves the accessibility tree, including editable account text.
    private fun await(stage: String, timeout: Long = 15000, condition: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + timeout
        while (!condition()) {
            if (SystemClock.uptimeMillis() >= deadline) fail("Android private review: $stage")
            SystemClock.sleep(50)
        }
    }

    private fun control(label: String, editor: Boolean = false, enabled: Boolean? = null): AccessibilityNodeInfo {
        var found: AccessibilityNodeInfo? = null
        var lastScroll = 0L
        var forward = true
        await("$label (editor=$editor, enabled=$enabled)") {
            val pending = ArrayDeque<AccessibilityNodeInfo>()
            automation.rootInActiveWindow?.let(pending::addLast)
            var scroll: AccessibilityNodeInfo? = null
            while (pending.isNotEmpty()) {
                val node = pending.removeFirst()
                if (node.isVisibleToUser) {
                    if (node.isScrollable && scroll == null) scroll = node
                    if (node.isEditable == editor && (node.contentDescription?.toString() == label || node.text?.toString() == label)) {
                        var target = node
                        while (!editor && !target.isClickable && target.isEnabled) target = target.parent ?: break
                        if (enabled != null && target.isEnabled != enabled) return@await false
                        found = target
                        return@await true
                    }
                }
                repeat(node.childCount) { node.getChild(it)?.let(pending::addLast) }
            }
            val now = SystemClock.uptimeMillis()
            if (scroll != null && now - lastScroll >= 200) {
                val action = if (forward) AccessibilityNodeInfo.ACTION_SCROLL_FORWARD else AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD
                if (!scroll.performAction(action)) forward = !forward
                lastScroll = now
            }
            false
        }
        return found!!
    }

    private fun click(label: String) {
        val target = control(label, enabled = true)
        assertTrue("Could not activate $label", target.isClickable && target.performAction(AccessibilityNodeInfo.ACTION_CLICK))
    }

    private fun enter(label: String, value: String) {
        val field = control(label, editor = true, enabled = true)
        assertEquals(label != "账号", field.isPassword)
        assertTrue("Private editor was not cleared: $label", field.text.isNullOrEmpty())
        assertTrue("Could not edit $label", field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value)
        }))
    }

    private fun consentToSubmit() {
        val checkbox = control(consent, enabled = true)
        assertTrue(checkbox.isCheckable && !checkbox.isChecked)
        assertFalse(control(submit).isEnabled)
        click(consent)
        control(submit, enabled = true)
        assertTrue(control(consent).isChecked)
    }

    @Test fun approveCertificateAndFillBackgroundTabWithoutQueuingThePassword() {
        val argument = InstrumentationRegistry.getArguments().getString("desktopBrowserToken")
        assumeTrue(argument?.matches(Regex("[a-f0-9-]{36}")) == true)
        val token = requireNotNull(argument)
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val stage = File(context.filesDir, "browser-$token.stage")
        val config = JSONObject(ParcelFileDescriptor.AutoCloseInputStream(automation.executeShellCommand("cat /data/local/tmp/lexora-browser-$token.json")).bufferedReader().use { it.readText() })
        val schemas = ProtocolSchemas(JSONObject(context.assets.open("protocol-schema.json").bufferedReader().use { it.readText() }))
        assertFalse(schemas.document.getJSONObject("methods").getJSONObject("browser.respondPrivate").getBoolean("command"))
        val connection = MobileConnection(context, schemas, BuildConfig.VERSION_NAME)
        connection.pair(config.getJSONObject("pairing").toString())
        var client = connection.connect()!!
        val partition = client.identity!!.partition
        val task = client.call("conversations.get", JSONObject().put("conversationId", config.getString("conversationId")))
        val code = "0" + token.filter { it.isDigit() }.padEnd(7, '0').take(7)
        fun sample(id: String) = "mobile-$id-$token"
        val secrets = listOf("background", "pending", "account", "password", "member", "pass").map(::sample) + code
        fun assertPrivate(text: String) = assertFalse("Private input left the private response channel", secrets.any { text.contains(it) })
        fun checkStorage(store: LocalStore, certificate: String, cancelled: String? = null, batch: String? = null) {
            for (item in store.outbox(partition)) {
                assertFalse(item.method.startsWith("browser."))
                assertPrivate(item.envelope.toString())
                assertPrivate(item.receipt.toString())
                assertPrivate(item.localEffect.toString())
                if (item.method == "approvals.resolve") {
                    val intent = item.envelope.getJSONObject("intent")
                    val id = intent.getString("approvalId")
                    assertEquals(when (id) {
                        certificate, batch -> "approved"
                        cancelled -> "denied"
                        else -> error("Unexpected browser command")
                    }, intent.getString("decision"))
                }
            }
            val db = store.readableDatabase.path
            for (file in listOf(File(db), File("$db-wal"))) {
                if (file.isFile) assertPrivate(file.readText(Charsets.ISO_8859_1))
            }
        }
        fun pendingApproval(label: String): JSONObject {
            lateinit var approval: JSONObject
            await("pending $label", 30000) {
                val items = client.call("approvals.list", JSONObject().put("conversationId", task.getString("id")).put("status", "pending")).getJSONArray("items")
                val browser = (0 until items.length()).map { items.getJSONObject(it) }.singleOrNull { it.optString("kind") == "browser" } ?: return@await false
                approval = client.call("approvals.get", JSONObject().put("approvalId", browser.getString("id")))
                approval.getString("status") == "pending"
            }
            assertPrivate(approval.toString())
            return approval
        }
        fun review(mode: String, submitForm: Boolean = false, certificateSite: Boolean = false): JSONObject {
            val approval = pendingApproval("$mode, submit=$submitForm")
            val review = approval.getJSONObject("review")
            val interaction = JSONObject(review.getJSONObject("document").getString("text")).getJSONObject("browserInteraction")
            assertEquals(if (mode == "certificate") "certificate" else "password", interaction.getString("kind"))
            assertEquals(config.getString(if (certificateSite) "origin" else "loginOrigin"), interaction.getString("origin"))
            assertFalse(interaction.has("sessionId"))
            if (certificateSite) {
                val certificate = interaction.optJSONObject("certificate") ?: interaction
                assertEquals(config.getString("fingerprint"), certificate.getString("fingerprint"))
            } else assertFalse(interaction.has("certificate"))
            if (mode != "certificate") {
                assertEquals(mode, interaction.optString("mode", "password"))
                assertEquals(submitForm, interaction.optBoolean("submit"))
                assertFalse(interaction.optBoolean("allowReuse"))
                assertEquals(approval.getString("id"), interaction.getString("requestId"))
                assertEquals("[\"denied\"]", review.getJSONArray("allowedDecisions").toString())
            }
            driver.clickTag("review-approval")
            if (mode != "certificate") {
                await("$mode origin warning and cancel") {
                    driver.contains(if (certificateSite) "证书例外" else "HTTP") && driver.visibleText("取消请求")
                }
                assertFalse(driver.contains("仅本次允许"))
                assertFalse(driver.contains("查看已保存的账号"))
            }
            return approval
        }
        fun resolved(approval: JSONObject, status: String = "approved") {
            val target = JSONObject().put("approvalId", approval.getString("id"))
            await("$status decision") { client.call("approvals.get", target).getString("status") == status }
            val decision = client.call("approvals.getDecision", target)
            assertPrivate(decision.toString())
            assertTrue(decision.getJSONObject("actor").getBoolean("current"))
        }
        fun fill(approval: JSONObject, button: String) {
            if (button != submit) {
                control(button, enabled = true)
                assertFalse(driver.visibleText(consent))
                assertFalse(driver.visibleText(submit))
            }
            assertFalse(driver.contains("查看已保存的账号"))
            click(button)
            resolved(approval)
            await("$button delivered") { !driver.visibleText(button) && driver.contains("私密响应已被接收") }
            click("关闭")
            await("review dismissed") { !driver.visibleText("技术详情") }
        }
        fun rejectLate(approval: JSONObject, reply: JSONObject) {
            val params = JSONObject().put("approvalId", approval.getString("id")).put("runId", approval.getString("runId"))
                .put("reviewVersion", approval.getJSONObject("review").getString("reviewVersion")).put("reply", reply)
            assertFalse("Late private response accepted", client.call("browser.respondPrivate", params).getBoolean("accepted"))
        }
        try {
            LocalStore(context).use { store ->
                ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use {
                    driver.awaitConnected()
                    driver.openTask(task.getString("title"))
                    val certificate = review("certificate", certificateSite = true)
                    await("certificate warning") { driver.contains("同一标签页") }
                    click("临时信任此证书（最长 1 小时）")
                    resolved(certificate)
                    val certificateId = certificate.getString("id")
                    val background = review("password", certificateSite = true)
                    enter(password, sample("background"))
                    fill(background, "填入密码")

                    val pending = review("password", submitForm = true)
                    enter(password, sample("pending"))
                    consentToSubmit()
                    stage.writeText("editing")
                    await("disconnect closed private review", 30000) {
                        driver.existsTag("header-reconnect-line") && !driver.visibleText("取消请求") && !driver.visibleText(submit)
                    }
                    checkStorage(store, certificateId)
                    client.close()
                    stage.writeText("offline")
                    await("approval recovered", 30000) { !driver.existsTag("header-reconnect-line") && driver.existsTag("review-approval") }
                    client = connection.connect()!!
                    assertTrue(client.identity!!.partition == partition)
                    val reopened = review("password", submitForm = true)
                    assertEquals(pending.getString("id"), reopened.getString("id"))
                    assertEquals(pending.getJSONObject("review").getString("reviewVersion"), reopened.getJSONObject("review").getString("reviewVersion"))
                    enter(password, sample("pending"))
                    assertFalse(control(consent).isChecked)
                    assertFalse(control(submit).isEnabled)
                    click("取消请求")
                    resolved(pending, "denied")
                    rejectLate(pending, JSONObject().put("kind", "password").put("password", sample("pending")).put("submit", true))

                    val pair = review("login")
                    enter("账号", sample("account"))
                    enter(password, sample("password"))
                    fill(pair, "填入账号和密码")
                    val otp = review("otp")
                    enter("验证码（此手机不保存）", code)
                    fill(otp, "填入验证码")
                    val login = review("login", submitForm = true)
                    enter("账号", sample("member"))
                    enter(password, sample("pass"))
                    consentToSubmit()
                    click(consent)
                    control(submit, enabled = false)
                    consentToSubmit()
                    fill(login, submit)
                    rejectLate(login, JSONObject().put("kind", "login").put("username", sample("member")).put("password", sample("pass")).put("submit", true))
                    val batch = pendingApproval("batch")
                    val document = JSONObject(batch.getJSONObject("review").getJSONObject("document").getString("text"))
                    val browser = document.getJSONObject("browser")
                    assertEquals("batch", browser.getString("action"))
                    assertEquals(config.getString("loginOrigin"), browser.getString("origin"))
                    driver.clickTag("review-approval")
                    control("批量填写表单")
                    control("City\nDistrict")
                    assertFalse(driver.contains("Draft city") || driver.contains("Draft district"))
                    click("仅本次允许")
                    resolved(batch)
                    checkStorage(store, certificateId, pending.getString("id"), batch.getString("id"))
                }
            }
        } finally {
            stage.delete()
            client.close()
            connection.description()?.let { connection.logout(it) }
        }
    }
}
