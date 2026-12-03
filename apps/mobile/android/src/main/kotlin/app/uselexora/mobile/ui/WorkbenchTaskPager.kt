package app.uselexora.mobile.ui

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.network.ProductClient
import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.protocol.workbenchOverviewTopic
import app.uselexora.mobile.session.MobileOperationFailure
import app.uselexora.mobile.session.MobileTaskReadModel
import org.json.JSONObject

internal data class WorkbenchListQuery(val spaceId: String?, val filter: MobileTaskFilter, val archived: Boolean = false) {
    val method get() = if (archived) "conversations.listArchived" else "workbench.listTasks"
    val cacheKey get() = "${workbenchOverviewTopic(spaceId)}:list:${if (archived) "archive" else filter.name}"
    fun params(cursor: String?) = JSONObject().apply {
        if (archived) put("kind", "archived") else put("filter", filter.name.lowercase())
        spaceId?.let { put("spaceId", if (it.isEmpty()) JSONObject.NULL else it) }
        put("limit", 50)
        cursor?.let { put("cursor", it) }
    }
}

internal class WorkbenchTaskPage {
    var rows by mutableStateOf<List<JSONObject>>(emptyList())
    var loaded by mutableStateOf(false)
    var loading by mutableStateOf(false)
    var nextCursor by mutableStateOf<String?>(null)
    var error by mutableStateOf("")
    var unsupported by mutableStateOf(false)
    fun clear() {
        rows = emptyList(); loaded = false; loading = false; nextCursor = null; error = ""; unsupported = false
    }
}

internal class WorkbenchTaskPager(
    private val page: WorkbenchTaskPage,
    private val readModel: MobileTaskReadModel,
    private val partition: () -> String,
    private val client: () -> ProductClient?,
    private val work: (() -> Unit) -> Unit,
    private val onUi: (() -> Unit) -> Unit,
) {
    private var owner = ""
    private var query: WorkbenchListQuery? = null
    @Volatile private var generation = 0L
    private var retryMore = false
    private val seenCursors = mutableSetOf<String>()
    private val rowIds = mutableSetOf<String>()
    private companion object { const val CACHE_ROWS = 150 }

    fun clear() { generation++; query = null; owner = ""; rowIds.clear(); seenCursors.clear(); page.clear() }
    fun disconnected() { generation++; page.loading = false; page.nextCursor = null; page.error = ""; page.unsupported = false }

    fun open(target: WorkbenchListQuery) {
        val identity = partition()
        if (identity != owner || query != target) { clear(); owner = identity; query = target }
        val request = ++generation
        page.nextCursor = null; page.error = ""; retryMore = false; seenCursors.clear()
        if (!page.loaded && identity != "unpaired-local") readModel.restoreTaskRows(identity, target.cacheKey, target.method) { rows ->
            if (request == generation && !page.loaded && owner == partition()) { page.rows = rows; page.loaded = true }
        }
        fetch(target, null, request)
    }
    fun next() {
        val target = query ?: return
        val cursor = page.nextCursor ?: return
        if (!page.loading && page.error.isEmpty()) fetch(target, cursor, ++generation)
    }
    fun retry() {
        val target = query ?: return
        if (page.loading) return
        if (retryMore) { page.error = ""; next() } else open(target)
    }
    private fun fetch(target: WorkbenchListQuery, cursor: String?, request: Long) {
        val current = client()?.takeIf { it.isConnected && it.identity?.partition == owner }
        page.unsupported = current != null && !current.supports(target.method)
        page.loading = current != null && !page.unsupported
        if (current == null || page.unsupported) return
        val identity = owner
        work {
            if (request != generation) return@work
            try {
                val result = current.call(target.method, target.params(cursor))
                val array = result.getJSONArray("items")
                val items = List(array.length()) { array.getJSONObject(it) }
                val next = result.opt("nextCursor") as? String
                if (items.any { target.spaceId != null && (it.opt("spaceId") as? String).orEmpty() != target.spaceId }) throw ProtocolFailure("PROTOCOL_INCOMPATIBLE")
                onUi {
                    if (request != generation || partition() != identity || client() !== current || !current.isConnected) return@onUi
                    page.loading = false
                    if (next != null && !seenCursors.add(next)) {
                        page.error = MobileFailurePresentation.message(MobileOperationFailure.from(ProtocolFailure("PROTOCOL_INCOMPATIBLE")))
                        retryMore = false
                        return@onUi
                    }
                    val previous = if (cursor == null) emptyList() else page.rows
                    if (cursor == null) rowIds.clear()
                    page.rows = previous + items.filter { rowIds.add(it.getString("id")) }
                    page.nextCursor = next; page.loaded = true; page.error = ""
                    if (cursor == null || previous.size < CACHE_ROWS) readModel.rememberTaskRows(identity, target.cacheKey, page.rows.take(CACHE_ROWS))
                }
            } catch (error: Exception) { onUi {
                if (request == generation && partition() == identity && client() === current) {
                    val failure = MobileOperationFailure.from(error)
                    page.loading = false; retryMore = cursor != null && failure.code != "CURSOR_EXPIRED"
                    page.error = if (failure.code == "CURSOR_EXPIRED") mobileText(R.string.workbench_list_changed) else MobileFailurePresentation.message(failure)
                }
            } }
        }
    }
}
