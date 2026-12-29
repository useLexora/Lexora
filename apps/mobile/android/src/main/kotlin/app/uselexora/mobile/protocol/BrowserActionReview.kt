package app.uselexora.mobile.protocol

import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import org.json.JSONObject
import java.net.URI

internal class BrowserActionReview private constructor(
    private val origin: String,
    private val effect: Int,
    private val action: Int,
    private val shortcut: String?,
    private val details: List<Pair<Int, String>>,
) {
    fun sections() = buildList {
        add(mobileText(R.string.review_browser_origin) to origin)
        add(mobileText(R.string.review_browser_effect) to mobileText(effect))
        add(mobileText(R.string.review_browser_action) to if (shortcut == null) mobileText(action) else mobileText(action, shortcut))
        for ((label, value) in details) add(mobileText(label) to value)
    }

    companion object {
        private val documentFields = setOf("kind", "toolName", "arguments", "browser", "cwd")
        private val browserFields = setOf("action", "documentRevision", "effect", "key", "origin", "risk", "targetName", "targetRole")
        private val argumentFields = setOf("action", "tabId", "frameId", "documentRevision")
        private val elementRef = Regex("e[1-9]\\d*")
        private val modifiers = setOf("Control", "Alt", "Shift", "Meta")
        private val keys = setOf("Enter", "Tab", "Escape", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Space", "a", "z", "y")
        private val effects = mapOf(
            "account-change" to R.string.review_browser_effect_account,
            "authorize" to R.string.review_browser_effect_authorize,
            "delete" to R.string.review_browser_effect_delete,
            "publish" to R.string.review_browser_effect_publish,
            "purchase" to R.string.review_browser_effect_purchase,
            "send" to R.string.review_browser_effect_send,
            "submit" to R.string.review_browser_effect_submit,
        )
        private val actions = mapOf(
            "claim" to R.string.review_browser_action_claim,
            "navigate" to R.string.review_browser_action_navigate,
            "back" to R.string.review_browser_action_back,
            "forward" to R.string.review_browser_action_forward,
            "reload" to R.string.review_browser_action_reload,
            "stop" to R.string.review_browser_action_stop,
            "click" to R.string.review_browser_action_click,
            "clickAt" to R.string.review_browser_action_click_at,
            "dblclick" to R.string.review_browser_action_double_click,
            "hover" to R.string.review_browser_action_hover,
            "drag" to R.string.review_browser_action_drag,
            "fill" to R.string.review_browser_action_fill,
            "fillPassword" to R.string.review_browser_action_password,
            "download" to R.string.review_browser_action_download,
            "type" to R.string.review_browser_action_type,
            "select" to R.string.review_browser_action_select,
            "scroll" to R.string.review_browser_action_scroll,
            "wait" to R.string.review_browser_action_wait,
        )

        fun parse(document: JSONObject): BrowserActionReview? {
            if (document.opt("kind") != "browser" || document.keys().asSequence().any { it !in documentFields }) return null
            val browser = document.optJSONObject("browser") ?: return null
            if (browser.keys().asSequence().toSet() - "intent" != browserFields) return null
            val origin = if (browser.opt("origin") == "about:blank") "about:blank" else BrowserInteraction.origin(browser) ?: return null
            val kind = browser.opt("action") as? String ?: return null
            val tool = if (kind == "claim") "lexora_browser_task_tabs" else "lexora_browser_act"
            if (document.opt("toolName") != tool) return null
            val revision = browser.opt("documentRevision") as? Number ?: return null
            if (revision !is Int && revision !is Long || revision.toLong() !in 0L..9_007_199_254_740_991L) return null
            val risk = browser.opt("risk")
            val effect = when {
                risk == "interaction" && browser.isNull("effect") -> R.string.review_browser_effect_interaction
                risk == "unknown-commit-like" && browser.isNull("effect") -> R.string.review_browser_effect_unknown
                risk == "commit-like" -> effects[browser.opt("effect") as? String ?: return null] ?: return null
                else -> return null
            }
            if (kind != "press" && !browser.isNull("key")) return null
            val intent = browser.optJSONObject("intent")
            if (browser.has("intent") && (intent == null || intent.length() != 2 || intent.opt("kind") != kind || kind in actions)) return null
            val args = document.optJSONObject("arguments") ?: return null
            if (args.keys().asSequence().any { it !in argumentFields }) return null
            val input = args.optJSONObject("action")
            if (args.length() != 0) {
                if (kind == "claim") {
                    if (args.opt("action") != "claim") return null
                } else {
                    if (input == null || !input.knownActionFields()) return null
                    val actual = if (input.opt("kind") == "clickAt" && input.opt("clickCount") == 2) "dblclick" else input.opt("kind")
                    if (actual != kind) return null
                }
            }
            val details = mutableListOf<Pair<Int, String>>()
            var shortcut: String? = null
            val action = when (kind) {
                "upload" -> {
                    val paths = intent?.strings("paths", 8, 32_768) ?: return null
                    if (input != null && input.strings("paths", 8, 32_768) != paths) return null
                    details.add(R.string.review_browser_upload_files to paths.joinToString("\n"))
                    R.string.review_browser_action_upload
                }
                "batch" -> {
                    val fields = intent?.strings("fields", 8, 1_024) ?: return null
                    if (input != null) {
                        val edits = input.optJSONArray("actions") ?: return null
                        if (edits.length() != fields.size) return null
                        for (index in fields.indices) {
                            val edit = edits.optJSONObject(index) ?: return null
                            if (edit.opt("kind") !in setOf("fill", "type", "select", "setChecked") || !edit.knownActionFields()) return null
                        }
                    }
                    details.add(R.string.review_browser_batch_fields to fields.joinToString("\n"))
                    R.string.review_browser_action_batch
                }
                "setChecked" -> {
                    val checked = intent?.opt("checked") as? Boolean ?: return null
                    if (input != null && input.opt("checked") != checked) return null
                    if (checked) R.string.review_browser_action_check else R.string.review_browser_action_uncheck
                }
                "dialog" -> {
                    val accept = intent?.opt("accept") as? Boolean ?: return null
                    if (input != null && input.opt("accept") != accept) return null
                    if (accept) R.string.review_browser_action_accept else R.string.review_browser_action_dismiss
                }
                "authenticate" -> {
                    val submit = intent?.opt("submit") as? Boolean ?: return null
                    if (input != null && input.has("submitRef") != submit) return null
                    if (submit && input != null && !elementRef.matches(input.opt("submitRef") as? String ?: return null)) return null
                    if (submit) R.string.review_browser_action_login_submit else R.string.review_browser_action_login
                }
                "press" -> {
                    val key = (browser.opt("key") as? String)?.takeIf { it in keys } ?: return null
                    val combo = if (intent == null) emptyList() else intent.strings("modifiers", 4, 7) ?: return null
                    if (combo.any { it !in modifiers } || combo.distinct().size != combo.size) return null
                    if (input != null && (input.opt("key") != key || input.has("modifiers") != combo.isNotEmpty() ||
                            combo.isNotEmpty() && input.strings("modifiers", 4, 7) != combo)) return null
                    shortcut = (combo + key).joinToString("+")
                    R.string.review_browser_action_press
                }
                else -> actions[kind] ?: return null
            }
            if (kind == "navigate") {
                val url = input?.opt("url") as? String ?: return null
                val uri = runCatching { URI(url) }.getOrNull() ?: return null
                if (uri.scheme !in setOf("https", "http") || uri.host == null) return null
                val port = if (uri.port < 0) "" else ":${uri.port}"
                details.add(R.string.review_browser_target to "${uri.scheme}://${uri.host}$port")
            }
            val name = browser.opt("targetName") as? String
            val role = browser.opt("targetRole") as? String
            if (!browser.isNull("targetName") && (name == null || name.length > 1_024)) return null
            if (!browser.isNull("targetRole") && (role.isNullOrBlank() || role.length > 1_024)) return null
            if (kind != "batch") {
                if (!name.isNullOrBlank()) details.add(R.string.review_browser_page_target to name)
                if (role != null) details.add(R.string.review_browser_role to role)
            }
            if (document.has("cwd")) {
                val cwd = document.opt("cwd") as? String ?: return null
                details.add(R.string.review_working_directory to cwd)
            }
            details.add(R.string.review_tool to tool)
            return BrowserActionReview(origin, effect, action, shortcut, details)
        }

        private fun JSONObject.knownActionFields(): Boolean {
            val allowed = when (opt("kind")) {
                "back", "forward", "reload", "stop" -> emptySet()
                "navigate" -> setOf("url")
                "click" -> setOf("ref", "button", "modifiers", "holdMs")
                "clickAt" -> setOf("x", "y", "button", "modifiers", "holdMs", "clickCount")
                "dblclick", "hover", "fillPassword", "download" -> setOf("ref")
                "drag" -> setOf("ref", "toRef")
                "setChecked" -> setOf("ref", "checked")
                "fill" -> setOf("ref", "text")
                "type" -> setOf("ref", "text", "slowly")
                "authenticate" -> setOf("ref", "usernameRef", "submitRef")
                "batch" -> setOf("actions")
                "upload" -> setOf("ref", "paths")
                "dialog" -> setOf("dialogId", "accept")
                "press" -> setOf("ref", "key", "modifiers")
                "select" -> setOf("ref", "by", "values")
                "scroll" -> setOf("ref", "direction", "amount")
                "wait" -> setOf("ref", "condition", "timeoutMs", "pattern", "text", "quietMs")
                else -> return false
            }
            return keys().asSequence().all { it == "kind" || it in allowed }
        }

        private fun JSONObject.strings(field: String, limit: Int, maxLength: Int): List<String>? {
            val items = optJSONArray(field) ?: return null
            if (items.length() !in 1..limit) return null
            return List(items.length()) { index ->
                val text = items.opt(index) as? String ?: return null
                if (text.isBlank() || text.length > maxLength) return null
                text
            }
        }
    }
}
