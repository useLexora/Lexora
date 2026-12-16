package app.uselexora.mobile.session

import org.json.JSONArray
import org.json.JSONObject

data class InputFile(
    val partition: String, val inputId: String, val transferId: String,
    val size: Long, val sha256: String, val attachmentId: String?,
) {
    companion object {
        fun from(record: JSONObject): InputFile? {
            if (record.optString("kind") != "upload") return null
            val file = record.optJSONObject("file") ?: return null
            val version = (file.opt("sha256") as? String)?.takeIf { it.isNotEmpty() } ?: return null
            val attachment = (record.opt("attachmentId") as? String)?.takeIf {
                it.isNotBlank() && record.optString("contentVersion") == version
            }
            return InputFile(record.optString("partition"), record.optString("inputId"), record.getString("id"),
                file.optLong("sizeBytes"), version, attachment)
        }
    }
}

data class InputAttachment(val id: String, val name: String, val mimeType: String = "", val file: InputFile? = null)

internal fun inputResources(attachments: List<InputAttachment>, localScope: String? = null) = JSONArray(attachments.map { item ->
    val file = item.file
    val attachment = file?.attachmentId
    JSONObject().put("bindingId", item.id).put("name", item.name).put("mimeType", item.mimeType)
        .put("resourceId", attachment?.let { "attachment:$it" } ?: "input:${item.id}")
        .put("kind", "attachment").put("sizeBytes", file?.size?.toString()).apply {
            if (file != null && attachment != null) {
                put("revision", file.sha256).put("availability", "ready")
                if (localScope != null && file.inputId.isNotBlank()) put("localScope", localScope).put("localInputId", file.inputId)
            }
        }
})
