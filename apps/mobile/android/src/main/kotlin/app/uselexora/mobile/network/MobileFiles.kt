package app.uselexora.mobile.network

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import app.uselexora.mobile.protocol.CommandOutbox
import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.storage.LocalFiles
import app.uselexora.mobile.storage.LocalStore
import app.uselexora.mobile.storage.PhotoStore
import androidx.core.content.FileProvider
import app.uselexora.mobile.storage.TransferStore
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.util.UUID

internal enum class ImageVariant(val wire: String, val maxBytes: Long, val maxOriginal: Long) {
    THUMBNAIL("thumbnail", 512 * 1024L, 32 * 1024L),
    PREVIEW("preview", 5 * 1024 * 1024L, 256 * 1024L);

    fun parse(resource: JSONObject, prepared: JSONObject): DownloadSpec {
        val spec = DownloadSpec.parse(prepared)
        val original = prepared.getString("variant") == "original"
        if (spec.resource != resource.getString("resourceId") || spec.size !in 1..maxBytes ||
            (original && (spec.size > maxOriginal || spec.size != resource.getString("sizeBytes").toLongOrNull() || spec.mime != resource.getString("mimeType"))) ||
            (!original && (prepared.getString("variant") != wire || spec.mime !in setOf("image/png", "image/webp", "image/jpeg"))))
            throw ProtocolFailure("PROTOCOL_INCOMPATIBLE")
        return spec
    }
}

class MobileFiles(private val context: Context, private val transfers: TransferStore, private val store: LocalStore, private val connection: MobileConnection) {
    private fun <T> localIO(operation: () -> T): T = try { operation() }
        catch (error: IOException) { throw ProtocolFailure("LOCAL_STORAGE_FAILED", error) }
        catch (error: SecurityException) { throw ProtocolFailure("LOCAL_STORAGE_FAILED", error) }
    private val localFiles = LocalFiles(context, transfers, store)
    private val policy by lazy { JSONObject(context.assets.open("protocol-schema.json").bufferedReader().use { it.readText() }).getJSONObject("uploadPolicy") }
    fun stage(uri: Uri, partition: String, scope: String, targetScope: JSONObject, inputId: String? = null, selectionId: String? = null): JSONObject = synchronized(TransferStore.fileLock) {
        val selection = selectionId?.let { id ->
            transfers.get(id)?.takeIf { LocalFiles.validId(id) && it.optString("kind") == "upload" && it.optString("partition") == partition &&
                !inputId.isNullOrEmpty() && it.optString("inputId") == inputId && it.optString("scope") == scope } ?: throw ProtocolFailure("SOURCE_CHANGED")
        }
        if (selection != null) {
            requireSelected(selection)
            if (selection.has("path") || selection.optString("state") !in setOf("preparing", "prepareFailed")) throw ProtocolFailure("SOURCE_CHANGED")
            if (selection.remove("failureCode") != null || selection.optString("state") != "preparing") transfers.save(selection.put("state", "preparing"))
        }
        try {
            if (selection != null && (uri.scheme != "content" || uri.authority == "${context.packageName}.files")) throw ProtocolFailure("LOCAL_FILE_FAILED")
            stageLocked(uri, partition, scope, selection?.optJSONObject("targetScope") ?: targetScope, inputId = inputId, selection = selection)
        } catch (error: Exception) {
            val failure = localFileFailure(error)
            if (selection != null) {
                requireSelected(selection)
                val current = transfers.get(selection.getString("id"))
                if (current != null && !current.has("path") && current.optString("state") in setOf("preparing", "prepareFailed"))
                    transfers.save(current.put("state", "prepareFailed").put("failureCode", failure.code))
            }
            throw failure
        }
    }
    private fun localFileFailure(error: Exception) = error as? ProtocolFailure ?: ProtocolFailure("LOCAL_FILE_FAILED", error)
    private fun requireSelected(record: JSONObject) {
        val partition = record.getString("partition"); val id = record.getString("id"); val inputId = record.optString("inputId")
        val removed = if (inputId.isNotEmpty()) !store.attachmentSelected(partition, inputId, id) else store.attachmentRemoved(partition, inputId, id)
        if (removed || record.optString("state") == "cancelled") throw ProtocolFailure("ATTACHMENT_REMOVED")
    }
    private fun <T> publishSelected(record: JSONObject, action: () -> T): T {
        val inputId = record.optString("inputId").takeIf { it.isNotEmpty() } ?: return action()
        return try { store.publishAttachment(record.getString("partition"), record.getString("scope"), inputId) { requireSelected(record); action() } }
        catch (error: ProtocolFailure) { if (error.code == "DRAFT_CONFLICT") requireSelected(record); throw error }
    }
    fun stageMaterial(uri: Uri, partition: String, scope: String, materialId: String, inputId: String, name: String? = null, mime: String? = null): JSONObject = synchronized(TransferStore.fileLock) {
        transfers.list(partition).firstOrNull { it.optString("sourceMaterialId") == materialId && it.optString("scope") == scope && it.optString("inputId") == inputId }?.let { if (!store.uploadSubmitted(it)) requireSelected(it); return@synchronized it }
        stageLocked(uri, partition, scope, app.uselexora.mobile.protocol.DraftContext.target(scope), materialId = materialId, suppliedName = name, suppliedMime = mime, inputId = inputId)
    }
    private fun stageLocked(uri: Uri, partition: String, scope: String, targetScope: JSONObject, capture: JSONObject? = null, materialId: String? = null, suppliedName: String? = null, suppliedMime: String? = null, inputId: String? = null, selection: JSONObject? = null): JSONObject {
        val id = selection?.getString("id") ?: UUID.randomUUID().toString()
        val origin = selection ?: capture
        origin?.let(::requireSelected)
        val directory = File(context.filesDir, "staging")
        if (java.nio.file.Files.isSymbolicLink(directory.toPath()) || !directory.isDirectory && !directory.mkdir()) throw ProtocolFailure("LOCAL_STORAGE_FAILED")
        val temporary = File(directory, "$id.part")
        val destination = File(directory, id)
        if (java.nio.file.Files.isSymbolicLink(temporary.toPath()) || java.nio.file.Files.isSymbolicLink(destination.toPath())) throw ProtocolFailure("LOCAL_STORAGE_FAILED")
        val name = suppliedName ?: context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor -> if (cursor.moveToFirst()) cursor.getString(0) else null } ?: "attachment"
        val safeName = name.replace(Regex("[\\\\/\\p{Cntrl}]"), "_").take(255).ifBlank { "attachment" }
        val mimeType = (suppliedMime ?: context.contentResolver.getType(uri)).orEmpty().substringBefore(';').trim().lowercase().ifEmpty { "application/octet-stream" }
        if (selection != null) publishSelected(selection) {
            transfers.save(selection.put("file", JSONObject().put("name", safeName).put("mimeType", mimeType)))
        }
        val limit = uploadLimit(policy, mimeType)
        var capacity = localFiles.capacity()
        var available = minOf(capacity.remaining, capacity.freeDisk)
        val digest = MessageDigest.getInstance("SHA-256")
        var renamed = false
        try {
            context.contentResolver.openInputStream(uri).use { input ->
                if (input == null) throw ProtocolFailure("RESOURCE_UNAVAILABLE")
                FileOutputStream(temporary).use { output ->
                    val buffer = ByteArray(65536); var size = 0L; var checkedAt = 0L
                    while (true) {
                        if (origin != null && size - checkedAt >= CHUNK_BYTES) { requireSelected(origin); checkedAt = size }
                        val read = input.read(buffer); if (read < 0) break
                        size += read; if (size > limit) throw ProtocolFailure("FILE_TOO_LARGE")
                        if (read > available) {
                            capacity = localFiles.reserve(read.toLong())
                            available = minOf(capacity.remaining, capacity.freeDisk)
                        }
                        digest.update(buffer, 0, read); output.write(buffer, 0, read); available -= read
                    }
                    output.fd.sync()
                }
            }
            val value = JSONObject().put("id", id).put("partition", partition).put("scope", scope).put("kind", "upload").put("targetScope", JSONObject(targetScope.toString())).put("path", destination.absolutePath).put("state", "staged")
                .put("file", JSONObject().put("name", safeName).put("mimeType", mimeType).put("sizeBytes", temporary.length()).put("sha256", hex(digest.digest())))
            capture?.let { value.put("sourceCaptureId", it.getString("id")) }
            materialId?.let { value.put("sourceMaterialId", it) }
            store.publishAttachment(partition, scope, inputId ?: capture?.optString("inputId")?.takeIf { it.isNotEmpty() }) { owner ->
                origin?.let(::requireSelected)
                if (!temporary.renameTo(destination)) throw ProtocolFailure("LOCAL_STORAGE_FAILED")
                renamed = true
                value.put("inputId", owner); transfers.save(value)
            }
            return value
        } catch (error: Exception) {
            temporary.delete()
            if (renamed && transfers.get(id)?.optString("path") != destination.absolutePath) destination.delete()
            origin?.let(::requireSelected)
            throw localFileFailure(error)
        }
    }
    fun stageCapture(original: JSONObject): JSONObject = synchronized(TransferStore.fileLock) {
        val photos = PhotoStore(context, transfers)
        val capture = photos.current(original)
        if (capture.optString("state") == "cancelled") throw ProtocolFailure("ATTACHMENT_REMOVED")
        val owner = capture.getString("partition")
        val previous = transfers.list(owner).firstOrNull { it.optString("sourceCaptureId") == capture.getString("id") }
        if (previous != null && capture.optString("state") == "copied") { requireSelected(previous); return@synchronized previous }
        requireSelected(previous ?: capture)
        if (capture.remove("failureCode") != null) transfers.save(capture)
        try {
            if (previous != null) {
                val staged = stagedFile(context, previous) ?: throw ProtocolFailure("SOURCE_CHANGED")
                val digest = previous.getJSONObject("file").getString("sha256")
                val source = photos.file(capture)
                if (hash(staged) != digest || (source.exists() && hash(source) != digest)) throw ProtocolFailure("SOURCE_CHANGED")
            }
            val transfer = previous ?: stageLocked(FileProvider.getUriForFile(context, "${context.packageName}.files", photos.file(capture)), owner, capture.getString("scope"), capture.getJSONObject("targetScope"), capture)
            publishSelected(transfer) { photos.copied(capture, transfer) }
            transfer
        } catch (error: Exception) {
            val failure = localFileFailure(error)
            if (previous == null && failure.code != "ATTACHMENT_REMOVED" && capture.optString("state") == "captured") transfers.save(capture.put("failureCode", failure.code))
            throw failure
        }
    }
    fun upload(client: ProductClient, original: JSONObject, target: JSONObject): JSONObject = synchronized(TransferStore.fileLock) {
        val partition = client.identity?.partition ?: throw ProtocolFailure("NOT_CONNECTED")
        if (original.getString("partition") != partition) throw ProtocolFailure("DATA_GENERATION_CHANGED")
        try { uploadLocked(client, original, target) }
        catch (error: Exception) {
            val current = transfers.get(original.getString("id"))
            if (current != null && current.optString("partition") == partition && current.optString("kind") == "upload" && current.has("path") && current.has("inputId") &&
                current.optString("state") !in setOf("adopted", "cancelled") && !store.uploadSubmitted(current)) {
                requireSelected(current)
                val code = (error as? ProtocolFailure)?.code ?: if (error is IOException || error is java.util.concurrent.TimeoutException) "SERVICE_UNREACHABLE" else "UPLOAD_FAILED"
                if (current.optString("state") != "ready") current.put("state", if (code in setOf("NOT_CONNECTED", "COMMAND_RESULT_UNKNOWN", "SERVICE_UNREACHABLE", "CONNECTION_CLOSED")) "interrupted" else "failed")
                transfers.save(current.put("failureCode", code))
            }
            throw error
        }
    }
    private fun uploadLocked(client: ProductClient, original: JSONObject, target: JSONObject, allowReplacement: Boolean = true): JSONObject {
        val identity = client.identity ?: throw ProtocolFailure("NOT_CONNECTED")
        val transfer = currentTransfer(client, original)
        if (transfer.getString("partition") != identity.partition) throw ProtocolFailure("DATA_GENERATION_CHANGED")
        if (store.uploadSubmitted(transfer)) {
            transfer.put("state", "adopted"); transfers.save(transfer)
            return JSONObject().put("decision", "accepted").put("result", JSONObject().put("resourceId", transfer.getString("resourceId")))
        }
        requireSelected(transfer)
        if (transfer.optString("state") in setOf("preparing", "prepareFailed")) throw ProtocolFailure("LOCAL_FILE_FAILED")
        if (transfer.has("inputId") && transfer.optString("state") != "ready") publishSelected(transfer) {
            transfer.remove("failureCode"); transfers.save(transfer.put("state", "receiving"))
        }
        val file = localIO { stagedFile(context, transfer) } ?: throw ProtocolFailure("SOURCE_CHANGED")
        val metadata = transfer.getJSONObject("file")
        if (!file.isFile || file.length() != metadata.getLong("sizeBytes") || localIO { hash(file) } != metadata.getString("sha256")) throw ProtocolFailure("SOURCE_CHANGED")
        val localInput = transfer.optString("inputId").takeIf { it.isNotBlank() } ?: target.optString("inputId").takeIf { it.isNotBlank() }
        if (localInput != null && !transfer.has("uploadId")) {
            transfer.put("inputId", localInput); transfer.remove("draftId"); transfer.remove("expectedRevision"); transfers.save(transfer)
        }
        if (localInput == null && !transfer.has("draftId")) { transfer.put("draftId", target.getString("draftId")).put("expectedRevision", target.getString("expectedRevision")); transfers.save(transfer) }
        requireSelected(transfer)
        if (!transfer.has("uploadId")) {
            val created = if (transfer.has("inputId")) command(client, transfer, "uploads.stage", JSONObject().put("inputId", transfer.getString("inputId")).put("file", metadata))
                else command(client, transfer, "uploads.create", JSONObject().put("draftId", transfer.getString("draftId")).put("expectedRevision", transfer.getString("expectedRevision")).put("file", metadata))
            transfer.put("uploadId", created.getJSONObject("result").getString("uploadId")).put("state", "receiving"); transfers.save(transfer)
        }
        requireSelected(transfer)
        val id = transfer.getString("uploadId")
        var state = client.call("uploads.get", JSONObject().put("uploadId", id))
        checkUploadState(transfer, state)
        if (transfer.has("inputId") && state.getString("state") in setOf("expired", "failed")) {
            if (!allowReplacement) throw ProtocolFailure("RESOURCE_UNAVAILABLE")
            publishSelected(transfer) {
                if (store.uploadSubmitted(transfer)) throw ProtocolFailure("UPLOAD_ALREADY_ADOPTED")
                if (store.hasPendingAttachmentSubmit(identity.partition, transfer.getString("inputId"))) throw ProtocolFailure("COMMAND_RESULT_UNKNOWN")
                transfer.optString("resourceId").takeIf { it.isNotEmpty() }?.let { transfer.put("replacedResourceId", it) }
                for (key in listOf("resourceId", "uploadId", "attachmentId", "contentVersion", "bindingPending", "failureCode")) transfer.remove(key)
                transfers.save(transfer.put("uploadAttemptId", store.newId()).put("state", "staged").put("confirmedBytes", 0))
            }
            return uploadLocked(client, transfer, target, allowReplacement = false)
        }
        if (state.getString("state") == "receiving") {
            var confirmed = state.getLong("confirmedBytes")
            if (confirmed !in 0..file.length()) throw ProtocolFailure("PROTOCOL_INCOMPATIBLE")
            connection.http(identity, client) { transport, credential ->
                localIO { RandomAccessFile(file, "r") }.use { input ->
                    localIO { input.seek(confirmed) }
                    while (confirmed < file.length()) {
                        requireSelected(transfer)
                        val bytes = ByteArray(minOf(CHUNK_BYTES.toLong(), file.length() - confirmed).toInt()); localIO { input.readFully(bytes) }
                        val headers = mapOf("Content-Type" to "application/octet-stream", "Content-Range" to "bytes $confirmed-${confirmed + bytes.size - 1}/${file.length()}", "X-Content-SHA256" to hash(bytes))
                        transport.request("/v1/uploads/$id", "PUT", bytes, credential, headers).use { response ->
                            val result = JSONObject(response.body?.string() ?: "{}")
                            if (!response.isSuccessful) throw ProtocolFailure(result.optString("error", "UPLOAD_FAILED"))
                            if (result.getString("uploadId") != id || result.getLong("confirmedBytes") != confirmed + bytes.size) throw ProtocolFailure("PROTOCOL_INCOMPATIBLE")
                            confirmed = result.getLong("confirmedBytes")
                            transfer.put("confirmedBytes", confirmed); transfers.save(transfer)
                        }
                    }
                }
            }
            requireSelected(transfer)
            command(client, transfer, "uploads.complete", JSONObject().put("uploadId", id))
            requireSelected(transfer)
            state = client.call("uploads.get", JSONObject().put("uploadId", id))
            checkUploadState(transfer, state)
        }
        if (state.getString("state") !in setOf("ready", "adopted")) throw ProtocolFailure("RESOURCE_UNAVAILABLE")
        if (transfer.has("inputId")) {
            val resourceId = state.getString("resourceId")
            bindPreview(transfer, state)
            val ready = state.getString("state") == "ready"
            publishSelected(transfer) {
                transfer.remove("failureCode")
                if (ready) transfer.put("bindingPending", true) else transfer.remove("bindingPending")
                transfers.save(transfer.put("state", state.getString("state")).put("resourceId", resourceId))
            }
            if (ready && !finishBinding(transfer)) throw ProtocolFailure("ATTACHMENT_REMOVED")
            return JSONObject().put("decision", "accepted").put("result", JSONObject().put("resourceId", resourceId))
        }
        if (state.getString("state") == "ready") { transfer.put("state", "ready"); transfers.save(transfer) }
        requireSelected(transfer)
        val adopted = command(client, transfer, "uploads.adopt", JSONObject().put("uploadId", id).put("draftId", transfer.getString("draftId")).put("expectedRevision", transfer.getString("expectedRevision")))
        rememberAdoption(transfer, adopted)
        return adopted
    }
    private fun finishBinding(transfer: JSONObject): Boolean {
        if (!store.attachSelected(transfer.getString("partition"), transfer.getString("inputId"), transfer.getString("id"), transfer.getString("resourceId"), transfer.optString("replacedResourceId").takeIf { it.isNotEmpty() })) return false
        transfer.remove("bindingPending"); transfer.remove("replacedResourceId"); transfer.remove("failureCode"); transfers.save(transfer)
        return true
    }
    fun recoverBindings(partition: String): Unit = synchronized(TransferStore.fileLock) {
        for (transfer in transfers.list(partition)) {
            if (transfer.optString("kind") != "upload" || !transfer.optBoolean("bindingPending") || transfer.optString("state") != "ready") continue
            try { finishBinding(transfer) } catch (error: ProtocolFailure) { if (error.code != "LOCAL_FILE_IN_USE") throw error }
        }
    }
    fun reviewAdoption(client: ProductClient, original: JSONObject): JSONObject = synchronized(TransferStore.fileLock) {
        val transfer = currentTransfer(client, original)
        val attempts = store.outbox(transfer.getString("partition")).filter { it.method == "uploads.adopt" && it.localEffect?.optString("transferId") == transfer.getString("id") }
        val outbox = CommandOutbox(store)
        val decisions = attempts.map { if (it.receipt == null) outbox.reconcile(client, it) else it }
        if (decisions.any { it.state !in setOf("accepted", "rejected") }) throw ProtocolFailure("COMMAND_RESULT_UNKNOWN")
        decisions.firstOrNull { it.state == "accepted" }?.let {
            rememberAdoption(transfer, it.receipt!!)
            throw ProtocolFailure("UPLOAD_ALREADY_ADOPTED")
        }
        val remote = client.call("uploads.get", JSONObject().put("uploadId", transfer.getString("uploadId")))
        if (remote.getString("state") != "ready") throw ProtocolFailure("RESOURCE_UNAVAILABLE")
        val draft = client.callValue("composerDrafts.get", JSONObject().put("draftId", transfer.getString("draftId"))) as? JSONObject ?: throw ProtocolFailure("OBJECT_DELETED")
        if (!draft.optBoolean("writable")) throw ProtocolFailure("DRAFT_CONFLICT")
        draft
    }
    fun adoptReviewed(client: ProductClient, original: JSONObject, reviewed: JSONObject): JSONObject = synchronized(TransferStore.fileLock) {
        val transfer = currentTransfer(client, original)
        if (reviewed.getString("draftId") != transfer.getString("draftId")) throw ProtocolFailure("DRAFT_CONFLICT")
        val current = reviewAdoption(client, transfer)
        if (current.getString("revision") != reviewed.getString("revision")) throw ProtocolFailure("DRAFT_CONFLICT")
        transfer.put("expectedRevision", current.getString("revision")); transfers.save(transfer)
        uploadLocked(client, transfer, JSONObject().put("draftId", transfer.getString("draftId")).put("expectedRevision", current.getString("revision")))
    }
    private fun rememberAdoption(transfer: JSONObject, receipt: JSONObject) {
        val result = receipt.getJSONObject("result")
        bindPreview(transfer, result)
        transfer.put("state", "adopted").put("resourceId", result.getString("resourceId")); transfers.save(transfer)
    }
    private fun checkUploadState(transfer: JSONObject, state: JSONObject) {
        val metadata = transfer.getJSONObject("file")
        val ownerKey = if (transfer.has("inputId")) "inputId" else "draftId"
        if (state.getString("uploadId") != transfer.getString("uploadId") || state.optString(ownerKey) != transfer.getString(ownerKey) ||
            state.getLong("sizeBytes") != metadata.getLong("sizeBytes") || state.getString("sha256") != metadata.getString("sha256")) throw ProtocolFailure("SOURCE_CHANGED")
    }
    private fun bindPreview(transfer: JSONObject, result: JSONObject) {
        if (result.isNull("attachmentId") || result.isNull("contentVersion")) return
        if (result.getString("contentVersion") != transfer.getJSONObject("file").getString("sha256")) throw ProtocolFailure("SOURCE_CHANGED")
        transfer.put("attachmentId", result.getString("attachmentId")).put("contentVersion", result.getString("contentVersion"))
    }
    internal fun refreshPreviewBinding(client: ProductClient, original: JSONObject): JSONObject = synchronized(TransferStore.fileLock) {
        val transfer = currentTransfer(client, original)
        for (key in listOf("inputId", "uploadId", "resourceId")) {
            if (transfer.getString(key) != original.getString(key)) throw ProtocolFailure("SOURCE_CHANGED")
        }
        val state = client.call("uploads.get", JSONObject().put("uploadId", transfer.getString("uploadId")))
        checkUploadState(transfer, state)
        if (state.getString("state") !in setOf("ready", "adopted") || state.optString("resourceId") != transfer.getString("resourceId") ||
            state.isNull("attachmentId") || state.isNull("contentVersion")) throw ProtocolFailure("RESOURCE_UNAVAILABLE")
        bindPreview(transfer, state)
        transfers.save(transfer)
        transfer
    }
    private fun currentTransfer(client: ProductClient, original: JSONObject): JSONObject {
        val owner = original.getString("partition")
        if (client.identity?.partition != owner) throw ProtocolFailure("DATA_GENERATION_CHANGED")
        return transfers.get(original.getString("id"))?.takeIf { it.optString("partition") == owner && it.optString("kind") == "upload" } ?: throw ProtocolFailure("RESOURCE_UNAVAILABLE")
    }
    fun cancel(client: ProductClient, transfer: JSONObject) {
        val current = currentTransfer(client, transfer)
        val partition = current.getString("partition"); val inputId = current.optString("inputId"); val id = current.getString("id")
        if (inputId.isNotEmpty() && !store.attachmentRemoved(partition, inputId, id)) {
            checkRemovalAllowed(current)
            store.draftByInputId(partition, inputId)?.let { store.removePendingAttachment(it, id, transfers) }
        }
        synchronized(TransferStore.fileLock) { cancelLocked(client, transfer) }
    }
    fun reconcileRemoved(client: ProductClient): Unit = synchronized(TransferStore.fileLock) {
        val partition = client.identity?.partition ?: throw ProtocolFailure("NOT_CONNECTED")
        var failure: Exception? = null
        for (record in transfers.list(partition)) {
            if (record.optString("kind") != "upload" || record.optBoolean("removalSettled") || record.optString("state") == "adopted" ||
                !store.attachmentCleanupRequested(partition, record.optString("inputId"), record.getString("id"))) continue
            try { cancelLocked(client, record) } catch (error: Exception) {
                if ((error as? ProtocolFailure)?.code != "UPLOAD_ALREADY_ADOPTED" && failure == null) failure = error
            }
        }
        failure?.let { throw it }
    }
    private fun checkRemovalAllowed(record: JSONObject) {
        val partition = record.getString("partition"); val inputId = record.optString("inputId")
        if (record.optString("state") == "adopted") throw ProtocolFailure("UPLOAD_ALREADY_ADOPTED")
        if (store.uploadSubmitted(record)) {
            record.remove("bindingPending"); record.remove("failureCode"); transfers.save(record.put("state", "adopted"))
            throw ProtocolFailure("UPLOAD_ALREADY_ADOPTED")
        }
        if (store.hasPendingAttachmentSubmit(partition, inputId) || store.pendingComposerCommands(partition).any { item ->
                val intent = item.envelope.optJSONObject("intent")
                item.method.startsWith("chat.") && (inputId.isEmpty() || intent?.optJSONObject("input")?.optString("inputId").isNullOrEmpty()) &&
                    (item.inputScope == record.optString("scope") || record.has("draftId") && intent?.optString("draftId") == record.optString("draftId"))
            }) throw ProtocolFailure("COMMAND_RESULT_UNKNOWN")
    }
    private fun cancelLocked(client: ProductClient, transfer: JSONObject): Unit {
        val current = currentTransfer(client, transfer)
        val partition = current.getString("partition"); val transferId = current.getString("id")
        checkRemovalAllowed(current)
        if (current.optBoolean("removalSettled")) return
        val pending = store.outbox(partition).filter { it.localEffect?.optString("transferId") == transferId }
        val outbox = CommandOutbox(store)
        for (item in pending) {
            val sameAttempt = item.localEffect?.optString("uploadAttemptId") == current.optString("uploadAttemptId")
            if (sameAttempt && item.method == "uploads.cancel" && current.has("uploadId")) continue
            val result = if (item.receipt == null) outbox.reconcile(client, item) else item
            val decision = result.receipt ?: throw ProtocolFailure("COMMAND_RESULT_UNKNOWN")
            if (result.state !in setOf("accepted", "rejected") || decision.optString("decision") != result.state) throw ProtocolFailure("COMMAND_RESULT_UNKNOWN")
            if (result.state == "accepted" && item.method == "uploads.adopt") { rememberAdoption(current, decision); throw ProtocolFailure("UPLOAD_ALREADY_ADOPTED") }
            if (result.state == "accepted" && item.method == "uploads.cancel" && !decision.getJSONObject("result").getBoolean("cancelled")) {
                transfers.save(current.put("state", "adopted")); throw ProtocolFailure("UPLOAD_ALREADY_ADOPTED")
            }
            if (sameAttempt && result.state == "accepted" && item.method in setOf("uploads.create", "uploads.stage")) {
                current.put("uploadId", decision.getJSONObject("result").getString("uploadId")); transfers.save(current)
            }
        }
        checkRemovalAllowed(current)
        if (current.has("uploadId")) {
            val receipt = command(client, current, "uploads.cancel", JSONObject().put("uploadId", current.getString("uploadId")))
            if (!receipt.getJSONObject("result").getBoolean("cancelled")) {
                current.put("state", "adopted"); transfers.save(current)
                throw ProtocolFailure("UPLOAD_ALREADY_ADOPTED")
            }
        }
        checkRemovalAllowed(current)
        if (!current.has("sourceCaptureId")) localIO {
            val directory = File(context.filesDir, "staging")
            if (!LocalFiles.validId(transferId) || java.nio.file.Files.isSymbolicLink(directory.toPath())) throw ProtocolFailure("LOCAL_STORAGE_FAILED")
            for (file in listOf(File(directory, "$transferId.part"), File(directory, transferId))) {
                if (java.nio.file.Files.isSymbolicLink(file.toPath())) throw ProtocolFailure("LOCAL_STORAGE_FAILED")
                if (!file.exists()) continue
                if (file.name == transferId && current.has("path") && stagedFile(context, current) == null) throw ProtocolFailure("LOCAL_STORAGE_FAILED")
                if (!file.isFile || !file.delete()) throw ProtocolFailure("LOCAL_STORAGE_FAILED")
            }
            current.put("localCopyRemoved", true)
        }
        current.remove("bindingPending"); current.remove("failureCode")
        transfers.save(current.put("state", "cancelled").put("removalSettled", true))
    }

    private fun command(client: ProductClient, transfer: JSONObject, method: String, intent: JSONObject): JSONObject {
        val outbox = CommandOutbox(store)
        val previous = store.outbox(transfer.getString("partition")).firstOrNull { it.method == method && it.localEffect?.optString("transferId") == transfer.getString("id") && it.localEffect.optString("uploadAttemptId") == transfer.optString("uploadAttemptId") &&
            (method != "uploads.adopt" || it.envelope.getJSONObject("intent").optString("expectedRevision") == intent.getString("expectedRevision")) }
        val retryRejectedUpload = method in setOf("uploads.create", "uploads.stage", "uploads.complete") && previous?.receipt?.optString("decision") == "rejected"
        if (method != "uploads.cancel") requireSelected(transfer)
        val receipt = if (previous == null || retryRejectedUpload) outbox.submit(client, method, intent, JSONObject().put("kind", "transfer").put("transferId", transfer.getString("id")).put("uploadAttemptId", transfer.optString("uploadAttemptId")).put("scope", transfer.getString("scope"))) else {
            val checked = if (previous.receipt == null) outbox.reconcile(client, previous) else previous
            checked.receipt ?: run {
                if (method != "uploads.cancel") requireSelected(transfer)
                outbox.retry(client, checked)
            }
        }
        if (receipt.getString("decision") != "accepted") throw ProtocolFailure(receipt.optString("errorCode", "COMMAND_REJECTED"))
        return receipt
    }
    // Derivatives are only decoder inputs. They never become downloadable, shareable or reusable as originals.
    internal fun <T> withImage(client: ProductClient, resource: JSONObject, variant: ImageVariant, check: () -> Unit, read: (File, Boolean) -> T): T {
        val identity = client.identity ?: throw ProtocolFailure("NOT_CONNECTED")
        if (!client.supports("resources.prepareImage")) throw ProtocolFailure("IMAGE_PREVIEW_UNSUPPORTED")
        val params = JSONObject().put("resourceId", resource.getString("resourceId")).put("expectedVersion", resource.getString("revision")).put("variant", variant.wire)
        val prepared = client.prepareDownload(params, check, timeoutSeconds = 40)
        check()
        val spec = variant.parse(resource, prepared)
        if (prepared.getString("variant") == "original") {
            val original = synchronized(TransferStore.fileLock) { downloadLocked(client, resource, true, prepared, check) }
            return read(original, true)
        }
        val file = File.createTempFile("preview-", ".image", context.cacheDir)
        try {
            connection.http(identity, client) { transport, credential ->
                file.outputStream().use { output ->
                    val buffer = ByteArray(64 * 1024)
                    var offset = 0L
                    while (offset < spec.size) {
                        check()
                        DownloadBytes.fetch(transport, credential, prepared.getString("downloadId"), spec, offset, output, buffer, check)
                        offset += DownloadBytes.length(offset, spec.size)
                    }
                }
            }
            if (!file.inputStream().use { DownloadBytes.verify(it, spec.size, spec.version, check) }) throw ProtocolFailure("CONTENT_HASH_MISMATCH")
            return read(file, false)
        } finally { file.delete() }
    }
    fun download(client: ProductClient, resource: JSONObject, previewOnly: Boolean = false, check: () -> Unit = {}, progress: (Int) -> Unit = {}): File =
        synchronized(TransferStore.fileLock) { downloadLocked(client, resource, previewOnly, null, check, progress) }
    private fun downloadLocked(client: ProductClient, resource: JSONObject, previewOnly: Boolean, original: JSONObject?, check: () -> Unit, progress: (Int) -> Unit = {}): File {
        check()
        val identity = client.identity ?: throw ProtocolFailure("NOT_CONNECTED")
        val existing = transfers.list(identity.partition).firstOrNull { it.optString("kind") == "download" && it.optString("resourceId") == resource.getString("resourceId") && it.optString("expectedVersion") == resource.getString("revision") }
        val reusable = existing?.optJSONObject("prepared")?.takeIf { runCatching { java.time.Instant.parse(it.getString("expiresAt")) > client.serverNow() }.getOrDefault(false) }
        val prepared = original ?: reusable ?: client.prepareDownload(JSONObject().put("resourceId", resource.getString("resourceId")).put("expectedVersion", resource.getString("revision")), check, timeoutSeconds = 30)
        check()
        val size = prepared.getString("sizeBytes").toLong()
        if (size !in 0..MAX_BYTES) throw ProtocolFailure("FILE_TOO_LARGE")
        val version = prepared.getString("contentVersion")
        if (previewOnly && resource.getString("resourceId").startsWith("attachment:") && version != resource.getString("revision"))
            throw ProtocolFailure("SOURCE_CHANGED")
        val previous = existing?.takeIf { it.optString("contentVersion") == version }
        val id = previous?.getString("id") ?: UUID.randomUUID().toString()
        val directory = File(context.filesDir, "exports").apply { mkdirs() }
        if (java.nio.file.Files.isSymbolicLink(directory.toPath()) || directory.canonicalFile.parentFile != context.filesDir.canonicalFile || !LocalFiles.validId(id)) throw ProtocolFailure("LOCAL_STORAGE_FAILED")
        val name = LocalFiles.downloadName(prepared.getString("name"))
        val complete = File(directory, "$id-$name")
        val partial = File(directory, "$id.part")
        val record = previous?.let { JSONObject(it.toString()) } ?: JSONObject().put("id", id).put("partition", identity.partition).put("kind", "download").put("resourceId", resource.getString("resourceId")).put("contentVersion", version).put("confirmedBytes", 0L).put("expectedVersion", resource.getString("revision")).put("prepared", prepared)
        if (java.nio.file.Files.isSymbolicLink(complete.toPath()) || java.nio.file.Files.isSymbolicLink(partial.toPath())) throw ProtocolFailure("LOCAL_STORAGE_FAILED")
        if (previous == null || !previewOnly) record.put("copyPurpose", if (previewOnly) "preview" else "retained")
        record.put("prepared", prepared)
        if (complete.isFile && complete.length() == size && localIO { hash(complete) } == version) {
            record.put("state", "ready").put("path", complete.absolutePath).put("confirmedBytes", size).remove("localCopyRemoved")
            transfers.save(record)
            return complete
        }
        record.put("state", "receiving").put("path", complete.absolutePath)
        transfers.save(record)
        var offset = record.getLong("confirmedBytes")
        if (offset < 0 || offset > partial.length() || offset > size) offset = 0
        if (partial.exists() && partial.length() != offset) localIO { RandomAccessFile(partial, "rw").use { it.setLength(offset) } }
        localIO { localFiles.reserve(size - offset, record) }
        connection.http(identity, client) { transport, credential ->
            localIO { RandomAccessFile(partial, "rw") }.use { output ->
                localIO { output.seek(offset) }
                while (offset < size) {
                    check()
                    val end = minOf(size - 1, offset + CHUNK_BYTES - 1)
                    transport.request("/v1/resources/${prepared.getString("downloadId")}", credential = credential, headers = mapOf("If-Match" to "\"$version\"", "Range" to "bytes=$offset-$end")).use { response ->
                        val bytes = DownloadBytes.rangeBody(response, version, offset, end, size).bytes()
                        if (bytes.size.toLong() != end - offset + 1) throw ProtocolFailure("RESOURCE_UNAVAILABLE")
                        localIO { output.write(bytes); output.fd.sync() }; offset += bytes.size
                        record.put("confirmedBytes", offset); transfers.save(record)
                        progress((offset * 100 / size).toInt())
                    }
                }
                localIO { output.fd.sync() }
            }
        }
        if (localIO { hash(partial) } != version) { record.put("confirmedBytes", 0); transfers.save(record); throw ProtocolFailure("CONTENT_HASH_MISMATCH") }
        if (!partial.renameTo(complete)) throw ProtocolFailure("LOCAL_STORAGE_FAILED")
        record.put("state", "ready").put("path", complete.absolutePath).remove("localCopyRemoved"); transfers.save(record)
        return complete
    }
    companion object {
        internal fun uploadLimit(policy: JSONObject, mimeType: String): Long {
            fun includes(key: String): Boolean = policy.getJSONArray(key).let { values -> (0 until values.length()).any { values.getString(it) == mimeType } }
            return when {
                mimeType.startsWith("text/") || includes("textMimeTypes") -> policy.getLong("textBytes")
                mimeType == "application/pdf" -> policy.getLong("maxBytes")
                includes("imageMimeTypes") || includes("documentMimeTypes") -> policy.getLong("mediaBytes")
                else -> policy.getLong("maxBytes")
            }
        }
        internal fun stagedFile(context: Context, transfer: JSONObject): File? {
            val id = transfer.optString("id")
            val directory = File(context.filesDir, "staging")
            if (transfer.optString("kind") != "upload" || !LocalFiles.validId(id) || java.nio.file.Files.isSymbolicLink(directory.toPath())) return null
            val expected = File(directory, id)
            val recorded = File(transfer.optString("path"))
            if (java.nio.file.Files.isSymbolicLink(expected.toPath()) || java.nio.file.Files.isSymbolicLink(recorded.toPath()) ||
                !expected.isFile || expected.canonicalFile != recorded.canonicalFile) return null
            return expected.canonicalFile
        }
        const val MAX_BYTES = 64L * 1024 * 1024
        const val CHUNK_BYTES = 1024 * 1024
        fun hex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it) }
        fun hash(bytes: ByteArray): String = hex(MessageDigest.getInstance("SHA-256").digest(bytes))
        fun hash(file: File): String { val digest = MessageDigest.getInstance("SHA-256"); file.inputStream().use { input -> val bytes = ByteArray(65536); while (true) { val count = input.read(bytes); if (count < 0) break; digest.update(bytes, 0, count) } }; return hex(digest.digest()) }
    }
}
