package app.uselexora.mobile.ui

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import app.uselexora.mobile.protocol.ProtocolFailure
import org.json.JSONObject

internal fun searchInput(text: String) = text.take(200).dropLastWhile { it.isHighSurrogate() }

internal enum class TaskSearchSource(val method: String) {
    History("conversations.searchHistory"), Legacy("conversations.search");

    companion object {
        fun select(supports: (String) -> Boolean) = entries.firstOrNull { supports(it.method) }
    }
}

internal data class TaskSearchQuery(val text: String, val source: TaskSearchSource, val spaceId: String?, val archived: Boolean) {
    fun params(cursor: String?) = JSONObject().apply {
        put("query", text)
        put("scope", if (archived) "archived" else "active")
        spaceId?.let { put("spaceId", if (it.isEmpty()) JSONObject.NULL else it) }
        cursor?.let { put("cursor", it) }
        put("limit", 50)
    }
}

internal fun MobileUiState.searchQuery(text: String): TaskSearchQuery? {
    val source = discovery.source ?: return null
    if (!connected || text.isBlank()) return null
    return TaskSearchQuery(text, source, selectedSpaceId, discovery.archived)
}

internal data class TaskSearchHit(val item: JSONObject, val matchCount: Int)

internal class TaskHistorySearch(val query: TaskSearchQuery) {
    private val cursors = mutableSetOf<String>()
    private val tasks = linkedMapOf<String, TaskSearchHit>()
    private val legacyMessages = mutableSetOf<Pair<String, String>>()
    var results by mutableStateOf<List<TaskSearchHit>>(emptyList())
        private set
    var cursor by mutableStateOf<String?>(null)
    var total by mutableStateOf<Int?>(null)
        private set
    var indexing by mutableStateOf(false)
        private set
    var skippedOversized by mutableIntStateOf(0)
        private set
    var indexingChecks by mutableIntStateOf(0)
        private set
    var loading by mutableStateOf(false)
    var error by mutableStateOf("")

    fun accept(page: JSONObject, more: Boolean) {
        val next = page.opt("nextCursor") as? String
        val items = page.getJSONArray("items").let { array -> List(array.length()) { array.getJSONObject(it) } }
        if ((more && next in cursors) || items.any { query.spaceId != null && (it.opt("spaceId") as? String).orEmpty() != query.spaceId }) {
            throw ProtocolFailure("PROTOCOL_INCOMPATIBLE")
        }
        if (!more) {
            tasks.clear(); legacyMessages.clear(); cursors.clear()
            skippedOversized = 0
        }
        next?.let(cursors::add)
        for (item in items) {
            val id = item.getString("conversationId")
            val previous = tasks[id]
            if (query.source == TaskSearchSource.History) {
                tasks[id] = TaskSearchHit(item, item.getInt("matchCount"))
            } else if (item.getString("kind") == "message") {
                if (!legacyMessages.add(id to item.getString("messageId"))) continue
                val latest = previous?.item?.takeIf { it.optString("createdAt") > item.getString("createdAt") } ?: item
                tasks[id] = TaskSearchHit(latest, (previous?.matchCount ?: 0) + 1)
            } else if (previous == null) tasks[id] = TaskSearchHit(item, 0)
        }
        if (!more || items.isNotEmpty()) results = tasks.values.toList()
        cursor = next
        total = if (query.source == TaskSearchSource.History) page.getInt("total") else null
        indexing = page.optBoolean("indexing") || (more && indexing)
        if (!more) indexingChecks = if (indexing) indexingChecks + 1 else 0
        skippedOversized += page.optInt("skippedOversized")
        loading = false
    }
}
