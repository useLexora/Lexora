package app.uselexora.mobile

import android.accessibilityservice.AccessibilityService
import android.app.Activity
import android.app.Instrumentation
import android.content.Intent
import android.net.Uri
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Matrix
import android.view.Choreographer
import android.view.InputDevice
import android.view.MotionEvent
import android.view.ViewConfiguration
import android.graphics.pdf.PdfDocument
import android.media.ExifInterface
import android.os.Build
import android.os.Process
import android.os.SystemClock
import android.widget.TextView
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import app.uselexora.mobile.preview.*
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.ui.MobileAppearance
import app.uselexora.mobile.network.MobileFiles
import app.uselexora.mobile.protocol.MobileContentAdapter
import app.uselexora.mobile.protocol.ProductIdentity
import app.uselexora.mobile.storage.SecretStore
import app.uselexora.mobile.storage.TransferStore
import app.uselexora.mobile.ui.MainActivity
import app.uselexora.mobile.ui.MobileAction
import app.uselexora.mobile.ui.ReaderMessagePhotos
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

@RunWith(AndroidJUnit4::class)
class PreviewInstrumentedTest {
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private fun file(suffix: String) = File(File(context.filesDir, "exports").apply { mkdirs() }, "preview-${UUID.randomUUID()}.$suffix")
    private fun pdf(file: File) {
        val document = PdfDocument()
        try {
            for (index in 0..1) {
                val page = document.startPage(PdfDocument.PageInfo.Builder(240, 320, index + 1).create())
                page.canvas.drawColor(if (index == 0) Color.RED else Color.BLUE)
                document.finishPage(page)
            }
            file.outputStream().use { document.writeTo(it) }
        } finally { document.close() }
    }
    @Test fun taskSubscriptionSurvivesImagePreviewUntilAppLeavesForeground() {
        assumeTrue(Build.HARDWARE in setOf("ranchu", "goldfish"))
        val secrets = SecretStore(context)
        assumeTrue(secrets.devices { it.savedDevices().isEmpty() && it.pending() == null && it.cloudSession == null })
        val subscribed = CompletableFuture<SyntheticProductService.Call>()
        val updated = CompletableFuture<String>()
        val stopped = CompletableFuture<String>()
        val fileId = UUID.randomUUID().toString()
        val name = "preview-test.png"
        val image = File(File(context.filesDir, "exports").apply { mkdirs() }, "$fileId-$name")
        val items = JSONArray()
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val automation = instrumentation.uiAutomation
        SyntheticProductService(MobileApplication.schemas(context), listOf("conversations.getTurnWindow")) { call ->
            val id = call.params.optString("subscriptionId")
            when (call.method) {
                "sync.subscribe" -> {
                    call.reply(JSONObject().put("subscriptionId", id).put("mode", "snapshot").put("items", items)
                        .put("cursor", JSONObject().put("syncEpoch", "live").put("seq", "0")).put("complete", true).put("nextCursor", JSONObject.NULL))
                    if (call.params.getString("topic") == "conversationTurns:task:branch") subscribed.complete(call)
                }
                "sync.ack" -> {
                    call.reply(JSONObject().put("acknowledged", true))
                    if (call.params.getString("seq") == "1") updated.complete(id)
                }
                "sync.unsubscribe" -> { stopped.complete(id); call.reply(JSONObject().put("unsubscribed", true)) }
                else -> call.reply(JSONObject().put("items", JSONArray()).put("nextCursor", JSONObject.NULL))
            }
        }.use { service ->
            val credential = service.credential()
            val partition = ProductIdentity.partition(credential)
            val monitor = instrumentation.addMonitor(PreviewActivity::class.java.name, null, false)
            try {
                context.resources.openRawResource(R.mipmap.ic_lexora).use { input -> image.outputStream().use { input.copyTo(it) } }
                val version = MobileFiles.hash(image)
                val metadata = JSONObject().put("name", name).put("mimeType", "image/png").put("sizeBytes", image.length().toString())
                TransferStore(context).use { transfers ->
                    transfers.save(JSONObject().put("partition", partition).put("id", fileId).put("kind", "download").put("state", "ready")
                        .put("path", image.absolutePath).put("prepared", metadata).put("resourceId", "attachment:$fileId")
                        .put("expectedVersion", version).put("contentVersion", version).put("copyPurpose", "preview"))
                }
                val photo = JSONObject(metadata.toString()).put("kind", "attachment").put("resourceId", "attachment:$fileId").put("revision", version).put("availability", "ready")
                val prompt = JSONObject().put("id", "prompt").put("conversationId", "task").put("branchId", "branch").put("runId", "run")
                    .put("role", "user").put("createdAt", "2026-09-30T23:59:59.000Z").put("resources", JSONArray().put(photo))
                    .put("body", JSONObject().put("kind", "user").put("content", JSONObject().put("kind", "editable").put("content", MobileContentAdapter.textContent("预览图片"))))
                items.put(JSONObject().put("entity", "message").put("value", prompt))
                secrets.write(credential)
                ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use { scenario ->
                    scenario.onActivity { it.handleAction(MobileAction.OpenTask, JSONObject().put("id", "task").put("activeBranchId", "branch").put("title", "预览测试")) }
                    val initial = subscribed.get(10, TimeUnit.SECONDS)
                    val id = initial.params.getString("subscriptionId")
                    MobileUiTestDriver.waitUntil { MobileUiTestDriver.contains(name) }
                    val connectedBeforePreview = service.connectionCount
                    fun preview(): Activity {
                        MobileUiTestDriver.clickContaining(name)
                        val activity = requireNotNull(monitor.waitForActivityWithTimeout(5000))
                        MobileUiTestDriver.waitUntil { scenario.state == Lifecycle.State.CREATED && MobileUiTestDriver.existsTag("preview-ready") }
                        return activity
                    }
                    preview()
                    val message = JSONObject().put("id", "reply").put("conversationId", "task").put("branchId", "branch").put("runId", "run")
                        .put("role", "assistant").put("createdAt", "2026-10-01T00:00:00.000Z").put("resources", JSONArray())
                        .put("body", JSONObject().put("kind", "text").put("text", "预览期间的新回复").put("interrupted", false).put("truncated", false))
                    initial.notify("sync.delta", JSONObject().put("subscriptionId", id).put("syncEpoch", "live").put("fromSeq", "0").put("toSeq", "1")
                        .put("changes", JSONArray().put(JSONObject().put("kind", "upsert").put("item", JSONObject().put("entity", "message").put("value", message)))))
                    assertEquals(id, updated.get(5, TimeUnit.SECONDS))
                    MobileUiTestDriver.click(mobileText(R.string.label_back))
                    MobileUiTestDriver.waitUntil { scenario.state == Lifecycle.State.RESUMED && MobileUiTestDriver.contains("预览期间的新回复") }
                    assertFalse(stopped.isDone)
                    assertEquals("Preview replaced connection ${initial.connection}", connectedBeforePreview, service.connectionCount)
                    val second = preview()
                    try {
                        assertTrue(automation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_HOME))
                        assertEquals(id, stopped.get(5, TimeUnit.SECONDS))
                    } finally { instrumentation.runOnMainSync { second.finish() } }
                }
            } finally {
                instrumentation.removeMonitor(monitor)
                secrets.clearIfMatches(credential)
                TransferStore(context).use { it.writableDatabase.delete("transfers", "id=?", arrayOf(fileId)) }
                image.delete()
            }
        }
    }

    @Test fun isolatedRendererProducesBoundedPixelsAndKeepsOriginalFiles() {
        val source = file("pdf")
        val image = file("png")
        pdf(source)
        val original = source.readBytes()
        val bitmap = Bitmap.createBitmap(2400, 1600, Bitmap.Config.ARGB_8888)
        bitmap.eraseColor(Color.GREEN)
        image.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }; bitmap.recycle()
        try { PreviewClient(context).use { renderer ->
            val first = renderer.render(source, PreviewKind.PDF)
            assertNotEquals(Process.myUid(), first.rendererUid)
            assertEquals(2, first.pageCount)
            assertEquals(Color.RED, first.bitmap!!.getPixel(100, 100)); first.bitmap.recycle()
            val second = renderer.render(source, PreviewKind.PDF, 1)
            assertEquals(Color.BLUE, second.bitmap!!.getPixel(100, 100)); second.bitmap.recycle()
            val photo = renderer.render(image, PreviewKind.IMAGE)
            assertTrue(photo.bitmap!!.width.toLong() * photo.bitmap.height <= PreviewPolicy.MAX_PIXELS)
            assertEquals(Color.GREEN, photo.bitmap.getPixel(10, 10)); photo.bitmap.recycle()
            val camera = Bitmap.createBitmap(240, 120, Bitmap.Config.ARGB_8888)
            camera.eraseColor(Color.RED)
            image.outputStream().use { camera.compress(Bitmap.CompressFormat.JPEG, 95, it) }; camera.recycle()
            ExifInterface(image.absolutePath).apply { setAttribute(ExifInterface.TAG_ORIENTATION, "6"); saveAttributes() }
            val rotated = renderer.render(image, PreviewKind.IMAGE)
            assertEquals(120, rotated.bitmap!!.width); assertEquals(240, rotated.bitmap.height)
            rotated.bitmap.recycle()
            assertArrayEquals(original, source.readBytes())
            source.writeText("%PDF-invalid")
            assertTrue(runCatching { renderer.render(source, PreviewKind.PDF) }.isFailure)
        } } finally { source.delete(); image.delete() }
    }
    @Test fun textPreviewPreservesLiteralContentAndTruncatesWithoutBreakingEmoji() {
        val source = file("txt")
        try { PreviewClient(context).use { renderer ->
            source.writeText("<script>literal only</script>\n中文 😀")
            val text = renderer.render(source, PreviewKind.TEXT)
            assertEquals(source.readText(), text.text); assertFalse(text.truncated)
            source.writeText("中😀".repeat(30000))
            val truncated = renderer.render(source, PreviewKind.TEXT)
            assertTrue(truncated.truncated)
            assertTrue(truncated.text!!.length <= PreviewPolicy.MAX_TEXT_CHARS)
            assertFalse(Character.isHighSurrogate(truncated.text.last()))
            source.writeBytes(byteArrayOf(0xC3.toByte(), 0x28))
            assertTrue(runCatching { renderer.render(source, PreviewKind.TEXT) }.isFailure)
        } } finally { source.delete() }
    }
    @Test fun pdfPageAndTextContentSurviveActivityRecreation() {
        val source = file("pdf")
        pdf(source)
        try {
            val intent = Intent(context, PreviewActivity::class.java).putExtra("path", source.absolutePath).putExtra("name", "报告.pdf").putExtra("mime", "application/pdf")
            ActivityScenario.launch<PreviewActivity>(intent).use { scenario ->
                MobileUiTestDriver.waitUntil { MobileUiTestDriver.exists("1 / 2") }
                MobileUiTestDriver.clickTag("preview-next")
                MobileUiTestDriver.waitUntil { MobileUiTestDriver.exists("2 / 2") }
                capture("pdf-preview.png")
                scenario.recreate()
                MobileUiTestDriver.waitUntil { MobileUiTestDriver.exists("2 / 2") }
                MobileUiTestDriver.clickTag("preview-previous")
                MobileUiTestDriver.waitUntil { MobileUiTestDriver.exists("1 / 2") }
            }
            source.writeText("<script>不会执行</script>\n中文 😀")
            intent.putExtra("name", "notes.txt").putExtra("mime", "text/plain")
            ActivityScenario.launch<PreviewActivity>(intent).use { scenario ->
                waitFor { var text: String? = null; scenario.onActivity { text = it.findViewById<TextView>(PreviewActivity.TEXT_ID)?.text?.toString() }; text == source.readText() }
                capture("text-preview.png")
                scenario.recreate()
                waitFor { var text: String? = null; scenario.onActivity { text = it.findViewById<TextView>(PreviewActivity.TEXT_ID)?.text?.toString() }; text == source.readText() }
            }
        } finally { source.delete() }
    }
    @Test fun markdownActivityDisplaysContentAndReturnsAnExplicitFollowup() {
        val source = file("md")
        source.writeText("# Markdown 验收\n\n这是预览文件的正文。")
        try {
            val intent = Intent(context, PreviewActivity::class.java).putExtra("path", source.absolutePath).putExtra("name", "报告.md").putExtra("mime", "text/markdown").putExtra("canFollowup", true)
            ActivityScenario.launchActivityForResult<PreviewActivity>(intent).use { scenario ->
                MobileUiTestDriver.waitUntil { MobileUiTestDriver.contains("Markdown 验收") }
                capture("markdown-preview.png")
                MobileUiTestDriver.clickTag("preview-followup")
                assertEquals(android.app.Activity.RESULT_OK, scenario.result.resultCode)
                assertEquals("", scenario.result.resultData.getStringExtra("quote"))
                assertEquals("# Markdown 验收\n\n这是预览文件的正文。", source.readText())
            }
        } finally { source.delete() }
    }
    @Test fun failedPreviewCanRetryLocallyAndEmptyTextIsNotAFailure() {
        val source = file("txt")
        source.writeBytes(byteArrayOf(0xC3.toByte(), 0x28))
        val intent = Intent(context, PreviewActivity::class.java).putExtra("path", source.absolutePath).putExtra("name", "notes.txt").putExtra("mime", "text/plain")
        try {
            ActivityScenario.launch<PreviewActivity>(intent).use { scenario ->
                MobileUiTestDriver.waitUntil { MobileUiTestDriver.existsTag("preview-retry") }
                assertArrayEquals(byteArrayOf(0xC3.toByte(), 0x28), source.readBytes())
                assertFalse(MobileUiTestDriver.existsTag("preview-followup"))
                source.writeText("")
                MobileUiTestDriver.clickTag("preview-retry")
                waitFor {
                    var empty = false
                    scenario.onActivity {
                        empty = it.findViewById<TextView>(PreviewActivity.TEXT_ID)?.text?.isEmpty() == true
                    }
                    empty
                }
                MobileUiTestDriver.waitUntil { MobileUiTestDriver.exists(mobileText(R.string.preview_empty_text)) && !MobileUiTestDriver.existsTag("preview-retry") }
                assertEquals(0L, source.length())
            }
        } finally { source.delete() }
    }
    private fun gallery(block: (ActivityScenario<PreviewActivity>, File) -> Unit) {
        val partition = "gallery-${UUID.randomUUID()}"
        val files = mutableListOf<File>()
        val photos = JSONArray()
        TransferStore(context).use { transfers ->
            try {
                for (index in 1..3) {
                    val id = UUID.randomUUID().toString()
                    val name = "photo-$index.png"
                    val source = File(File(context.filesDir, "exports").apply { mkdirs() }, "$id-$name")
                    files.add(source)
                    context.resources.openRawResource(if (index == 3) R.drawable.workbench_companion else R.mipmap.ic_lexora)
                        .use { input -> source.outputStream().use { input.copyTo(it) } }
                    val hash = MobileFiles.hash(source)
                    val metadata = JSONObject().put("name", name).put("mimeType", "image/png").put("sizeBytes", source.length())
                    val key = "attachment:$id"
                    transfers.save(JSONObject().put("partition", partition).put("id", id).put("kind", "download").put("state", "ready")
                        .put("path", source.absolutePath).put("prepared", metadata).put("resourceId", key)
                        .put("expectedVersion", hash).put("contentVersion", hash).put("copyPurpose", "preview"))
                    photos.put(JSONObject(metadata.toString()).put("kind", "attachment").put("resourceId", key)
                        .put("revision", if (index == 1) "0".repeat(64) else hash).put("availability", "ready"))
                }
                val message = JSONObject().put("role", "user").put("resources", photos)
                val snapshot = requireNotNull(ReaderMessagePhotos.gallery(listOf(message), photos.getJSONObject(1))).put("partition", partition)
                val intent = Intent(context, PreviewActivity::class.java).putExtra("path", files[1].absolutePath)
                    .putExtra("name", "photo-2.png").putExtra("mime", "image/png").putExtra("canFollowup", true)
                    .putExtra("gallery", snapshot.toString())
                ActivityScenario.launchActivityForResult<PreviewActivity>(intent).use { scenario ->
                    ready(2)
                    block(scenario, files[2])
                }
            } finally {
                transfers.writableDatabase.delete("transfers", "partition=?", arrayOf(partition))
                files.forEach { it.delete() }
            }
        }
    }

    private fun ready(index: Int) = MobileUiTestDriver.waitUntil {
        MobileUiTestDriver.existsTag("preview-ready") && MobileUiTestDriver.exists("$index / 3") &&
            MobileUiTestDriver.exists("photo-$index.png") && MobileUiTestDriver.existsTag("preview-more")
    }

    private fun drag(left: Boolean, pinch: Boolean = false) {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val display = context.resources.displayMetrics
        val down = SystemClock.uptimeMillis()
        fun send(action: Int, vararg positions: Float) {
            val properties = Array(positions.size) { MotionEvent.PointerProperties().apply { id = it; toolType = MotionEvent.TOOL_TYPE_FINGER } }
            val coords = Array(positions.size) { MotionEvent.PointerCoords().apply {
                x = display.widthPixels * positions[it]; y = display.heightPixels * .5f; pressure = 1f; size = 1f
            } }
            val event = MotionEvent.obtain(down, SystemClock.uptimeMillis(), action, positions.size, properties, coords,
                0, 0, 1f, 1f, 0, 0, InputDevice.SOURCE_TOUCHSCREEN, 0)
            try { instrumentation.sendPointerSync(event) } finally { event.recycle() }
            SystemClock.sleep(16)
        }
        val start = if (pinch) .4f else if (left) .82f else .18f
        val end = if (left) .18f else .82f
        send(MotionEvent.ACTION_DOWN, start)
        val pointer = 1 shl MotionEvent.ACTION_POINTER_INDEX_SHIFT
        if (pinch) send(MotionEvent.ACTION_POINTER_DOWN or pointer, start, 1 - start)
        for (step in 1..12) {
            val x = start + (end - start) * step / 12
            if (pinch) send(MotionEvent.ACTION_MOVE, x, 1 - x) else send(MotionEvent.ACTION_MOVE, x)
        }
        if (pinch) send(MotionEvent.ACTION_POINTER_UP or pointer, end, 1 - end)
        send(MotionEvent.ACTION_UP, end)
    }

    @Test fun imageSwipesStayInPlaceAndZoomedPansNeverChangePhotos() = gallery { scenario, _ ->
        val driver = MobileUiTestDriver
        assertFalse(driver.existsTag("preview-previous") || driver.existsTag("preview-next"))
        assertTrue(requireNotNull(driver.bounds("2 / 3")).bottom < requireNotNull(driver.bounds("photo-2.png")).top)
        var original: PreviewActivity? = null
        fun value(index: Int): Float {
            val matrix = FloatArray(9)
            scenario.onActivity { it.findViewById<ZoomImageView>(PreviewActivity.IMAGE_ID).imageMatrix.getValues(matrix) }
            return matrix[index]
        }
        scenario.onActivity { original = it }
        val fit = value(Matrix.MSCALE_X)
        drag(left = true, pinch = true)
        waitFor { value(Matrix.MSCALE_X) > 1.3f * fit }
        val x = value(Matrix.MTRANS_X)
        drag(left = true)
        ready(2)
        assertTrue(value(Matrix.MTRANS_X) < x)
        scenario.onActivity { it.findViewById<ZoomImageView>(PreviewActivity.IMAGE_ID).zoomBy(.25f) }
        drag(left = false)
        driver.waitUntil { driver.exists("1 / 3") && driver.existsTag("preview-retry") }
        assertFalse(driver.existsTag("preview-more") || driver.existsTag("preview-followup"))
        drag(left = false)
        assertTrue(driver.exists("1 / 3"))
        drag(left = true)
        ready(2)
        drag(left = true)
        ready(3)
        drag(left = true)
        ready(3)
        scenario.onActivity { assertSame(original, it) }
        capture("image-gallery.png")
        val theme = MobileAppearance.theme
        try {
            scenario.onActivity { MobileAppearance.selectTheme(it, "dark") }
            scenario.recreate()
            ready(3)
            capture("image-gallery-dark.png")
        } finally { scenario.onActivity { MobileAppearance.selectTheme(it, theme) } }
        scenario.onActivity {
            val image = it.findViewById<ZoomImageView>(PreviewActivity.IMAGE_ID)
            val actions = image.createAccessibilityNodeInfo().actionList
            assertFalse(actions.any { action -> action.label == mobileText(R.string.next_image) })
            val previous = actions.first { action -> action.label == mobileText(R.string.previous_image) }
            assertTrue(image.performAccessibilityAction(previous.id, null))
        }
        ready(2)
    }

    @Test fun imageSaveShareOpenAndFollowupUseTheSwipedPhoto() = gallery { scenario, last ->
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val output = Uri.parse("content://app.uselexora.mobile.dev.test.file-workflow/output")
        context.contentResolver.call(output, "reset", null, null)
        val intents = java.util.concurrent.LinkedBlockingQueue<Intent>()
        val monitor = object : Instrumentation.ActivityMonitor() {
            override fun onStartActivity(intent: Intent): Instrumentation.ActivityResult? = when (intent.action) {
                Intent.ACTION_CREATE_DOCUMENT -> {
                    intents.add(intent)
                    Instrumentation.ActivityResult(Activity.RESULT_OK, Intent().setData(output))
                }
                Intent.ACTION_CHOOSER -> {
                    intents.add(requireNotNull(intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)))
                    Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null)
                }
                else -> null
            }
        }
        instrumentation.addMonitor(monitor)
        try {
            drag(left = true)
            ready(3)
            val expected = last.readBytes()
            fun action(label: Int): Intent {
                MobileUiTestDriver.clickTag("preview-more")
                MobileUiTestDriver.click(mobileText(label))
                return requireNotNull(intents.poll(10, TimeUnit.SECONDS))
            }
            assertEquals("photo-3.png", action(R.string.save_file).getStringExtra(Intent.EXTRA_TITLE))
            MobileUiTestDriver.waitUntil { MobileUiTestDriver.exists(mobileText(R.string.file_saved)) }
            assertArrayEquals(expected, context.contentResolver.openInputStream(output)!!.use { it.readBytes() })
            val share = action(R.string.share_file)
            assertEquals(Intent.ACTION_SEND, share.action)
            val uri = requireNotNull(share.getParcelableExtra<Uri>(Intent.EXTRA_STREAM))
            assertArrayEquals(expected, context.contentResolver.openInputStream(uri)!!.use { it.readBytes() })
            val open = action(R.string.open_other_app)
            assertEquals(Intent.ACTION_VIEW, open.action)
            assertEquals(uri, open.data)
            MobileUiTestDriver.clickTag("preview-followup")
            assertEquals(Activity.RESULT_OK, scenario.result.resultCode)
            assertEquals(last.canonicalPath, scenario.result.resultData.getStringExtra("path"))
            assertEquals("photo-3.png", scenario.result.resultData.getStringExtra("name"))
            assertEquals("image/png", scenario.result.resultData.getStringExtra("mime"))
        } finally { instrumentation.removeMonitor(monitor) }
    }

    @Test fun imageGesturesKeepControlsStableAndFileActionsUseTheCurrentFile() {
        val source = file("png")
        context.resources.openRawResource(R.mipmap.ic_lexora).use { input -> source.outputStream().use { input.copyTo(it) } }
        val original = source.readBytes()
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        var theme = "system"
        var language = "zh"
        instrumentation.runOnMainSync {
            MobileAppearance.load(context)
            theme = MobileAppearance.theme; language = MobileAppearance.language
            MobileAppearance.selectTheme(context, "light"); MobileAppearance.selectLanguage(context, "zh")
        }
        val name = "小猫插画的完整文件名称，需要在有限宽度内显示并且保留完整扩展名.png"
        val intent = Intent(context, PreviewActivity::class.java).putExtra("path", source.absolutePath).putExtra("name", name).putExtra("mime", "image/png").putExtra("canFollowup", true)
        try {
            ActivityScenario.launchActivityForResult<PreviewActivity>(intent).use { scenario ->
                MobileUiTestDriver.waitUntil { MobileUiTestDriver.existsTag("preview-ready") }
                assertFalse(MobileUiTestDriver.existsTag("preview-page"))
                val title = requireNotNull(MobileUiTestDriver.bounds(name))
                assertTrue(title.right <= requireNotNull(MobileUiTestDriver.bounds("更多选项")).left)
                assertTrue(title.left >= requireNotNull(MobileUiTestDriver.bounds("返回")).right)
                fun scale(): Float {
                    var value = 0f
                    scenario.onActivity {
                        val matrix = FloatArray(9)
                        it.findViewById<ZoomImageView>(PreviewActivity.IMAGE_ID).imageMatrix.getValues(matrix)
                        value = matrix[Matrix.MSCALE_X]
                    }
                    return value
                }
                waitFor { var focused = false; scenario.onActivity { focused = it.hasWindowFocus() }; focused }
                val originalScale = scale()
                var x = 0f; var y = 0f
                scenario.onActivity {
                    val image = it.findViewById<ZoomImageView>(PreviewActivity.IMAGE_ID)
                    val location = IntArray(2); image.getLocationOnScreen(location)
                    x = location[0] + image.width / 2f; y = location[1] + image.height / 2f
                    val bounds = android.graphics.RectF(0f, 0f, image.drawable.intrinsicWidth.toFloat(), image.drawable.intrinsicHeight.toFloat())
                    image.imageMatrix.mapRect(bounds)
                    assertEquals(image.width / 2f, bounds.centerX(), 1f)
                    assertEquals(image.height / 2f, bounds.centerY(), 1f)
                    assertTrue(bounds.left >= -1f && bounds.top >= -1f && bounds.right <= image.width + 1f && bounds.bottom <= image.height + 1f)
                }
                fun tap() {
                    val down = SystemClock.uptimeMillis()
                    for (action in listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
                        val event = MotionEvent.obtain(down, SystemClock.uptimeMillis(), action, x, y, 0).apply { setSource(InputDevice.SOURCE_TOUCHSCREEN) }
                        try { instrumentation.sendPointerSync(event) } finally { event.recycle() }
                        if (action == MotionEvent.ACTION_DOWN) SystemClock.sleep(20)
                    }
                }
                tap(); SystemClock.sleep(60); tap()
                waitFor { scale() > originalScale * 1.9f }
                SystemClock.sleep(ViewConfiguration.getDoubleTapTimeout() + 50L)
                assertTrue(MobileUiTestDriver.existsTag("preview-more"))
                tap()
                MobileUiTestDriver.waitUntil { !MobileUiTestDriver.existsTag("preview-more") }
                tap()
                MobileUiTestDriver.waitUntil { MobileUiTestDriver.existsTag("preview-more") }
                scenario.onActivity {
                    val image = it.findViewById<ZoomImageView>(PreviewActivity.IMAGE_ID)
                    val action = image.createAccessibilityNodeInfo().actionList.first { it.label == mobileText(R.string.zoom_out) }
                    assertTrue(image.performAccessibilityAction(action.id, null))
                }
                assertEquals(originalScale * 1.5f, scale(), 0.01f)
                scenario.recreate()
                MobileUiTestDriver.waitUntil { MobileUiTestDriver.existsTag("preview-ready") }
                capture("image-preview-light.png")
                MobileUiTestDriver.clickTag("preview-more")
                MobileUiTestDriver.waitUntil { listOf("保存", "分享", "用其他应用打开", "文件信息").all { MobileUiTestDriver.exists(it) } }
                capture("image-preview-menu.png")
                MobileUiTestDriver.click("文件信息")
                MobileUiTestDriver.waitUntil { MobileUiTestDriver.exists("image/png") }
                assertTrue(MobileUiTestDriver.exists(name))
                MobileUiTestDriver.click("关闭")
                instrumentation.runOnMainSync { MobileAppearance.selectTheme(context, "dark"); MobileAppearance.selectLanguage(context, "en") }
                scenario.recreate()
                MobileUiTestDriver.waitUntil { MobileUiTestDriver.existsTag("preview-ready") && MobileUiTestDriver.exists("Continue editing") }
                capture("image-preview-dark.png")
                MobileUiTestDriver.clickTag("preview-more")
                MobileUiTestDriver.waitUntil { MobileUiTestDriver.exists("File info") }
                assertTrue(MobileUiTestDriver.exists("Open in another app"))
                instrumentation.uiAutomation.performGlobalAction(android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_BACK)
                MobileUiTestDriver.clickTag("preview-followup")
                assertEquals(android.app.Activity.RESULT_OK, scenario.result.resultCode)
                assertEquals("", scenario.result.resultData.getStringExtra("quote"))
                assertArrayEquals(original, source.readBytes())
            }
        } finally {
            source.delete()
            instrumentation.runOnMainSync { MobileAppearance.selectTheme(context, theme); MobileAppearance.selectLanguage(context, language) }
        }
    }
    private fun capture(name: String) {
        if (InstrumentationRegistry.getArguments().getString("captureScreenshots") != "true") return
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val frames = CountDownLatch(3)
        instrumentation.runOnMainSync {
            Choreographer.getInstance().postFrameCallback(object : Choreographer.FrameCallback {
                override fun doFrame(time: Long) {
                    frames.countDown()
                    if (frames.count > 0) Choreographer.getInstance().postFrameCallback(this)
                }
            })
        }
        assertTrue(frames.await(5, TimeUnit.SECONDS))
        instrumentation.uiAutomation.takeScreenshot()?.let { bitmap ->
            File(context.filesDir, name).outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }; bitmap.recycle()
        }
    }
    private fun waitFor(condition: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + 10000
        while (SystemClock.uptimeMillis() < deadline) { if (condition()) return; SystemClock.sleep(30) }
        assertTrue("Preview did not reach the expected page or content", condition())
    }
}
