package app.uselexora.mobile.ui

import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.R
import app.uselexora.mobile.session.MobileOperationFailure

internal val MobileOperationFailure.scanLabel: Int? get() = when (code) {
    "NOT_AUTHORIZED", "DATA_GENERATION_CHANGED" -> R.string.service_pair_again
    "TLS_IDENTITY_MISMATCH" -> R.string.service_check_code
    else -> null
}

internal val MobileOperationFailure?.requiresRelaySettings: Boolean get() =
    this?.code in setOf("RELAY_DISABLED", "RELAY_CREDENTIAL_UNAVAILABLE", "RELAY_LOGIN_REQUIRED", "RELAY_FORBIDDEN", "RELAY_ACCOUNT_MISMATCH")

internal val MobileUiState.serviceAttention: MobileOperationFailure? get() =
    connectionFailure?.takeIf { !connected && (it.scanLabel != null || it.code == "PROTOCOL_INCOMPATIBLE" || it.code?.startsWith("RELAY_") == true) }

internal fun MobileOperationFailure.connectionMessage(): String = when (code) {
    "NOT_AUTHORIZED" -> mobileText(R.string.service_authorization_expired)
    "TLS_IDENTITY_MISMATCH" -> mobileText(R.string.service_identity_mismatch)
    "DATA_GENERATION_CHANGED" -> mobileText(R.string.service_data_changed)
    "PROTOCOL_INCOMPATIBLE", "INVALID_ENDPOINT", "INVALID_PAIRING_CODE", "PAIRING_EXPIRED", "PAIRING_UNAVAILABLE", "RECOVERY_CLOSED", "SERVICE_UNREACHABLE" -> MobileFailurePresentation.message(this)
    else -> if (code?.startsWith("RELAY_") == true || code?.startsWith("PIN_") == true) MobileFailurePresentation.message(this) else mobileText(R.string.mobile_pairing_failed)
}

internal fun fileErrorLabel(code: String?): Int? = when (code) {
    "LIMIT_EXCEEDED" -> R.string.download_service_busy
    "RESOURCE_EXPORT_LIMIT" -> R.string.download_export_limit
    "VERSION_CHANGED", "CONTENT_HASH_MISMATCH" -> R.string.mobile_content_changed_or_verification_failed_load_it_again
    "RESOURCE_UNAVAILABLE", "OBJECT_DELETED" -> R.string.download_file_unavailable
    "FILE_TOO_LARGE" -> R.string.download_file_too_large
    else -> null
}

object MobileFailurePresentation {
    val NETWORK_UNAVAILABLE_NOTICE get() = mobileText(R.string.error_service_unreachable)
    fun fileMessage(failure: MobileOperationFailure): String = fileErrorLabel(failure.code)?.let { mobileText(it) }
        ?: message(failure, R.string.file_copy_failed)
    fun message(failure: MobileOperationFailure, fallback: Int = R.string.error_unknown): String = when (failure.code) {
        "COMMAND_RESULT_UNKNOWN" -> mobileText(R.string.error_command_result_unknown)
        "DATA_GENERATION_CHANGED" -> mobileText(R.string.error_data_generation_changed)
        "NOT_CONNECTED" -> mobileText(R.string.error_not_connected)
        "INVALID_ENDPOINT" -> mobileText(R.string.error_invalid_endpoint)
        "INVALID_PAIRING_CODE" -> mobileText(R.string.error_invalid_pairing_code)
        "PAIRING_EXPIRED", "PAIRING_UNAVAILABLE", "PAIRING_USED", "RECOVERY_CLOSED" -> mobileText(R.string.error_pairing_expired)
        "PIN_INVALID" -> mobileText(R.string.pin_invalid)
        "PIN_UNAVAILABLE" -> mobileText(R.string.pin_unavailable)
        "PIN_RATE_LIMITED" -> mobileText(R.string.pin_rate_limited)
        "RELAY_DISABLED" -> mobileText(R.string.relay_enable_required)
        "RELAY_CREDENTIAL_UNAVAILABLE" -> mobileText(R.string.relay_credential_unavailable)
        "RELAY_LOGIN_REQUIRED" -> mobileText(R.string.relay_expired)
        "RELAY_ACCOUNT_MISMATCH" -> mobileText(R.string.relay_account_mismatch)
        "RELAY_LOGIN_FAILED" -> mobileText(R.string.relay_login_failed)
        "RELAY_LOGIN_TIMEOUT" -> mobileText(R.string.relay_login_timeout)
        "RELAY_FORBIDDEN" -> mobileText(R.string.relay_forbidden)
        "RELAY_RATE_LIMITED" -> mobileText(R.string.relay_rate_limited)
        "RELAY_UNAVAILABLE" -> mobileText(R.string.relay_unavailable)
        "RELAY_ORIGIN_MISMATCH", "RELAY_TLS_FAILED" -> mobileText(R.string.relay_verification_failed)
        "RELAY_INVALID_RESPONSE" -> mobileText(R.string.relay_invalid_response)
        "TLS_IDENTITY_MISMATCH" -> mobileText(R.string.error_tls_identity_mismatch)
        "NOT_AUTHORIZED" -> mobileText(R.string.error_not_authorized)
        "PROTOCOL_INCOMPATIBLE" -> mobileText(R.string.error_protocol_incompatible)
        "REVIEW_CHANGED", "REVIEW_REQUIRED", "APPROVAL_ALREADY_RESOLVED" -> mobileText(R.string.error_review_changed)
        "QUESTION_ALREADY_RESOLVED", "QUESTION_NOT_PENDING", "QUESTION_CLOSED" -> mobileText(R.string.error_question_already_resolved)
        "QUESTION_NOT_FOUND", "QUESTION_STALE", "QUESTION_SCOPE_MISMATCH", "QUESTION_BRANCH_CHANGED" -> mobileText(R.string.error_question_not_found)
        "QUESTION_ANSWER_INVALID", "QUESTION_INVALID_ANSWER", "QUESTION_RESPONSE_INVALID" -> mobileText(R.string.error_question_answer_invalid)
        "QUEUE_CHANGED" -> mobileText(R.string.error_queue_changed)
        "INPUT_DELIVERY_TARGET_UNAVAILABLE", "INPUT_DELIVERY_INCOMPATIBLE" -> mobileText(R.string.error_input_delivery_target_unavailable)
        "SERVICE_INSTANCE_CHANGED" -> mobileText(R.string.error_service_instance_changed)
        "LOCAL_DRAFT_DIRTY" -> mobileText(R.string.error_local_draft_dirty)
        "DRAFT_CONFLICT" -> mobileText(R.string.error_draft_conflict)
        "SOURCE_CHANGED" -> mobileText(R.string.error_source_changed)
        "LOCAL_COPY_UNAVAILABLE" -> mobileText(R.string.error_local_copy_unavailable)
        "ATTACHMENTS_NOT_READY" -> mobileText(R.string.error_attachments_not_ready)
        "SERVICE_UNREACHABLE" -> NETWORK_UNAVAILABLE_NOTICE
        "FILE_TOO_LARGE" -> mobileText(R.string.error_file_too_large)
        "LOCAL_PREVIEW_FULL" -> mobileText(R.string.preview_cache_full)
        "LOCAL_CACHE_FULL" -> mobileText(R.string.error_local_cache_full)
        "LOCAL_FILE_FAILED" -> mobileText(R.string.error_local_file_failed)
        "LOCAL_FILE_IN_USE" -> mobileText(R.string.error_local_file_in_use)
        "DOWNLOAD_EMPTY_DESTINATION_REQUIRED" -> mobileText(R.string.download_new_document_required)
        "DOCUMENT_SAVE_FAILED" -> mobileText(R.string.error_document_save_failed)
        "UPLOAD_ALREADY_ADOPTED" -> mobileText(R.string.error_upload_already_adopted)
        "RESOURCE_UNAVAILABLE", "OBJECT_DELETED" -> mobileText(R.string.error_resource_unavailable)
        "UPLOAD_CONFLICT", "CONTENT_HASH_MISMATCH" -> mobileText(R.string.error_upload_conflict)
        "LOCAL_STORAGE_FAILED" -> mobileText(R.string.error_local_storage_failed)
        "FILE_TYPE_UNSUPPORTED" -> mobileText(R.string.error_file_type_unsupported)
        "METHOD_NOT_AVAILABLE" -> mobileText(R.string.error_method_not_available)
        "DESKTOP_UNAVAILABLE" -> mobileText(R.string.error_desktop_unavailable)
        "CONTENT_UNSUPPORTED" -> mobileText(R.string.error_content_unsupported)
        "LIMIT_EXCEEDED", "PAGE_TOO_LARGE" -> mobileText(R.string.error_sync_capacity)
        "SYNC_INVALID", "RESYNC_REQUIRED" -> mobileText(R.string.error_sync_interrupted)
        else -> mobileText(fileErrorLabel(failure.code) ?: fallback)
    }
}
