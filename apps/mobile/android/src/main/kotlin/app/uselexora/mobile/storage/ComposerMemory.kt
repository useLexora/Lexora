package app.uselexora.mobile.storage

import app.uselexora.mobile.protocol.MobileContentAdapter
import app.uselexora.mobile.protocol.ProtocolFailure
import org.json.JSONObject

/** A single immutable editor snapshot; attachment ownership stays with the database. */
data class ComposerEdit(val text: String, val model: String?, val execution: String?, val spaceId: String?, val spaceName: String?, val keepSettings: Boolean = false, val startsNextBody: Boolean = false) {
    internal fun applyTo(value: JSONObject, bodyChanged: Boolean, followsTaskModel: Boolean): Boolean {
        if (bodyChanged) {
            val panel = value.optJSONObject("content")?.optJSONArray("panelResourceIds")
            value.put("content", MobileContentAdapter.textContent(text).apply { if (panel != null) put("panelResourceIds", panel) })
        }
        var changed = bodyChanged
        fun set(key: String, next: Any) {
            if (!sameDraftJson(value.opt(key), next)) { value.put(key, next); changed = true }
        }
        set("modelSelection", if (followsTaskModel) JSONObject.NULL else model?.let(::JSONObject) ?: JSONObject.NULL)
        execution?.let { set("executionConfig", JSONObject(it)) }
        set("spaceId", spaceId ?: JSONObject.NULL)
        set("spaceName", spaceName ?: JSONObject.NULL)
        return changed
    }

    fun value(previous: JSONObject? = null): JSONObject {
        val value = previous ?: JSONObject()
        val content = value.optJSONObject("content")
        if (content == null || MobileContentAdapter.canEditAsText(content))
            applyTo(value, content == null || MobileContentAdapter.text(content) != text, value.optBoolean("followsTaskModel"))
        return value
    }
}

class ComposerMemory(private val store: LocalStore, private val transfers: TransferStore) {
    fun save(partition: String, scope: String, edit: ComposerEdit, inputId: String? = null): LocalDraft? = synchronized(store) {
        val db = store.writableDatabase
        db.beginTransaction()
        try {
            // The receipt may already have moved this input to its newly created branch.
            val original = store.draft(partition, scope)
            val previous = if (inputId != null && original?.value?.optString("inputId") != inputId)
                store.draftByInputId(partition, inputId)
                    ?: if (original == null) null else throw ProtocolFailure("DRAFT_CONFLICT")
            else original
            val destination = previous?.scope ?: scope
            val content = previous?.value?.getJSONObject("content")
            if (content != null && !MobileContentAdapter.canEditAsText(content)) throw ProtocolFailure("DRAFT_READ_ONLY")
            val panel = content?.optJSONArray("panelResourceIds")
            val draft = when {
                edit.text.isEmpty() && !edit.keepSettings && (panel == null || panel.length() == 0) &&
                    (previous == null || (!store.hasPendingDraftCommand(previous) && store.pendingAttachments(previous, transfers).isEmpty())) -> {
                    if (previous != null) db.delete("drafts", "partition=? AND scope=?", arrayOf(partition, destination))
                    null
                }
                else -> {
                    val value = previous?.value ?: JSONObject()
                    val bodyChanged = edit.startsNextBody || content == null || MobileContentAdapter.text(content) != edit.text
                    val changed = edit.applyTo(value, bodyChanged, destination.startsWith("conversation:") && value.optBoolean("followsTaskModel"))
                    if (changed || previous == null) store.writeDraft(partition, destination, previous, value, bodyChanged) else previous
                }
            }
            db.setTransactionSuccessful()
            draft
        } finally { db.endTransaction() }
    }

    fun detach(partition: String, scope: String, inputId: String, resourceId: String) = synchronized(store) {
        val db = store.writableDatabase
        db.beginTransaction()
        try {
            val current = store.draft(partition, scope) ?: throw ProtocolFailure("EMPTY_DRAFT")
            if (inputId.isNotEmpty() && current.value.optString("inputId") != inputId) throw ProtocolFailure("DRAFT_CONFLICT")
            store.detachResource(current, resourceId, transfers)
            db.setTransactionSuccessful()
        } finally { db.endTransaction() }
    }
}
