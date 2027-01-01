package app.uselexora.mobile.preview

import android.content.*
import android.graphics.Bitmap
import android.os.*
import app.uselexora.mobile.storage.PreviewUse
import java.io.DataInputStream
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

data class PreviewPage(val bitmap: Bitmap?, val text: String?, val truncated: Boolean, val pageCount: Int, val rendererUid: Int)
class PreviewFailure(val reason: String) : Exception(reason)

// Transfer sRGB ARGB ints, not decoder-specific native formats or row padding.
// Both processes reuse at most 64K pixels per buffer instead of staging a second full image.
internal inline fun Bitmap.forEachArgbBlock(block: (y: Int, rows: Int, colors: IntArray, bytes: ByteBuffer) -> Unit) {
    val rows = minOf(height, 64 * 1024 / width)
    val colors = IntArray(width * rows)
    val bytes = ByteBuffer.allocate(colors.size * Int.SIZE_BYTES).order(ByteOrder.nativeOrder())
    for (y in 0 until height step rows) block(y, minOf(rows, height - y), colors, bytes)
}

class PreviewClient(private val context: Context) : AutoCloseable {
    private val ready = CompletableFuture<Messenger>()
    private val pending = ConcurrentHashMap<Int, CompletableFuture<Bundle>>()
    private val sequence = AtomicInteger()
    private val closed = AtomicBoolean()
    internal val isClosed get() = closed.get()
    private val rendering = AtomicBoolean()
    private var bound = false
    private val reply = Messenger(Handler(Looper.getMainLooper()) { message -> pending.remove(message.arg1)?.complete(message.data); true })
    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName, binder: IBinder) { ready.complete(Messenger(binder)) }
        override fun onServiceDisconnected(name: ComponentName) { fail() }
        override fun onNullBinding(name: ComponentName) { fail() }
        override fun onBindingDied(name: ComponentName) { fail() }
    }
    init {
        bound = context.bindService(Intent(context, PreviewService::class.java), connection, Context.BIND_AUTO_CREATE)
        if (!bound) fail()
    }
    fun render(file: File, kind: PreviewKind, page: Int = 0, original: Boolean = false): PreviewPage {
        if (closed.get() || !rendering.compareAndSet(false, true)) throw PreviewFailure("unavailable")
        val budget = PreviewPolicy.budget(kind, original)
        var source: java.io.Closeable? = null
        var output: File? = null
        val id = sequence.incrementAndGet()
        val response = CompletableFuture<Bundle>()
        try {
            source = PreviewUse.open(file)
            val service = ready.get(10, TimeUnit.SECONDS)
            if (closed.get()) throw PreviewFailure("unavailable")
            output = File.createTempFile("preview-", ".pixels", context.cacheDir)
            pending[id] = response
            ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY).use { input ->
                ParcelFileDescriptor.open(output, ParcelFileDescriptor.MODE_WRITE_ONLY or ParcelFileDescriptor.MODE_TRUNCATE).use { target ->
                    service.send(Message.obtain(null, 1, id, 0).apply {
                        replyTo = reply
                        data = Bundle().apply {
                            putParcelable("input", input); putParcelable("output", target)
                            putString("kind", kind.name); putInt("page", page)
                            putBoolean("original", budget == PreviewBudget.ORIGINAL)
                        }
                    })
                }
            }
            val result = response.get(20, TimeUnit.SECONDS)
            if (closed.get() || result.getInt("uid") == Process.myUid()) throw PreviewFailure("unavailable")
            if (result.getString("status") != "ready") throw PreviewFailure(result.getString("status") ?: "unavailable")
            val pages = result.getInt("pages")
            require(pages > 0 && page in 0 until pages)
            val text = result.getString("text")
            if (kind == PreviewKind.TEXT) {
                require(text != null && text.length <= PreviewPolicy.MAX_TEXT_CHARS)
                return PreviewPage(null, text, result.getBoolean("truncated"), pages, result.getInt("uid"))
            }
            val width = result.getInt("width"); val height = result.getInt("height")
            val expected = budget.pixelBytes(width, height)
            require(output.length() == expected.toLong())
            val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
            try {
                DataInputStream(output.inputStream()).use { stream ->
                    bitmap.forEachArgbBlock { y, rows, colors, bytes ->
                        if (closed.get()) throw PreviewFailure("unavailable")
                        val count = width * rows
                        stream.readFully(bytes.array(), 0, count * Int.SIZE_BYTES)
                        bytes.asIntBuffer().get(colors, 0, count)
                        bitmap.setPixels(colors, 0, width, 0, y, width, rows)
                    }
                }
            } catch (failure: Throwable) { bitmap.recycle(); throw failure }
            return PreviewPage(bitmap, null, false, pages, result.getInt("uid"))
        } catch (error: java.util.concurrent.TimeoutException) { close(); throw PreviewFailure("timeout") }
        finally { pending.remove(id); output?.delete(); source?.close(); rendering.set(false) }
    }
    private fun fail() {
        val failure = PreviewFailure("unavailable")
        ready.completeExceptionally(failure)
        pending.values.forEach { it.completeExceptionally(failure) }
        pending.clear()
    }
    override fun close() {
        if (!closed.compareAndSet(false, true)) return
        fail()
        if (bound) { context.unbindService(connection); bound = false }
    }
}
