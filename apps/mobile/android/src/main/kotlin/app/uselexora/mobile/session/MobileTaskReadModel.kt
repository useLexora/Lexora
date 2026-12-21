package app.uselexora.mobile.session

import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.R
import android.os.Handler
import app.uselexora.mobile.network.ProductClient
import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.protocol.ProtocolSchemas
import app.uselexora.mobile.storage.ReadCache
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors

class MobileTaskReadModel(
    private val cache: ReadCache,
    private val schemas: ProtocolSchemas,
    private val handler: Handler,
    private val context: () -> Context,
    private val onUi: (() -> Unit) -> Unit,
    private val catalogChanged: (Catalog) -> Unit,
    private val cachedConversation: (List<JSONObject>?, List<JSONObject>?) -> Unit,
) {
    data class Context(val partition: String, val topic: String, val client: ProductClient?, val generation: Long)
    data class Catalog(val items: List<JSONObject> = emptyList(), val providers: List<JSONObject> = emptyList(), val loading: Boolean = false, val error: String = "")
    private var catalog = Catalog()
    private val cacheWorker = Executors.newSingleThreadExecutor()
    private val catalogWorker = Executors.newSingleThreadExecutor()
    @Volatile private var closed = false
    private var cacheSave: Runnable? = null
    private var pendingReadCache: (() -> Unit)? = null
    private var cachedTopicRequest = 0L
    private var projectionRevision = 0L
    private var catalogOwner = ""
    private var catalogRestored = false
    private var catalogClient: ProductClient? = null
    private var catalogLoading: ProductClient? = null
    private fun sameConnection(captured: Context): Boolean {
        val current = context()
        return !closed && current.partition == captured.partition && current.client === captured.client && current.generation == captured.generation
    }
    private fun publishCatalog(value: Catalog) { catalog = value; catalogChanged(value) }
    fun restoreOverview(topic: String, apply: (JSONObject) -> Unit) {
        val captured = context()
        val revision = projectionRevision
        cacheWorker.execute {
            val item = cache.read(captured.partition, topic)?.singleOrNull()
            val schema = schemas.document.getJSONObject("topics").getJSONObject("workbenchOverview").getJSONObject("item")
            if (item != null && schemas.valid(item, schema)) onUi {
                val current = context()
                if (!closed && captured.partition == current.partition && current.topic == topic && revision == projectionRevision) apply(item)
            }
        }
    }
    fun restoreTaskRows(owner: String, key: String, method: String, apply: (List<JSONObject>) -> Unit) {
        cacheWorker.execute {
            val rows = cache.read(owner, key)?.takeIf { values -> values.chunked(50).all {
                schemas.response(method, JSONObject().put("items", JSONArray(it)).put("nextCursor", JSONObject.NULL))
            } }
            if (rows != null) onUi { if (!closed && context().partition == owner) apply(rows) }
        }
    }
    fun rememberTaskRows(owner: String, key: String, rows: List<JSONObject>) {
        cacheWorker.execute { runCatching { cache.write(owner, key, rows) } }
    }
    fun refreshCatalog(client: ProductClient, force: Boolean = false) {
        if ((!force && catalogClient === client) || catalogLoading === client) return
        val captured = context()
        catalogLoading = client
        publishCatalog(catalog.copy(loading = catalog.items.isEmpty(), error = ""))
        catalogWorker.execute {
            try {
                val providers = catalogItems(client, "providers.list")
                val values = catalogItems(client, "providers.listModels")
                    .filter { it.optBoolean("available") && it.optBoolean("enabled") && it.optString("type") == "chat" }
                cacheWorker.execute { runCatching {
                    cache.write(captured.partition, "models", values)
                    cache.write(captured.partition, "providers", providers)
                } }
                onUi { if (sameConnection(captured)) { catalogClient = client; publishCatalog(Catalog(values, providers)) } }
            } catch (_: Exception) {
                onUi { if (sameConnection(captured)) publishCatalog(catalog.copy(loading = false, error = if (catalog.items.isEmpty()) mobileText(R.string.models_load_failed) else mobileText(R.string.models_cached))) }
            } finally { onUi { if (catalogLoading === client) catalogLoading = null } }
        }
    }
    private fun catalogItems(client: ProductClient, method: String): List<JSONObject> {
        val values = mutableListOf<JSONObject>()
        val seen = mutableSetOf<String>()
        var cursor: String? = null
        do {
            val page = client.call(method, JSONObject().put("cursor", cursor ?: JSONObject.NULL))
            values.addAll(objects(page.getJSONArray("items")))
            cursor = page.opt("nextCursor") as? String
            if (cursor != null && !seen.add(cursor)) throw ProtocolFailure("PROTOCOL_INCOMPATIBLE")
        } while (cursor != null)
        return values
    }
    fun bindCatalogOwner(owner: String) {
        if (catalogOwner == owner) return
        catalogOwner = owner; catalogRestored = false; catalogClient = null; publishCatalog(Catalog())
    }
    fun restoreCatalogs() {
        val captured = context()
        bindCatalogOwner(captured.partition)
        if (catalogRestored) return
        catalogRestored = true
        cacheWorker.execute {
            val models = cache.read(captured.partition, "models")?.takeIf { values -> values.chunked(100).all { schemas.response("providers.listModels", JSONObject().put("items", JSONArray(it)).put("nextCursor", JSONObject.NULL)) } }
            val providers = cache.read(captured.partition, "providers")?.takeIf { values -> values.chunked(100).all { schemas.response("providers.list", JSONObject().put("items", JSONArray(it)).put("nextCursor", JSONObject.NULL)) } }
            onUi {
                if (closed || context().partition != captured.partition) return@onUi
                if ((catalogClient !== context().client || context().client == null) && catalog.items.isEmpty() && models != null) publishCatalog(catalog.copy(items = models, providers = providers.orEmpty()))
            }
        }
    }
    fun restoreConversation(taskId: String) {
        val captured = context()
        val request = ++cachedTopicRequest
        val revision = projectionRevision
        cacheWorker.execute {
            val items = cache.read(captured.partition, captured.topic)?.takeIf { values ->
                val kind = if (values.any { it.optString("entity") in setOf("historyWindow", "activityGroup") || it.optJSONObject("value")?.has("textRange") == true }) "conversationTurns" else "conversation"
                val schema = schemas.document.getJSONObject("topics").optJSONObject(kind)?.optJSONObject("item")
                schema != null && values.all { schemas.valid(it, schema) }
            }
            val branches = cache.read(captured.partition, "branches:$taskId")?.takeIf { values -> values.chunked(100).all { schemas.response("conversations.listBranches", JSONObject().put("items", JSONArray(it)).put("nextCursor", JSONObject.NULL)) } }
            onUi {
                val current = context()
                if (closed || current.partition != captured.partition || current.topic != captured.topic || cachedTopicRequest != request || projectionRevision != revision) return@onUi
                if (items != null) cachedConversation(items, branches)
                else if (branches != null) cachedConversation(null, branches)
            }
        }
    }
    fun rememberBranches(owner: String, taskId: String, branches: List<JSONObject>) {
        if (closed) return
        cacheWorker.execute { runCatching { cache.write(owner, "branches:$taskId", branches) } }
    }
    fun committed(topic: String, items: List<JSONObject>) {
        projectionRevision++
        val owner = context().partition
        val values = when {
            !topic.startsWith("conversation:") -> items
            context().client?.supports("conversations.getTurnWindow") == true -> items.filter { it.optString("entity") in setOf("message", "activityGroup", "historyWindow") }
            else -> items.filter { it.optString("entity") == "message" }
        }
        pendingReadCache = { runCatching { cache.write(owner, topic, values) }; Unit }
        if (cacheSave == null) cacheSave = Runnable { flush() }.also { handler.postDelayed(it, 1500) }
    }
    fun resetTopic() { flush(); cachedTopicRequest++ }
    fun flush() {
        cacheSave?.let(handler::removeCallbacks); cacheSave = null
        pendingReadCache?.let { cacheWorker.execute(it) }; pendingReadCache = null
    }
    fun close() {
        if (closed) return
        closed = true
        flush()
        catalogWorker.execute { cacheWorker.shutdown() }
        catalogWorker.shutdown()
    }
    private fun objects(array: JSONArray) = (0 until array.length()).map { array.getJSONObject(it) }
}

