package app.uselexora.mobile.storage

import app.uselexora.mobile.protocol.MobileContentAdapter
import app.uselexora.mobile.protocol.ProtocolFailure
import org.json.JSONArray
import org.json.JSONObject

object MaterialDrafts {
    fun append(store: LocalStore, partition: String, scope: String, id: String, text: String, initialSpace: String? = null, initialSpaceName: String? = null): LocalDraft = synchronized(store) {
        store.writableDatabase.transaction { appendLocked(store, partition, scope, id, text, initialSpace, initialSpaceName) }
    }
    private fun appendLocked(store: LocalStore, partition: String, scope: String, id: String, text: String, initialSpace: String?, initialSpaceName: String?): LocalDraft {
        val current = store.draft(partition, scope)
        val value = current?.value ?: JSONObject().put("content", MobileContentAdapter.textContent(""))
            .put("spaceId", initialSpace ?: JSONObject.NULL).put("spaceName", initialSpaceName ?: JSONObject.NULL)
        val applied = value.optJSONArray("materialImports") ?: JSONArray()
        if ((0 until applied.length()).any { applied.optString(it) == id }) return current!!
        val content = value.getJSONObject("content")
        if (!MobileContentAdapter.canEditAsText(content)) throw ProtocolFailure("DRAFT_READ_ONLY")
        if (current != null && store.hasPendingDraftCommand(current)) throw ProtocolFailure("COMMAND_RESULT_UNKNOWN")
        val previous = MobileContentAdapter.text(content)
        val next = listOf(previous, text).filter { it.isNotBlank() }.joinToString("\n\n")
        if (next.length > 262144) throw ProtocolFailure("CONTENT_TOO_LARGE")
        val bodyChanged = next != previous
        if (bodyChanged) value.put("content", MobileContentAdapter.textContent(next).put("panelResourceIds", content.optJSONArray("panelResourceIds") ?: JSONArray()))
        val ids = (0 until applied.length()).map { applied.getString(it) }.takeLast(63) + id
        value.put("materialImports", JSONArray(ids))
        return store.writeDraft(partition, scope, current, value, bodyChanged)
    }
}
