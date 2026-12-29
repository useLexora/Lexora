package app.uselexora.mobile.ui

import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
internal fun PairingStatusPanel(state: MobileUiState, action: (MobileAction) -> Unit) {
    val phase = state.pairingPhase ?: return
    if (phase == "incompatible" || phase == "syncing" && state.connectionFailure?.code == "PROTOCOL_INCOMPATIBLE") {
        val close = { action(MobileAction.ClosePairing) }
        SkinnedAlertDialog(onDismissRequest = close, title = mobileText(R.string.update_incompatible), icon = Icons.Outlined.ErrorOutline,
            confirmLabel = mobileText(R.string.review_close), onConfirm = close) {
            Text(mobileText(R.string.update_incompatible_help))
            Text(mobileText(R.string.update_service_steps))
        }
        return
    }
    val ready = phase == "ready"
    val connectionFailure = state.connectionFailure.takeIf { phase == "syncing" && !state.connected }
    val failure = when (phase) {
        "failed" -> state.pairingError
        "syncing" -> connectionFailure?.connectionMessage() ?: if (state.connected) state.syncFailure.ifBlank { state.overviewError } else ""
        else -> ""
    }
    val failed = phase == "failed" || failure.isNotBlank()
    SkinnedBottomSheet(onDismissRequest = { action(MobileAction.ClosePairing) }) {
        Column(Modifier.fillMaxWidth().padding(24.dp).testTag("pairing-status"), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                when { ready -> Icon(Icons.Outlined.CheckCircle, null, tint = MaterialTheme.colorScheme.primary); failed -> Icon(Icons.Outlined.ErrorOutline, null, tint = MaterialTheme.colorScheme.error); else -> CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.dp) }
                Text(mobileText(if (phase == "syncing" && failed) R.string.mobile_service_paired else R.string.mobile_pairing_title), style = MaterialTheme.typography.titleLarge)
            }
            Text(failure.ifBlank { mobileText(when {
                ready -> R.string.mobile_pairing_done
                failed -> R.string.mobile_pairing_failed
                phase == "syncing" -> R.string.mobile_pairing_sync
                else -> R.string.mobile_pairing_wait
            }) }, color = if (failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface)
            FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                val scan = connectionFailure?.scanLabel
                if (phase == "failed") state.retryPairing?.let { retry -> TextButton(onClick = retry) { Text(mobileText(R.string.label_retry)) } }
                if (connectionFailure.requiresRelaySettings) TextButton(onClick = { action(MobileAction.ClosePairing); action(MobileAction.ShowRelay) }) { Text(mobileText(R.string.relay_manage)) }
                else if (phase == "failed" || scan != null) TextButton(onClick = { action(MobileAction.ClosePairing); action(MobileAction.ScanDevice) }) { Text(mobileText(scan ?: R.string.label_scan_to_connect)) }
                else if (phase == "syncing" && failed) TextButton(onClick = { action(if (state.connected) MobileAction.Refresh else MobileAction.Reconnect) }) { Text(mobileText(R.string.label_retry)) }
                TextButton(onClick = { action(MobileAction.ClosePairing) }) { Text(mobileText(R.string.review_close)) }
            }
        }
    }
}
