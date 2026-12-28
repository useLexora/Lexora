package app.uselexora.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.MobileStrings
import app.uselexora.mobile.i18n.mobileQuantity
import app.uselexora.mobile.i18n.mobileText
import java.text.DateFormat
import java.util.Date
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import org.json.JSONObject

class TaskDiscoveryState {
    internal var source by mutableStateOf<TaskSearchSource?>(null)
    internal var search by mutableStateOf<TaskHistorySearch?>(null)
    var archiveSupported by mutableStateOf(false)
    var archived by mutableStateOf(false)
}

@Composable
internal fun TaskDiscoveryPage(state: MobileUiState, header: @Composable (Boolean) -> Unit = {}, onAction: (MobileAction, JSONObject?) -> Unit) {
    val discovery = state.discovery
    var input by rememberSaveable(state.partition) { mutableStateOf("") }
    val query = input.trim()
    val request = state.searchQuery(query)
    val search = discovery.search?.takeIf { it.query == request }
    val page = state.taskPage
    val loadingMoreTasks = page.loading && page.nextCursor != null
    LaunchedEffect(state.taskFilter, discovery.archived) {
        if (!discovery.archived && state.taskFilter == MobileTaskFilter.All) onAction(MobileAction.InspectOrphanDownloads, null)
    }
    LaunchedEffect(request) {
        if (request != null) {
            delay(if (request.source == TaskSearchSource.History) 150 else 250)
            onAction(MobileAction.SearchTasks, JSONObject().put("query", request.text))
        }
    }
    Column(Modifier.fillMaxSize()) {
        header(request == null && page.rows.isNotEmpty() && page.error.isEmpty() && !page.unsupported && state.connected && page.loading && !loadingMoreTasks)
        TaskSearchField(input, local = !state.connected || discovery.source == null,
            busy = request != null && (search == null || search.loading && search.results.isEmpty()),
            total = search?.total?.takeIf { it > 0 && !search.indexing && search.error.isEmpty() }) { input = searchInput(it) }
        if (request != null) {
            if (search != null) key(request) { HistoryResults(search, state.spaces, onAction) }
            return@Column
        }
        if (query.isEmpty() && !discovery.archived && state.taskFilter == MobileTaskFilter.All && state.hasOrphanDownloads) {
            ActionRow(mobileText(R.string.recover_downloads), Icons.Outlined.FolderOpen) { onAction(MobileAction.RecoverDownloads, null) }
        }
        val local = remember(page.rows, query) {
            if (query.isEmpty()) page.rows else page.rows.filter { taskTitle(it).contains(query, true) || (it.opt("previewText") as? String)?.contains(query, true) == true }
        }
        if (page.loading && page.rows.isEmpty() && !loadingMoreTasks) LinearProgressIndicator(Modifier.fillMaxWidth())
        if (page.unsupported) Text(mobileText(R.string.workbench_upgrade_required), Modifier.padding(horizontal = 20.dp, vertical = 8.dp), style = MaterialTheme.typography.bodySmall)
        if (page.error.isNotEmpty()) DiscoveryNotice(page.error) { onAction(MobileAction.RetryTaskPage, null) }
        val list = rememberLazyListState()
        LoadNearEnd(list, page, state.connected && query.isEmpty()) { onAction(MobileAction.LoadTaskPage, null) }
        val empty = local.isEmpty() && !page.loading && page.error.isEmpty() && !page.unsupported && (page.loaded || !state.connected)
        LazyColumn(state = list, modifier = Modifier.weight(1f).fillMaxWidth().testTag("task-list"), contentPadding = if (empty) PaddingValues(0.dp) else PaddingValues(bottom = 24.dp)) {
            if (empty) item {
                DiscoveryEmptyState(mobileText(when {
                    !state.connected && page.rows.isEmpty() -> R.string.mobile_connect_to_view_tasks
                    query.isNotEmpty() -> R.string.mobile_search_local_empty
                    else -> R.string.mobile_no_tasks_in_scope
                }), Modifier.fillParentMaxSize())
            }
            items(local, key = { it.getString("id") }) { task ->
                val space = if (state.selectedSpaceId == null) taskSpaceLabel(task, state.spaces) else null
                val open = when {
                    discovery.archived -> MobileAction.OpenArchivedTask
                    state.connected && state.taskFilter == MobileTaskFilter.Questions -> MobileAction.OpenTaskQuestions
                    else -> MobileAction.OpenTask
                }
                val action = when {
                    !state.connected -> null
                    discovery.archived -> R.string.mobile_restore_task to MobileAction.RestoreArchivedTask
                    state.taskFilter == MobileTaskFilter.Approvals -> R.string.label_review to MobileAction.ReviewTaskApproval
                    state.taskFilter == MobileTaskFilter.Questions -> R.string.question_answers to MobileAction.OpenTaskQuestions
                    state.taskFilter == MobileTaskFilter.Unread && task.optString("resultBranchId").isNotBlank() -> R.string.label_view_result to MobileAction.OpenTaskResult
                    else -> null
                }
                TaskRow(task, space, { onAction(open, task) }, query, action?.let { mobileText(it.first) }) { action?.let { onAction(it.second, task) } }
            }
            if (loadingMoreTasks) item { DiscoveryProgress() }
        }
    }
}

@Composable
private fun TaskSearchField(value: String, local: Boolean, busy: Boolean, total: Int?, change: (String) -> Unit) {
    val focus = LocalFocusManager.current
    val colors = MaterialTheme.colorScheme
    val style = MaterialTheme.typography.bodyLarge
    BasicTextField(
        value, change, Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 4.dp)
            .background(colors.surfaceContainerHigh, MaterialTheme.shapes.extraLarge).testTag("task-search"),
        singleLine = true, textStyle = style.copy(color = colors.onSurface), cursorBrush = SolidColor(colors.primary),
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search), keyboardActions = KeyboardActions(onSearch = { focus.clearFocus() }),
        decorationBox = { field ->
            Row(Modifier.heightIn(min = 48.dp).padding(start = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                if (busy) CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                else Icon(Icons.Outlined.Search, null, Modifier.size(20.dp), tint = colors.onSurfaceVariant)
                Box(Modifier.weight(1f).padding(horizontal = 10.dp), contentAlignment = Alignment.CenterStart) {
                    if (value.isEmpty()) Text(mobileText(if (local) R.string.label_search_local_tasks else R.string.label_search_tasks),
                        style = style, color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    field()
                }
                if (value.isNotEmpty()) {
                    val label = if (local) mobileText(R.string.mobile_search_local) else total?.let { mobileQuantity(R.plurals.mobile_tasks, it) }
                    if (label != null) Text(label, style = MaterialTheme.typography.labelMedium, color = colors.onSurfaceVariant, maxLines = 1)
                    IconButton(onClick = { change("") }) { Icon(Icons.Outlined.Close, mobileText(R.string.label_clear_search), Modifier.size(20.dp)) }
                }
            }
        },
    )
}

@Composable
private fun ColumnScope.HistoryResults(search: TaskHistorySearch, spaces: List<JSONObject>, onAction: (MobileAction, JSONObject?) -> Unit) {
    val list = rememberLazyListState()
    val query = search.query.text
    fun fetch(more: Boolean) = onAction(MobileAction.SearchTasks, JSONObject().put("query", query).put("more", more))
    val ready = !search.loading && search.error.isEmpty()
    LoadNearEnd(list, search.cursor, search.results.size, ready) { fetch(true) }
    if (search.indexing && search.error.isEmpty()) {
        LaunchedEffect(search, ready, search.indexingChecks) {
            if (!ready) return@LaunchedEffect
            delay(200L shl (search.indexingChecks - 1).coerceIn(0, 6))
            snapshotFlow { !list.isScrollInProgress && list.firstVisibleItemIndex == 0 }.first { it }
            fetch(false)
        }
    }
    when {
        search.error.isNotEmpty() -> DiscoveryNotice(search.error) { fetch(search.cursor != null) }
        search.indexing || search.skippedOversized > 0 -> Text(
            mobileText(if (search.indexing) R.string.mobile_search_indexing else R.string.mobile_search_partial),
            Modifier.padding(horizontal = 20.dp, vertical = 6.dp).semantics { liveRegion = LiveRegionMode.Polite },
            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
    val empty = ready && search.results.isEmpty() && search.cursor == null && !search.indexing && search.skippedOversized == 0
    LazyColumn(state = list, modifier = Modifier.weight(1f).fillMaxWidth().testTag("search-results"), contentPadding = if (empty) PaddingValues(0.dp) else PaddingValues(bottom = 24.dp)) {
        items(search.results, key = { it.item.getString("conversationId") }) { hit ->
            val knownCount = search.query.source == TaskSearchSource.History || (ready && search.cursor == null && search.skippedOversized == 0)
            SearchRow(hit.item, query, taskSpaceLabel(hit.item, spaces), if (knownCount) hit.matchCount else 0) { onAction(MobileAction.OpenSearchHit, hit.item) }
        }
        if (empty) item { DiscoveryEmptyState(mobileText(R.string.label_task_not_found), Modifier.fillParentMaxSize()) }
        if (search.loading && search.results.isNotEmpty() && search.cursor != null) item { DiscoveryProgress() }
    }
}

@Composable
private fun SearchRow(hit: JSONObject, query: String, space: String, count: Int, open: () -> Unit) {
    val quiet = MaterialTheme.colorScheme.onSurfaceVariant
    val time = remember(hit, MobileStrings.language) {
        startedAtMillis(hit.opt("createdAt"))?.let { DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT, MobileStrings.locale).format(Date(it)) }
    }
    Column(Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = open).padding(horizontal = 20.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(searchHighlight(taskTitle(hit), query), Modifier.weight(1f), style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (time != null) Text(time, Modifier.padding(start = 10.dp), style = MaterialTheme.typography.bodySmall, color = quiet, maxLines = 1)
        }
        val snippet = hit.optString("snippet")
        if (snippet.isNotBlank()) Text(searchHighlight(snippet, query), style = MaterialTheme.typography.bodyMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(space, Modifier.weight(1f), color = quiet, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (count > 0) Text(mobileQuantity(R.plurals.mobile_search_message_matches, count), Modifier.padding(start = 10.dp), style = MaterialTheme.typography.labelMedium, color = quiet)
        }
    }
    RowDivider()
}

@Composable
internal fun searchHighlight(text: String, query: String) = buildAnnotatedString {
    val first = if (query.isEmpty()) -1 else text.indexOf(query, ignoreCase = true)
    if (first < 0) {
        append(text)
        return@buildAnnotatedString
    }
    val start = (first - 10).coerceAtLeast(0).let { if (it > 0 && text[it].isLowSurrogate()) it - 1 else it }
    if (start > 0) append('…')
    append(text.substring(start).replace('\n', ' '))
    val style = SpanStyle(background = MaterialTheme.colorScheme.primaryContainer, color = MaterialTheme.colorScheme.onPrimaryContainer, fontWeight = FontWeight.SemiBold)
    var index = first
    while (index >= 0) {
        val offset = index - start + if (start > 0) 1 else 0
        addStyle(style, offset, offset + query.length)
        index = text.indexOf(query, index + query.length, ignoreCase = true)
    }
}

@Composable
internal fun LoadNearEnd(list: LazyListState, page: WorkbenchTaskPage, enabled: Boolean, rowOffset: Int = 0, next: () -> Unit) {
    LoadNearEnd(list, page.nextCursor, rowOffset + page.rows.size, enabled && !page.loading && page.error.isEmpty(), next)
}

@Composable
private fun LoadNearEnd(list: LazyListState, cursor: String?, size: Int, enabled: Boolean, next: () -> Unit) {
    val load by rememberUpdatedState(next)
    LaunchedEffect(list, cursor, size, enabled) {
        if (enabled && cursor != null) {
            snapshotFlow { list.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: -1 }.first { it >= size - 5 }
            load()
        }
    }
}

@Composable
private fun DiscoveryProgress() {
    Box(Modifier.fillMaxWidth().padding(8.dp), contentAlignment = Alignment.Center) {
        CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
    }
}

@Composable
private fun DiscoveryEmptyState(message: String, modifier: Modifier) {
    Box(modifier.padding(24.dp), contentAlignment = Alignment.Center) {
        Text(message, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
    }
}

@Composable
internal fun DiscoveryNotice(message: String, retry: () -> Unit) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(message, Modifier.weight(1f).semantics { liveRegion = LiveRegionMode.Polite }, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
        TextButton(onClick = retry) { Text(mobileText(R.string.label_retry)) }
    }
}
