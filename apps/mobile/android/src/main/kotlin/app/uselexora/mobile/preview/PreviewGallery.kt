package app.uselexora.mobile.preview

import android.content.Context
import androidx.compose.runtime.mutableStateMapOf
import app.uselexora.mobile.MobileApplication
import app.uselexora.mobile.network.DownloadState
import app.uselexora.mobile.network.Downloads
import app.uselexora.mobile.network.ImageVariant
import app.uselexora.mobile.network.MobileFiles
import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.storage.LocalStore
import app.uselexora.mobile.storage.SavedDownloadFiles
import app.uselexora.mobile.storage.TransferStore
import app.uselexora.mobile.ui.TaskFileCopies
import app.uselexora.mobile.ui.withinThumbnailLimit
import org.json.JSONObject
import java.io.File

internal data class PreviewInfo(val name: String, val mime: String, val size: Long)

internal class PreviewFile(context: Context, path: String, val name: String, val mime: String) {
    val file = PreviewPolicy.exportedFile(File(context.filesDir, "exports"), path)
    val info = PreviewInfo(name, mime, file.length())
}

internal data class LoadedPhoto(val source: PreviewFile? = null, val preview: PreviewPage? = null)

internal class PreviewGallery(snapshot: JSONObject) {
    private val partition = snapshot.getString("partition")
    private val photos = snapshot.getJSONArray("photos")
    val count = photos.length()
    val initial = snapshot.getInt("index")
    val pages = mutableStateMapOf<Int, PreviewPage>()

    init { require(count > 0 && initial in 0 until count) }

    fun info(index: Int): PreviewInfo = photos.getJSONObject(index).let {
        PreviewInfo(it.getString("name"), it.getString("mimeType"), it.optLong("sizeBytes"))
    }

    fun localPage(context: Context, index: Int, renderer: PreviewClient): PreviewPage? {
        val photo = photos.getJSONObject(index)
        if (!withinThumbnailLimit(photo)) return null
        val file = LocalStore(context).use { store -> TransferStore(context).use { transfers ->
            TaskFileCopies(context, transfers, store).forThumbnail(partition, photo)
        } } ?: return null
        return renderer.render(file, PreviewKind.IMAGE)
    }

    fun load(context: Context, index: Int, renderer: PreviewClient, cached: PreviewPage?, original: Boolean,
             check: () -> Unit, progress: (Int) -> Unit): LoadedPhoto {
        val photo = photos.getJSONObject(index)
        val (name, mime, size) = info(index)
        val id = photo.getString("resourceId")
        val version = photo.getString("revision")
        require(PreviewPolicy.kind(name, mime) == PreviewKind.IMAGE && version.isNotBlank())
        if (size !in 0..PreviewPolicy.MAX_FILE_BYTES) throw ProtocolFailure("FILE_TOO_LARGE")
        fun local(file: File) = LoadedPhoto(source = PreviewFile(context, file.absolutePath, name, mime))
        return LocalStore(context).use { store -> TransferStore(context).use { transfers ->
            TaskFileCopies(context, transfers, store).forAction(partition, photo)?.let { return local(it) }
            val records = Downloads.get(context).records(partition).filter { it.resourceId == id && it.revision == version }
            if (records.any { it.state != DownloadState.COMPLETED && it.state != DownloadState.CANCELLED })
                throw ProtocolFailure("LOCAL_COPY_UNAVAILABLE")
            val saved = records.firstOrNull { it.state == DownloadState.COMPLETED && (id.startsWith("artifact:") || it.contentVersion == version) }
            if (saved != null) return local(SavedDownloadFiles(context, transfers, store).preview(saved))
            if (photo.has("localInputId")) throw ProtocolFailure("LOCAL_COPY_UNAVAILABLE")
            if (!original && cached != null) return LoadedPhoto(preview = cached)
            check()
            val connection = (context.applicationContext as MobileApplication).connection
            connection.withPreviewClient(partition) { client ->
                check()
                val files = MobileFiles(context, transfers, store, connection)
                if (original) local(files.download(client, photo, previewOnly = true, check = check, progress = progress))
                else files.withImage(client, photo, ImageVariant.PREVIEW, check) { file, isOriginal ->
                    if (isOriginal) local(file) else LoadedPhoto(preview = renderer.render(file, PreviewKind.IMAGE))
                }
            }
        } }
    }
}
