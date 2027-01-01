package app.uselexora.mobile.preview

import java.io.File
import java.util.Locale

enum class PreviewKind { TEXT, IMAGE, PDF }

internal enum class PreviewBudget(private val maxPixels: Int, private val maxEdge: Int) {
    PREVIEW(PreviewPolicy.MAX_PIXELS, PreviewPolicy.MAX_EDGE),
    ORIGINAL(8 * 1024 * 1024, 4096);

    fun fits(width: Int, height: Int) = width in 1..maxEdge && height in 1..maxEdge && width.toLong() * height <= maxPixels

    fun pixelBytes(width: Int, height: Int): Int {
        require(fits(width, height))
        return width * height * Int.SIZE_BYTES
    }

    fun imageSampleSize(width: Int, height: Int): Int {
        require(width > 0 && height > 0 && width.toLong() * height <= 100_000_000L)
        var sample = 1
        // Decoders can round odd sampled dimensions up rather than down.
        while (!fits(1 + (width - 1) / sample, 1 + (height - 1) / sample)) sample *= 2
        return sample
    }
}

object PreviewPolicy {
    const val MAX_FILE_BYTES = 64L * 1024 * 1024
    const val MAX_TEXT_CHARS = 65536
    const val MAX_PIXELS = 1048576
    const val MAX_EDGE = 1600
    internal fun budget(kind: PreviewKind, original: Boolean) =
        if (kind == PreviewKind.IMAGE && original) PreviewBudget.ORIGINAL else PreviewBudget.PREVIEW
    private val activeExtensions = setOf("html", "htm", "xhtml", "svg", "svgz", "mhtml")
    private val textTypes = setOf("text/plain", "text/markdown", "text/csv", "text/tab-separated-values", "text/yaml", "application/json", "application/x-ndjson", "application/yaml")
    private val imageTypes = setOf("image/png", "image/jpeg", "image/webp", "image/gif", "image/bmp")
    fun kind(name: String, mime: String): PreviewKind? {
        if (name.substringAfterLast('.', "").lowercase(Locale.ROOT) in activeExtensions) return null
        return when (mime.substringBefore(';').trim().lowercase(Locale.ROOT)) {
            in textTypes -> PreviewKind.TEXT
            in imageTypes -> PreviewKind.IMAGE
            "application/pdf" -> PreviewKind.PDF
            else -> null
        }
    }
    fun exportedFile(directory: File, path: String): File {
        require(!java.nio.file.Files.isSymbolicLink(directory.toPath()) && !java.nio.file.Files.isSymbolicLink(File(path).toPath()))
        val file = File(path).canonicalFile
        require(file.parentFile == directory.canonicalFile && file.isFile && file.length() in 0..MAX_FILE_BYTES)
        return file
    }
    fun dimensions(width: Int, height: Int): Pair<Int, Int> {
        require(width > 0 && height > 0)
        val scale = minOf(1.0, MAX_EDGE.toDouble() / maxOf(width, height), kotlin.math.sqrt(MAX_PIXELS.toDouble() / width / height))
        return maxOf(1, (width * scale).toInt()) to maxOf(1, (height * scale).toInt())
    }
}
