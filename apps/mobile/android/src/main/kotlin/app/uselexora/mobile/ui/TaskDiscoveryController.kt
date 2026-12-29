package app.uselexora.mobile.ui

import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.network.ProductClient
import app.uselexora.mobile.session.MobileOperationFailure
import org.json.JSONObject

internal class TaskDiscoveryController(
    private val state: MobileUiState,
    private val client: () -> ProductClient?,
    private val owner: () -> String,
    private val work: (() -> Unit) -> Unit,
    private val onUi: (() -> Unit) -> Unit,
) {
    @Volatile private var searchGeneration = 0L
    private var memberGeneration = 0L
    private fun cursor(page: JSONObject) = (page.opt("nextCursor") as? String)?.takeIf { it.isNotBlank() }
    private fun items(page: JSONObject) = page.getJSONArray("items").let { values -> (0 until values.length()).map { values.getJSONObject(it) } }
    private fun message(error: Exception) = MobileFailurePresentation.message(MobileOperationFailure.from(error))

    fun search(text: String, more: Boolean = false) {
        val query = state.searchQuery(searchInput(text).trim()) ?: return
        val current = client()?.takeIf { it.supports(query.source.method) } ?: return
        val previous = state.discovery.search?.takeIf { it.query == query }
        if (more && (previous?.cursor == null || previous.loading)) return
        val search = previous ?: TaskHistorySearch(query).also { state.discovery.search = it }
        val captured = owner()
        val request = ++searchGeneration
        val params = query.params(if (more) search.cursor else null)
        search.loading = true
        search.error = ""
        work {
            if (request != searchGeneration) return@work
            val response = runCatching { current.call(query.source.method, params) }
            onUi {
                if (state.discovery.search !== search || owner() != captured || client() !== current || request != searchGeneration) return@onUi
                response.mapCatching { search.accept(it, more) }.onFailure { error ->
                    val failure = MobileOperationFailure.from(error)
                    if (!more || failure.code == "CURSOR_EXPIRED" || failure.code == "PROTOCOL_INCOMPATIBLE") search.cursor = null
                    search.loading = false
                    search.error = if (failure.code == "CURSOR_EXPIRED") mobileText(R.string.workbench_list_changed)
                        else MobileFailurePresentation.message(failure, R.string.mobile_search_failed)
                }
            }
        }
    }

    fun members() {
        val task = state.selectedTask ?: return
        state.membersOpen = true
        val current = client()?.takeIf { it.isConnected && it.supports("conversations.listMembers") && it.supports("buddies.list") } ?: run { state.membersLoading = false; state.membersError = MobileFailurePresentation.NETWORK_UNAVAILABLE_NOTICE; return }
        val captured = owner(); val request = ++memberGeneration
        state.membersLoading = true; state.membersError = ""
        work {
            try {
                fun collect(method: String, params: JSONObject): Pair<JSONObject, List<JSONObject>> {
                    var next: String? = null
                    val result = mutableListOf<JSONObject>()
                    var first: JSONObject? = null
                    do {
                        val page = current.call(method, JSONObject(params.toString()).put("limit", 100).put("cursor", next ?: JSONObject.NULL))
                        if (first == null) first = page
                        else if (listOf("revision", "catalogRevision").any { first!!.optString(it) != page.optString(it) }) throw app.uselexora.mobile.protocol.ProtocolFailure("DRAFT_CONFLICT")
                        result.addAll(items(page)); next = cursor(page)
                        if (result.size > 1000) throw app.uselexora.mobile.protocol.ProtocolFailure("LIMIT_EXCEEDED")
                    } while (next != null)
                    return first!! to result
                }
                val (memberPage, members) = collect("conversations.listMembers", JSONObject().put("conversationId", task.getString("id")))
                val (_, catalog) = collect("buddies.list", JSONObject())
                onUi {
                    if (owner() != captured || client() !== current || request != memberGeneration || !state.membersOpen) return@onUi
                    state.members = JSONObject(memberPage.toString()).put("items", org.json.JSONArray(members))
                    state.buddyCatalog = catalog; state.membersLoading = false
                }
            } catch (error: Exception) { onUi { if (owner() == captured && request == memberGeneration) { state.membersLoading = false; state.membersError = message(error) } } }
        }
    }
}
