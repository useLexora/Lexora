package app.uselexora.mobile.storage

import android.database.sqlite.SQLiteDatabase
import app.uselexora.mobile.protocol.MobileContentAdapter
import app.uselexora.mobile.protocol.ProtocolFailure
import org.json.JSONObject

internal inline fun <T> SQLiteDatabase.transaction(action: () -> T): T {
    beginTransaction()
    return try { action().also { setTransactionSuccessful() } } finally { endTransaction() }
}

internal fun JSONObject.panelIds(): List<String> = optJSONArray("panelResourceIds")?.let { ids ->
    (0 until ids.length()).map { ids.getString(it) }
}.orEmpty()

private val LocalDraft.resources get() = value.getJSONObject("content").panelIds()
internal val JSONObject.ownerId get() = if (isNull("inputId")) "" else optString("inputId").ifBlank { "" }
private val JSONObject.sourceId get() = optString("sourceCaptureId").takeUnless { isNull("sourceCaptureId") || it.isBlank() }
private val JSONObject.resourceIds get() = listOf("resourceId", "replacedResourceId").mapNotNull { key ->
    optString(key).takeUnless { isNull(key) || it.isEmpty() }
}

internal class AttachmentSelection(private val store: LocalStore, private val records: TransferStore) {
    companion object {
        fun create(db: SQLiteDatabase) {
            db.execSQL("CREATE TABLE removed_attachments(partition TEXT NOT NULL,transfer_id TEXT NOT NULL,cleanup INTEGER NOT NULL,PRIMARY KEY(partition,transfer_id))")
        }
    }

    private fun belongs(record: JSONObject, draft: LocalDraft): Boolean = record.optString("partition") == draft.partition &&
        record.optString("kind") in setOf("upload", "capture") && if (record.ownerId.isNotEmpty()) record.ownerId == draft.value.ownerId
        else record.optString("scope") == draft.scope

    fun requireReady(draft: LocalDraft, input: JSONObject?) {
        if (input?.optJSONObject("content")?.panelIds().orEmpty() != draft.resources || pending(draft, records).isNotEmpty())
            throw ProtocolFailure("ATTACHMENTS_NOT_READY")
    }

    private fun excluded(partition: String): Set<String> = store.readableDatabase.rawQuery(
        "SELECT transfer_id FROM removed_attachments WHERE partition=?", arrayOf(partition)
    ).use { rows -> buildSet { while (rows.moveToNext()) add(rows.getString(0)) } }

    private fun excluded(record: JSONObject, dismissed: Set<String>): Boolean =
        record.getString("id") in dismissed || record.sourceId?.let(dismissed::contains) == true

    private fun exclude(partition: String, id: String, cleanup: Boolean) {
        store.writableDatabase.execSQL("INSERT OR IGNORE INTO removed_attachments(partition,transfer_id,cleanup) VALUES(?,?,?)",
            arrayOf(partition, id, if (cleanup) 1 else 0))
    }

    private fun pending(record: JSONObject, panel: List<String>): Boolean = when (record.optString("kind")) {
        "capture" -> record.optString("state") == "captured"
        "upload" -> when (record.optString("state")) {
            "preparing", "prepareFailed", "staged", "receiving", "failed", "interrupted" -> true
            "ready" -> record.optBoolean("bindingPending") && record.optString("resourceId") !in panel && !store.uploadSubmitted(record)
            else -> false
        }
        else -> false
    }

    fun pending(draft: LocalDraft, transfers: TransferStore): List<JSONObject> {
        val owned = transfers.list(draft.partition).filter { belongs(it, draft) }
        val dismissed = excluded(draft.partition)
        val copied = owned.mapNotNull { it.sourceId }.toSet()
        val panel = draft.resources
        return owned.filter { !excluded(it, dismissed) && it.getString("id") !in copied && pending(it, panel) }
    }

    private fun record(partition: String, inputId: String, transferId: String): JSONObject? = records.get(transferId)?.takeIf {
        it.optString("partition") == partition && it.optString("kind") in setOf("upload", "capture") &&
            (it.ownerId.isEmpty() || it.ownerId == inputId)
    }

    fun removed(partition: String, inputId: String, transferId: String, cleanupOnly: Boolean = false): Boolean {
        val record = record(partition, inputId, transferId) ?: return false
        return removed(record, cleanupOnly)
    }

    private fun removed(record: JSONObject, cleanupOnly: Boolean = false): Boolean = store.readableDatabase.rawQuery(
        "SELECT 1 FROM removed_attachments WHERE partition=? AND transfer_id IN (?,?)" + if (cleanupOnly) " AND cleanup=1" else "",
        arrayOf(record.getString("partition"), record.getString("id"), record.sourceId ?: record.getString("id"))
    ).use { it.moveToFirst() }

    private fun owner(partition: String, inputId: String, transferId: String): Pair<LocalDraft, JSONObject>? {
        val record = record(partition, inputId, transferId) ?: return null
        val draft = store.draft(partition, record.optString("scope"))?.takeIf { inputId.isEmpty() || it.value.ownerId == inputId }
            ?: store.draftByInputId(partition, inputId)
        if (draft == null || !belongs(record, draft) || removed(record)) return null
        return draft to record
    }

    fun selected(partition: String, inputId: String, transferId: String): Boolean {
        val (draft, record) = owner(partition, inputId, transferId) ?: return false
        val panel = draft.resources
        return pending(record, panel) || (record.optString("state") == "ready" && record.optString("resourceId") in panel)
    }

    fun attach(partition: String, inputId: String, transferId: String, resourceId: String, replacing: String?): Boolean {
        val (draft, record) = owner(partition, inputId, transferId) ?: return false
        if (record.optString("state") != "ready" || record.optString("resourceId") != resourceId || resourceId.isBlank()) return false
        val panel = draft.resources
        if (resourceId !in panel && !pending(record, panel)) return false
        if (resourceId !in panel || (replacing != resourceId && replacing in panel)) {
            if (replacing != null && replacing != resourceId && replacing in panel && store.hasPendingDraftCommand(draft)) throw ProtocolFailure("LOCAL_FILE_IN_USE")
            val id = draft.value.ownerId.ifEmpty { store.inputId(partition, draft.scope) }
            store.attach(partition, id, resourceId, replacing)
        }
        return true
    }

    fun detachResource(draft: LocalDraft, resourceId: String, transfers: TransferStore, deleteEmpty: Boolean) {
        if (store.hasPendingDraftCommand(draft)) throw ProtocolFailure("LOCAL_FILE_IN_USE")
        if (!draft.removeResource(resourceId)) throw ProtocolFailure("SOURCE_CHANGED")
        for (record in transfers.list(draft.partition)) {
            if (resourceId in record.resourceIds && (belongs(record, draft) || (draft.value.ownerId.isEmpty() &&
                    record.optString("scope") == draft.scope && record.optString("kind") == "upload"))) {
                exclude(draft.partition, record.getString("id"), cleanup = false)
                record.sourceId?.let { exclude(draft.partition, it, cleanup = false) }
            }
        }
        finishRemoval(draft, transfers, changed = true, deleteEmpty = deleteEmpty)
    }

    fun remove(draft: LocalDraft, transferId: String, transfers: TransferStore) {
        val current = store.draft(draft.partition, draft.scope) ?: throw ProtocolFailure("EMPTY_DRAFT")
        if (draft.value.ownerId != current.value.ownerId) throw ProtocolFailure("DRAFT_CONFLICT")
        if (store.hasPendingDraftCommand(current)) throw ProtocolFailure("LOCAL_FILE_IN_USE")
        val owned = transfers.list(current.partition).filter { belongs(it, current) }
        val target = owned.firstOrNull { it.getString("id") == transferId } ?: throw ProtocolFailure("SOURCE_CHANGED")
        val root = target.sourceId ?: transferId
        val family = owned.filter { it.getString("id") == root || it.sourceId == root }
        if (family.any { store.uploadSubmitted(it) }) throw ProtocolFailure("LOCAL_FILE_IN_USE")
        val panel = current.resources
        val cleanup = family.any { pending(it, panel) } &&
            family.none { it.optString("state") in setOf("ready", "adopted") && it.optString("resourceId") in panel }
        var changed = false
        for (related in family) {
            exclude(current.partition, related.getString("id"), cleanup)
            for (resource in related.resourceIds) if (current.removeResource(resource)) changed = true
        }
        exclude(current.partition, root, cleanup)
        finishRemoval(current, transfers, changed, deleteEmpty = true)
    }

    private fun finishRemoval(draft: LocalDraft, transfers: TransferStore, changed: Boolean, deleteEmpty: Boolean) {
        val content = draft.value.getJSONObject("content")
        if (deleteEmpty && draft.resources.isEmpty() && MobileContentAdapter.canEditAsText(content) && MobileContentAdapter.text(content).isEmpty() &&
            pending(draft, transfers).isEmpty() && listOf("draftId", "modelSelection", "executionConfig", "participants", "spaceId").all { draft.value.isNull(it) })
            store.writableDatabase.delete("drafts", "partition=? AND scope=?", arrayOf(draft.partition, draft.scope))
        else if (changed) store.writeDraft(draft.partition, draft.scope, draft, draft.value, bodyChanged = false)
    }
}
