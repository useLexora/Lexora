package app.uselexora.mobile

import app.uselexora.mobile.i18n.MobileStrings
import app.uselexora.mobile.protocol.ApprovalReview
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Test
import java.time.Instant

class BrowserActionReviewTest {
    init { TestMobileStrings.install() }
    @After fun resetLanguage() { MobileStrings.language = "zh" }
    private val now = Instant.parse("2035-01-01T00:00:00Z")
    private val origin = "https://example.test:8443"
    private val allowed = listOf("denied", "approved", "approved_for_operation", "approved_for_source", "approved_for_turn")

    private fun approval(
        kind: String,
        input: JSONObject = JSONObject(),
        intent: JSONObject? = null,
        change: (JSONObject) -> Unit = {},
    ): JSONObject {
        val browser = JSONObject().put("action", kind).put("origin", origin).put("risk", "interaction").put("effect", JSONObject.NULL)
            .put("documentRevision", 3).put("key", input.opt("key") ?: JSONObject.NULL).put("targetName", "Page label").put("targetRole", "button")
        if (intent != null) browser.put("intent", intent.put("kind", kind))
        val args = JSONObject().put("tabId", "t0123456789ab")
        if (kind == "claim") args.put("action", "claim") else args.put("action", input.put("kind", kind))
        val tool = if (kind == "claim") "lexora_browser_task_tabs" else "lexora_browser_act"
        val body = JSONObject().put("kind", "browser").put("toolName", tool).put("arguments", args).put("browser", browser).put("cwd", "/workspace").also(change)
        val review = JSONObject().put("contentVersion", 1).put("complete", true).put("persistentEffect", false).put("localManagementRequired", false)
            .put("allowedDecisions", JSONArray(allowed + "approved_persistently")).put("expiresAt", now.plusSeconds(60).toString())
            .put("document", JSONObject().put("format", "json").put("text", body.toString()))
        return JSONObject().put("kind", "browser").put("status", "pending").put("review", review)
    }

    private fun sections(item: JSONObject, language: String = "zh"): Map<String, String> {
        MobileStrings.language = language
        assertEquals(allowed, ApprovalReview.decisions(item, now))
        assertNull(ApprovalReview.privateRequest(item, now))
        return ApprovalReview.sections(item).toMap()
    }

    @Test fun uploadsListEveryFullPathAndDownloadsIdentifyTheWorkspace() {
        val paths = listOf("/workspace/a/report.txt", "/workspace/${"folder/".repeat(100)}report.txt", "C:\\Archive\\report.txt")
        val item = approval("upload", JSONObject().put("ref", "e3").put("paths", JSONArray(paths)), JSONObject().put("paths", JSONArray(paths)))
        val zh = sections(item)
        assertEquals(origin, zh["网站来源"])
        assertEquals("向网站上传文件", zh["触发方式"])
        assertEquals(paths.joinToString("\n"), zh["选择后即可发送的文件"])
        assertEquals("Page label", zh["页面标识"])
        assertEquals("button", zh["元素类型"])
        assertFalse(zh.containsKey("操作参数"))
        val en = sections(item, "en")
        assertEquals(paths.joinToString("\n"), en["Files the site can receive immediately"])
        assertEquals("Upload files to the site", en["Trigger"])
        val download = approval("download", JSONObject().put("ref", "e5"))
        assertEquals("下载文件到工作区", sections(download)["触发方式"])
        assertEquals("Download a file to the workspace", sections(download, "en")["Trigger"])
        assertEquals("/workspace", sections(download)["工作目录"])
    }

    @Test fun batchShowsAllFieldNamesInOrderButNeverTheValuesOrFirstFieldTwice() {
        val names = List(8) { "Field ${it + 1}" }
        val actions = JSONArray()
        names.indices.forEach { index ->
            val input = JSONObject().put("ref", "e${index + 1}")
            if (index == 1) input.put("kind", "select").put("values", JSONArray(listOf("hidden-option")))
            else input.put("kind", "fill").put("text", "hidden-entry-$index")
            actions.put(input)
        }
        val item = approval("batch", JSONObject().put("actions", actions), JSONObject().put("fields", JSONArray(names)))
        val zh = sections(item)
        assertEquals(names.joinToString("\n"), zh["将填写的字段"])
        assertFalse(zh.containsKey("页面标识"))
        assertFalse(zh.containsKey("元素类型"))
        val en = sections(item, "en")
        assertEquals(names.joinToString("\n"), en["Fields to fill"])
        for (details in listOf(zh, en)) assertFalse(details.values.any { it.contains("hidden-") || it.contains("Page label") })
        val fill = approval("fill", JSONObject().put("ref", "e1").put("text", "hidden-entry"))
        assertFalse(sections(fill).values.any { it.contains("hidden-entry") })
    }

    @Test fun exactChoicesShortcutsAndSubmissionIntentAreVisibleInBothLanguages() {
        fun check(item: JSONObject, zh: String, en: String) {
            assertEquals(zh, sections(item)["触发方式"])
            assertEquals(en, sections(item, "en")["Trigger"])
        }
        for (yes in listOf(true, false)) {
            val checkbox = approval("setChecked", JSONObject().put("ref", "e1").put("checked", yes), JSONObject().put("checked", yes))
            check(checkbox, if (yes) "勾选" else "取消勾选", if (yes) "Check" else "Uncheck")
            val dialog = approval("dialog", JSONObject().put("accept", yes), JSONObject().put("accept", yes))
            check(dialog, if (yes) "确认网页对话框" else "关闭网页对话框（不确认）", if (yes) "Accept the page dialog" else "Dismiss the page dialog without accepting")
            val input = JSONObject().put("ref", "e1").put("usernameRef", "e2")
            if (yes) input.put("submitRef", "e3")
            val login = approval("authenticate", input, JSONObject().put("submit", yes))
            check(login, if (yes) "私密填写并提交登录表单" else "私密填写，不提交登录表单",
                if (yes) "Fill in sign-in details privately and submit the form" else "Fill in sign-in details privately without submitting")
        }
        val keys = JSONArray(listOf("Control", "Shift"))
        check(approval("press", JSONObject().put("ref", "e1").put("key", "z").put("modifiers", keys), JSONObject().put("modifiers", keys)), "按下 Control+Shift+z", "Press Control+Shift+z")
        check(approval("press", JSONObject().put("key", "Enter")), "按下 Enter", "Press Enter")
        check(approval("fillPassword", JSONObject().put("ref", "e2")), "请求你填写密码，不提交表单", "Ask you to fill in a password without submitting")
    }

    @Test fun pageLabelsNeverDetermineTheEffectAndNavigationShowsOnlyTheDestinationSite() {
        val claim = approval("claim") { it.getJSONObject("browser").put("targetName", "Delete account").put("targetRole", JSONObject.NULL) }
        assertEquals("接管你打开的标签页", sections(claim)["触发方式"])
        assertEquals("Delete account", sections(claim)["页面标识"])
        assertEquals("Interact with a web page", sections(claim, "en")["Effect"])
        val purchase = approval("click", JSONObject().put("ref", "e3")) { it.getJSONObject("browser").put("risk", "commit-like").put("effect", "purchase") }
        assertEquals("购买或支付", sections(purchase)["操作影响"])
        val unknown = approval("click", JSONObject().put("ref", "e3")) { it.getJSONObject("browser").put("risk", "unknown-commit-like") }
        assertEquals("The outcome is unclear", sections(unknown, "en")["Effect"])
        val navigation = approval("navigate", JSONObject().put("url", "https://target.test:4443/hidden-path?x=hidden-value"))
        val details = sections(navigation)
        assertEquals(origin, details["网站来源"])
        assertEquals("https://target.test:4443", details["目标网站"])
        assertFalse(details.values.any { it.contains("hidden-") })
        claim.put("status", "approved").put("resolution", "approved_for_turn")
        assertTrue(ApprovalReview.sections(claim).contains("处理结果" to "本轮全部允许"))
    }

    @Test fun missingUnknownOrConflictingDetailsOnlyAllowDenialAndNeverDumpArguments() {
        val invalid = listOf(
            approval("click") { it.put("browser", JSONObject()) },
            approval("click") { it.put("futureScope", "hidden-data") },
            approval("click") { it.put("browserInteraction", JSONObject().put("kind", "password")) },
            approval("click") { it.getJSONObject("browser").put("futureScope", "hidden-data") },
            approval("click") { it.getJSONObject("browser").put("origin", "$origin/hidden-data") },
            approval("click") { it.getJSONObject("browser").put("risk", "future") },
            approval("click") { it.getJSONObject("browser").put("effect", "purchase") },
            approval("click") { it.getJSONObject("browser").put("risk", "commit-like").put("effect", "future") },
            approval("click", JSONObject().put("futureScope", "hidden-data")),
            approval("unknown", JSONObject().put("text", "hidden-data")),
            approval("fill", JSONObject().put("text", "hidden-data")) { it.getJSONObject("browser").put("action", "click") },
            approval("setChecked", JSONObject().put("checked", false), JSONObject().put("checked", "false")),
            approval("dialog", JSONObject().put("accept", false), JSONObject().put("accept", true)),
            approval("authenticate", JSONObject().put("submitRef", "e3"), JSONObject().put("submit", false)),
            approval("authenticate", JSONObject(), JSONObject().put("submit", false).put("future", "hidden-data")),
            approval("press", JSONObject().put("key", "Enter"), JSONObject().put("modifiers", JSONArray(listOf("Future")))),
            approval("upload", JSONObject().put("paths", JSONArray(listOf("/hidden-data"))), JSONObject().put("paths", JSONArray(listOf("/other")))),
            approval("batch", JSONObject().put("actions", JSONArray().put(JSONObject().put("text", "hidden-data")))),
            approval("batch", JSONObject().put("actions", JSONArray()), JSONObject().put("fields", JSONArray(listOf("One")))),
        )
        for (item in invalid) {
            assertEquals(listOf("denied"), ApprovalReview.decisions(item, now))
            assertNull(ApprovalReview.privateRequest(item, now))
            val sections = ApprovalReview.sections(item)
            assertTrue(sections.any { it.first == "仅可拒绝" })
            assertFalse(sections.any { it.first == "操作参数" || it.second.contains("hidden-data") })
        }
    }
}
