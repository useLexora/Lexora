package app.uselexora.mobile.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Cloud
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import app.uselexora.mobile.MobileApplication
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.network.ServiceRelayState
import app.uselexora.mobile.session.MobileOperationFailure
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal fun relayError(error: Throwable): String {
    val failure = MobileOperationFailure.from(error)
    return if (failure.code == null) mobileText(R.string.relay_failed) else MobileFailurePresentation.message(failure)
}

@Composable
internal fun RelaySettings(device: MobileDeviceItem, failureCode: String?, revision: Int, enable: () -> Unit, changed: () -> Unit) {
    val connection = (LocalContext.current.applicationContext as MobileApplication).connection
    val scope = rememberCoroutineScope()
    var settings by remember(device.id, revision) { mutableStateOf<ServiceRelayState?>(null) }
    var reload by remember(device.id) { mutableIntStateOf(0) }
    var open by remember(device.id) { mutableStateOf(false) }
    var failed by remember(device.id) { mutableStateOf("") }
    var busy by remember(device.id) { mutableStateOf(false) }
    LaunchedEffect(device.id, device.connected, device.usingRelay, failureCode, revision, reload) {
        val result = withContext(Dispatchers.IO) { runCatching { connection.relaySettings(device.id) } }
        result.onSuccess { settings = it }.onFailure { failed = relayError(it) }
    }
    val snapshot = settings
    val current = snapshot?.session
    val account = snapshot?.account
    val reason = current?.blockedReason ?: failureCode
    val subtitle = when {
        failed.isNotBlank() -> failed
        snapshot?.enabled != true -> mobileText(R.string.relay_disabled)
        current == null -> mobileText(R.string.relay_legacy_origin)
        reason == "RELAY_FORBIDDEN" -> mobileText(R.string.relay_forbidden)
        reason == "RELAY_LOGIN_REQUIRED" -> mobileText(if (account == null) R.string.relay_expired else R.string.relay_session_expired)
        device.connected && device.usingRelay -> mobileText(R.string.relay_active)
        else -> mobileText(R.string.relay_enabled)
    }
    fun change(operation: () -> Unit) {
        busy = true; failed = ""
        scope.launch {
            val result = withContext(Dispatchers.IO) { runCatching(operation) }
            busy = false
            result.onSuccess { open = false; changed() }.onFailure { failed = relayError(it); reload++ }
        }
    }
    ActionRow(mobileText(R.string.relay_title), Icons.Outlined.Cloud, subtitle = subtitle, enabled = !busy && (snapshot != null || failed.isNotEmpty()),
        tag = "relay-settings", modifier = Modifier.padding(horizontal = 8.dp)) {
        failed = ""
        if (snapshot == null) reload++ else open = true
    }
    if (!open || snapshot == null) return
    AlertDialog(
        properties = privateDialog,
        onDismissRequest = { if (!busy) open = false },
        title = { Text(mobileText(R.string.relay_title)) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(device.label, style = MaterialTheme.typography.titleMedium)
                (if (snapshot.enabled) current else account)?.let { Text(it.login) }
                Text(if (snapshot.enabled) subtitle else mobileText(R.string.relay_hint),
                    color = if (failed.isNotBlank() || current?.blockedReason != null) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant)
                if (!snapshot.enabled || current != null && reason == "RELAY_LOGIN_REQUIRED") {
                    if (current != null && account != null && current.login != account.login) Text(mobileText(R.string.relay_account_mismatch))
                    else TextButton(modifier = Modifier.testTag("relay-enable"), enabled = !busy, onClick = { open = false; enable() }) {
                        Text(mobileText(when {
                            !snapshot.enabled -> R.string.relay_enable
                            account == null -> R.string.cloud_sign_in_again
                            else -> R.string.relay_retry
                        }))
                    }
                } else if (current != null && reason == "RELAY_FORBIDDEN") TextButton(enabled = !busy, onClick = {
                    change { connection.retryRelay(snapshot) }
                }) { Text(mobileText(R.string.relay_retry)) }
                else if (device.usingRelay) TextButton(enabled = !busy, onClick = { open = false; changed() }) {
                    Text(mobileText(R.string.relay_try_direct))
                }
                if (snapshot.enabled) TextButton(modifier = Modifier.testTag("relay-disable"), enabled = !busy, onClick = {
                    change { connection.disableRelay(snapshot) }
                }) { Text(mobileText(R.string.relay_disable)) }
                if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
            }
        },
        confirmButton = { TextButton(enabled = !busy, onClick = { open = false }) { Text(mobileText(R.string.review_close)) } },
    )
}
