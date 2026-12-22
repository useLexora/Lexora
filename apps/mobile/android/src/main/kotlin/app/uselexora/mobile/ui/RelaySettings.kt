package app.uselexora.mobile.ui

import androidx.annotation.DrawableRes
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Cloud
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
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
internal fun RelayEntry(device: MobileDeviceItem, failure: MobileOperationFailure?, show: () -> Unit) {
    val summary = when {
        failure.requiresRelaySettings -> R.string.relay_manage
        !device.relayEnabled && device.address == null -> R.string.relay_enable_required
        !device.relayEnabled -> R.string.relay_disabled
        device.connected && device.usingRelay -> R.string.relay_in_use
        device.address == null -> R.string.relay_on_only
        else -> R.string.relay_enabled
    }
    SettingsRow(mobileText(R.string.relay_name), Icons.Outlined.Cloud, mobileText(summary),
        tag = "relay-settings", divider = false, iconWidth = 28.dp, action = show)
}

@Composable
private fun RelayStep(@DrawableRes icon: Int, title: String, detail: String) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Icon(painterResource(icon), null, Modifier.size(22.dp), tint = MaterialTheme.colorScheme.primary)
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.onSurface)
            Text(detail, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

@Composable
internal fun RelaySetupSteps(login: String?, pairing: Boolean = false) {
    RelayStep(R.drawable.ic_service, mobileText(R.string.relay_desktop),
        mobileText(if (pairing) R.string.relay_desktop_pair else R.string.relay_desktop_enable))
    RelayStep(R.drawable.ic_current_device, mobileText(R.string.label_current_device),
        if (login == null) mobileText(R.string.relay_same_account) else mobileText(R.string.relay_check_account, login))
}

@Composable
internal fun RelaySettings(
    device: MobileDeviceItem, state: MobileUiState,
    enable: () -> Unit, changed: () -> Unit, back: () -> Unit, dismiss: () -> Unit,
) = key(device.id) {
    val failure = state.serviceAttention
    val revision = state.relayRevision
    val connection = (LocalContext.current.applicationContext as MobileApplication).connection
    val scope = rememberCoroutineScope()
    var settings by remember(revision) { mutableStateOf<ServiceRelayState?>(null) }
    var reload by remember { mutableIntStateOf(0) }
    var failed by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    LaunchedEffect(device.connected, device.usingRelay, failure?.code, revision, reload) {
        val result = withContext(Dispatchers.IO) { runCatching { connection.relaySettings(device.id) } }
        settings = result.getOrNull()
        result.onFailure { failed = relayError(it) }
    }
    fun change(operation: () -> Unit) {
        if (busy) return
        busy = true; failed = ""
        scope.launch {
            val result = withContext(Dispatchers.IO) { runCatching(operation) }
            busy = false
            result.onSuccess { changed() }.onFailure { failed = relayError(it); reload++ }
        }
    }
    val snapshot = settings
    val confirmation = remember(snapshot) { mutableStateOf(false) }
    ServiceSheet(mobileText(R.string.relay_title), dismiss, back = {
        if (confirmation.value) confirmation.value = false else back()
    }, secure = true, busy = busy, page = confirmation.value) {
        if (snapshot != null) RelayControls(device, snapshot, failure, busy, enable, changed,
            connectionLabel = device.status(state.connectionPhase), confirmation = confirmation,
            retry = { change { connection.retryRelay(snapshot) } },
            disable = { change { connection.disableRelay(snapshot) } })
        if (failed.isNotBlank()) {
            Text(failed, color = MaterialTheme.colorScheme.error)
            if (snapshot == null) Button(onClick = { failed = ""; reload++ }) { Text(mobileText(R.string.label_retry)) }
        }
        if (busy || snapshot == null && failed.isEmpty()) LinearProgressIndicator(Modifier.fillMaxWidth())
    }
}

@Composable
internal fun RelayControls(
    device: MobileDeviceItem, snapshot: ServiceRelayState, failure: MobileOperationFailure?, busy: Boolean,
    enable: () -> Unit, reconnect: () -> Unit, retry: () -> Unit, disable: () -> Unit,
    connectionLabel: Int = R.string.service_disconnected, confirmation: MutableState<Boolean> = remember(snapshot) { mutableStateOf(false) },
) {
    val current = snapshot.session
    val account = snapshot.account
    val reason = current?.blockedReason ?: failure?.code
    val active = device.connected && device.usingRelay
    var confirming by confirmation
    val button = Modifier.fillMaxWidth().heightIn(min = 48.dp)
    val skin = rememberMobileDialogSkin()
    Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        ServiceBadge()
        Text(device.label, Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
        Text(mobileText(if (snapshot.enabled) R.string.relay_on else R.string.relay_off), color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
    if (confirming) {
        Text(mobileText(R.string.relay_disable_title), style = MaterialTheme.typography.titleLarge)
        Text(mobileText(if (device.address == null) R.string.relay_disable_only else R.string.relay_disable_active))
        Button(enabled = !busy, onClick = { confirming = false }, modifier = button.testTag("relay-keep"), shape = skin.buttonShape) {
            Text(mobileText(R.string.relay_keep))
        }
        TextButton(enabled = !busy, onClick = { confirming = false; disable() }, modifier = button.testTag("relay-confirm-disable")) {
            Text(mobileText(R.string.relay_confirm_off), color = MaterialTheme.colorScheme.error)
        }
        return
    }
    if (!snapshot.enabled) {
        val paused = account?.blockedReason == "RELAY_FORBIDDEN"
        Text(mobileText(when {
            paused -> R.string.relay_forbidden
            device.address == null -> R.string.relay_only
            else -> R.string.relay_hint
        }))
        RelaySetupSteps(account?.login)
        Button(enabled = !busy, onClick = enable, modifier = button.testTag("relay-enable"), shape = skin.buttonShape) {
            Text(mobileText(when {
                paused -> R.string.relay_retry_enable
                account == null -> R.string.relay_login_enable
                else -> R.string.relay_enable
            }))
        }
        return
    }
    ConnectionRoute(device, if (device.connected) device.connectionLabel else connectionLabel)
    if (current != null) Text(mobileText(R.string.relay_account, current.login), style = MaterialTheme.typography.bodyMedium)
    when {
        current == null -> Text(mobileText(R.string.relay_legacy_origin), color = MaterialTheme.colorScheme.error)
        reason == "RELAY_ACCOUNT_MISMATCH" || reason == "RELAY_LOGIN_REQUIRED" && account != null && current.login != account.login ->
            Text(mobileText(R.string.relay_account_mismatch), color = MaterialTheme.colorScheme.error)
        reason == "RELAY_LOGIN_REQUIRED" -> {
            Text(mobileText(R.string.relay_session_expired))
            Button(enabled = !busy, onClick = enable, modifier = button.testTag("relay-enable")) {
                Text(mobileText(if (account == null) R.string.cloud_sign_in_again else R.string.relay_retry))
            }
        }
        reason == "RELAY_FORBIDDEN" -> {
            Text(mobileText(R.string.relay_forbidden))
            Button(enabled = !busy, onClick = retry, modifier = button.testTag("relay-retry")) { Text(mobileText(R.string.relay_retry)) }
        }
        failure?.code?.startsWith("RELAY_") == true -> {
            Text(failure.connectionMessage(), color = MaterialTheme.colorScheme.error)
            Button(enabled = !busy, onClick = reconnect, modifier = button) { Text(mobileText(R.string.label_retry)) }
        }
        else -> {
            Text(mobileText(when {
                active -> R.string.relay_using_hint
                device.address == null -> R.string.relay_only
                else -> R.string.relay_enabled_hint
            }))
            if (active && device.address != null) {
                Text(mobileText(R.string.relay_try_direct_hint), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                OutlinedButton(enabled = !busy, onClick = reconnect, modifier = button.testTag("relay-direct"), shape = skin.buttonShape) {
                    Text(mobileText(R.string.relay_try_direct))
                }
            }
        }
    }
    TextButton(enabled = !busy, modifier = button.testTag("relay-disable"), onClick = {
        if (active || device.address == null) confirming = true else disable()
    }) { Text(mobileText(R.string.relay_disable)) }
}
