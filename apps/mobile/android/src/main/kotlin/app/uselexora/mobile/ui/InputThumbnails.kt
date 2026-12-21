package app.uselexora.mobile.ui

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import androidx.core.graphics.scale
import app.uselexora.mobile.network.MobileFiles
import app.uselexora.mobile.preview.PreviewClient
import app.uselexora.mobile.preview.PreviewKind
import app.uselexora.mobile.session.InputAttachment
import app.uselexora.mobile.session.InputFile
import app.uselexora.mobile.storage.TransferStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.File

internal fun renderThumbnail(context: Context, file: File): ByteArray = PreviewClient(context).use { preview ->
    val bitmap = checkNotNull(preview.render(file, PreviewKind.IMAGE).bitmap)
    try {
        val scale = minOf(1.0, 320.0 / maxOf(bitmap.width, bitmap.height))
        val small = bitmap.scale(maxOf(1, (bitmap.width * scale).toInt()), maxOf(1, (bitmap.height * scale).toInt()))
        try {
            ByteArrayOutputStream().also { check(small.compress(Bitmap.CompressFormat.PNG, 100, it)) }
                .toByteArray().also { check(it.size <= 512 * 1024) }
        } finally { if (small !== bitmap) small.recycle() }
    } finally { bitmap.recycle() }
}

internal class InputThumbnails(private val context: Context, private val transfers: TransferStore) {
    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    private val worker = Dispatchers.IO.limitedParallelism(1)
    private val images = linkedMapOf<InputFile, ByteArray>()
    private val submitted = linkedMapOf<ReaderArtifactKey, InputFile>()

    @Synchronized fun handOff(attachments: Collection<InputAttachment>) {
        for (item in attachments) {
            val file = item.file ?: continue
            val id = file.attachmentId ?: continue
            submitted[ReaderArtifactKey(file.partition, "attachment:$id", file.sha256)] = file.copy(attachmentId = null)
            if (submitted.size > 32) submitted.remove(submitted.keys.first())
        }
    }

    @Synchronized fun cached(key: ReaderArtifactKey): ByteArray? = submitted[key]?.let(images::get)

    suspend fun load(file: InputFile): Bitmap? = withContext(worker) {
        val key = file.copy(attachmentId = null)
        val bytes = synchronized(this@InputThumbnails) { images[key] } ?: run {
            val record = transfers.get(file.transferId) ?: return@withContext null
            if (record.optBoolean("localCopyRemoved") || InputFile.from(record)?.copy(attachmentId = null) != key) return@withContext null
            val source = MobileFiles.stagedFile(context, record) ?: return@withContext null
            if (source.length() != file.size || MobileFiles.hash(source) != file.sha256) return@withContext null
            renderThumbnail(context, source).also { png ->
                synchronized(this@InputThumbnails) {
                    images[key] = png
                    while (images.size > 32 || images.values.sumOf { it.size } > 8 * 1024 * 1024) images.remove(images.keys.first())
                }
            }
        }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
    }
}
