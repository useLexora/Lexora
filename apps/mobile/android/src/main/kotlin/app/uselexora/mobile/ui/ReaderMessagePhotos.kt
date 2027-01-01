package app.uselexora.mobile.ui

import app.uselexora.mobile.preview.PreviewKind
import app.uselexora.mobile.preview.PreviewPolicy
import org.json.JSONArray
import org.json.JSONObject

internal data class ReaderPhotoState(val status: String, val thumbnail: String? = null) {
    fun wire(resource: JSONObject) = JSONObject().put("revision", resource.getString("revision")).put("status", status).apply {
        thumbnail?.let { put("thumbnail", it) }
    }
}

internal object ReaderMessagePhotos {
    fun isPhoto(role: String, resource: JSONObject): Boolean = role == "user" && resource.optString("kind") == "attachment" &&
        (resource.opt("revision") as? String)?.isNotBlank() == true && PreviewPolicy.kind(resource.optString("name"), resource.optString("mimeType")) == PreviewKind.IMAGE

    fun canLoad(resource: JSONObject) = resource.optString("availability") == "ready" && withinThumbnailLimit(resource)

    private fun galleryItems(message: JSONObject): List<JSONObject> {
        val items = message.optJSONArray("resources") ?: return emptyList()
        return (0 until items.length()).mapNotNull { index ->
            items.optJSONObject(index)?.takeIf { isPhoto(message.optString("role"), it) && it.optString("availability") == "ready" }
        }
    }

    fun gallery(messages: List<JSONObject>, selected: JSONObject): JSONObject? {
        if (!isPhoto("user", selected)) return null
        for (message in messages) {
            val items = galleryItems(message)
            val index = items.indexOfFirst { it === selected }
            if (index >= 0 && items.size > 1) return snapshot(items, index)
        }
        return null
    }

    fun artifacts(items: List<JSONObject>, selected: JSONObject): JSONObject? {
        if (selected.optString("kind") != "artifact") return null
        val photos = items.filter { item ->
            item.optString("kind") == "artifact" && item.optString("availability") in setOf("ready", "export_required") &&
                item.optString("revision").isNotBlank() && item.optString("sizeBytes").toLongOrNull()?.let { it in 1..PreviewPolicy.MAX_FILE_BYTES } == true &&
                PreviewPolicy.kind(item.optString("name"), item.optString("mimeType")) == PreviewKind.IMAGE
        }
        val index = photos.indexOfFirst { it === selected }
        return if (index >= 0 && photos.size > 1) snapshot(photos, index) else null
    }

    fun single(selected: JSONObject) = snapshot(listOf(selected), 0)

    private fun snapshot(items: List<JSONObject>, index: Int): JSONObject {
        // A run can publish thousands of files. Keep the Activity intent below the Binder transaction limit.
        val start = (index - 50).coerceIn(0, maxOf(0, items.size - 100))
        val fields = arrayOf("resourceId", "revision", "name", "mimeType", "sizeBytes", "bindingId", "localInputId", "localScope")
        val photos = JSONArray(items.subList(start, minOf(items.size, start + 100)).map { JSONObject(it, fields) })
        return JSONObject().put("index", index - start).put("photos", photos)
    }

    fun resolve(message: JSONObject?, action: JSONObject): JSONObject? {
        if (message == null || message.optString("id") != action.optString("id")) return null
        val resources = message.optJSONArray("resources") ?: return null
        for (index in 0 until resources.length()) {
            val resource = resources.optJSONObject(index) ?: continue
            if (resource.optString("resourceId") == action.optString("resourceId") && resource.optString("revision") == action.optString("revision") &&
                isPhoto(message.optString("role"), resource)) return resource
        }
        return null
    }
}
