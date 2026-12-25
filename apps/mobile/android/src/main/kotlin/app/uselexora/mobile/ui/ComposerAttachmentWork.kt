package app.uselexora.mobile.ui

import android.net.Uri
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.network.MobileFiles
import app.uselexora.mobile.network.ProductClient
import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.session.InputFile
import app.uselexora.mobile.session.MobileOperationFailure
import app.uselexora.mobile.storage.LocalDraft
import app.uselexora.mobile.storage.LocalStore
import app.uselexora.mobile.storage.TransferStore
import app.uselexora.mobile.storage.panelIds
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

internal class ComposerAttachmentWork(
    private val store: LocalStore,
    private val transfers: TransferStore,
    private val files: MobileFiles,
    private val changed: (String) -> Unit,
    private val failed: (JSONObject, MobileOperationFailure) -> Unit,
) {
    private val worker = Executors.newSingleThreadExecutor()
    private val waitingForConnection = mutableMapOf<String, JSONObject>()
    @Volatile private var authenticated: ProductClient? = null
    private val unobserve = TransferStore.observe(changed)

    fun items(draft: LocalDraft?, online: Boolean): List<MobileAttachmentItem> {
        if (draft == null) return emptyList()
        val ids = draft.value.getJSONObject("content").panelIds()
        val editable = !store.hasPendingDraftCommand(draft)
        val attached = boundItems(draft.partition, draft.scope, draft.value.optString("inputId"), ids, editable, draft)
        return attached + store.pendingAttachments(draft, transfers).map { record ->
            pendingAttachmentItem(record, editable, online, record.getString("id") in active)
        }
    }

    fun boundItems(partition: String, scope: String, inputId: String, ids: List<String>, editable: Boolean, draft: LocalDraft? = null): List<MobileAttachmentItem> {
        if (ids.isEmpty()) return emptyList()
        val records = transfers.list(partition).filter { record ->
            val state = record.optString("state")
            val matchesInput = inputId.isNotBlank() && record.optString("inputId") == inputId
            val legacy = state == "adopted" && scope.isNotBlank() && record.optString("scope") == scope
            record.optString("kind") == "upload" && (state == "ready" || state == "adopted") && (matchesInput || legacy)
        }
        return ids.map { id ->
            val record = records.singleOrNull { it.optString("resourceId") == id }
            val file = record?.optJSONObject("file") ?: draft?.historyResource(id)
            MobileAttachmentItem(id, file?.optString("name")?.takeIf(String::isNotBlank) ?: mobileText(R.string.mobile_file_attached),
                file?.optString("mimeType").orEmpty(), mobileText(R.string.mobile_ready), editable, file = record?.let(InputFile::from))
        }
    }

    fun register(target: JSONObject, ids: List<String>) {
        val partition = target.getString("partition")
        val scope = target.getString("scope")
        store.publishAttachment(partition, scope, target.optString("inputId").takeIf(String::isNotEmpty)) { inputId ->
            transfers.saveAll(ids.map { id ->
                JSONObject().put("partition", partition).put("scope", scope).put("targetScope", target.getJSONObject("targetScope"))
                    .put("inputId", inputId).put("id", id).put("kind", "upload").put("state", "preparing")
                    .put("file", JSONObject().put("name", mobileText(R.string.file_label)))
            })
        }
    }

    fun prepare(target: JSONObject, selections: Map<String, Uri>, client: ProductClient?) {
        val owner = target.getString("partition")
        val pending = selections.filterKeys(active::add)
        worker.execute {
            val staged = mutableListOf<JSONObject>()
            for ((id, uri) in pending) perform(target, id) {
                staged += files.stage(uri, owner, target.getString("scope"), target.getJSONObject("targetScope"), target.getString("inputId"), selectionId = id)
            }
            for (record in staged) {
                val id = record.getString("id")
                if (active.add(id)) perform(record, id) { uploadIfConnected(record, client, target.optBoolean("resumeOnReturn")) }
            }
        }
    }

    fun resume(record: JSONObject, client: ProductClient?) = run(record, record.getString("id")) {
        if (record.optString("kind") == "capture") {
            val transfer = files.stageCapture(record)
            val id = transfer.getString("id")
            if (active.add(id)) perform(transfer, id) { uploadIfConnected(transfer, client, record.optBoolean("resumeOnReturn")) }
        } else uploadIfConnected(record, client, false)
    }

    private fun uploadIfConnected(record: JSONObject, previous: ProductClient?, resumeOnReturn: Boolean) {
        val owner = record.getString("partition")
        val client = listOfNotNull(authenticated, previous).firstOrNull { it.isConnected && it.identity?.partition == owner }
        if (client == null) {
            if (resumeOnReturn) waitingForConnection[record.getString("id")] = record
            return
        }
        val inputId = record.optString("inputId").ifEmpty { store.inputId(owner, record.getString("scope")) }
        files.upload(client, record, JSONObject().put("inputId", inputId))
    }

    private fun run(record: JSONObject, id: String, operation: () -> Unit) {
        if (!active.add(id)) return
        worker.execute { perform(record, id, operation) }
    }

    private fun perform(record: JSONObject, id: String, operation: () -> Unit) {
        val owner = record.getString("partition")
        changed(owner)
        try { operation() }
        catch (error: Exception) {
            val failure = MobileOperationFailure.from(error)
            if (failure.code != "ATTACHMENT_REMOVED") failed(record, failure)
        } finally { active.remove(id); changed(owner) }
    }

    fun connected(owner: String, client: ProductClient) {
        authenticated = client
        worker.execute {
            val it = waitingForConnection.values.iterator()
            while (it.hasNext()) {
                val record = it.next()
                if (record.getString("partition") != owner || !client.isConnected) continue
                it.remove()
                val id = record.getString("id")
                if (active.add(id)) perform(record, id) { uploadIfConnected(record, client, false) }
            }
        }
        reconcile(owner, client)
    }

    fun reconcile(owner: String, client: ProductClient?) = worker.execute {
        try {
            files.recoverBindings(owner)
            if (client?.isConnected == true && client.identity?.partition == owner) files.reconcileRemoved(client)
        } catch (error: Exception) {
            failed(JSONObject().put("partition", owner), MobileOperationFailure.from(error))
        }
    }

    fun stopObserving() = unobserve()
    fun close(after: () -> Unit) { worker.execute(after); worker.shutdown() }

    private companion object { val active = ConcurrentHashMap.newKeySet<String>() }
}
