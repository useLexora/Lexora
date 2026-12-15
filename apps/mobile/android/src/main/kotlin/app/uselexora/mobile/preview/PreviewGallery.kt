package app.uselexora.mobile.preview

import android.content.Context
import androidx.compose.runtime.mutableStateMapOf
import app.uselexora.mobile.MobileApplication
import app.uselexora.mobile.network.DownloadState
import app.uselexora.mobile.network.Downloads
import app.uselexora.mobile.network.MobileFiles
import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.storage.LocalStore
import app.uselexora.mobile.storage.SavedDownloadFiles
import app.uselexora.mobile.storage.TransferStore
import app.uselexora.mobile.ui.TaskFileCopies
import app.uselexora.mobile.ui.withinThumbnailLimit
import org.json.JSONObject
import java.io.File

internal class PreviewFile(context: Context, path: String, val name: String, val mime: String) {
    val file = PreviewPolicy.exportedFile(File(context.filesDir, "exports"), path)
    val size = file.length()
}

internal class PreviewGallery(snapshot: JSONObject) {
    private val partition = snapshot.getString("partition")
    private val photos = snapshot.getJSONArray("photos")
    val count = photos.length()
    val initial = snapshot.getInt("index")
    val pages = mutableStateMapOf<Int, PreviewPage>()

    init { require(count > 1 && initial in 0 until count) }

    fun localPage(context: Context, index: Int, renderer: PreviewClient): PreviewPage? {
        val photo = photos.getJSONObject(index)
        if (!withinThumbnailLimit(photo)) return null
        val file = LocalStore(context).use { store -> TransferStore(context).use { transfers ->
            TaskFileCopies(context, transfers, store).forThumbnail(partition, photo)
        } } ?: return null
        return renderer.render(file, PreviewKind.IMAGE)
    }

    fun load(context: Context, index: Int, current: () -> Boolean): PreviewFile {
        val photo = photos.getJSONObject(index)
        val name = photo.getString("name")
        val mime = photo.getString("mimeType")
        val id = photo.getString("resourceId")
        val version = photo.getString("revision")
        require(PreviewPolicy.kind(name, mime) == PreviewKind.IMAGE && version.isNotBlank())
        if (photo.optString("sizeBytes").toLongOrNull()?.let { it !in 0..PreviewPolicy.MAX_FILE_BYTES } == true)
            throw ProtocolFailure("FILE_TOO_LARGE")
        val file = LocalStore(context).use { store -> TransferStore(context).use copies@ { transfers ->
            TaskFileCopies(context, transfers, store).forAction(partition, photo)?.let { return@copies it }
            val records = Downloads.get(context).records(partition).filter { it.resourceId == id && it.revision == version }
            if (records.any { it.state != DownloadState.COMPLETED && it.state != DownloadState.CANCELLED })
                throw ProtocolFailure("LOCAL_COPY_UNAVAILABLE")
            val saved = records.firstOrNull { it.state == DownloadState.COMPLETED && it.contentVersion == version }
            if (saved != null) return@copies SavedDownloadFiles(context, transfers, store).preview(saved)
            if (!current() || photo.has("localInputId")) throw ProtocolFailure("LOCAL_COPY_UNAVAILABLE")
            val connection = (context.applicationContext as MobileApplication).connection
            connection.withPreviewClient(partition) { client ->
                if (!current()) throw ProtocolFailure("SOURCE_CHANGED")
                MobileFiles(context, transfers, store, connection).download(client, photo, previewOnly = true)
            }
        } }
        return PreviewFile(context, file.absolutePath, name, mime)
    }
}
