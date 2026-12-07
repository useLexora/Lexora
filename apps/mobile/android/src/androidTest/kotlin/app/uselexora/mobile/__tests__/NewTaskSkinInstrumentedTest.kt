package app.uselexora.mobile

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Rect
import android.webkit.WebView
import android.widget.EditText
import androidx.compose.runtime.remember
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.widget.doAfterTextChanged
import androidx.test.platform.app.InstrumentationRegistry
import app.uselexora.mobile.ui.*
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.abs

class NewTaskSkinInstrumentedTest {
    @get:Rule val compose = createComposeRule()
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private val space = "示例空间"
    private val draft = "整理周末阅读清单"

    @Test fun sixVariantsRenderPackagedArtAndKeepNativeDraft() {
        val original = compose.runOnUiThread {
            MobileAppearance.load(context)
            Triple(MobileAppearance.skinId, MobileAppearance.theme, MobileAppearance.language)
        }
        try {
            compose.runOnUiThread {
                MobileAppearance.selectLanguage(context, "zh")
                MobileAppearance.selectSkin(context, "paper")
                MobileAppearance.selectTheme(context, "light")
            }
            val state = MobileUiState().apply {
                screen = MobileScreen.Conversation
                connected = true
                spaceLabel = space
            }
            lateinit var input: EditText
            var spaceRequests = 0
            compose.setContent {
                val host = LocalContext.current
                input = remember { EditText(host).apply {
                    showSoftInputOnFocus = false
                    doAfterTextChanged { state.sendEnabled = !it.isNullOrBlank() }
                } }
                LexoraTheme {
                    MobileShell(state, input, { action, _ -> if (action == MobileAction.ChooseSpace) spaceRequests++ }) {
                        error("A fresh task must not render a conversation timeline")
                    }
                }
            }
            compose.onNodeWithTag("space").assertIsEnabled().performClick()
            compose.runOnIdle { assertEquals(1, spaceRequests) }
            MobileUiTestDriver.setComposerText(draft)
            compose.runOnIdle { input.setSelection(2) }

            for (mode in listOf("light", "dark")) for (skin in listOf("paper", "color-play", "mecha-armor")) {
                val label = "$skin-$mode"
                compose.runOnIdle {
                    MobileAppearance.selectSkin(context, skin)
                    MobileAppearance.selectTheme(context, mode)
                }
                compose.waitUntil(10_000) { compose.onAllNodesWithTag("new-task-art-ready", useUnmergedTree = true).fetchSemanticsNodes().size == 1 }
                val art = compose.onNodeWithTag("new-task-art-ready", useUnmergedTree = true).assertIsDisplayed()
                val panel = compose.onNodeWithTag("composerSurface", useUnmergedTree = true).assertIsDisplayed()
                compose.onNodeWithTag("space").assertIsDisplayed().assertTextContains(space)
                compose.onNodeWithTag("input", useUnmergedTree = true).assertIsDisplayed()
                compose.onNodeWithTag("send").assertIsEnabled()
                compose.runOnIdle {
                    assertTrue(label, input.isAttachedToWindow && input.isShown && input.isEnabled)
                    assertEquals(label, draft, input.text.toString())
                    assertEquals(label, 2, input.selectionStart)
                }
                assertEquals(label, draft, MobileUiTestDriver.composerText())
                val page = compose.onRoot().captureToImage().asAndroidBitmap()
                try {
                    File(context.filesDir, "new-task-$label.png").outputStream().use { assertTrue(label, page.compress(Bitmap.CompressFormat.PNG, 100, it)) }
                } finally { page.recycle() }
                val variant = BuiltinSkins.get(context, skin).variant(mode == "dark")
                val rendered = art.captureToImage().asAndroidBitmap()
                try {
                    assertRenderedArt(label, rendered, requireNotNull(variant.newTask).illustration.path, MobileTheme.color(variant.palette, "canvas").toArgb())
                } finally { rendered.recycle() }
                val surface = panel.captureToImage().asAndroidBitmap()
                try {
                    val expected = MobileTheme.color(variant.palette, "composer").toArgb()
                    var exact = 0
                    var total = 0
                    for (y in 2 until surface.height step 5) for (x in 2 until surface.width step 5) {
                        if (surface.getPixel(x, y) == expected) exact++
                        total++
                    }
                    android.util.Log.i("NewTaskSkinTest", "$label composer=${Integer.toHexString(expected)} exact=$exact/$total")
                    assertTrue("$label: expected panel ${Integer.toHexString(expected)} at >50% of pixels, got $exact/$total", exact * 2 > total)
                } finally { surface.recycle() }
            }
        } finally {
            compose.runOnUiThread {
                MobileAppearance.selectSkin(context, original.first)
                MobileAppearance.selectTheme(context, original.second)
                MobileAppearance.selectLanguage(context, original.third)
            }
        }
    }

    @Test fun historyConversationComposerMatchesNewTaskSkinAcrossAllVariants() {
        val original = compose.runOnUiThread {
            MobileAppearance.load(context)
            Triple(MobileAppearance.skinId, MobileAppearance.theme, MobileAppearance.language)
        }
        var reader: ReaderView? = null
        try {
            compose.runOnUiThread {
                MobileAppearance.selectLanguage(context, "zh")
                MobileAppearance.selectSkin(context, "color-play")
                MobileAppearance.selectTheme(context, "light")
            }
            val historyMessages = (1..24).map { index ->
                val role = if (index % 3 == 1) "user" else "assistant"
                JSONObject()
                    .put("id", "m-$index")
                    .put("role", role)
                    .put("author", JSONObject().put("id", "default").put("name", "Lexora"))
                    .put("body", JSONObject().put("kind", "text").put("text", if (role == "user") "请检查移动端历史对话输入框和回到底部按钮的样式统一性（第 $index 条）。" else "已核对三套主题在明暗模式下的对比度与轮廓细节，确保历史对话与新对话输入区保持一致，并让回到底部按钮更紧凑清晰（第 $index 条）。"))
            }
            val state = MobileUiState().apply {
                screen = MobileScreen.Conversation
                connected = true
                conversationReady = true
                selectedTask = JSONObject().put("id", "task-1").put("title", "构建最新安装包，核对样式统一性")
                viewBranchId = "branch-1"
                readerTopic = "history-skin-topic"
                modelLabel = "GPT-6 Astra"
                messages = historyMessages
            }
            lateinit var input: EditText
            compose.setContent {
                val host = LocalContext.current
                val skinId = MobileAppearance.skinId
                input = remember { EditText(host).apply { showSoftInputOnFocus = false } }
                LexoraTheme {
                    val dark = LocalMobileDarkTheme.current
                    MobileShell(state, input, { _, _ -> }) { modifier ->
                        AndroidView(
                            factory = { ReaderView(it).also { view -> reader = view } },
                            modifier = modifier,
                            onRelease = { it.dispose() },
                            update = {
                                it.update(
                                    state.messages,
                                    state.readerTopic,
                                    emptyMap(),
                                    emptyList(),
                                    dark,
                                    1f,
                                    {},
                                    {},
                                    {},
                                    language = MobileAppearance.language,
                                    skinId = skinId,
                                )
                            },
                        )
                    }
                }
            }
            fun evalJs(script: String): String {
                val result = AtomicReference<String>()
                val latch = CountDownLatch(1)
                compose.runOnUiThread {
                    (requireNotNull(reader).getChildAt(0) as WebView).evaluateJavascript(script) { result.set(it); latch.countDown() }
                }
                assertTrue(latch.await(5, TimeUnit.SECONDS))
                return result.get()
            }
            fun waitJs(script: String) {
                val deadline = System.currentTimeMillis() + 20_000
                while (System.currentTimeMillis() < deadline) {
                    if (evalJs(script) == "true") return
                    Thread.sleep(100)
                }
                fail("Reader condition failed: $script")
            }
            waitJs("document.querySelector('.reader-content')?.dataset.messageCount === '24'")
            waitJs("(()=>{const v=document.querySelector('.reader-viewport');return v && v.scrollHeight > v.clientHeight})()")
            evalJs("document.querySelector('.reader-viewport').scrollTop = 80")
            waitJs("document.querySelector('.latest-button') !== null")

            for (mode in listOf("light", "dark")) for (skin in listOf("color-play", "paper", "mecha-armor")) {
                val label = "history-$skin-$mode"
                val dark = mode == "dark"
                compose.runOnIdle {
                    MobileAppearance.selectSkin(context, skin)
                    MobileAppearance.selectTheme(context, mode)
                }
                val panel = compose.onNodeWithTag("composerSurface", useUnmergedTree = true).assertIsDisplayed()
                val variant = BuiltinSkins.get(context, skin).variant(dark)
                val style = requireNotNull(variant.newTask)
                val latest = requireNotNull(variant.returnToLatest)
                val expectedShape = if (latest.cutCorners) "cut" else "rounded"
                val expectedBorder = JSONObject.quote(latest.border)
                waitJs("getComputedStyle(document.querySelector('main')).getPropertyValue('--reader-latest-border').trim() === $expectedBorder && document.querySelector('.latest-button')?.dataset.latestShape === '$expectedShape' && document.querySelector('main').classList.contains('dark') === $dark")
                val shellBox = JSONObject(evalJs("(()=>{const r=document.querySelector('.latest-button__shell').getBoundingClientRect();return {w:r.width,h:r.height}})()"))
                assertEquals(label, 24.0, shellBox.getDouble("w"), 0.5)
                assertEquals(label, 24.0, shellBox.getDouble("h"), 0.5)

                val outline = Color.rgb(
                    ((style.outline shr 16) and 0xFF).toInt(),
                    ((style.outline shr 8) and 0xFF).toInt(),
                    (style.outline and 0xFF).toInt(),
                )
                val surface = panel.captureToImage().asAndroidBitmap()
                try {
                    val expectedFill = MobileTheme.color(variant.palette, "composer").toArgb()
                    var fillMatches = 0
                    var outlineMatches = 0
                    var total = 0
                    for (y in 2 until surface.height step 5) for (x in 2 until surface.width step 5) {
                        if (surface.getPixel(x, y) == expectedFill) fillMatches++
                        total++
                    }
                    for (x in surface.width / 4 until surface.width * 3 / 4 step 4) {
                        for (y in 0 until minOf(6, surface.height)) {
                            if (rgbDistance(surface.getPixel(x, y), outline) <= 18) outlineMatches++
                        }
                    }
                    assertTrue("$label: expected composer fill ${Integer.toHexString(expectedFill)}", fillMatches * 2 > total)
                    assertTrue("$label: expected skinned composer outline ${Integer.toHexString(outline)}, got $outlineMatches", outlineMatches >= 6)
                } finally { surface.recycle() }

                if (InstrumentationRegistry.getArguments().getString("captureScreenshots") == "true") {
                    val painted = CountDownLatch(1)
                    compose.runOnUiThread {
                        val web = requireNotNull(reader).getChildAt(0) as WebView
                        web.postVisualStateCallback(0, object : WebView.VisualStateCallback() {
                            override fun onComplete(requestId: Long) { web.postOnAnimation { web.postOnAnimation { painted.countDown() } } }
                        })
                    }
                    assertTrue(painted.await(5, TimeUnit.SECONDS))
                    Thread.sleep(200)
                    val shot = requireNotNull(InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot())
                    try {
                        File(context.filesDir, "$label.png").outputStream().use { assertTrue(label, shot.compress(Bitmap.CompressFormat.PNG, 100, it)) }
                    } finally { shot.recycle() }
                }
            }
        } finally {
            reader?.let { view -> compose.runOnUiThread { view.dispose() } }
            compose.runOnUiThread {
                MobileAppearance.selectSkin(context, original.first)
                MobileAppearance.selectTheme(context, original.second)
                MobileAppearance.selectLanguage(context, original.third)
            }
        }
    }

    private fun assertRenderedArt(label: String, rendered: Bitmap, path: String, canvasColor: Int) {
        val asset = context.assets.open(path).use { requireNotNull(BitmapFactory.decodeStream(it)) }
        val reference = Bitmap.createBitmap(rendered.width, rendered.height, Bitmap.Config.ARGB_8888)
        try {
            Canvas(reference).apply {
                drawColor(canvasColor)
                drawBitmap(asset, null, Rect(0, 0, width, height), Paint(Paint.FILTER_BITMAP_FLAG))
            }
            var foreground = 0
            var matched = 0
            for (y in 1 until rendered.height step 3) for (x in 1 until rendered.width step 3) {
                val expected = reference.getPixel(x, y)
                if (rgbDistance(expected, canvasColor) <= 32) continue
                foreground++
                if (rgbDistance(expected, rendered.getPixel(x, y)) <= 24) matched++
            }
            android.util.Log.i("NewTaskSkinTest", "$label art=$path matched=$matched/$foreground")
            assertTrue("$label: image is blank or differs from $path ($matched/$foreground foreground samples)", foreground >= 20 && matched > foreground * .8)
        } finally { reference.recycle(); asset.recycle() }
    }

    private fun rgbDistance(a: Int, b: Int) = maxOf(abs(Color.red(a) - Color.red(b)), abs(Color.green(a) - Color.green(b)), abs(Color.blue(a) - Color.blue(b)))
}
