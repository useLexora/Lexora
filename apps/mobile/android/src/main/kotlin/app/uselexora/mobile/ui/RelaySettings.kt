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
import androidx.compose.ui.unit.dp
import app.uselexora.mobile.MobileApplication
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.network.RelaySession
import app.uselexora.mobile.session.MobileOperationFailure
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal fun relayError(error: Throwable): String {
    val failure = MobileOperationFailure.from(error)
    return if (failure.code == null) mobileText(R.string.relay_failed) else MobileFailurePresentation.message(failure)
}

@Composable
internal fun RelaySettings(device: MobileDeviceItem, failureCode: String?, revision: Int, signIn: () -> Unit, changed: () -> Unit) {
    val connection = (LocalContext.current.applicationContext as MobileApplication).connection
    val scope = rememberCoroutineScope()
    var session by remember(device.id) { mutableStateOf<RelaySession?>(null) }
    var open by remember(device.id) { mutableStateOf(false) }
    var failed by remember(device.id) { mutableStateOf("") }
    var busy by remember(device.id) { mutableStateOf(false) }
    var loaded by remember(device.id, revision) { mutableStateOf(false) }
    LaunchedEffect(device.id, device.connected, device.usingRelay, failureCode, revision) {
        val result = withContext(Dispatchers.IO) { runCatching { connection.relaySession(device.id) } }
        session = result.getOrNull()
        failed = result.exceptionOrNull()?.let(::relayError).orEmpty()
        loaded = true
    }
    val current = session
    val reason = current?.blockedReason ?: failureCode
    val subtitle = when {
        failed.isNotBlank() -> failed
        reason == "RELAY_FORBIDDEN" -> mobileText(R.string.relay_forbidden)
        reason == "RELAY_LOGIN_REQUIRED" -> mobileText(R.string.relay_expired)
        current == null -> mobileText(R.string.relay_hint)
        device.connected && device.usingRelay -> mobileText(R.string.relay_active, current.login)
        else -> mobileText(R.string.relay_enabled, current.login)
    }
    fun change(operation: () -> Unit) {
        busy = true; failed = ""
        scope.launch {
            val result = withContext(Dispatchers.IO) { runCatching(operation) }
            busy = false
            result.onSuccess { open = false; changed() }.onFailure { failed = relayError(it) }
        }
    }
    ActionRow(mobileText(if (loaded && current == null) R.string.relay_sign_in else R.string.relay_title), Icons.Outlined.Cloud,
        subtitle = subtitle, enabled = loaded && !busy, tag = "relay-settings", modifier = Modifier.padding(horizontal = 8.dp)) {
        if (current == null) signIn() else open = true
    }
    if (!open || current == null) return
    AlertDialog(
        onDismissRequest = { if (!busy) open = false },
        title = { Text(mobileText(R.string.relay_title)) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(device.label, style = MaterialTheme.typography.titleMedium)
                if (current.blockedReason != null) Text(current.login)
                Text(subtitle, color = if (failed.isNotBlank() || current.blockedReason != null) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant)
                if (reason == "RELAY_FORBIDDEN" || device.usingRelay) TextButton(enabled = !busy, onClick = { change { connection.retryRelay(device.id) } }) {
                    Text(mobileText(if (device.usingRelay) R.string.relay_try_direct else R.string.relay_retry))
                }
                TextButton(enabled = !busy, onClick = { open = false; signIn() }) { Text(mobileText(R.string.relay_sign_in_again)) }
                TextButton(enabled = !busy, onClick = { change { connection.logoutRelay(device.id) } }) { Text(mobileText(R.string.relay_sign_out)) }
                if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
            }
        },
        confirmButton = { TextButton(enabled = !busy, onClick = { open = false }) { Text(mobileText(R.string.review_close)) } },
    )
}
