package app.uselexora.mobile.ui

import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.session.InputFile
import org.json.JSONObject

internal enum class AttachmentTone { Pdf, Sheet, Document, Slides, Other }
internal data class AttachmentCard(val title: String, val format: String, val tone: AttachmentTone)

private val formatSuffix = Regex("[a-zA-Z0-9]{1,5}")

internal fun attachmentCard(name: String): AttachmentCard {
    val stem = name.substringBeforeLast('.')
    val suffix = name.substringAfterLast('.', "")
    if (stem.isBlank() || !formatSuffix.matches(suffix)) return AttachmentCard(name, "FILE", AttachmentTone.Other)
    val format = suffix.uppercase()
    val tone = when (format) {
        "PDF" -> AttachmentTone.Pdf
        "XLS", "XLSX", "XLSM", "ODS", "CSV", "TSV" -> AttachmentTone.Sheet
        "DOC", "DOCX", "DOCM", "ODT", "RTF", "TXT", "MD" -> AttachmentTone.Document
        "PPT", "PPTX", "ODP", "KEY" -> AttachmentTone.Slides
        else -> AttachmentTone.Other
    }
    return AttachmentCard(stem, format, tone)
}

internal fun pendingAttachmentItem(record: JSONObject, editable: Boolean, connected: Boolean, active: Boolean): MobileAttachmentItem {
    val file = record.optJSONObject("file")
    val state = record.optString("state")
    val failure = record.optString("failureCode").uppercase()
    val hasPath = (record.opt("path") as? String)?.isNotBlank() == true
    val capture = record.optString("kind") == "capture"
    val mayRetry = editable && !active

    fun item(
        label: Int, retry: AttachmentRetry? = null, hint: Int? = null, progress: Boolean = false,
        status: AttachmentStatus = AttachmentStatus.Attention,
    ): MobileAttachmentItem {
        var text = mobileText(label)
        if (hint != null) text += " · ${mobileText(hint)}"
        var fraction: Float? = null
        if (progress) {
            val size = file?.optLong("sizeBytes", -1L) ?: -1L
            val confirmed = record.optLong("confirmedBytes", -1L)
            if (size > 0 && confirmed in 0L..size) {
                fraction = confirmed.toFloat() / size
                text = mobileText(R.string.attachment_confirmed_progress, text, (100.0 * confirmed / size).toInt())
            }
        }
        return MobileAttachmentItem(
            id = "transfer:${record.getString("id")}",
            name = (file?.opt("name") as? String)?.takeIf(String::isNotBlank) ?: mobileText(R.string.mobile_attachment),
            mimeType = (file?.opt("mimeType") as? String).orEmpty(),
            stateLabel = text,
            canRemove = editable,
            retry = retry.takeIf { mayRetry },
            file = InputFile.from(record),
            progress = fraction,
            status = status,
        )
    }

    fun resumable(
        label: Int, tapHint: Boolean = true, progress: Boolean = false, status: AttachmentStatus = AttachmentStatus.Attention,
    ): MobileAttachmentItem {
        val hint = when {
            !connected -> R.string.attachment_reconnect_retry
            !editable -> R.string.label_read_only
            !active && tapHint -> R.string.attachment_tap_resume
            else -> null
        }
        return item(label, AttachmentRetry.Resume.takeIf { connected }, hint, progress, status)
    }

    if (!hasPath && state in setOf("preparing", "prepareFailed")) {
        if (state == "preparing" && active) return item(R.string.mobile_preparing, status = AttachmentStatus.Busy)
        val label = when {
            failure == "FILE_TOO_LARGE" -> R.string.error_file_too_large
            failure in setOf("LOCAL_CACHE_FULL", "LOCAL_STORAGE_FAILED") -> R.string.attachment_prepare_space_choose
            state == "preparing" -> R.string.attachment_prepare_interrupted_choose
            else -> R.string.attachment_prepare_failed_choose
        }
        return item(label, AttachmentRetry.ChooseFile)
    }
    if (!hasPath || failure in setOf("SOURCE_CHANGED", "CONTENT_HASH_MISMATCH", "UPLOAD_CONFLICT", "LOCAL_COPY_UNAVAILABLE") ||
        (capture && failure == "RESOURCE_UNAVAILABLE")) return item(R.string.attachment_replace_damaged)
    when (failure) {
        "FILE_TYPE_UNSUPPORTED", "FILE_TOO_LARGE" -> return item(R.string.attachment_replace_rejected)
        "NOT_AUTHORIZED" -> return item(R.string.attachment_auth_retry, AttachmentRetry.Resume.takeIf { connected })
        "LOCAL_FILE_FAILED", "LOCAL_STORAGE_FAILED", "LOCAL_CACHE_FULL" -> return resumable(R.string.attachment_check_space_retry, tapHint = false)
    }
    return when (state) {
        "captured" -> when {
            failure.isNotEmpty() -> resumable(R.string.attachment_upload_failed)
            active -> item(R.string.mobile_preparing, status = AttachmentStatus.Busy)
            else -> resumable(R.string.mobile_photo_awaiting_attachment)
        }
        "staged" -> when {
            !connected -> item(R.string.attachment_waiting_connection, status = AttachmentStatus.Waiting)
            active -> item(R.string.attachment_uploading, status = AttachmentStatus.Busy)
            else -> resumable(R.string.attachment_waiting_upload, tapHint = false, status = AttachmentStatus.Waiting)
        }
        "receiving" -> if (active && connected) item(R.string.attachment_uploading, progress = true, status = AttachmentStatus.Busy) else resumable(R.string.attachment_upload_interrupted, progress = true)
        "ready" -> if (active && connected) item(R.string.attachment_binding_active, status = AttachmentStatus.Busy)
            else resumable(R.string.attachment_binding_pending, status = AttachmentStatus.Waiting)
        "failed" -> resumable(R.string.attachment_upload_failed, progress = true)
        "interrupted" -> resumable(R.string.attachment_upload_interrupted, progress = true)
        else -> item(R.string.attachment_unknown_state)
    }
}

internal fun placeholderAttachmentItem(transferId: String, editable: Boolean, active: Boolean = true): MobileAttachmentItem =
    pendingAttachmentItem(JSONObject().put("id", transferId).put("kind", "upload").put("state", "preparing"), editable, connected = false, active = active)
