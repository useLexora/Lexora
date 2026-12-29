package app.uselexora.mobile

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.width
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.dp
import app.uselexora.mobile.i18n.mobileQuantity
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.session.MobileConnectionPhase
import app.uselexora.mobile.ui.*
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test

class TaskDiscoveryInstrumentedTest {
    @get:Rule val compose = createComposeRule()

    private fun capture(name: String) {
        compose.waitForIdle()
        val instrumentation = androidx.test.platform.app.InstrumentationRegistry.getInstrumentation()
        val bitmap = instrumentation.uiAutomation.takeScreenshot()
        try { java.io.File(instrumentation.targetContext.filesDir, name).outputStream().use { bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it) } }
        finally { bitmap.recycle() }
    }

    @Test fun cachedHomeOpensTaskDiscoveryWithoutExposingTaskDetails() {
        val state = MobileUiState().apply {
            taskPage.loaded = true; connected = false; deviceLabel = "Fixture service"
            taskPage.rows = listOf(JSONObject().put("id", "task").put("title", "Private task title").put("activity", "idle"))
        }
        val actions = mutableListOf<MobileAction>()
        compose.setContent { LexoraTheme { Box(Modifier.safeDrawingPadding().width(360.dp).height(740.dp)) { PaperWorkbench(state, { action, _ -> actions.add(action) }, {}, {}) } } }
        compose.onNodeWithText("Private task title").assertDoesNotExist()
        compose.onNodeWithTag("home-all-tasks").performScrollTo().performClick()
        compose.runOnIdle { assertEquals(listOf(MobileAction.ShowTaskFilter), actions) }
    }

    @Test fun offlineConversationShowsCachedContentOrOneConnectionHint() {
        val state = MobileUiState().apply {
            screen = MobileScreen.Conversation
            selectedTask = JSONObject().put("id", "one").put("title", "Offline task")
            devices = listOf(MobileDeviceItem("fixture", "Service", "", selected = true))
            modelLabel = "Service model"
            configEnabled = false
            notice = mobileText(R.string.error_not_connected)
            historyHasMore = true
        }
        val actions = mutableListOf<MobileAction>()
        compose.setContent {
            val context = androidx.compose.ui.platform.LocalContext.current
            val input = androidx.compose.runtime.remember { android.widget.EditText(context) }
            LexoraTheme { MobileShell(state, input, { action, _ -> actions.add(action) }) { modifier ->
                androidx.compose.material3.Text("Cached message", modifier)
            } }
        }
        compose.onNodeWithText(mobileText(R.string.mobile_connect_to_view_conversation)).assertIsDisplayed()
        compose.onNodeWithText(mobileText(R.string.error_not_connected)).assertDoesNotExist()
        compose.onNodeWithText(mobileText(R.string.mobile_load_earlier)).assertDoesNotExist()
        compose.runOnIdle { state.messages = listOf(JSONObject().put("id", "cached")) }
        compose.onNodeWithText("Cached message").assertIsDisplayed()
        compose.onNodeWithText(mobileText(R.string.mobile_connect_to_view_conversation)).assertDoesNotExist()
        val reconnect = compose.onNodeWithTag("header-reconnect")
        val model = compose.onNodeWithTag("model")
        model.assertTextEquals("Service model").assertIsNotEnabled()
        val position = model.fetchSemanticsNode().boundsInRoot
        for (phase in listOf(MobileConnectionPhase.Idle, MobileConnectionPhase.Unavailable)) {
            compose.runOnIdle { state.connectionPhase = phase }
            reconnect.assertIsDisplayed().assertContentDescriptionEquals(mobileText(R.string.label_reconnect))
            assertTrue(reconnect.fetchSemanticsNode().boundsInRoot.right <= compose.onNodeWithTag("task-information").fetchSemanticsNode().boundsInRoot.left)
        }
        reconnect.performClick()
        compose.runOnIdle {
            assertEquals(listOf(MobileAction.Reconnect), actions)
            state.devices = emptyList()
        }
        reconnect.assertDoesNotExist()
        assertEquals(position, model.fetchSemanticsNode().boundsInRoot)
    }

    @Test fun reconnectSweepsAcrossRetryIntervalsAndLeavesTheComposerInPlace() {
        val state = MobileUiState().apply {
            screen = MobileScreen.Conversation
            devices = listOf(MobileDeviceItem("fixture", "Service", "", selected = true))
            selectedTask = JSONObject().put("id", "one").put("title", "Task")
            messages = listOf(JSONObject().put("id", "sent"))
            modelLabel = "Service model"
            connected = true
        }
        compose.setContent {
            val context = androidx.compose.ui.platform.LocalContext.current
            val input = androidx.compose.runtime.remember { android.widget.EditText(context) }
            LexoraTheme { MobileShell(state, input, { _, _ -> }) { Box(it) } }
        }
        val model = compose.onNodeWithTag("model")
        val line = compose.onNodeWithTag("header-reconnect-line")
        val original = model.fetchSemanticsNode().boundsInRoot
        compose.mainClock.autoAdvance = false
        try {
            compose.runOnUiThread {
                state.connected = false
                state.connectionPhase = MobileConnectionPhase.Connecting
                state.showingAcceptedInput = true
            }
            compose.mainClock.advanceTimeBy(240)
            line.assertDoesNotExist()
            compose.onNodeWithTag("header-reconnect").assertDoesNotExist()
            compose.runOnUiThread { state.connectionPhase = MobileConnectionPhase.Retrying }
            compose.mainClock.advanceTimeBy(800)
            line.assertIsDisplayed().assertContentDescriptionEquals(mobileText(R.string.connection_reconnecting))
            compose.onNodeWithTag("header-reconnect").assertDoesNotExist()
            compose.onNodeWithTag("header-sync-line").assertDoesNotExist()
            model.assertTextEquals("Service model")
            assertEquals(original, model.fetchSemanticsNode().boundsInRoot)
            compose.mainClock.advanceTimeBy(3600)
            val before = line.captureToImage().asAndroidBitmap()
            compose.mainClock.advanceTimeBy(500)
            val after = line.captureToImage().asAndroidBitmap()
            try { assertFalse("The signal must still move after two cycles", before.sameAs(after)) }
            finally { before.recycle(); after.recycle() }
            compose.runOnUiThread { state.connected = true; state.connectionPhase = MobileConnectionPhase.Idle }
            compose.mainClock.advanceTimeBy(320)
            line.assertDoesNotExist()
            compose.onNodeWithTag("header-reconnect").assertDoesNotExist()
            assertEquals(original, model.fetchSemanticsNode().boundsInRoot)
        } finally { compose.mainClock.autoAdvance = true }
    }

    @Test fun messageOnlyCacheWaitsForOnlineStructureButRemainsReadableOnFailure() {
        val cacheDir = androidx.test.platform.app.InstrumentationRegistry.getInstrumentation().targetContext.cacheDir
        val directory = java.nio.file.Files.createTempDirectory(cacheDir.toPath(), "cached-structure").toFile()
        try {
            val key = "conversation:task:branch"
            val cache = app.uselexora.mobile.storage.ReadCache(directory)
            val reply = JSONObject().put("role", "assistant").put("id", "answer").put("runId", "run").put("body", JSONObject().put("kind", "text").put("text", "Saved reply"))
            cache.write("fixture", key, listOf(JSONObject().put("entity", "message").put("value", reply)))
            val records = app.uselexora.mobile.storage.ReadCache(directory).read("fixture", key)!!
            val state = MobileUiState().apply {
                screen = MobileScreen.Conversation; selectedTask = JSONObject().put("title", "Cached task")
                connected = true; readingCached = true
                messages = records.map { it.getJSONObject("value") }
                awaitingCachedStructure = needsFreshCachedStructure(false, messages) { it == "conversations.getTurnWindow" }
            }
            compose.setContent {
                val context = androidx.compose.ui.platform.LocalContext.current
                val input = androidx.compose.runtime.remember { android.widget.EditText(context) }
                LexoraTheme { MobileShell(state, input, { _, _ -> }) { modifier ->
                    androidx.compose.material3.Text(state.messages.single().getJSONObject("body").getString("text"), modifier)
                } }
            }
            compose.onNodeWithText("Saved reply").assertDoesNotExist()
            compose.runOnIdle { state.syncFailure = "Unavailable" }
            compose.onNodeWithText("Saved reply").assertIsDisplayed()
            compose.runOnIdle { state.syncFailure = ""; state.connected = false }
            compose.onNodeWithText("Saved reply").assertIsDisplayed()
            for (compact in listOf(false, true)) {
                compose.runOnIdle {
                    state.connected = true
                    state.awaitingCachedStructure = needsFreshCachedStructure(compact, state.messages) { compact }
                }
                compose.onNodeWithText("Saved reply").assertIsDisplayed()
            }
        } finally { directory.deleteRecursively() }
    }

    @Test fun dismissedUnknownSendCanBeCheckedFromTheInputWithoutSendingOrReplacingNewText() {
        val state = MobileUiState().apply {
            screen = MobileScreen.Conversation; selectedTask = JSONObject().put("id", "task").put("title", "Task")
            connected = true; conversationReady = true; inputEnabled = true
            sendFeedback = mobileText(R.string.error_command_result_unknown); canCheckInputReceipt = true
        }
        val actions = mutableListOf<MobileAction>()
        lateinit var input: android.widget.EditText
        compose.setContent {
            val context = androidx.compose.ui.platform.LocalContext.current
            input = androidx.compose.runtime.remember { android.widget.EditText(context).apply { setText("next input") } }
            LexoraTheme { MobileShell(state, input, { action, _ -> actions.add(action) }) { modifier -> Box(modifier) } }
        }
        val check = mobileText(R.string.send_check_status)
        compose.onNodeWithText(check).assertIsDisplayed()
        compose.onNodeWithContentDescription(mobileText(R.string.label_dismiss_notice)).performClick()
        compose.onNodeWithText(check).assertDoesNotExist()
        compose.onNodeWithTag("composer-attach").performClick()
        compose.onNodeWithText(check).assertIsDisplayed().performClick()
        compose.runOnIdle {
            assertEquals(listOf(MobileAction.CheckInputReceipt), actions)
            assertEquals("next input", input.text.toString())
            state.canCheckInputReceipt = false
            state.sendFeedback = mobileText(R.string.send_failed_reason, "rejected")
        }
        compose.onNodeWithText(mobileText(R.string.send_failed_reason, "rejected")).assertIsDisplayed()
        compose.onNodeWithText(check).assertDoesNotExist()
    }

    @Test fun taskRowsPreservePageOrderAndKeepPreviewsSeparateFromOutcomes() {
        val state = MobileUiState().apply {
            taskPage.loaded = true; connected = true
            spaces = listOf(JSONObject().put("id", "s").put("name", "Fixture space"))
        }
        val now = java.time.Instant.now()
        fun task(title: String, age: Long) = JSONObject().put("id", title).put("title", title).put("spaceId", "s").put("lastActivityAt", now.minusSeconds(age).toString())
        val idle = task("Done", 0).put("previewText", "[PR #718](https://example.org/718)")
        val failed = task("Failed", 15).put("lastRunStatus", "failed").put("previewText", "Unrelated last message")
        val running = task("Running", 25).put("activity", "running").put("previewText", "**Checking** files").put("unread", true)
        val answer = task("Answer", 35).put("activity", "running").put("pendingQuestionCount", 1)
        val both = task("Both", 45).put("activity", "awaiting_approval").put("pendingQuestionCount", 1)
        state.taskPage.rows = listOf(idle, failed, running, answer, both)
        compose.setContent { LexoraTheme { TaskDiscoveryPage(state) { _, _ -> } } }
        fun assertOrder(vararg titles: String) {
            val offsets = titles.map { compose.onNodeWithText(it).fetchSemanticsNode().boundsInRoot.top }
            assertTrue(offsets.zipWithNext().all { (above, below) -> above < below })
        }
        assertOrder("Done", "Failed", "Running", "Answer", "Both")
        val approvalLabel = mobileText(R.string.task_pending_approval)
        val answerLabel = mobileText(R.string.task_pending_answer)
        compose.onNodeWithText("Fixture space · $approvalLabel · $answerLabel").assertIsDisplayed()
        compose.onNodeWithText("Fixture space · Checking files").assertIsDisplayed()
        compose.onNodeWithContentDescription(mobileText(R.string.label_in_progress)).assertIsDisplayed()
        compose.onNodeWithContentDescription(mobileText(R.string.label_unread)).assertIsDisplayed()
        compose.onAllNodesWithText(mobileText(R.string.label_just_now)).assertCountEquals(2)
        compose.onNodeWithText("Unrelated last message", substring = true).assertDoesNotExist()
        compose.onNodeWithText("Fixture space · ${mobileText(R.string.task_last_run_failed)}").assertIsDisplayed()
        capture("discovery-task-states.png")
        compose.runOnIdle {
            state.selectedSpaceId = "s"
            state.taskPage.rows = listOf(JSONObject(answer.toString()).put("activity", "idle").put("pendingQuestionCount", 0).put("lastRunStatus", "cancelled").put("lastActivityAt", now.toString()), idle, failed, running, both)
        }
        assertOrder("Answer", "Done", "Failed", "Running", "Both")
        compose.onNodeWithText("Fixture space", substring = true).assertDoesNotExist()
        compose.onNodeWithText(mobileText(R.string.task_last_run_stopped)).assertIsDisplayed()
        compose.onNodeWithText("PR #718").assertIsDisplayed()
    }

    @Test fun legacySearchAdvancesAcrossEmptyPagesAndReturnsToSavedSummariesWhenOffline() {
        val state = MobileUiState().apply {
            connected = true; taskPage.loaded = true; discovery.source = TaskSearchSource.Legacy
            taskPage.rows = listOf(JSONObject().put("id", "cached").put("title", "Field notes").put("previewText", "A fern in the shade"))
        }
        val requests = mutableListOf<Boolean>()
        compose.setContent {
            LexoraTheme { Box(Modifier.safeDrawingPadding().width(360.dp).height(740.dp)) {
                TaskDiscoveryPage(state) { action, payload ->
                    if (action == MobileAction.SearchTasks) {
                        val more = payload!!.optBoolean("more")
                        requests.add(more)
                        val search = state.discovery.search ?: TaskHistorySearch(state.searchQuery(payload.getString("query"))!!).also { state.discovery.search = it }
                        val page = JSONObject().put("items", JSONArray()).put("skippedOversized", if (more) 0 else 1)
                        search.accept(page.put("nextCursor", if (requests.size < 3) "next-${requests.size}" else JSONObject.NULL), more)
                    }
                }
            } }
        }
        compose.onNodeWithTag("task-search").performTextInput("fern")
        compose.mainClock.advanceTimeBy(500)
        compose.onNodeWithText(mobileText(R.string.mobile_search_partial)).assertIsDisplayed()
        compose.onNodeWithText(mobileText(R.string.label_task_not_found)).assertDoesNotExist()
        compose.runOnIdle { assertEquals(listOf(false, true, true), requests); state.connected = false }
        compose.onNodeWithText(mobileText(R.string.mobile_search_local)).assertIsDisplayed()
        compose.onNodeWithText("A fern in the shade").assertIsDisplayed()
        compose.onNodeWithContentDescription(mobileText(R.string.label_clear_search)).performClick()
        compose.onNodeWithText(mobileText(R.string.label_search_local_tasks)).assertIsDisplayed()
    }

    @Test fun historySearchRefreshesIncompleteResultsAndOpensTheHighlightedMessage() {
        val state = MobileUiState().apply {
            screen = MobileScreen.Tasks; connected = true; discovery.source = TaskSearchSource.History
            spaces = listOf(JSONObject().put("id", "field").put("name", "Field notes"))
        }
        val hit = JSONObject().put("kind", "message").put("conversationId", "one").put("branchId", "other").put("messageId", "reply")
            .put("title", "Woodland walk").put("createdAt", "2026-01-02T09:30:00Z").put("spaceId", "field").put("matchCount", 3)
            .put("snippet", "A Fern by the stream, another fern on the hill.")
        var opened: JSONObject? = null
        var calls = 0
        compose.setContent {
            val context = androidx.compose.ui.platform.LocalContext.current
            val input = androidx.compose.runtime.remember { android.widget.EditText(context) }
            LexoraTheme { MobileShell(state, input, { action, payload ->
                if (action == MobileAction.SearchTasks) {
                    val search = state.discovery.search ?: TaskHistorySearch(state.searchQuery(payload!!.getString("query"))!!).also { state.discovery.search = it }
                    val pending = ++calls < 3
                    search.accept(JSONObject().put("items", if (pending) JSONArray() else JSONArray().put(hit))
                        .put("nextCursor", JSONObject.NULL).put("indexing", pending).put("total", if (pending) 0 else 1), false)
                } else if (action == MobileAction.OpenSearchHit) opened = payload
            }) { Box(it) } }
        }
        compose.onNodeWithTag("task-search").performTextInput("fern")
        compose.mainClock.advanceTimeBy(260)
        compose.onNodeWithText(mobileText(R.string.mobile_search_indexing)).assertIsDisplayed()
        compose.onNodeWithText(mobileText(R.string.label_task_not_found)).assertDoesNotExist()
        compose.mainClock.advanceTimeBy(250)
        compose.runOnIdle { assertEquals(2, calls) }
        compose.mainClock.advanceTimeBy(500)
        compose.onNodeWithText(mobileText(R.string.mobile_search_indexing)).assertDoesNotExist()
        compose.onNodeWithText(mobileQuantity(R.plurals.mobile_search_message_matches, 3)).assertIsDisplayed()
        compose.onNodeWithText("Field notes").assertIsDisplayed()
        val snippet = compose.onNodeWithText(hit.getString("snippet"), useUnmergedTree = true).assertIsDisplayed()
        val text = snippet.fetchSemanticsNode().config[SemanticsProperties.Text].single()
        assertEquals(listOf("Fern", "fern"), text.spanStyles.map { text.text.substring(it.start, it.end) })
        capture("discovery-history-search.png")
        compose.onNodeWithText("Woodland walk").performClick()
        compose.runOnIdle { assertEquals(3, calls); assertEquals("other", opened?.getString("branchId")); assertEquals("reply", opened?.getString("messageId")) }
    }

    @Test fun historyContinuationKeepsResultsOnFailureAndRetriesTheSameCursor() {
        val state = MobileUiState().apply { connected = true; discovery.source = TaskSearchSource.History }
        val cursors = mutableListOf<String?>()
        fun titles(ids: IntRange) = JSONArray(ids.map { JSONObject().put("conversationId", "id-$it").put("title", "Fern $it").put("matchCount", 0) })
        compose.setContent { LexoraTheme { Box(Modifier.width(360.dp).height(600.dp)) {
            TaskDiscoveryPage(state) { action, payload ->
                if (action == MobileAction.SearchTasks) {
                    val search = state.discovery.search ?: TaskHistorySearch(state.searchQuery(payload!!.getString("query"))!!).also { state.discovery.search = it }
                    cursors.add(if (payload!!.optBoolean("more")) search.cursor else null)
                    val page = JSONObject().put("total", 51).put("indexing", false)
                    when (cursors.size) {
                        1 -> search.accept(page.put("items", titles(1..50)).put("nextCursor", "next"), false)
                        2 -> search.error = "Search failed"
                        else -> { search.error = ""; search.accept(page.put("items", titles(51..51)).put("nextCursor", JSONObject.NULL), true) }
                    }
                }
            }
        } } }
        compose.onNodeWithTag("task-search").performTextInput("fern")
        compose.mainClock.advanceTimeBy(500)
        compose.runOnIdle { assertEquals(1, cursors.size) }
        compose.onNodeWithTag("search-results").performScrollToIndex(49)
        compose.onNodeWithText("Search failed").assertIsDisplayed()
        compose.onNodeWithText("Fern 50").assertIsDisplayed()
        compose.onNodeWithText(mobileText(R.string.label_retry)).performClick()
        compose.onNodeWithTag("search-results").performScrollToIndex(50)
        compose.onNodeWithText("Fern 51").assertIsDisplayed()
        compose.runOnIdle { assertEquals(listOf(null, "next", "next"), cursors) }
    }

    @Test fun continuationLoadsNearTheEndAndFailureWaitsForExplicitRetry() {
        val state = MobileUiState().apply {
            connected = true
            taskPage.loaded = true
            taskPage.nextCursor = "second-page"
            taskPage.rows = (1..50).map { JSONObject().put("id", "task-$it").put("title", "Task $it") }
        }
        var continuations = 0
        compose.setContent { LexoraTheme { Box(Modifier.width(360.dp).height(600.dp)) {
            TaskDiscoveryPage(state) { action, _ ->
                when (action) {
                    MobileAction.LoadTaskPage -> { continuations++; state.taskPage.error = "Page failed" }
                    MobileAction.RetryTaskPage -> {
                        state.taskPage.error = ""; state.taskPage.nextCursor = null
                        state.taskPage.rows = state.taskPage.rows + JSONObject().put("id", "next").put("title", "Next task")
                    }
                    else -> Unit
                }
            }
        } } }
        compose.runOnIdle { assertEquals(0, continuations) }
        compose.onNodeWithTag("task-list").performScrollToIndex(49)
        compose.onNodeWithText("Page failed").assertIsDisplayed()
        compose.runOnIdle { assertEquals(1, continuations); assertEquals(50, state.taskPage.rows.size) }
        compose.onNodeWithText(mobileText(R.string.label_retry)).performClick()
        compose.onNodeWithTag("task-list").performScrollToIndex(50)
        compose.onNodeWithText("Next task").assertIsDisplayed()
        compose.runOnIdle { assertEquals(1, continuations) }
    }

    @Test fun archivedReadAndRestoreRemainSeparateActions() {
        val state = MobileUiState().apply {
            connected = true; taskPage.loaded = true; discovery.archiveSupported = true; discovery.archived = true
            taskPage.rows = listOf(JSONObject().put("id", "archived-task").put("title", "Archived fixture").put("revision", "7"))
        }
        val actions = mutableListOf<MobileAction>()
        compose.setContent { LexoraTheme { Box(Modifier.safeDrawingPadding().width(360.dp).height(740.dp)) { TaskDiscoveryPage(state) { action, _ -> actions.add(action) } } } }
        capture("discovery-archived.png")
        compose.onNodeWithText("Archived fixture").performClick()
        compose.runOnIdle { assertEquals(listOf(MobileAction.OpenArchivedTask), actions) }
        compose.onNodeWithText(mobileText(R.string.mobile_restore_task)).performClick()
        compose.runOnIdle { assertEquals(listOf(MobileAction.OpenArchivedTask, MobileAction.RestoreArchivedTask), actions) }
    }

    @Test fun disabledPartnerCannotBecomeLeadButCanBeRemoved() {
        val state = MobileUiState().apply {
            connected = true; conversationReady = true; membersOpen = true
            memberActions = setOf(MobileAction.AddMember, MobileAction.RemoveMember, MobileAction.SelectBuddy)
            members = JSONObject().put("buddyId", "lead").put("revision", "3").put("items", JSONArray().put(
                JSONObject().put("actorId", "disabled").put("profile", JSONObject().put("id", "disabled").put("name", "Disabled fixture").put("enabled", false).put("deleted", false))
            ))
        }
        compose.setContent { LexoraTheme { TaskMembersPanel(state) { _, _ -> } } }
        compose.onNodeWithText("Disabled fixture").assertIsDisplayed()
        compose.onNodeWithText(mobileText(R.string.mobile_partner_disabled)).assertIsDisplayed()
        compose.onNodeWithTag("partner-actions-disabled").performClick()
        compose.onNodeWithText(mobileText(R.string.mobile_make_lead)).assertIsNotEnabled()
        compose.onNodeWithText(mobileText(R.string.mobile_remove_partner)).assertIsEnabled()
        capture("discovery-members.png")
    }

    @Test fun partnersShowAvatarsAndReadableModelNames() {
        val state = MobileUiState().apply {
            connected = true; conversationReady = true; membersOpen = true
            memberActions = setOf(MobileAction.AddMember)
            models = listOf(JSONObject().put("providerId", "provider").put("modelId", "custom-opaque-id").put("displayName", "Readable model"))
            members = JSONObject().put("buddyId", "default").put("items", JSONArray().put(
                JSONObject().put("actorId", "default").put("profile", JSONObject().put("id", "default").put("name", "Lexora").put("enabled", true))
                    .put("modelSelection", JSONObject().put("providerId", "provider").put("modelId", "custom-opaque-id"))))
            buddyCatalog = listOf(JSONObject().put("id", "candidate").put("name", "New partner").put("enabled", true))
        }
        var added: String? = null
        compose.setContent { LexoraTheme { TaskMembersPanel(state) { action, value -> if (action == MobileAction.AddMember) added = value?.getString("id") } } }
        compose.waitUntil(5_000) { compose.onAllNodesWithTag("partner-image-default", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Readable model").assertIsDisplayed()
        compose.onNodeWithText("custom-opaque-id").assertDoesNotExist()
        compose.onNodeWithTag("partner-avatar-candidate", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithTag("add-partner-candidate").performClick()
        assertEquals("candidate", added)
    }

    @Test fun pairedButUnsynchronizedServiceRetriesDataWithoutAnotherScan() {
        val state = MobileUiState().apply { pairingPhase = "syncing"; connected = true; syncFailure = "Fixture sync failed"; overviewError = "Other sync error" }
        val actions = mutableListOf<MobileAction>()
        compose.setContent { LexoraTheme { PairingStatusPanel(state) { actions.add(it) } } }
        val panelText = SemanticsMatcher.keyIsDefined(SemanticsProperties.Text) and hasAnyAncestor(hasTestTag("pairing-status"))
        compose.onAllNodes(panelText, useUnmergedTree = true).assertCountEquals(4)
        compose.onNodeWithText(mobileText(R.string.mobile_service_paired)).assertIsDisplayed()
        compose.onNodeWithText("Fixture sync failed").assertIsDisplayed()
        compose.onNodeWithText(mobileText(R.string.review_close)).assertIsDisplayed()
        capture("pairing-sync-failed.png")
        compose.onNodeWithText(mobileText(R.string.label_scan_to_connect)).assertDoesNotExist()
        compose.onNodeWithText(mobileText(R.string.label_retry)).performClick()
        compose.runOnIdle { assertEquals(listOf(MobileAction.Refresh), actions); state.pairingPhase = "ready"; state.syncFailure = "" }
        compose.onNodeWithText(mobileText(R.string.mobile_pairing_done)).assertIsDisplayed()
        compose.onAllNodes(panelText, useUnmergedTree = true).assertCountEquals(3)
        compose.onNodeWithText(mobileText(R.string.review_close)).performClick()
        compose.runOnIdle { assertEquals(listOf(MobileAction.Refresh, MobileAction.ClosePairing), actions) }
    }
}
