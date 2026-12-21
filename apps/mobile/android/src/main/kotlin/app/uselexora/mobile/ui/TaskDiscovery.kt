package app.uselexora.mobile.ui

import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import app.uselexora.mobile.protocol.workbenchOverviewTopic
import org.json.JSONObject

class TaskDiscoveryState {
    var supported by mutableStateOf(false)
    var archiveSupported by mutableStateOf(false)
    var archived by mutableStateOf(false)
    var query by mutableStateOf("")
    var results by mutableStateOf<List<JSONObject>>(emptyList())
    var cursor by mutableStateOf<String?>(null)
    var partial by mutableStateOf(false)
    var skippedOversized by mutableStateOf(0)
    var resultScope by mutableStateOf("")
    var loading by mutableStateOf(false)
    var error by mutableStateOf("")
}

@Composable
internal fun TaskDiscoveryPage(state: MobileUiState, header: @Composable (Boolean) -> Unit = {}, onAction: (MobileAction, JSONObject?) -> Unit) {
    val discovery = state.discovery
    var query by rememberSaveable { mutableStateOf("") }
    val remoteSearch = query.isNotBlank() && discovery.supported && state.connected
    val page = state.taskPage
    val resultScope = "${discovery.archived}:${workbenchOverviewTopic(state.selectedSpaceId)}"
    val local = remember(page.rows, query) {
        if (query.isBlank()) page.rows else page.rows.filter { taskTitle(it).contains(query.trim(), true) || it.optString("previewText").contains(query.trim(), true) }
    }
    val searchResults = discovery.results
    val matchingSearch = discovery.query == query.trim() && discovery.resultScope == resultScope
    val loadingMoreSearch = matchingSearch && discovery.cursor != null && discovery.loading
    val searching = remoteSearch && (!matchingSearch || discovery.loading) && !loadingMoreSearch
    val loadingMoreTasks = page.loading && page.nextCursor != null
    LaunchedEffect(state.taskFilter, discovery.archived) {
        if (!discovery.archived && state.taskFilter == MobileTaskFilter.All) onAction(MobileAction.InspectOrphanDownloads, null)
    }
    LaunchedEffect(query, discovery.archived, state.selectedSpaceId, state.connected) {
        if (query.isNotBlank() && discovery.supported && state.connected) {
            delay(250)
            onAction(MobileAction.SearchTasks, JSONObject().put("query", query.trim()))
        }
    }
    Column(Modifier.fillMaxSize()) {
        header(!remoteSearch && page.rows.isNotEmpty() && page.error.isEmpty() && !page.unsupported && state.connected && page.loading && !loadingMoreTasks)
        OutlinedTextField(query, { query = it }, Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 8.dp).testTag("task-search"), singleLine = true,
            placeholder = { Text(mobileText(if (state.connected && discovery.supported) R.string.label_search_tasks else R.string.label_search_local_tasks)) }, leadingIcon = {
                if (searching) CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                else Icon(Icons.Outlined.Search, null, Modifier.size(20.dp))
            },
            trailingIcon = if (query.isNotEmpty()) ({ IconButton(onClick = { query = "" }) { Icon(Icons.Outlined.Close, mobileText(R.string.label_clear_search)) } }) else null,
            shape = MaterialTheme.shapes.medium, textStyle = MaterialTheme.typography.bodyMedium)
        if (query.isBlank() && !discovery.archived && state.taskFilter == MobileTaskFilter.All && state.hasOrphanDownloads) {
            ActionRow(mobileText(R.string.recover_downloads), Icons.Outlined.FolderOpen) { onAction(MobileAction.RecoverDownloads, null) }
        }
        if (query.isNotBlank()) Text(mobileText(if (remoteSearch) R.string.workbench_search_scope else R.string.mobile_search_cached_summaries), Modifier.padding(horizontal = 20.dp, vertical = 4.dp), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        if (remoteSearch) {
            if (matchingSearch) {
                if (discovery.error.isNotEmpty()) DiscoveryNotice(discovery.error) { onAction(MobileAction.SearchTasks, JSONObject().put("query", query.trim())) }
                val showEmptyResult = !discovery.loading && discovery.error.isEmpty() && searchResults.isEmpty() && discovery.cursor == null && !discovery.partial
                LazyColumn(state = rememberLazyListState(), modifier = Modifier.weight(1f).fillMaxWidth().testTag("search-results"), contentPadding = if (showEmptyResult) PaddingValues(0.dp) else PaddingValues(bottom = 24.dp)) {
                    items(searchResults, key = { "${it.optString("kind")}:${it.optString("conversationId")}:${it.optString("branchId")}:${it.optString("messageId")}" }) { hit ->
                        Column(Modifier.fillMaxWidth().clickable(role = Role.Button) { onAction(MobileAction.OpenSearchHit, hit) }.padding(horizontal = 20.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                            Text(taskTitle(hit), style = MaterialTheme.typography.titleMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                            Text(mobileText(if (hit.optString("kind") == "message") R.string.mobile_message_match else R.string.mobile_task_match), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
                            if (hit.optString("snippet").isNotBlank()) Text(hit.getString("snippet"), style = MaterialTheme.typography.bodyMedium, maxLines = 3, overflow = TextOverflow.Ellipsis)
                            if (hit.optString("kind") == "message") {
                                val time = runCatching { java.time.Instant.parse(hit.getString("createdAt")).toEpochMilli() }.getOrNull()
                                Text(mobileText(if (hit.optString("role") == "user") R.string.mobile_me else R.string.mobile_assistant) + (time?.let { " · " + java.text.DateFormat.getDateTimeInstance(java.text.DateFormat.SHORT, java.text.DateFormat.SHORT, app.uselexora.mobile.i18n.MobileStrings.locale).format(java.util.Date(it)) } ?: ""), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                        HorizontalDivider(Modifier.padding(horizontal = 20.dp), color = MaterialTheme.colorScheme.outlineVariant)
                    }
                    if (showEmptyResult) item { DiscoveryEmptyState(mobileText(R.string.label_task_not_found), Modifier.fillParentMaxSize()) }
                    if (discovery.partial) item { Text(mobileText(R.string.mobile_search_partial), Modifier.padding(20.dp), style = MaterialTheme.typography.bodySmall) }
                    if (discovery.cursor != null) item {
                        TextButton(onClick = { onAction(MobileAction.SearchTasks, JSONObject().put("query", query.trim()).put("more", true)) }, enabled = !discovery.loading) {
                            if (loadingMoreSearch) CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                            else Text(mobileText(R.string.mobile_load_more_results))
                        }
                    }
                }
            }
        } else {
            if (page.loading && page.rows.isEmpty() && !loadingMoreTasks) LinearProgressIndicator(Modifier.fillMaxWidth())
            if (page.unsupported) Text(mobileText(R.string.workbench_upgrade_required), Modifier.padding(horizontal = 20.dp, vertical = 8.dp), style = MaterialTheme.typography.bodySmall)
            if (page.error.isNotEmpty()) DiscoveryNotice(page.error) { onAction(MobileAction.RetryTaskPage, null) }
            val list = rememberLazyListState()
            LoadNearEnd(list, page, state.connected && query.isBlank()) { onAction(MobileAction.LoadTaskPage, null) }
            val empty = local.isEmpty() && !page.loading && page.error.isEmpty() && !page.unsupported && (page.loaded || !state.connected)
            LazyColumn(state = list, modifier = Modifier.weight(1f).fillMaxWidth().testTag("task-list"), contentPadding = if (empty) PaddingValues(0.dp) else PaddingValues(bottom = 24.dp)) {
                if (empty) item {
                    DiscoveryEmptyState(mobileText(when {
                        !state.connected && page.rows.isEmpty() -> R.string.mobile_connect_to_view_tasks
                        query.isNotBlank() -> R.string.label_task_not_found
                        else -> R.string.mobile_no_tasks_in_scope
                    }), Modifier.fillParentMaxSize())
                }
                items(local, key = { it.getString("id") }) { task ->
                    val space = if (state.selectedSpaceId == null) taskSpaceLabel(task, state.spaces) else null
                    when {
                        discovery.archived && !state.connected -> TaskRow(task, space, { onAction(MobileAction.OpenArchivedTask, task) })
                        discovery.archived -> TaskRow(task, space, { onAction(MobileAction.OpenArchivedTask, task) }, mobileText(R.string.mobile_restore_task)) { onAction(MobileAction.RestoreArchivedTask, task) }
                        !state.connected -> TaskRow(task, space, { onAction(MobileAction.OpenTask, task) })
                        state.taskFilter == MobileTaskFilter.Approvals -> TaskRow(task, space, { onAction(MobileAction.OpenTask, task) }, mobileText(R.string.label_review)) { onAction(MobileAction.ReviewTaskApproval, task) }
                        state.taskFilter == MobileTaskFilter.Questions -> TaskRow(task, space, { onAction(MobileAction.OpenTaskQuestions, task) }, mobileText(R.string.question_answers)) { onAction(MobileAction.OpenTaskQuestions, task) }
                        state.taskFilter == MobileTaskFilter.Unread && task.optString("resultBranchId").isNotBlank() -> TaskRow(task, space, { onAction(MobileAction.OpenTask, task) }, mobileText(R.string.label_view_result)) { onAction(MobileAction.OpenTaskResult, task) }
                        else -> TaskRow(task, space, { onAction(MobileAction.OpenTask, task) })
                    }
                }
                if (loadingMoreTasks) item {
                    Box(Modifier.fillMaxWidth().padding(8.dp), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                    }
                }
            }
        }
    }
}

@Composable
internal fun LoadNearEnd(list: LazyListState, page: WorkbenchTaskPage, enabled: Boolean, rowOffset: Int = 0, next: () -> Unit) {
    val load by rememberUpdatedState(next)
    LaunchedEffect(list, page.nextCursor, page.loading, page.error, enabled, page.rows.size) {
        if (enabled && page.nextCursor != null && !page.loading && page.error.isEmpty()) {
            val nearEnd = rowOffset + page.rows.size - 5
            snapshotFlow { list.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: -1 }.first { it >= nearEnd }
            load()
        }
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
