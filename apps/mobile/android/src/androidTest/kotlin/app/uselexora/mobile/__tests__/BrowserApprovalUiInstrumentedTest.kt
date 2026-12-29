package app.uselexora.mobile

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import app.uselexora.mobile.i18n.MobileStrings
import app.uselexora.mobile.protocol.BrowserAccount
import app.uselexora.mobile.protocol.BrowserInputMode
import app.uselexora.mobile.protocol.BrowserInteraction
import app.uselexora.mobile.protocol.BrowserPrivateReply
import app.uselexora.mobile.protocol.BrowserPrivateRequest
import app.uselexora.mobile.ui.ApprovalDialog
import app.uselexora.mobile.ui.BrowserPasswordInput
import app.uselexora.mobile.ui.LexoraTheme
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant
import java.util.concurrent.atomic.AtomicReference

@RunWith(AndroidJUnit4::class)
class BrowserApprovalUiInstrumentedTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    private var language = "zh"
    private val origin = "https://example.test"
    private val id = "ce8af0b8-f641-42ba-9ef8-ed4a1912edc4"
    private val account = BrowserAccount("859e9d6a-8c85-4f9c-bdf7-c04745266ff8", "fixture")

    @Before fun setup() { compose.runOnUiThread { language = MobileStrings.language; MobileStrings.language = "zh" } }
    @After fun restore() { compose.runOnUiThread { MobileStrings.language = language } }

    private fun savedLogin(submit: Boolean): AtomicReference<BrowserPrivateReply?> {
        val interaction = BrowserInteraction.Password(origin, id, false, null, BrowserInputMode.Login, submit, allowReuse = true)
        val request = BrowserPrivateRequest(id, "run", "b".repeat(64), interaction)
        val result = AtomicReference<BrowserPrivateReply?>(null)
        compose.setContent {
            LexoraTheme {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    BrowserPasswordInput(request, loadAccounts = { listOf(account) }, busy = false, isCurrent = { true }) { read, clear ->
                        result.set(read())
                        clear()
                    }
                }
            }
        }
        compose.onNodeWithText("查看已保存的账号").performScrollTo().performClick()
        return result
    }

    @Test fun automaticSubmissionRequiresSeparateConsentEvenWhenReuseIsChecked() {
        val result = savedLogin(submit = true)
        val consent = compose.onNodeWithText("同意提交此网站的登录表单")
        val reuse = compose.onNodeWithText("本轮允许自动填入所选账号和密码并提交")
        val saved = compose.onNodeWithText("填入并提交 · fixture")
        consent.assertIsOff()
        saved.assertIsNotEnabled()
        compose.onNodeWithText("填入并提交").assertIsNotEnabled()
        compose.onNodeWithText("本轮结束后自动停止", substring = true).performScrollTo().assertIsDisplayed()
        reuse.assertIsOff().performScrollTo().performClick()
        compose.onNodeWithText("设置 → 浏览器 → 已保存的密码", substring = true).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("停止自动填入", substring = true).assertExists()
        consent.assertIsOff()
        saved.assertIsNotEnabled()
        assertNull(result.get())
        consent.performScrollTo().performClick()
        saved.assertIsEnabled().performScrollTo().performClick()
        val reply = result.get() as BrowserPrivateReply.Account
        assertSame(account, reply.account)
        assertTrue(reply.submit)
        assertTrue(reply.reuse)
    }

    @Test fun selectingAnAccountDoesNotGrantReuseOrSubmitByDefault() {
        val result = savedLogin(submit = false)
        compose.onNodeWithText("同意提交此网站的登录表单").assertDoesNotExist()
        compose.onNodeWithText("本轮允许自动填入所选账号和密码").assertIsOff()
        compose.onNodeWithText("填入账号和密码").assertIsNotEnabled()
        compose.onNodeWithText("使用账号 fixture").performScrollTo().assertIsEnabled().performClick()
        val reply = result.get() as BrowserPrivateReply.Account
        assertFalse(reply.submit)
        assertFalse(reply.reuse)
    }

    @Test fun browserApprovalShowsAllEditedFieldNamesInsteadOfFormValues() {
        val now = Instant.parse("2035-01-01T00:00:00Z")
        val fields = listOf("First field", "Last field")
        val edits = fields.indices.map { JSONObject().put("kind", "fill").put("ref", "e${it + 1}").put("text", "hidden-entry-$it") }
        val args = JSONObject().put("action", JSONObject().put("kind", "batch").put("actions", JSONArray(edits)))
        val browser = JSONObject().put("action", "batch").put("origin", origin).put("risk", "interaction").put("effect", JSONObject.NULL)
            .put("documentRevision", 1).put("key", JSONObject.NULL).put("targetName", fields.first()).put("targetRole", "textbox")
            .put("intent", JSONObject().put("kind", "batch").put("fields", JSONArray(fields)))
        val body = JSONObject().put("kind", "browser").put("toolName", "lexora_browser_act").put("arguments", args).put("browser", browser)
        val review = JSONObject().put("contentVersion", 1).put("complete", true).put("persistentEffect", false).put("localManagementRequired", false)
            .put("expiresAt", now.plusSeconds(60).toString()).put("reviewVersion", "b".repeat(64))
            .put("allowedDecisions", JSONArray(listOf("denied", "approved", "approved_for_operation", "approved_for_source", "approved_for_turn")))
            .put("document", JSONObject().put("format", "json").put("text", body.toString()))
        val approval = JSONObject().put("summary", "Interact with a browser page").put("kind", "browser").put("id", id).put("runId", "run").put("status", "pending").put("review", review)
        val decision = AtomicReference<String?>(null)
        val activity = compose.activity
        val session = compose.runOnUiThread { ApprovalDialog.show(activity, approval, { now }, { decision.set(it) }) }
        try {
            compose.onNodeWithText(origin).performScrollTo().assertIsDisplayed()
            compose.onNodeWithText("批量填写表单").performScrollTo().assertIsDisplayed()
            compose.onNodeWithText(fields.joinToString("\n")).performScrollTo().assertIsDisplayed()
            compose.onNodeWithText("hidden-entry", substring = true).assertDoesNotExist()
            compose.onNodeWithText("操作参数").assertDoesNotExist()
            compose.onNodeWithText("仅本次允许").assertIsDisplayed()
            compose.onNodeWithText("本轮全部允许").assertDoesNotExist()
            MobileUiTestDriver.captureReview("browser-review.png")
            compose.onNodeWithText("更多允许方式").performClick()
            compose.onNodeWithText("本轮允许相同操作").assertIsDisplayed()
            compose.onNodeWithText("本轮全部允许").assertIsDisplayed()
            compose.onNodeWithText("适用于各工具", substring = true).assertIsDisplayed()
            MobileUiTestDriver.captureReview("browser-review-scopes.png")
            assertNull(decision.get())
            compose.onNodeWithText("本轮允许在此标签页操作该站").performClick()
            assertEquals("approved_for_source", decision.get())
        } finally {
            compose.runOnUiThread { session.close() }
        }
    }
}
