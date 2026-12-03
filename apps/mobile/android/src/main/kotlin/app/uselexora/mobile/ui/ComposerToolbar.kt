package app.uselexora.mobile.ui

import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.R

import androidx.compose.foundation.clickable
import androidx.compose.foundation.indication
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import org.json.JSONObject

@Composable
internal fun ComposerToolbar(state: MobileUiState, onAction: (MobileAction, JSONObject?) -> Unit, attachments: () -> Unit, stopping: Boolean, active: List<JSONObject>, runs: () -> Unit, compact: Boolean = false) {
    val colors = MaterialTheme.colorScheme
    val muted = colors.onSurfaceVariant
    val fullAccess = state.executionSelection.optString("executionProfile") == "full_access"
    Row(Modifier.fillMaxWidth().testTag("composer-toolbar"), verticalAlignment = Alignment.CenterVertically) {
        val count = if (compact) maxOf(state.attachments.size, state.attachmentCount) else 0
        ComposerButton(mobileText(R.string.label_add_attachment), "composer-attach", state.inputEnabled, attachments) {
            if (count > 0) BadgedBox(badge = { Badge { Text(count.toString()) } }) {
                Icon(Icons.Outlined.AttachFile, mobileText(R.string.compact_attachments, count), Modifier.size(20.dp), tint = muted)
            } else Icon(desktopSymbol(DesktopSymbol.Add), null, Modifier.size(20.dp), tint = muted)
        }
        if (!state.choosePermissionToSend) ComposerButton(mobileText(R.string.permissions_summary, state.executionLabel), "composer-permission", state.executionEnabled, { onAction(MobileAction.ChooseExecution, null) }) {
            Icon(executionIcon(state.executionSelection), null, Modifier.size(18.dp), tint = if (fullAccess) colors.tertiary else muted)
        }
        Box(Modifier.weight(1f), contentAlignment = Alignment.CenterEnd) {
            ComposerModelSlot(state, onAction)
        }
        if (active.isNotEmpty()) {
            val target = active.singleOrNull()
            androidx.compose.runtime.key(active.map { it.optString("id") to it.opt("generation") }) {
                ComposerButton(if (stopping) mobileText(R.string.label_stopping) else mobileText(R.string.label_stop_reply), "stop-run", state.connected && !stopping, {
                    if (target != null) onAction(MobileAction.StopRun, target) else runs()
                }, surfaceSize = 32.dp) {
                    Box(Modifier.size(32.dp).clip(RoundedCornerShape(6.dp)).background(colors.secondaryContainer), contentAlignment = Alignment.Center) {
                        if (stopping) CircularProgressIndicator(Modifier.size(16.dp), color = colors.onSecondaryContainer, strokeWidth = 1.5.dp)
                        else Icon(Icons.Outlined.Stop, null, Modifier.size(18.dp), tint = colors.onSecondaryContainer)
                    }
                }
            }
        }
        if (state.choosePermissionToSend) {
            TextButton(onClick = { onAction(MobileAction.ChooseExecution, null) }, modifier = Modifier.heightIn(min = 48.dp).testTag("choose-before-send")) {
                Text(mobileText(R.string.choose_task_permissions), style = MaterialTheme.typography.labelMedium)
            }
            return@Row
        }
        val enabled = state.sendEnabled
        ComposerButton(mobileText(R.string.label_send), "send", enabled, { onAction(MobileAction.Send, null) }, surfaceSize = 32.dp) {
            Box(Modifier.size(32.dp).clip(RoundedCornerShape(6.dp)).background(if (enabled) colors.primary else colors.surfaceVariant), contentAlignment = Alignment.Center) {
                if (state.submittingInput) CircularProgressIndicator(Modifier.size(16.dp), color = muted, strokeWidth = 1.5.dp)
                else Icon(desktopSymbol(DesktopSymbol.ArrowUp), null, Modifier.size(18.dp), tint = if (enabled) colors.onPrimary else muted)
            }
        }
    }
}

private fun MobileUiState.hasOfflineTaskSnapshot() = !connected && !showingAcceptedInput && !historyInput &&
    (selectedTask != null || viewBranchId != null) && (messages.isNotEmpty() || runs.isNotEmpty() || activityGroups.isNotEmpty())

@Composable
private fun ComposerModelSlot(state: MobileUiState, onAction: (MobileAction, JSONObject?) -> Unit) {
    val offline = state.hasOfflineTaskSnapshot()
    val target = pickerTarget(state)
    var details by remember(target, offline) { mutableStateOf(false) }
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Box {
        TextButton(
            onClick = { if (offline) details = true else onAction(MobileAction.ChooseModel, null) },
            enabled = offline || (state.configEnabled && state.inputEnabled),
            shape = RoundedCornerShape(6.dp), contentPadding = PaddingValues(horizontal = 8.dp),
            modifier = Modifier.heightIn(min = 48.dp).testTag(if (offline) "offline-connection" else "model"),
        ) {
            Text(if (offline) mobileText(R.string.label_disconnected) else state.modelLabel, Modifier.weight(1f, fill = false), style = MaterialTheme.typography.labelMedium, color = muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Spacer(Modifier.width(4.dp))
            Icon(desktopSymbol(DesktopSymbol.ChevronDown), null, Modifier.size(14.dp), tint = muted)
        }
        if (offline && details) DropdownMenu(expanded = true, onDismissRequest = { details = false }) {
            Text(mobileText(R.string.mobile_offline_conversation_snapshot), Modifier.padding(horizontal = 16.dp, vertical = 6.dp), style = MaterialTheme.typography.bodyMedium)
            DropdownMenuItem(text = { Text(mobileText(R.string.label_reconnect)) }, onClick = {
                details = false
                if (state.hasOfflineTaskSnapshot() && pickerTarget(state) == target) onAction(MobileAction.Reconnect, null)
            })
        }
    }
}

@Composable
private fun ComposerButton(label: String, tag: String, enabled: Boolean, action: () -> Unit, surfaceSize: Dp = 40.dp, content: @Composable () -> Unit) {
    val interaction = remember { MutableInteractionSource() }
    Box(
        Modifier.width(48.dp).height(48.dp).alpha(if (enabled) 1f else .38f).testTag(tag)
            .semantics(mergeDescendants = true) { contentDescription = label }
            .clickable(interactionSource = interaction, indication = null, enabled = enabled, role = Role.Button, onClick = action),
        contentAlignment = Alignment.Center,
    ) {
        Box(Modifier.size(surfaceSize).clip(RoundedCornerShape(6.dp)).indication(interaction, ripple()), contentAlignment = Alignment.Center) { content() }
    }
}
