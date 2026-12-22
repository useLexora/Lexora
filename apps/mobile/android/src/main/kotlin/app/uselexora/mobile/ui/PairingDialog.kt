package app.uselexora.mobile.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Cloud
import androidx.compose.material.icons.outlined.Wifi
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import app.uselexora.mobile.MobileApplication
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.network.PinTarget
import app.uselexora.mobile.network.RelaySession
import app.uselexora.mobile.network.probePairingEndpoint
import app.uselexora.mobile.session.MobileOperationFailure
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal sealed interface PairingPrompt {
    class Login(val signIn: () -> Unit) : PairingPrompt
    class Manual(val initialSession: RelaySession?, val signIn: () -> Unit,
        val exchange: (PinTarget, String, String) -> String, val ready: (String, RelaySession?) -> Unit) : PairingPrompt
}

@Composable
internal fun PairingDialog(prompt: PairingPrompt, dismiss: (() -> Unit)? = null, close: () -> Unit) {
    when (prompt) {
        is PairingPrompt.Login -> RelayPairingDialog(false, prompt.signIn, close, dismiss ?: close)
        is PairingPrompt.Manual -> ManualPairingDialog(prompt, close, dismiss ?: close)
    }
}

@Composable
private fun RelayPairingDialog(pin: Boolean, signIn: () -> Unit, back: () -> Unit, dismiss: () -> Unit) {
    val connection = (LocalContext.current.applicationContext as MobileApplication).connection
    var attempt by remember { mutableIntStateOf(0) }
    var account by remember(attempt) { mutableStateOf<Result<String?>?>(null) }
    LaunchedEffect(attempt) {
        account = withContext(Dispatchers.IO) { runCatching { connection.cloudAccount()?.takeIf { it.signedIn }?.login } }
    }
    val login = account?.getOrNull()
    val failure = account?.exceptionOrNull()
    ServiceSheet(mobileText(R.string.relay_pairing_title), dismiss, back, secure = true) {
        when {
            account == null -> LinearProgressIndicator(Modifier.fillMaxWidth())
            failure != null -> {
                Text(relayError(failure), color = MaterialTheme.colorScheme.error)
                TextButton(onClick = { attempt++ }) { Text(mobileText(R.string.label_retry)) }
            }
            else -> {
                Text(mobileText(if (pin) R.string.pin_relay_hint else R.string.relay_pairing_login))
                RelaySetupSteps(login, pairing = pin)
                Button(modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("relay-submit"), onClick = signIn, shape = rememberMobileDialogSkin().buttonShape) {
                    Text(mobileText(when {
                        pin && login == null -> R.string.pin_sign_in_find
                        pin -> R.string.pin_find
                        login == null -> R.string.relay_login_pair
                        else -> R.string.relay_continue_pair
                    }))
                }
            }
        }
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

private enum class PinRoute { Choose, Direct, Relay }

@Composable
internal fun PinRoutes(direct: () -> Unit, relay: () -> Unit) {
    ServiceCard {
        SettingsRow(mobileText(R.string.pin_direct), Icons.Outlined.Wifi, mobileText(R.string.pin_direct_network),
            tag = "pin-use-direct", action = direct)
        SettingsRow(mobileText(R.string.relay_name), Icons.Outlined.Cloud, mobileText(R.string.pin_use_relay),
            tag = "pin-use-relay", divider = false, action = relay)
    }
}

@Composable
private fun ManualPairingDialog(prompt: PairingPrompt.Manual, close: () -> Unit, dismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    val session = prompt.initialSession
    var route by remember { mutableStateOf(if (session == null) PinRoute.Choose else PinRoute.Relay) }
    var endpoint by remember { mutableStateOf("") }
    var retryLabel by remember { mutableStateOf<Int?>(null) }
    var choices by remember { mutableStateOf(emptyList<PinTarget>()) }
    var selected by remember { mutableStateOf<PinTarget?>(null) }
    var failed by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    val target = selected
    var confirmed by remember(target) { mutableStateOf(false) }
    var pin by remember(target) { mutableStateOf("") }
    fun back() {
        if (busy) return
        failed = ""; retryLabel = null
        when {
            selected != null -> selected = null
            route != PinRoute.Choose -> { route = PinRoute.Choose; choices = emptyList() }
            else -> close()
        }
    }
    fun <T> request(operation: () -> T, success: (T) -> Unit) {
        busy = true; failed = ""; retryLabel = null
        scope.launch {
            val result = withContext(Dispatchers.IO) { runCatching(operation) }
            busy = false
            result.onSuccess(success).onFailure {
                val code = MobileOperationFailure.from(it).code
                failed = if (code == "INVALID_ENDPOINT") mobileText(R.string.pin_invalid_address) else relayError(it)
                retryLabel = when (code) {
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
    if (route == PinRoute.Relay && session == null) {
        RelayPairingDialog(true, prompt.signIn, ::back, dismiss)
        return
    }
    LaunchedEffect(route) { if (route == PinRoute.Relay && session != null) lookup(session) }
    val title = when {
        target != null -> R.string.pin_verify
        route == PinRoute.Relay -> R.string.pin_choose
        route == PinRoute.Direct -> R.string.pin_direct
        else -> R.string.pin_pair
    }
    ServiceSheet(mobileText(title), dismiss, ::back, secure = true, busy = busy) {
        when {
            target != null -> {
                target.endpoint?.let { Text(it, style = MaterialTheme.typography.bodyMedium) }
                Text(mobileText(R.string.pin_verify_hint))
                Text(target.fingerprint, Modifier.align(Alignment.CenterHorizontally).testTag("pin-fingerprint"), fontFamily = FontFamily.Monospace,
                    style = MaterialTheme.typography.titleLarge, color = MaterialTheme.colorScheme.primary)
                ConfirmationRow(mobileText(R.string.pin_confirm), confirmed, !busy, "pin-confirm") { confirmed = it; pin = "" }
                if (confirmed) OutlinedTextField(pin, { value -> if (value.length <= 8 && value.all { it in '0'..'9' }) pin = value },
                    label = { Text(mobileText(R.string.pin_label)) }, modifier = Modifier.fillMaxWidth().testTag("pin-input"),
                    singleLine = true, enabled = !busy, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword),
                    visualTransformation = PasswordVisualTransformation())
            }
            route == PinRoute.Relay && session != null -> {
                Text(mobileText(R.string.relay_account, session.login), style = MaterialTheme.typography.bodyMedium)
                if (busy) Text(mobileText(R.string.pin_searching))
                else if (failed.isBlank()) Text(mobileText(if (choices.isEmpty()) R.string.pin_empty else R.string.pin_choose_hint))
                choices.forEach { item ->
                    OutlinedButton(enabled = !busy, modifier = Modifier.fillMaxWidth(), onClick = { selected = item; failed = "" }) {
                        Column(Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
                            Text(item.fingerprint, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.titleMedium)
                            if (choices.count { it.fingerprint == item.fingerprint } > 1) {
                                Text(item.serviceId.orEmpty(), style = MaterialTheme.typography.bodySmall)
                                Text(item.profileId.orEmpty(), style = MaterialTheme.typography.bodySmall)
                            }
                        }
                    }
                }
            }
            route == PinRoute.Direct -> {
                Text(mobileText(R.string.pin_direct_hint))
                OutlinedTextField(endpoint, { endpoint = it; failed = "" }, modifier = Modifier.fillMaxWidth().testTag("pin-endpoint"),
                    singleLine = true, enabled = !busy, label = { Text(mobileText(R.string.pin_address)) },
                    placeholder = { Text(mobileText(R.string.pin_address_example)) },
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri))
            }
            else -> PinRoutes(direct = { route = PinRoute.Direct }, relay = { route = PinRoute.Relay })
        }
        if (failed.isNotBlank()) Text(failed, color = MaterialTheme.colorScheme.error)
        if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
        val button = Modifier.fillMaxWidth().heightIn(min = 48.dp)
        val shape = rememberMobileDialogSkin().buttonShape
        val retry = retryLabel
        when {
            target != null -> Button(enabled = !busy && confirmed && pin.length == 8, shape = shape, modifier = button.testTag("pin-submit"), onClick = {
                val value = pin
                pin = ""
                request({ prompt.exchange(target, target.fingerprint, value) }) { prompt.ready(it, target.relay) }
            }) { Text(mobileText(R.string.service_connect)) }
            retry != null -> Button(enabled = !busy, shape = shape, modifier = button, onClick = prompt.signIn) { Text(mobileText(retry)) }
            route == PinRoute.Relay && session != null -> Button(enabled = !busy, shape = shape, modifier = button, onClick = { lookup(session) }) { Text(mobileText(R.string.label_refresh)) }
            route == PinRoute.Direct -> Button(enabled = !busy && endpoint.isNotBlank(), shape = shape, modifier = button.testTag("pin-probe"), onClick = {
                val address = endpoint.trim()
                request({ probePairingEndpoint(address) }) { selected = it }
            }) { Text(mobileText(R.string.pin_verify)) }
        }
    }
}
