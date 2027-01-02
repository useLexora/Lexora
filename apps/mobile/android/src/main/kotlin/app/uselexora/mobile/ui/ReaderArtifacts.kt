package app.uselexora.mobile.ui

import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.webkit.WebResourceResponse
import app.uselexora.mobile.network.ImageVariant
import app.uselexora.mobile.network.ProductClient
import app.uselexora.mobile.preview.PreviewKind
import app.uselexora.mobile.preview.PreviewPolicy
import app.uselexora.mobile.protocol.ProtocolSchemas
import app.uselexora.mobile.storage.AvatarCache
import app.uselexora.mobile.storage.ReadCache
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.util.concurrent.Executors

internal const val THUMBNAIL_SOURCE_LIMIT = 20L * 1024 * 1024
internal fun withinThumbnailLimit(resource: JSONObject) = (resource.optString("sizeBytes").toLongOrNull() ?: 0L) in 1..THUMBNAIL_SOURCE_LIMIT

data class ReaderArtifactKey(val partition: String, val resourceId: String, val revision: String)

class ReaderArtifactContext(
    val partition: String, val branchId: String, val client: ProductClient?, val schemas: ProtocolSchemas,
    val localFile: (String, JSONObject) -> File? = { _, _ -> null },
    val inputThumbnail: (ReaderArtifactKey) -> ByteArray? = { null },
    val previewEpoch: Int = 0, val savedCopies: Set<ReaderArtifactKey> = emptySet(),
    val openGallery: ((resource: JSONObject, gallery: JSONObject, more: Boolean) -> Unit)? = null,
    val loadThumbnail: ((ProductClient, JSONObject, check: () -> Unit) -> ByteArray)? = null,
    val loadPreview: ((ProductClient, JSONObject, check: () -> Unit) -> ByteArray)? = null,
    val download: (ProductClient, JSONObject) -> File,
)

internal class ReaderArtifacts(private val context: Context, private val changed: () -> Unit) {
    private data class Output(val items: List<JSONObject>, val sequence: String? = null, val failed: Boolean = false)
    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    private val imageWorker = Executors.newSingleThreadExecutor()
    private val cache = ReadCache(File(context.cacheDir, "product-read-v1"))
    @Volatile private var generation = 0
    private var encoded: JSONObject? = null
    private var encodedLanguage = ""
    private fun publish() { encoded = null; changed() }
    var imageEpoch = Any()
        private set
    private fun publishImages() { imageEpoch = Any(); publish() }
    private var owner = ""
    private var topic = ""
    private var source: ReaderArtifactContext? = null
    private var runs = emptyList<JSONObject>()
    private var historicalRunIds = emptySet<String>()
    private val requested = mutableSetOf<String>()
    private val loading = mutableSetOf<String>()
    private val refreshQueued = mutableSetOf<String>()
    private val refreshAfter = mutableMapOf<String, Long>()
    private val imagesRequested = mutableSetOf<String>()
    private val localMisses = mutableSetOf<String>()
    private val imageWaiters = mutableMapOf<String, MutableList<(String?) -> Unit>>()
    private val outputs = mutableMapOf<String, Output>()
    @Volatile private var images = emptyMap<String, ByteArray>()
    @Volatile private var previews = emptyMap<String, ByteArray>()

    fun update(topic: String, source: ReaderArtifactContext, runs: List<JSONObject>, history: Set<String> = emptySet()) {
        val owner = "${source.partition}:$topic:${source.branchId}"
        if (owner != this.owner || source.client !== this.source?.client) {
            generation++; loading.clear(); imagesRequested.clear(); localMisses.clear(); imageWaiters.clear(); refreshQueued.clear(); refreshAfter.clear(); main.removeCallbacksAndMessages(null)
            if (owner != this.owner) { requested.clear(); outputs.clear(); images = emptyMap(); previews = emptyMap() }
            else outputs.replaceAll { _, output -> output.copy(sequence = null, failed = false) }
            this.owner = owner
            publishImages()
        }
        val refresh = this.source?.previewEpoch != source.previewEpoch || this.source?.savedCopies != source.savedCopies
        this.topic = topic; this.source = source; this.runs = runs; historicalRunIds = history
        if (refresh && localMisses.isNotEmpty()) {
            val missed = localMisses.toSet()
            localMisses.clear()
            publishImages()
            outputs.values.flatMap { it.items }.filter { imageKey(it) in missed }.forEach { thumbnailResource(it, localOnly = true) {} }
        }
        requested.toList().forEach { load(it) }
    }

    fun request(runId: String, retry: Boolean = false) {
        if (requested.add(runId) || retry) load(runId, retry)
    }

    private fun load(runId: String, retry: Boolean = false) {
        val source = source ?: return
        val run = runs.firstOrNull { it.optString("id") == runId }
        if (run == null && runId !in historicalRunIds) return
        val sequence = run?.optString("lastEventSequence", "0") ?: "history"
        val previous = outputs[runId]
        if (runId in loading || !retry && (previous?.failed == true || previous?.sequence == sequence)) return
        val captured = generation
        val delay = (refreshAfter[runId] ?: 0L) - SystemClock.uptimeMillis()
        if (!retry && delay > 0 && run?.optString("status") in setOf("running", "queued", "awaiting_approval")) {
            if (refreshQueued.add(runId)) main.postDelayed({ if (captured == generation) { refreshQueued.remove(runId); load(runId) } }, delay)
            return
        }
        refreshAfter[runId] = SystemClock.uptimeMillis() + 1000
        val key = "outputs:$topic:${source.branchId}:$runId"
        loading.add(runId)
        worker.execute {
            if (captured != generation) return@execute
            val cached = if (previous == null) cache.read(source.partition, key)?.takeIf { items ->
                items.chunked(100).all { source.schemas.response("runs.listOutputs", JSONObject().put("items", JSONArray(it)).put("nextCursor", JSONObject.NULL)) }
            } else null
            if (!cached.isNullOrEmpty()) main.post {
                if (captured == generation && outputs[runId] == null) { outputs[runId] = Output(cached); publish() }
            }
            val connection = source.client
            if (connection?.supports("runs.listOutputs") != true || connection.identity?.partition != source.partition) {
                main.post { if (captured == generation) loading.remove(runId) }
                return@execute
            }
            val result = runCatching {
                val items = linkedMapOf<String, JSONObject>()
                var cursor: String? = null
                var restarted = false
                while (true) {
                    if (captured != generation) return@execute
                    val page = try {
                        connection.call("runs.listOutputs", JSONObject().put("runId", runId).put("branchId", source.branchId).put("cursor", cursor ?: JSONObject.NULL).put("limit", 100))
                    } catch (error: app.uselexora.mobile.protocol.ProtocolFailure) {
                        if (error.code != "CURSOR_EXPIRED" || restarted) throw error
                        restarted = true; cursor = null; items.clear(); continue
                    }
                    val values = page.getJSONArray("items")
                    for (index in 0 until values.length()) values.getJSONObject(index).let { items[it.getString("resourceId")] = it }
                    check(items.size <= 4096)
                    cursor = page.optString("nextCursor").takeUnless { it.isBlank() || it == "null" }
                    if (cursor == null) break
                }
                items.values.toList().also { cache.write(source.partition, key, it) }
            }
            main.post {
                if (captured != generation) return@post
                loading.remove(runId)
                outputs[runId] = result.fold({ Output(it, sequence) }, { Output(outputs[runId]?.items ?: previous?.items.orEmpty(), failed = true) })
                publish()
                if (result.isSuccess) load(runId)
            }
        }
    }

    private fun resource(runId: String, id: String): JSONObject? = outputs[runId]?.items?.firstOrNull { it.optString("resourceId") == id }

    private fun inlineImage(runId: String, id: String, revision: String): JSONObject? = resource(runId, id)?.takeIf {
        it.optString("kind") == "artifact" && it.optString("revision") == revision && isImage(it) &&
            it.optString("availability") in setOf("ready", "export_required")
    }

    fun preview(runId: String, id: String, revision: String, retry: Boolean) {
        val item = inlineImage(runId, id, revision) ?: return
        loadImage(item, ImageVariant.PREVIEW, retry, localOnly = false) {}
    }

    fun open(runId: String, id: String, more: Boolean, fallback: (JSONObject) -> Unit, revision: String? = null) {
        val item = if (revision == null) resource(runId, id) else inlineImage(runId, id, revision)
        if (item != null) open(item, outputs.getValue(runId).items, more, fallback)
    }

    fun open(item: JSONObject, items: List<JSONObject>, more: Boolean, fallback: (JSONObject) -> Unit) {
        val gallery = ReaderMessagePhotos.artifacts(items, item)
        val open = source?.openGallery
        if (gallery != null && open != null) open(item, gallery, more) else fallback(item)
    }

    private fun imageKey(resource: JSONObject) = "${ReaderView.ORIGIN}/artifacts/${AvatarCache.hash("$owner:${resource.getString("resourceId")}:${resource.getString("revision")}".toByteArray())}.png"

    private fun previewKey(thumbnail: String) = thumbnail.replace("/artifacts/", "/previews/")

    private fun previewState(resource: JSONObject, thumbnail: String): JSONObject? {
        val key = previewKey(thumbnail)
        val status = when {
            !withinThumbnailLimit(resource) -> "unavailable"
            key in previews -> "ready"
            key in imageWaiters -> "loading"
            key in imagesRequested -> "failed"
            key in localMisses -> "unavailable"
            else -> return null
        }
        return JSONObject().put("status", status).putOpt("src", key.takeIf { status == "ready" })
    }

    fun isImage(resource: JSONObject) = PreviewPolicy.kind(resource.getString("name"), resource.optString("mimeType")) == PreviewKind.IMAGE

    fun imageSource(resource: JSONObject): String? = imageKey(resource).takeIf { images.containsKey(it) }

    fun photoState(resource: JSONObject): ReaderPhotoState {
        if (source == null) return ReaderPhotoState("unavailable")
        if (!ReaderMessagePhotos.canLoad(resource)) return ReaderPhotoState("unavailable")
        val key = imageKey(resource)
        return when {
            key in images -> ReaderPhotoState("ready", key)
            key in imageWaiters -> ReaderPhotoState("loading")
            key in localMisses -> ReaderPhotoState("unavailable")
            key in imagesRequested -> ReaderPhotoState("failed")
            else -> ReaderPhotoState("idle")
        }
    }

    fun requestPhoto(resource: JSONObject, retry: Boolean) {
        val status = photoState(resource).status
        if (status == "idle" || (retry && status == "failed")) thumbnailResource(resource, retry, localOnly = true) {}
    }

    fun thumbnail(runId: String, id: String) {
        resource(runId, id)?.let { thumbnailResource(it) {} }
    }

    fun thumbnailResource(resource: JSONObject, retry: Boolean = false, localOnly: Boolean = false, complete: (String?) -> Unit) =
        loadImage(resource, ImageVariant.THUMBNAIL, retry, localOnly, complete)

    private fun loadImage(resource: JSONObject, variant: ImageVariant, retry: Boolean, localOnly: Boolean, complete: (String?) -> Unit) {
        val source = source
        val connection = source?.client
        if (source == null || !isImage(resource) || !withinThumbnailLimit(resource)) { complete(null); return }
        val preview = variant == ImageVariant.PREVIEW
        val thumbnail = imageKey(resource)
        val key = if (preview) previewKey(thumbnail) else thumbnail
        imageWaiters[key]?.let { it.add(complete); return }
        if (!retry && key in (if (preview) previews else images)) { complete(key); return }
        val load = (if (preview) source.loadPreview else source.loadThumbnail)?.takeIf {
            !localOnly && connection?.supports("resources.prepareImage") == true && connection.identity?.partition == source.partition
        }
        if (load == null && !retry && key in localMisses) { complete(null); return }
        if (load != null && !imagesRequested.add(key) && !retry) { complete(null); return }
        if (retry) {
            if (preview) previews = previews - key else images = images - key
        }
        imageWaiters[key] = mutableListOf(complete)
        if (preview) publish() else publishImages()
        val captured = generation
        imageWorker.execute {
            if (captured != generation) return@execute
            val result = runCatching {
                if (!preview) {
                    val cached = source.inputThumbnail(ReaderArtifactKey(source.partition, resource.getString("resourceId"), resource.getString("revision")))
                    if (cached != null) return@runCatching cached
                }
                val file = source.localFile(source.partition, resource)
                if (captured != generation) return@execute
                if (file != null) renderReaderImage(context, file, variant)
                else if (load != null && connection != null) load(connection, resource) { check(captured == generation) }
                else null
            }
            main.post {
                if (captured != generation) return@post
                val bytes = result.getOrNull()
                if (preview && result.isFailure) imagesRequested.add(key)
                if (bytes == null && this.source?.previewEpoch == source.previewEpoch && this.source?.savedCopies == source.savedCopies) localMisses.add(key)
                if (bytes != null) {
                    localMisses.remove(key)
                    val next = LinkedHashMap(if (preview) previews else images)
                    next[key] = bytes
                    val maxEntries = if (preview) 12 else 32
                    val maxBytes = (if (preview) 16 else 8) * 1024 * 1024
                    while (next.size > maxEntries || next.values.sumOf { it.size } > maxBytes) {
                        val removed = next.keys.first(); next.remove(removed); imagesRequested.remove(removed)
                    }
                    if (preview) previews = next else images = next
                }
                imageWaiters.remove(key)?.forEach { it(key.takeIf { bytes != null }) }
                if (preview) publish() else publishImages()
            }
        }
    }

    private var encodedLevels = emptyMap<ReaderArtifactKey, Double>()

    fun wire(downloadLevels: Map<ReaderArtifactKey, Double>): JSONObject {
        val language = MobileAppearance.language
        if (language == encodedLanguage && downloadLevels == encodedLevels) encoded?.let { return it }
        val partition = source?.partition
        val value = JSONObject(outputs.mapValues { (_, output) ->
            JSONObject().put("failed", output.failed).put("items", JSONArray(output.items.map { resource ->
                val label = MobileReadingPolicy.resource(resource)
                val id = resource.getString("resourceId")
                val revision = resource.getString("revision")
                val level = partition?.let { downloadLevels[ReaderArtifactKey(it, id, revision)] }
                val image = isImage(resource)
                val thumbnail = imageKey(resource)
                JSONObject().put("id", id).put("revision", revision).put("name", label.name)
                    .put("description", listOfNotNull(label.type, label.size).joinToString(" · "))
                    .put("available", label.available).put("image", image)
                    .put("thumbnail", thumbnail.takeIf { it in images } ?: JSONObject.NULL)
                    .putOpt("preview", if (image && label.available) previewState(resource, thumbnail) else null)
                    .putOpt("downloadLevel", level?.takeIf { it in 0.0..1.0 })
            }))
        })
        encoded = value; encodedLanguage = language; encodedLevels = downloadLevels
        return value
    }

    fun asset(uri: Uri): WebResourceResponse? = (images[uri.toString()] ?: previews[uri.toString()])?.let {
        WebResourceResponse("image/png", null, 200, "OK", mapOf("Cache-Control" to "no-store"), ByteArrayInputStream(it))
    }

    fun close() { generation++; main.removeCallbacksAndMessages(null); images = emptyMap(); previews = emptyMap(); worker.shutdownNow(); imageWorker.shutdownNow() }
}
