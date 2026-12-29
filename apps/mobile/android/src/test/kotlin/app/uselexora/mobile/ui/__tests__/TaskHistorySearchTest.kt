package app.uselexora.mobile.ui

import app.uselexora.mobile.protocol.ConversationTarget
import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.protocol.ProtocolSchemas
import app.uselexora.mobile.protocol.locateMessage
import java.io.File
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class TaskHistorySearchTest {
    private val schemas = ProtocolSchemas(JSONObject(File("build/generated/protocol/protocol-schema.json").readText()))
    private fun title(id: String) = JSONObject().put("kind", "task").put("conversationId", id).put("branchId", "alternate")
        .put("spaceId", "field").put("title", "Look for ferns")
    private fun message(id: String, anchor: String) = title(id).put("kind", "message").put("messageId", anchor)
        .put("role", "assistant").put("createdAt", "2026-01-01T12:00:00Z").put("snippet", "Wild ferns")
    private fun page(next: String?, vararg hits: JSONObject) = JSONObject().put("items", JSONArray(hits.toList())).put("nextCursor", next ?: JSONObject.NULL)
    private fun legacy(next: String?, skipped: Int, vararg hits: JSONObject) = page(next, *hits).put("partial", next != null || skipped > 0).put("skippedOversized", skipped)

    @Test fun capabilitiesAndWireParametersKeepTheThreeSpaceScopesDistinct() {
        assertEquals(TaskSearchSource.History, TaskSearchSource.select { true })
        assertEquals(TaskSearchSource.Legacy, TaskSearchSource.select { it == "conversations.search" })
        assertNull(TaskSearchSource.select { false })
        assertEquals("x".repeat(199), searchInput("x".repeat(199) + "🌿"))
        for (source in TaskSearchSource.entries) {
            val query = TaskSearchQuery(searchInput("x".repeat(201)), source, null, false)
            val all = query.params(null)
            assertTrue(schemas.request(source.method, all))
            assertEquals(200, all.getString("query").length)
            assertEquals("active", all.getString("scope"))
            assertFalse(all.has("spaceId"))
            val unassigned = query.copy(spaceId = "", archived = true).params("next")
            assertTrue(schemas.request(source.method, unassigned))
            assertEquals("archived", unassigned.getString("scope"))
            assertEquals(JSONObject.NULL, unassigned.get("spaceId"))
            assertEquals("next", unassigned.getString("cursor"))
            assertEquals("field", query.copy(spaceId = "field").params(null).getString("spaceId"))
        }
    }

    @Test fun historyPagesKeepTheExactMessageAndReplacePartialCountsWhenIndexingFinishes() {
        val search = TaskHistorySearch(TaskSearchQuery("ferns", TaskSearchSource.History, "field", false))
        val hit = message("task", "anchor").put("matchCount", 4)
        val first = page(null, hit).put("total", 1).put("indexing", true)
        assertTrue(schemas.response(search.query.source.method, first))
        search.accept(first, false)
        assertTrue(search.indexing)
        val task = title("title").put("createdAt", "2026-01-01T11:00:00Z").put("matchCount", 0)
        val refreshed = page("more", hit).put("total", 2).put("indexing", false)
        val last = page(null, task).put("total", 2).put("indexing", false)
        assertTrue(schemas.response(search.query.source.method, last))
        search.accept(refreshed, false)
        search.accept(last, true)
        assertFalse(search.indexing)
        assertEquals(2, search.total)
        assertEquals(listOf(4, 0), search.results.map { it.matchCount })
        val row = search.results.first().item
        val location = ConversationTarget.fromTarget(row).locateMessage(row.getString("messageId"), { true }) { method, params ->
            assertEquals("conversations.getTurnWindowAt", method)
            assertEquals("alternate", params.getString("branchId"))
            assertEquals("anchor", params.getString("messageId"))
            page(null, JSONObject().put("conversationId", "task").put("id", "different"), JSONObject().put("conversationId", "task").put("id", "anchor"))
        }
        assertEquals("anchor", location?.anchor?.getString("id"))
    }

    @Test fun legacyEmptyPagesKeepGapsAndGroupDistinctMessagesWithoutLosingTheAnchor() {
        val search = TaskHistorySearch(TaskSearchQuery("ferns", TaskSearchSource.Legacy, "field", true))
        val empty = legacy("continue", 2)
        assertTrue(schemas.response(search.query.source.method, empty))
        search.accept(empty, false)
        assertEquals("continue", search.cursor)
        search.accept(legacy("more", 1, title("task"), message("task", "new")), true)
        search.accept(legacy(null, 0, message("task", "new"), message("task", "old").put("createdAt", "2025-01-01T12:00:00Z")), true)
        assertEquals(3, search.skippedOversized)
        assertNull(search.total)
        assertEquals(2, search.results.single().matchCount)
        assertEquals("new", search.results.single().item.getString("messageId"))
    }

    @Test fun repeatedCursorsAndForeignSpaceHitsCannotReplaceValidRows() {
        val search = TaskHistorySearch(TaskSearchQuery("ferns", TaskSearchSource.Legacy, "field", false))
        search.accept(legacy("first", 0, title("valid")), false)
        search.accept(legacy("second", 0), true)
        assertThrows(ProtocolFailure::class.java) { search.accept(legacy("first", 0), true) }
        assertThrows(ProtocolFailure::class.java) { search.accept(legacy(null, 0, title("wrong").put("spaceId", JSONObject.NULL)), false) }
        assertEquals("valid", search.results.single().item.getString("conversationId"))
    }
}
