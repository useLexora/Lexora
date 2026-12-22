package app.uselexora.mobile

import app.uselexora.mobile.network.ApprovalDocuments
import app.uselexora.mobile.protocol.ApprovalReview
import app.uselexora.mobile.protocol.BrowserAccount
import app.uselexora.mobile.protocol.BrowserInteraction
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
        val ordinary = approval(certificate(), "approved", "approved_for_turn") { it.remove("browserInteraction"); it.put("browser", JSONObject()) }
        assertEquals(listOf("denied", "approved", "approved_for_turn"), ApprovalReview.decisions(ordinary, now))
    }

    @Test fun accountLookupAndAccountReplyRequireHttpsWithoutAnExceptionOrPrivateMode() {
        val account = BrowserAccount(accountId, "synthetic")
        val response = JSONObject().put("accounts", JSONArray().put(JSONObject().put("id", accountId).put("username", account.username)))
        for (request in listOf(password().put("privateMode", true), password().put("origin", "http://example.test"), password().put("certificate", certificate()))) {
            val target = ApprovalReview.privateRequest(approval(request), now)!!
            assertFalse(target.interaction.allowsAccounts)
            assertThrows(IllegalArgumentException::class.java) { target.accounts(response) }
            assertThrows(IllegalArgumentException::class.java) { target.accountParams(account) }
            assertEquals("password", target.passwordParams("sample").getJSONObject("reply").getString("kind"))
        }
        val target = ApprovalReview.privateRequest(approval(password()), now)!!
        assertTrue(target.interaction.allowsAccounts)
        assertEquals(account.username, target.accounts(response).single().username)
        response.getJSONArray("accounts").put(response.getJSONArray("accounts").get(0))
        assertThrows(ProtocolFailure::class.java) { target.accounts(response) }
    }

    @Test fun privatePayloadsMatchExportedNonCommandMethodsAndPreservePasswordExactly() {
        val schemas = ProtocolSchemas(JSONObject(File("build/generated/protocol/protocol-schema.json").readText()))
        val methods = schemas.document.getJSONObject("methods")
        val target = ApprovalReview.privateRequest(approval(password().put("sessionId", accountId)), now)!!
        assertFalse(methods.getJSONObject("browser.privateAccounts").getBoolean("command"))
        assertFalse(methods.getJSONObject("browser.respondPrivate").getBoolean("command"))
        assertTrue(schemas.request("browser.privateAccounts", target.reference()))
        val account = target.accountParams(BrowserAccount(accountId, "synthetic"))
        assertTrue(schemas.request("browser.respondPrivate", account))
        assertEquals(accountId, account.getJSONObject("reply").getString("id"))
        assertFalse(account.toString().contains("synthetic"))
        for (value in listOf(" ", "  synthetic\uD83D\uDE00  ", "a".repeat(4096))) {
            val params = target.passwordParams(value)
            assertTrue(schemas.request("browser.respondPrivate", params))
            assertFalse(schemas.request("approvals.resolve", params))
            assertEquals(value, params.getJSONObject("reply").getString("password"))
        }
        assertThrows(IllegalArgumentException::class.java) { target.passwordParams("") }
        assertThrows(IllegalArgumentException::class.java) { target.passwordParams("a".repeat(4097)) }
        assertTrue(schemas.response("browser.respondPrivate", JSONObject().put("accepted", false)))
        assertFalse(schemas.response("browser.respondPrivate", JSONObject().put("accepted", true).put("password", "synthetic")))
    }
}
