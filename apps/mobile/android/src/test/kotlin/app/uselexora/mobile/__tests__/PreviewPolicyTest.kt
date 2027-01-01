package app.uselexora.mobile

import app.uselexora.mobile.preview.PreviewKind
import app.uselexora.mobile.preview.PreviewPolicy
import org.junit.Assert.*
import org.junit.Test
import java.nio.file.Files

class PreviewPolicyTest {
    @Test fun activeAndUnknownContentNeverEntersNativePreview() {
        assertEquals(PreviewKind.TEXT, PreviewPolicy.kind("notes.md", "text/markdown; charset=utf-8"))
        assertEquals(PreviewKind.IMAGE, PreviewPolicy.kind("photo.jpg", "IMAGE/JPEG"))
        assertEquals(PreviewKind.PDF, PreviewPolicy.kind("report.pdf", "application/pdf"))
        for ((name, mime) in listOf("page.html" to "text/plain", "image.SVG" to "image/png", "unknown" to "image/svg+xml", "data" to "text/html", "archive.zip" to "application/octet-stream")) assertNull(PreviewPolicy.kind(name, mime))
    }
    @Test fun onlyAnExplicitImageOriginalCanExceedThePreviewBudget() {
        for (kind in PreviewKind.entries) for (original in listOf(false, true)) {
            if (kind == PreviewKind.IMAGE && original) continue
            val budget = PreviewPolicy.budget(kind, original)
            assertEquals(2, budget.imageSampleSize(1360, 920))
            assertEquals(4 * 1024 * 1024, budget.pixelBytes(1024, 1024))
            assertThrows(IllegalArgumentException::class.java) { budget.pixelBytes(1360, 920) }
            assertThrows(IllegalArgumentException::class.java) { budget.pixelBytes(1, 1601) }
        }
        val original = PreviewPolicy.budget(PreviewKind.IMAGE, true)
        assertEquals(1, original.imageSampleSize(1360, 920))
        assertEquals(1, original.imageSampleSize(1440, 3200))
        assertEquals(1, original.imageSampleSize(3840, 2160))
        assertEquals(32 * 1024 * 1024, original.pixelBytes(4096, 2048))
    }
    @Test fun originalsStillBoundSourceAndOutputIncludingOddSampledEdges() {
        val budget = PreviewPolicy.budget(PreviewKind.IMAGE, true)
        assertEquals(2, budget.imageSampleSize(4000, 3000))
        assertEquals(4, budget.imageSampleSize(8193, 1))
        assertEquals(4, budget.imageSampleSize(8192, 4097))
        assertEquals(4, budget.imageSampleSize(10_000, 10_000))
        assertThrows(IllegalArgumentException::class.java) { budget.imageSampleSize(10_000, 10_001) }
        assertThrows(IllegalArgumentException::class.java) { budget.imageSampleSize(Int.MAX_VALUE, Int.MAX_VALUE) }
        for ((width, height) in listOf(0 to 1, 1 to -1, 4097 to 1, 2049 to 4096, Int.MAX_VALUE to Int.MAX_VALUE)) {
            assertThrows(IllegalArgumentException::class.java) { budget.pixelBytes(width, height) }
        }
    }
    @Test fun previewPathsCannotEscapeTheDownloadedFileDirectory() {
        val root = Files.createTempDirectory("preview-policy").toFile()
        try {
            val directory = root.resolve("exports").apply { mkdir() }
            val file = directory.resolve("download.txt").apply { writeText("public output") }
            val secret = root.resolve("credential.bin").apply { writeText("synthetic") }
            assertEquals(file.canonicalFile, PreviewPolicy.exportedFile(directory, file.path))
            assertTrue(runCatching { PreviewPolicy.exportedFile(directory, directory.resolve("../credential.bin").path) }.isFailure)
            val link = directory.resolve("alias.txt")
            Files.createSymbolicLink(link.toPath(), secret.toPath())
            assertTrue(runCatching { PreviewPolicy.exportedFile(directory, link.path) }.isFailure)
        } finally { root.deleteRecursively() }
    }
}
