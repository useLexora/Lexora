package app.uselexora.mobile.preview

import app.uselexora.mobile.i18n.MobileStrings
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import android.content.Intent
import android.content.ClipData
import android.content.res.Configuration
import androidx.compose.ui.graphics.toArgb
import app.uselexora.mobile.storage.DocumentExport
import app.uselexora.mobile.storage.LocalFiles
import app.uselexora.mobile.storage.PreviewUse
import app.uselexora.mobile.storage.TransferStore
import app.uselexora.mobile.ui.MobileAppearance
import app.uselexora.mobile.ui.MobileTheme
import android.graphics.Bitmap
import android.graphics.Color
import android.os.Bundle
import android.widget.*
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.FileProvider
import app.uselexora.mobile.ui.LexoraTheme
import app.uselexora.mobile.ui.MobileFailurePresentation
import app.uselexora.mobile.session.MobileOperationFailure
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors

class PreviewActivity : ComponentActivity() {
    private var source by mutableStateOf<PreviewFile?>(null)
    private var gallery: PreviewGallery? = null
    private var pendingSave: String? = null
    private var held: java.io.Closeable? = null
    private lateinit var kind: PreviewKind
    private lateinit var content: FrameLayout
    private var loading by mutableStateOf(true)
    private var originalProgress by mutableStateOf<Int?>(null)
    private var error by mutableStateOf<String?>(null)
    private var notice by mutableStateOf<String?>(null)
    private var feedback by mutableStateOf<String?>(null)
    private var empty by mutableStateOf(false)
    private var chromeVisible by mutableStateOf(true)
    private var retryPage = 0
    private var foregroundColor = Color.BLACK
    private var page by mutableIntStateOf(0)
    private var pageCount by mutableIntStateOf(1)
    private var image by mutableStateOf<Bitmap?>(null)
    private var client: PreviewClient? = null
    private var documentView: PreviewDocumentView? = null
    @Volatile private var generation = 0L
    private var active = false
    private val io = Executors.newSingleThreadExecutor()
    override fun attachBaseContext(base: android.content.Context) {
        super.attachBaseContext(MobileStrings.localizedContext(base))
    }
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        val name = intent.getStringExtra("name") ?: mobileText(R.string.preview_title)
        val mime = intent.getStringExtra("mime") ?: ""
        pendingSave = state?.getString("pendingSave")
        try {
            kind = PreviewPolicy.kind(name, mime) ?: throw PreviewFailure("unsupported")
            if (kind == PreviewKind.IMAGE) gallery = intent.getStringExtra("gallery")?.let { PreviewGallery(JSONObject(it)) }
            pageCount = gallery?.count ?: 1
            page = state?.getInt("page") ?: gallery?.initial ?: 0
            if (gallery == null || state == null && intent.hasExtra("path")) {
                val initial = PreviewFile(this, intent.getStringExtra("path").orEmpty(), name, mime)
                held = PreviewUse.open(initial.file)
                source = initial
            }
        } catch (_: Exception) { Toast.makeText(this, mobileText(R.string.preview_copy_missing), Toast.LENGTH_SHORT).show(); finish(); return }
        MobileAppearance.load(this)
        val palette = MobileTheme.palette(this, MobileAppearance.isDark(resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES))
        foregroundColor = MobileTheme.color(palette, "fg").toArgb()
        content = FrameLayout(this)
        setContent {
            LexoraTheme {
                PreviewScreen(
                    info = source?.info ?: gallery?.info(page), kind = kind, content = content, image = image, gallery = gallery,
                    originalAvailable = source != null, originalProgress = originalProgress, loadOriginal = { render(page, original = true) },
                    toggleChrome = { chromeVisible = !chromeVisible },
                    loading = loading, error = error, notice = notice, empty = empty,
                    page = page, pageCount = pageCount, chromeVisible = chromeVisible,
                    canFollowup = intent.getBooleanExtra("canFollowup", false),
                    feedback = feedback, feedbackShown = { if (feedback == it) feedback = null },
                    back = ::finish, retry = { render(retryPage) }, navigate = ::render,
                    save = { retainThen(::save) }, share = { retainThen(::share) }, openWith = { retainThen(::openWith) }, followup = { followup("") },
                )
            }
        }
    }
    override fun onStart() {
        super.onStart()
        if (isFinishing) return
        active = true
        render(page)
    }
    private fun render(index: Int, original: Boolean = false, action: ((PreviewFile) -> Unit)? = null) {
        val album = gallery
        if (!active || index < 0 || album != null && index >= album.count || original && originalProgress != null) return
        val renderer = client?.takeUnless { it.isClosed } ?: PreviewClient(this).also { client = it }
        val request = ++generation
        if (album != null && page != index) {
            held?.close(); held = null
            album.pages.keys.removeAll { it !in index - 1..index + 1 }
            source = null; image = null; page = index
        }
        if (original || index != retryPage) feedback = null
        originalProgress = if (original) 0 else null
        loading = image == null || kind != PreviewKind.IMAGE
        error = null; notice = null; empty = false
        retryPage = index
        val existing = source
        val cached = album?.pages?.get(index)
        io.execute {
            if (request != generation) return@execute
            try {
                val loaded = if (existing != null) LoadedPhoto(source = existing) else requireNotNull(album).load(
                    applicationContext, index, renderer, cached, original,
                    check = { check(request == generation) },
                    progress = { percent -> runOnUiThread { if (request == generation) originalProgress = percent } },
                )
                if (request != generation) return@execute
                val current = loaded.source
                if (current != null && existing == null) {
                    val lease = PreviewUse.open(current.file)
                    runOnUiThread {
                        if (!active || request != generation) lease.close()
                        else {
                            held = lease; source = current
                            if (action != null) retainThen(action)
                        }
                    }
                }
                val info = current?.info ?: requireNotNull(album).info(index)
                val name = info.name
                val mime = info.mime
                val rendered = loaded.preview ?: renderer.render(requireNotNull(current).file, kind, if (album == null) index else 0, original = kind == PreviewKind.IMAGE)
                runOnUiThread {
                    if (!active || request != generation) {
                        if (rendered !== cached) rendered.bitmap?.recycle()
                        return@runOnUiThread
                    }
                    page = index; pageCount = album?.count ?: rendered.pageCount
                    content.removeAllViews(); image = rendered.bitmap
                    documentView?.release(); documentView = null
                    if (rendered.text != null && (mime.substringBefore(';') == "text/markdown" || name.endsWith(".md", true) || name.endsWith(".markdown", true))) {
                        documentView = PreviewDocumentView(this, rendered.text, intent.getBooleanExtra("canFollowup", false), ::followup).also { content.addView(it, FrameLayout.LayoutParams(-1, -1)) }
                    } else if (rendered.text != null) {
                        val text = TextView(this).apply { id = TEXT_ID; textSize = 16f; setTextColor(foregroundColor); setPadding(dp(16), dp(12), dp(16), dp(12)); setTextIsSelectable(true); text = rendered.text
                            if (intent.getBooleanExtra("canFollowup", false)) customSelectionActionModeCallback = object : android.view.ActionMode.Callback {
                                override fun onCreateActionMode(mode: android.view.ActionMode, menu: android.view.Menu): Boolean { menu.add(0, QUOTE_ID, 0, mobileText(R.string.quote_action)); return true }
                                override fun onPrepareActionMode(mode: android.view.ActionMode, menu: android.view.Menu) = false
                                override fun onActionItemClicked(mode: android.view.ActionMode, item: android.view.MenuItem): Boolean {
                                    if (item.itemId != QUOTE_ID) return false
                                    val begin = minOf(selectionStart, selectionEnd).coerceAtLeast(0)
                                    val end = maxOf(selectionStart, selectionEnd).coerceAtMost(text.length)
                                    if (end > begin && end - begin <= 8000) followup(text.subSequence(begin, end).toString())
                                    else feedback = mobileText(R.string.quote_limit)
                                    return true
                                }
                                override fun onDestroyActionMode(mode: android.view.ActionMode) {}
                            }
                        }
                        content.addView(ScrollView(this).apply { addView(text) })
                    } else if (kind == PreviewKind.PDF) {
                        val imageView = ZoomImageView(this).apply {
                            id = IMAGE_ID
                            contentDescription = mobileText(R.string.preview_page_description, name, page + 1)
                            display(rendered.bitmap)
                        }
                        content.addView(imageView, FrameLayout.LayoutParams(-1, -1))
                    }
                    notice = if (rendered.truncated) mobileText(R.string.preview_truncated, PreviewPolicy.MAX_TEXT_CHARS) else null
                    empty = rendered.text?.isEmpty() == true
                    loading = false; originalProgress = null
                    if (album != null) {
                        // Keep only bounded previews off screen, never a gallery of full-resolution bitmaps.
                        if (loaded.preview != null) album.pages[index] = rendered
                        prepareNeighbors(album, index, renderer, request)
                    }
                }
            } catch (error: Exception) { runOnUiThread {
                if (active && request == generation) {
                    chromeVisible = true
                    val failure = MobileOperationFailure.from(error)
                    val message = when {
                        source == null && !original && (error is PreviewFailure || failure.code in setOf("IMAGE_PREVIEW_UNSUPPORTED", "CONTENT_UNSUPPORTED", "FILE_TOO_LARGE")) -> mobileText(R.string.preview_image_unsupported)
                        source == null -> MobileFailurePresentation.fileMessage(failure)
                        error is PreviewFailure && error.reason == "protected" -> mobileText(R.string.protected_file)
                        error is PreviewFailure && error.reason == "timeout" -> mobileText(R.string.preview_timeout)
                        else -> mobileText(R.string.preview_failed)
                    }
                    if (original && image != null) feedback = message else this.error = message
                    loading = false; originalProgress = null
                }
            } }
        }
    }
    private fun prepareNeighbors(album: PreviewGallery, index: Int, renderer: PreviewClient, request: Long) {
        for (neighbor in listOf(index + 1, index - 1)) {
            if (neighbor !in 0 until album.count || neighbor in album.pages) continue
            io.execute {
                if (generation != request) return@execute
                val result = runCatching { album.localPage(applicationContext, neighbor, renderer) }.getOrNull() ?: return@execute
                runOnUiThread {
                    if (generation == request) album.pages[neighbor] = result else result.bitmap?.recycle()
                }
            }
        }
    }
    @Deprecated("Android activity result compatibility")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != SAVE_REQUEST) return
        val path = pendingSave ?: return
        pendingSave = null
        val uri = data?.data
        if (resultCode != RESULT_OK || uri == null) return
        io.execute {
            val saved = runCatching { DocumentExport(this).save(PreviewPolicy.exportedFile(File(filesDir, "exports"), path), uri) }.isSuccess
            runOnUiThread { if (!isDestroyed) feedback = if (saved) mobileText(R.string.file_saved) else mobileText(R.string.error_document_save_failed) }
        }
    }
    private fun save(current: PreviewFile) {
        try {
            startActivityForResult(Intent(Intent.ACTION_CREATE_DOCUMENT).setType(current.mime).addCategory(Intent.CATEGORY_OPENABLE).putExtra(Intent.EXTRA_TITLE, current.name), SAVE_REQUEST)
            pendingSave = current.file.absolutePath
        }
        catch (_: android.content.ActivityNotFoundException) { feedback = mobileText(R.string.mobile_no_file_saver_available_the_phone_copy_is_retained) }
        catch (_: SecurityException) { feedback = mobileText(R.string.mobile_could_not_open_the_save_location_the_phone_copy) }
    }
    private fun share(current: PreviewFile) {
        try {
            val uri = FileProvider.getUriForFile(this, "$packageName.files", current.file, current.name)
            val intent = Intent(Intent.ACTION_SEND).setType(current.mime).putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            intent.clipData = ClipData.newRawUri(current.name, uri)
            startActivity(Intent.createChooser(intent, mobileText(R.string.share_file_title)))
        } catch (_: android.content.ActivityNotFoundException) { feedback = mobileText(R.string.no_share_app) }
        catch (_: SecurityException) { feedback = mobileText(R.string.mobile_could_not_grant_another_app_read_access_the_phone) }
    }
    private fun openWith(current: PreviewFile) {
        try {
            val uri = FileProvider.getUriForFile(this, "$packageName.files", current.file, current.name)
            val open = Intent(Intent.ACTION_VIEW).setDataAndType(uri, current.mime).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            open.clipData = ClipData.newRawUri(current.name, uri)
            startActivity(Intent.createChooser(open, mobileText(R.string.open_other_app)))
        } catch (_: android.content.ActivityNotFoundException) { feedback = mobileText(R.string.preview_no_viewer) }
        catch (_: SecurityException) { feedback = mobileText(R.string.mobile_could_not_grant_another_app_read_access_the_phone) }
    }
    override fun onSaveInstanceState(state: Bundle) {
        state.putInt("page", page)
        state.putString("pendingSave", pendingSave)
        super.onSaveInstanceState(state)
    }
    private fun retainThen(action: (PreviewFile) -> Unit) {
        val current = source ?: return render(page, original = true, action = action)
        val request = generation
        io.execute {
            val kept = runCatching { TransferStore(this).use { LocalFiles.retain(this, it, current.file) } }.isSuccess
            runOnUiThread {
                if (active && !isFinishing && request == generation) {
                    if (kept) action(current) else feedback = mobileText(R.string.preview_copy_missing)
                }
            }
        }
    }
    private fun followup(quote: String) = retainThen { current ->
        setResult(RESULT_OK, Intent().putExtra("quote", quote).putExtra("path", current.file.absolutePath)
            .putExtra("name", current.name).putExtra("mime", current.mime))
        finish()
    }
    override fun onStop() {
        documentView?.release(); documentView = null
        active = false; generation++; client?.close(); client = null
        if (::content.isInitialized) content.removeAllViews()
        image = null; originalProgress = null
        gallery?.pages?.clear()
        super.onStop()
    }
    override fun onDestroy() { io.shutdownNow(); held?.close(); super.onDestroy() }
    private fun dp(value: Int) = (resources.displayMetrics.density * value).toInt()
    companion object { const val QUOTE_ID = 0x2207; const val TEXT_ID = 0x2202; const val IMAGE_ID = 0x2209; private const val SAVE_REQUEST = 4101 }
}
