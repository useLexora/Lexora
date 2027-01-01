package app.uselexora.mobile

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.pdf.PdfDocument
import android.media.ExifInterface
import android.os.Process
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import app.uselexora.mobile.preview.PreviewClient
import app.uselexora.mobile.preview.PreviewKind
import app.uselexora.mobile.preview.PreviewPage
import app.uselexora.mobile.preview.PreviewPolicy
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@RunWith(AndroidJUnit4::class)
class OriginalImagePreviewInstrumentedTest {
    private fun withRenderer(suffix: String, test: (File, PreviewClient) -> Unit) {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val directory = File(context.filesDir, "exports").apply { mkdirs() }
        val file = File.createTempFile("original-preview-", suffix, directory)
        try { PreviewClient(context).use { test(file, it) } } finally { file.delete() }
    }

    private fun image(file: File, width: Int, height: Int, format: Bitmap.CompressFormat, draw: (Bitmap) -> Unit) {
        val config = if (format == Bitmap.CompressFormat.JPEG) Bitmap.Config.RGB_565 else Bitmap.Config.ARGB_8888
        val bitmap = Bitmap.createBitmap(width, height, config)
        try {
            draw(bitmap)
            file.outputStream().use { assertTrue(bitmap.compress(format, 95, it)) }
        } finally { bitmap.recycle() }
    }

    private fun PreviewPage.checkPixels(check: (Bitmap) -> Unit) {
        val pixels = requireNotNull(bitmap)
        try {
            assertNotEquals(Process.myUid(), rendererUid)
            assertEquals(Bitmap.Config.ARGB_8888, pixels.config)
            check(pixels)
        } finally { pixels.recycle() }
    }

    @Test fun originalPreservesAdjacentPixelsAndAlphaWithoutChangingLaterPreviews() = withRenderer(".png") { file, client ->
        val translucent = Color.argb(128, 255, 0, 255)
        image(file, 1360, 920, Bitmap.CompressFormat.PNG) {
            it.eraseColor(Color.WHITE)
            it.setPixel(702, 420, Color.RED)
            it.setPixel(703, 420, Color.BLUE)
            it.setPixel(1359, 919, translucent)
        }
        val source = file.readBytes()
        client.render(file, PreviewKind.IMAGE).checkPixels { assertEquals(680 to 460, it.width to it.height) }
        client.render(file, PreviewKind.IMAGE, original = true).checkPixels {
            assertEquals(1360 to 920, it.width to it.height)
            assertEquals(Color.RED, it.getPixel(702, 420))
            assertEquals(Color.BLUE, it.getPixel(703, 420))
            assertEquals(translucent, it.getPixel(1359, 919))
        }
        client.render(file, PreviewKind.IMAGE).checkPixels { assertEquals(680 to 460, it.width to it.height) }
        assertArrayEquals(source, file.readBytes())
    }

    @Test fun fullResolutionScreenshotUsesExifOrientation() = withRenderer(".jpg") { file, client ->
        image(file, 3200, 1440, Bitmap.CompressFormat.JPEG) {
            it.eraseColor(Color.RED)
            Canvas(it).drawRect(0f, 0f, 240f, 240f, Paint().apply { color = Color.BLUE })
        }
        ExifInterface(file.absolutePath).apply {
            setAttribute(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_ROTATE_90.toString())
            saveAttributes()
        }
        client.render(file, PreviewKind.IMAGE, original = true).checkPixels {
            assertEquals(1440 to 3200, it.width to it.height)
            assertTrue(Color.blue(it.getPixel(1400, 40)) > 200)
            assertTrue(Color.red(it.getPixel(40, 40)) > 200)
        }
    }

    @Test fun photoExceedingOnlyTheOriginalPixelLimitIsStillSampled() = withRenderer(".jpg") { file, client ->
        image(file, 4096, 2304, Bitmap.CompressFormat.JPEG) { it.eraseColor(Color.GREEN) }
        client.render(file, PreviewKind.IMAGE, original = true).checkPixels {
            assertEquals(2048 to 1152, it.width to it.height)
            assertTrue(Color.green(it.getPixel(2047, 1151)) > 200)
        }
    }

    @Test fun originalFlagDoesNotRaisePdfLimits() = withRenderer(".pdf") { file, client ->
        val document = PdfDocument()
        try {
            val page = document.startPage(PdfDocument.PageInfo.Builder(1360, 920, 1).create())
            page.canvas.drawColor(Color.BLUE)
            document.finishPage(page)
            file.outputStream().use { document.writeTo(it) }
        } finally { document.close() }
        client.render(file, PreviewKind.PDF, original = true).checkPixels {
            assertEquals(PreviewPolicy.dimensions(1360, 920), it.width to it.height)
            assertTrue(it.width.toLong() * it.height <= 1_048_576)
            assertEquals(Color.BLUE, it.getPixel(100, 100))
        }
    }
}
