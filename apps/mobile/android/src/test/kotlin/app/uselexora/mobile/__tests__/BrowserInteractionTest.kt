package app.uselexora.mobile

import app.uselexora.mobile.network.ApprovalDocuments
import app.uselexora.mobile.protocol.ApprovalReview
import app.uselexora.mobile.protocol.BrowserAccount
import app.uselexora.mobile.protocol.BrowserInputMode
import app.uselexora.mobile.protocol.BrowserInteraction
import app.uselexora.mobile.protocol.BrowserPrivateReply
import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.protocol.ProtocolSchemas
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.time.Instant

class BrowserInteractionTest {
    init { TestMobileStrings.install() }
    private val now = Instant.parse("2026-01-01T00:00:00Z")
    private val id = "ce8af0b8-f641-42ba-9ef8-ed4a1912edc4"
    private val accountId = "859e9d6a-8c85-4f9c-bdf7-c04745266ff8"
    private val origin = "https://example.test:8443"
    private val schemas by lazy { ProtocolSchemas(JSONObject(File("build/generated/protocol/protocol-schema.json").readText())) }
    private fun certificate() = JSONObject().put("kind", "certificate").put("origin", origin)
        .put("error", "ERR_CERT_AUTHORITY_INVALID").put("fingerprint", "aB".repeat(32))
    private fun password() = JSONObject().put("kind", "password").put("requestId", id).put("origin", origin).put("privateMode", false)
    private fun approval(interaction: JSONObject, vararg allowed: String, edit: (JSONObject) -> Unit = {}): JSONObject {
        val body = JSONObject().put("kind", "browser").put("toolName", "lexora_browser_act").put("arguments", JSONObject())
            .put("browserInteraction", interaction).also(edit)
        val review = JSONObject().put("contentVersion", 1).put("complete", true).put("persistentEffect", false).put("localManagementRequired", false)
            .put("reviewVersion", "b".repeat(64)).put("allowedDecisions", JSONArray(listOf("denied") + allowed)).put("expiresAt", now.plusSeconds(60).toString())
            .put("document", JSONObject().put("format", "json").put("text", body.toString()))
        return JSONObject().put("kind", "browser").put("id", id).put("runId", "run").put("status", "pending").put("review", review)
    }

    @Test fun certificateOnlyOffersTemporaryTrustAndDenial() {
        val item = approval(certificate(), "approved", "approved_for_operation", "approved_for_source", "approved_for_turn", "approved_persistently")
        assertEquals(listOf("denied", "approved"), ApprovalReview.decisions(item, now))
        assertNull(ApprovalReview.privateRequest(item, now))
        val interaction = ApprovalReview.browserInteraction(item) as BrowserInteraction.Certificate
        val sections = ApprovalReview.sections(item)
        assertTrue(sections.contains("网站来源" to origin))
        assertTrue(sections.contains("证书错误" to interaction.error))
        assertTrue(sections.contains("证书指纹" to interaction.fingerprint))
        assertEquals("临时信任此证书（最长 1 小时）", ApprovalReview.decisionLabel("approved", interaction))
        item.put("status", "approved").put("resolution", "approved")
        assertFalse(ApprovalReview.sections(item).any { it.second.contains("仅本次允许") })
        assertTrue(ApprovalReview.decisions(item, now).isEmpty())
    }

    @Test fun privatePasswordsNeverUseOrdinaryApprovalAndMustMatchTheirLiveReview() {
        val item = approval(password())
        assertEquals(listOf("denied"), ApprovalReview.decisions(item, now))
        assertEquals(id, ApprovalReview.privateRequest(item, now)!!.approvalId)
        assertFalse(ApprovalReview.sections(item).any { it.second.contains(id) })
        val conflicting = approval(password(), "approved", "approved_for_turn")
        assertEquals(listOf("denied"), ApprovalReview.decisions(conflicting, now))
        assertNull(ApprovalReview.privateRequest(conflicting, now))
        assertNull(ApprovalReview.privateRequest(approval(password().put("requestId", accountId)), now))
        assertNull(ApprovalReview.privateRequest(item, now.plusSeconds(60)))
        assertNull(ApprovalReview.privateRequest(approval(password()).put("status", "approved"), now))
        for ((field, value) in listOf("complete" to false, "persistentEffect" to true, "localManagementRequired" to true, "reviewVersion" to "")) {
            val invalid = approval(password())
            invalid.getJSONObject("review").put(field, value)
            assertNull(ApprovalReview.privateRequest(invalid, now))
        }
        val changed = approval(password().put("origin", "https://another.test"))
        assertThrows(ProtocolFailure::class.java) { ApprovalDocuments.attach(changed, item) }
    }

    @Test fun malformedOrUnknownBrowserFieldsCannotBecomeAnActionableReview() {
        val invalid = listOf(
            certificate().put("error", "UNKNOWN"), certificate().put("fingerprint", "ab:cd"), certificate().put("origin", "http://example.test"),
            certificate().put("extra", true), password().put("privateMode", "false"), password().put("requestId", "1-2-3-4-5"),
            password().put("certificate", certificate().put("origin", "https://another.test")), password().put("certificate", JSONObject.NULL),
            password().put("kind", "future"), password().put("origin", "https://user@example.test"), password().put("origin", "$origin/path"),
            password().put("origin", "file://"), password().put("unexpected", "hidden-fixture"),
            password().put("mode", "future"), password().put("mode", JSONObject.NULL), password().put("mode", 1),
            password().put("submit", "true"), password().put("submit", 0), password().put("submit", JSONObject.NULL),
            password().put("allowReuse", "false"), password().put("allowReuse", JSONObject.NULL), password().put("allowReuse", true),
            password().put("mode", "otp").put("allowReuse", true), password().put("mode", "password").put("allowReuse", true),
            password().put("mode", "login").put("allowReuse", true).put("origin", "http://example.test"),
            password().put("mode", "login").put("allowReuse", true).put("certificate", certificate()),
            password().put("mode", "login").put("allowReuse", true).put("privateMode", true),
        )
        for (payload in invalid) {
            val item = approval(payload, "approved")
            assertEquals(listOf("denied"), ApprovalReview.decisions(item, now))
            assertNull(ApprovalReview.privateRequest(approval(payload), now))
            assertFalse(ApprovalReview.sections(item).any { it.second.contains("hidden-fixture") })
        }
        for (field in listOf("browser", "futureScope", "arguments")) {
            val item = approval(certificate(), "approved") { it.put(field, JSONObject().put("unexpected", true)) }
            assertEquals(listOf("denied"), ApprovalReview.decisions(item, now))
        }
        val ordinary = approval(certificate(), "approved", "approved_for_turn") {
            it.remove("browserInteraction")
            it.put("arguments", JSONObject().put("action", JSONObject().put("kind", "click").put("ref", "e1")))
            it.put("browser", JSONObject().put("action", "click").put("origin", origin).put("risk", "interaction")
                .put("targetName", "Next").put("targetRole", "button").put("documentRevision", 1)
                .put("key", JSONObject.NULL).put("effect", JSONObject.NULL))
        }
        assertEquals(listOf("denied", "approved", "approved_for_turn"), ApprovalReview.decisions(ordinary, now))
    }

    @Test fun accountLookupAndAccountReplyRequireHttpsWithoutAnExceptionOrPrivateMode() {
        val account = BrowserAccount(accountId, "synthetic")
        val response = JSONObject().put("accounts", JSONArray().put(JSONObject().put("id", accountId).put("username", account.username)))
        for (request in listOf(password().put("privateMode", true), password().put("origin", "http://example.test"), password().put("certificate", certificate()))) {
            val target = ApprovalReview.privateRequest(approval(request), now)!!
            assertFalse(target.interaction.allowsAccounts)
            assertThrows(IllegalArgumentException::class.java) { target.accounts(response) }
            assertThrows(IllegalArgumentException::class.java) { target.params(BrowserPrivateReply.Account(account)) }
            assertEquals("password", target.params(BrowserPrivateReply.Password("sample")).getJSONObject("reply").getString("kind"))
        }
        val target = ApprovalReview.privateRequest(approval(password()), now)!!
        assertTrue(target.interaction.allowsAccounts)
        assertEquals(account.username, target.accounts(response).single().username)
        response.getJSONArray("accounts").put(response.getJSONArray("accounts").get(0))
        assertThrows(ProtocolFailure::class.java) { target.accounts(response) }
    }

    @Test fun privatePayloadsMatchExportedNonCommandMethodsAndPreservePasswordExactly() {
        val methods = schemas.document.getJSONObject("methods")
        val target = ApprovalReview.privateRequest(approval(password().put("sessionId", accountId)), now)!!
        assertFalse(methods.getJSONObject("browser.privateAccounts").getBoolean("command"))
        assertFalse(methods.getJSONObject("browser.respondPrivate").getBoolean("command"))
        assertTrue(schemas.request("browser.privateAccounts", target.reference()))
        assertEquals(BrowserInputMode.Password, target.interaction.mode)
        val account = target.params(BrowserPrivateReply.Account(BrowserAccount(accountId, "synthetic")))
        assertEquals(setOf("kind", "id"), account.getJSONObject("reply").keys().asSequence().toSet())
        assertTrue(schemas.request("browser.respondPrivate", account))
        assertEquals(accountId, account.getJSONObject("reply").getString("id"))
        assertFalse(account.toString().contains("synthetic"))
        for (value in listOf(" ", "  synthetic\uD83D\uDE00  ", "a".repeat(4096))) {
            val params = target.params(BrowserPrivateReply.Password(value))
            assertEquals(setOf("kind", "password"), params.getJSONObject("reply").keys().asSequence().toSet())
            assertTrue(schemas.request("browser.respondPrivate", params))
            assertFalse(schemas.request("approvals.resolve", params))
            assertEquals(value, params.getJSONObject("reply").getString("password"))
        }
        for (value in listOf("", "a".repeat(4097), "a\nb", "a\r")) {
            assertThrows(IllegalArgumentException::class.java) { target.params(BrowserPrivateReply.Password(value)) }
        }
        assertTrue(schemas.response("browser.respondPrivate", JSONObject().put("accepted", false)))
        assertFalse(schemas.response("browser.respondPrivate", JSONObject().put("accepted", true).put("password", "synthetic")))
    }

    @Test fun onlyMatchingPrivateInputAndExplicitFormConsentCanAnswerTheReviewedRequest() {
        fun reply(mode: BrowserInputMode, submit: Boolean) = when (mode) {
            BrowserInputMode.Login -> BrowserPrivateReply.Login("fixture", "sample", submit)
            BrowserInputMode.Password -> BrowserPrivateReply.Password("sample", submit)
            BrowserInputMode.Otp -> BrowserPrivateReply.Otp("000012", submit)
        }
        for (mode in BrowserInputMode.entries) for (submit in listOf(false, true)) {
            val item = approval(password().put("mode", mode.kind).put("submit", submit))
            val request = ApprovalReview.privateRequest(item, now)!!
            assertEquals(listOf("denied"), ApprovalReview.decisions(item, now))
            val action = ApprovalReview.sections(item).single { it.first == "登录表单" }.second
            assertTrue(action.contains(when (mode) {
                BrowserInputMode.Login -> "账号和密码"
                BrowserInputMode.Password -> "密码"
                BrowserInputMode.Otp -> "验证码"
            }))
            assertTrue(action.endsWith(if (submit) "并提交" else "不提交表单"))
            val params = request.params(reply(mode, submit))
            val response = params.getJSONObject("reply")
            assertEquals(mode.kind, response.getString("kind"))
            assertEquals(if (submit) true else null, response.opt("submit"))
            assertFalse(response.has("reuse"))
            assertTrue(schemas.request("browser.respondPrivate", params))
            assertFalse(schemas.request("approvals.resolve", params))
            assertThrows(IllegalArgumentException::class.java) { request.params(reply(mode, !submit)) }
            for (wrong in BrowserInputMode.entries.filterNot { it == mode }) {
                assertThrows(IllegalArgumentException::class.java) { request.params(reply(wrong, submit)) }
            }
            val changed = approval(password().put("mode", mode.kind).put("submit", !submit))
            assertThrows(ProtocolFailure::class.java) { ApprovalDocuments.attach(changed, item) }
        }
    }

    @Test fun loginTrimsOnlyTheUsernameAndRejectsInvalidOrMultilineInput() {
        val request = ApprovalReview.privateRequest(approval(password().put("mode", "login")), now)!!
        val name = "x".repeat(320)
        val secret = "  sample  "
        val params = request.params(BrowserPrivateReply.Login("\uFEFF $name \u00a0", secret))
        val reply = params.getJSONObject("reply")
        assertEquals(setOf("kind", "username", "password"), reply.keys().asSequence().toSet())
        assertEquals(name, reply.getString("username"))
        assertEquals(secret, reply.getString("password"))
        assertTrue(schemas.request("browser.respondPrivate", params))
        for (value in listOf("", "   ", "\uFEFF", "${name}x", "\rtest", "name\n")) {
            assertThrows(IllegalArgumentException::class.java) { request.params(BrowserPrivateReply.Login(value, secret)) }
        }
        for (value in listOf("", "x".repeat(4097), "\nline", "line\r")) {
            assertThrows(IllegalArgumentException::class.java) { request.params(BrowserPrivateReply.Login(name, value)) }
        }
    }

    @Test fun otpIsOneExactFieldWithNoSavedAccountRoute() {
        val request = ApprovalReview.privateRequest(approval(password().put("mode", "otp")), now)!!
        assertFalse(request.interaction.allowsAccounts)
        assertThrows(IllegalArgumentException::class.java) { request.accounts(JSONObject().put("accounts", JSONArray())) }
        assertThrows(IllegalArgumentException::class.java) { request.params(BrowserPrivateReply.Account(BrowserAccount(accountId, "fixture"))) }
        for (code in listOf(" 0012 A ", "0".repeat(128))) {
            val params = request.params(BrowserPrivateReply.Otp(code))
            val reply = params.getJSONObject("reply")
            assertEquals(setOf("kind", "code"), reply.keys().asSequence().toSet())
            assertEquals(code, reply.getString("code"))
            assertTrue(schemas.request("browser.respondPrivate", params))
            reply.put("password", "sample")
            assertFalse(schemas.request("browser.respondPrivate", params))
        }
        for (code in listOf("", "0".repeat(129), "a\nb", "a\rb", "a\n")) {
            assertThrows(IllegalArgumentException::class.java) { request.params(BrowserPrivateReply.Otp(code)) }
        }
    }

    @Test fun savedAccountRepliesRequireSeparateSubmissionAndReuseConsentAndSendOnlyTheReference() {
        val account = BrowserAccount(accountId, "fixture")
        for (submit in listOf(false, true)) {
            val login = password().put("mode", "login").put("submit", submit).put("allowReuse", true)
            val request = ApprovalReview.privateRequest(approval(login), now)!!
            for (reuse in listOf(false, true)) {
                val params = request.params(BrowserPrivateReply.Account(account, reuse, submit))
                val reply = params.getJSONObject("reply")
                assertEquals("login", reply.getString("mode"))
                assertEquals(accountId, reply.getString("id"))
                assertEquals(if (submit) true else null, reply.opt("submit"))
                assertEquals(if (reuse) true else null, reply.opt("reuse"))
                assertFalse(params.toString().contains(account.username))
                assertTrue(schemas.request("browser.respondPrivate", params))
                assertFalse(schemas.request("approvals.resolve", params))
                assertThrows(IllegalArgumentException::class.java) { request.params(BrowserPrivateReply.Account(account, reuse, !submit)) }
            }
            val password = ApprovalReview.privateRequest(approval(password().put("mode", "password").put("submit", submit)), now)!!
            val accountOnly = password.params(BrowserPrivateReply.Account(account, submit = submit))
            assertTrue(schemas.request("browser.respondPrivate", accountOnly))
            assertFalse(accountOnly.getJSONObject("reply").has("mode"))
            val once = ApprovalReview.privateRequest(approval(login.put("allowReuse", false)), now)!!
            for (target in listOf(once, password)) {
                assertThrows(IllegalArgumentException::class.java) { target.params(BrowserPrivateReply.Account(account, true, submit)) }
                assertThrows(IllegalArgumentException::class.java) { target.params(BrowserPrivateReply.Account(BrowserAccount("invalid", "fixture"), submit = submit)) }
            }
        }
    }
}
