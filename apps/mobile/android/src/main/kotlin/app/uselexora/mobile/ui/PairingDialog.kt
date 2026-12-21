package app.uselexora.mobile.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.network.PinTarget
import app.uselexora.mobile.network.RelaySession
import app.uselexora.mobile.network.probePairingEndpoint
import app.uselexora.mobile.network.relayFailure
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal sealed interface PairingPrompt {
    class Login(val signIn: () -> Unit) : PairingPrompt
    class Manual(val initialSession: RelaySession?, val signIn: () -> Unit,
        val exchange: (PinTarget, String, String) -> String, val ready: (String, RelaySession?) -> Unit) : PairingPrompt
}

@Composable
internal fun PairingDialog(prompt: PairingPrompt, close: () -> Unit) {
    when (prompt) {
        is PairingPrompt.Login -> AlertDialog(
            onDismissRequest = close,
            title = { Text(mobileText(R.string.relay_title)) },
            text = { Text(mobileText(R.string.relay_pairing_login)) },
            dismissButton = { TextButton(onClick = close) { Text(mobileText(R.string.relay_cancel)) } },
            confirmButton = { TextButton(modifier = Modifier.testTag("relay-submit"), onClick = prompt.signIn) { Text(mobileText(R.string.pin_use_relay)) } },
        )
        is PairingPrompt.Manual -> ManualPairingDialog(prompt, close)
    }
}

@Composable
private fun ConfirmationRow(label: String, checked: Boolean, enabled: Boolean, tag: String, change: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag(tag).toggleable(checked, enabled, Role.Checkbox, onValueChange = change),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Checkbox(checked, onCheckedChange = null, enabled = enabled)
        Text(label, style = MaterialTheme.typography.bodyMedium)
    }
}

@Composable
private fun ManualPairingDialog(prompt: PairingPrompt.Manual, close: () -> Unit) {
    val scope = rememberCoroutineScope()
    var endpoint by remember { mutableStateOf("") }
    var retryLabel by remember { mutableStateOf<Int?>(null) }
    var choices by remember { mutableStateOf(emptyList<PinTarget>()) }
    var selected by remember { mutableStateOf<PinTarget?>(null) }
    var failed by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    val target = selected
    val session = prompt.initialSession
    var confirmed by remember(target) { mutableStateOf(false) }
    var pin by remember(target) { mutableStateOf("") }
    fun <T> request(operation: () -> T, success: (T) -> Unit) {
        busy = true; failed = ""
        scope.launch {
            val result = withContext(Dispatchers.IO) { runCatching(operation) }
            busy = false
            result.onSuccess(success).onFailure {
                failed = relayError(it)
                retryLabel = when (it.relayFailure()?.code) {
                    "RELAY_LOGIN_REQUIRED" -> R.string.cloud_sign_in_again
                    "RELAY_FORBIDDEN" -> R.string.relay_retry
                    else -> return@onFailure
                }
                selected = null; choices = emptyList()
            }
        }
    }
    fun lookup(account: RelaySession) {
        choices = emptyList(); selected = null
        request(account::lookupPairings) { items ->
            choices = items
            selected = items.singleOrNull()
        }
    }
    LaunchedEffect(prompt) { session?.let(::lookup) }
    AlertDialog(
        properties = privateDialog,
        onDismissRequest = { if (!busy) close() },
        title = { Text(mobileText(when {
            target != null -> R.string.pin_verify
            session != null -> R.string.pin_choose
            else -> R.string.pin_pair
        })) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                when {
                    target != null -> {
                        Text(target.endpoint ?: target.serviceId.orEmpty(), style = MaterialTheme.typography.bodyMedium)
                        Text(mobileText(R.string.pin_verify_hint))
                        Text(target.fingerprint, Modifier.testTag("pin-fingerprint"), fontFamily = FontFamily.Monospace,
                            style = MaterialTheme.typography.headlineSmall, color = MaterialTheme.colorScheme.primary)
                        ConfirmationRow(mobileText(R.string.pin_confirm), confirmed, !busy, "pin-confirm") { confirmed = it; pin = "" }
                        if (confirmed) OutlinedTextField(pin, { value -> if (value.length <= 8 && value.all { it in '0'..'9' }) pin = value },
                            label = { Text(mobileText(R.string.pin_label)) }, modifier = Modifier.fillMaxWidth().testTag("pin-input"),
                            singleLine = true, enabled = !busy, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword),
                            visualTransformation = PasswordVisualTransformation())
                        TextButton(enabled = !busy, onClick = { selected = null; failed = "" }) { Text(mobileText(R.string.label_back)) }
                    }
                    session != null -> {
                        Text(session.login, style = MaterialTheme.typography.bodyMedium)
                        if (!busy && failed.isBlank() && choices.isEmpty()) Text(mobileText(R.string.pin_empty))
                        choices.forEach { item ->
                            OutlinedButton(enabled = !busy, modifier = Modifier.fillMaxWidth(), onClick = { selected = item; failed = "" }) {
                                Column(Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
                                    Text(item.fingerprint, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.titleMedium)
                                    Text(item.serviceId.orEmpty(), style = MaterialTheme.typography.bodySmall)
                                    Text(item.profileId.orEmpty(), style = MaterialTheme.typography.bodySmall)
                                }
                            }
                        }
                    }
                    else -> {
                        Text(mobileText(R.string.pin_direct_hint))
                        OutlinedTextField(endpoint, { endpoint = it }, modifier = Modifier.fillMaxWidth().testTag("pin-endpoint"),
                            singleLine = true, enabled = !busy, label = { Text(mobileText(R.string.pin_address)) },
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri))
                        TextButton(enabled = !busy, modifier = Modifier.testTag("pin-use-relay"), onClick = prompt.signIn) {
                            Text(mobileText(R.string.pin_use_relay))
                        }
                    }
                }
                if (failed.isNotBlank()) Text(failed, color = MaterialTheme.colorScheme.error)
                if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
            }
        },
        dismissButton = { TextButton(enabled = !busy, onClick = close) { Text(mobileText(R.string.relay_cancel)) } },
        confirmButton = {
            val retry = retryLabel
            when {
                target != null -> TextButton(enabled = !busy && confirmed && pin.length == 8, modifier = Modifier.testTag("pin-submit"), onClick = {
                    val value = pin
                    pin = ""
                    request({ prompt.exchange(target, target.fingerprint, value) }) { prompt.ready(it, target.relay) }
                }) { Text(mobileText(R.string.service_connect)) }
                retry != null -> TextButton(enabled = !busy, onClick = prompt.signIn) { Text(mobileText(retry)) }
                session != null -> TextButton(enabled = !busy, onClick = { lookup(session) }) { Text(mobileText(R.string.label_refresh)) }
                else -> TextButton(enabled = !busy && endpoint.isNotBlank(), modifier = Modifier.testTag("pin-probe"), onClick = {
                    val address = endpoint.trim()
                    request({ probePairingEndpoint(address) }) { selected = it }
                }) { Text(mobileText(R.string.pin_verify)) }
            }
        },
    )
}
