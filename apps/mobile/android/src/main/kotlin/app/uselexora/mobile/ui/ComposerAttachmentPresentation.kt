package app.uselexora.mobile.ui

import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import org.json.JSONObject

internal fun pendingAttachmentItem(record: JSONObject, editable: Boolean, connected: Boolean, active: Boolean): MobileAttachmentItem {
    val file = record.optJSONObject("file")
    val state = record.optString("state")
    val failure = record.optString("failureCode").uppercase()
    val hasPath = (record.opt("path") as? String)?.isNotBlank() == true
    val capture = record.optString("kind") == "capture"
    val mayRetry = editable && !active

    fun item(label: Int, retry: AttachmentRetry? = null, hint: Int? = null, progress: Boolean = false): MobileAttachmentItem {
        var text = mobileText(label)
        if (hint != null) text += " · ${mobileText(hint)}"
        if (progress) {
            val size = file?.optLong("sizeBytes", -1L) ?: -1L
            val confirmed = record.optLong("confirmedBytes", -1L)
            if (size > 0 && confirmed in 0L..size) {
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
        )
    }

    fun resumable(label: Int, tapHint: Boolean = true, progress: Boolean = false): MobileAttachmentItem {
        val hint = when {
            !connected -> R.string.attachment_reconnect_retry
            !editable -> R.string.label_read_only
            !active && tapHint -> R.string.attachment_tap_resume
            else -> null
        }
        return item(label, AttachmentRetry.Resume.takeIf { connected }, hint, progress)
    }

    if (!hasPath && state in setOf("preparing", "prepareFailed")) {
        if (state == "preparing" && active) return item(R.string.mobile_preparing)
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
            active -> item(R.string.mobile_preparing)
            else -> resumable(R.string.mobile_photo_awaiting_attachment)
        }
        "staged" -> when {
            !connected -> item(R.string.attachment_waiting_connection)
            active -> item(R.string.attachment_uploading)
            else -> resumable(R.string.attachment_waiting_upload, tapHint = false)
        }
        "receiving" -> if (active && connected) item(R.string.attachment_uploading, progress = true) else resumable(R.string.attachment_upload_interrupted, progress = true)
        "ready" -> if (active && connected) item(R.string.attachment_binding_active) else resumable(R.string.attachment_binding_pending)
        "failed" -> resumable(R.string.attachment_upload_failed, progress = true)
        "interrupted" -> resumable(R.string.attachment_upload_interrupted, progress = true)
        else -> item(R.string.attachment_unknown_state)
    }
}

internal fun placeholderAttachmentItem(transferId: String, editable: Boolean, active: Boolean = true): MobileAttachmentItem =
    pendingAttachmentItem(JSONObject().put("id", transferId).put("kind", "upload").put("state", "preparing"), editable, connected = false, active = active)
