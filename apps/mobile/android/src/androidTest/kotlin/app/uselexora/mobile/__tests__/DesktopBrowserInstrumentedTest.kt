package app.uselexora.mobile

import android.content.Intent
import android.os.Bundle
import android.os.ParcelFileDescriptor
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

@RunWith(AndroidJUnit4::class)
class DesktopBrowserInstrumentedTest {
    @Test fun approveCertificateAndFillBackgroundTabWithoutQueuingThePassword() {
        val token = InstrumentationRegistry.getArguments().getString("desktopBrowserToken")
        assumeTrue(token?.matches(Regex("[a-f0-9-]{36}")) == true)
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val automation = instrumentation.uiAutomation
        val config = JSONObject(ParcelFileDescriptor.AutoCloseInputStream(automation.executeShellCommand("cat /data/local/tmp/lexora-browser-$token.json")).bufferedReader().use { it.readText() })
        val schemas = ProtocolSchemas(JSONObject(context.assets.open("protocol-schema.json").bufferedReader().use { it.readText() }))
        val connection = MobileConnection(context, schemas, BuildConfig.VERSION_NAME)
        connection.pair(config.getJSONObject("pairing").toString())
        val client = connection.connect()!!
        val partition = client.identity!!.partition
        val task = client.call("conversations.get", JSONObject().put("conversationId", config.getString("conversationId")))
        val driver = MobileUiTestDriver
        fun review(kind: String): String {
            lateinit var approval: JSONObject
            driver.waitUntil(30000) {
                val items = client.call("approvals.list", JSONObject().put("conversationId", task.getString("id")).put("status", "pending")).getJSONArray("items")
                if (items.length() != 1) return@waitUntil false
                approval = items.getJSONObject(0)
                true
            }
            val id = approval.getString("id")
            val document = client.call("approvals.get", JSONObject().put("approvalId", id)).getJSONObject("review").getJSONObject("document")
            val interaction = JSONObject(document.getString("text")).getJSONObject("browserInteraction")
            assertEquals(kind, interaction.getString("kind"))
            assertEquals(config.getString("origin"), interaction.getString("origin"))
            assertFalse(interaction.has("sessionId"))
            val certificate = interaction.optJSONObject("certificate") ?: interaction
            assertEquals(config.getString("fingerprint"), certificate.getString("fingerprint"))
            driver.clickTag("review-approval")
            return id
        }
        fun approved(id: String) {
            val target = JSONObject().put("approvalId", id)
            driver.waitUntil { client.call("approvals.get", target).getString("status") == "approved" }
            assertTrue(client.call("approvals.getDecision", target).getJSONObject("actor").getBoolean("current"))
        }
        try {
            LocalStore(context).use { store ->
                ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use {
                    driver.awaitConnected()
                    driver.openTask(task.getString("title"))
                    val certificate = review("certificate")
                    driver.waitUntil { driver.contains("同一标签页") }
                    driver.click("临时信任此证书（最长 1 小时）")
                    approved(certificate)
                    val password = review("password")
                    driver.waitUntil { driver.contains("证书例外") && driver.contains("取消请求") }
                    assertFalse(driver.contains("仅本次允许"))
                    driver.click("网站密码（此手机不保存）")
                    assertFalse(driver.contains("查看已保存的账号"))
                    driver.waitUntil {
                        val editor = automation.rootInActiveWindow?.findAccessibilityNodeInfosByText("网站密码")?.firstOrNull { it.isEditable && it.isPassword && it.isVisibleToUser }
                        editor?.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply {
                            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, "mobile-fixture-only-secret")
                        }) == true
                    }
                    driver.click("提交密码")
                    approved(password)
                    driver.waitUntil { !driver.contains("提交密码") }
                    val outbox = store.outbox(partition)
                    assertFalse(outbox.any { it.method.startsWith("browser.") || it.envelope.toString().contains("mobile-fixture-only-secret") })
                    assertFalse(outbox.any { it.method == "approvals.resolve" && it.envelope.getJSONObject("intent").getString("approvalId") == password })
                }
            }
        } finally {
            client.close()
            connection.description()?.let { connection.logout(it) }
        }
    }
}
