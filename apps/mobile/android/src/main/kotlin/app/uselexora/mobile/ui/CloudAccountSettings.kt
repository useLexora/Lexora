package app.uselexora.mobile.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AccountCircle
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.SecureFlagPolicy
import app.uselexora.mobile.MobileApplication
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.network.RelaySession
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal val privateDialog = DialogProperties(securePolicy = SecureFlagPolicy.SecureOn)

@Composable
internal fun CloudAccountSettings(revision: Int, signIn: () -> Unit, changed: (String?) -> Unit) {
    val connection = (LocalContext.current.applicationContext as MobileApplication).connection
    val scope = rememberCoroutineScope()
    var session by remember { mutableStateOf<RelaySession?>(null) }
    var loaded by remember(revision) { mutableStateOf(false) }
    var open by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf("") }
    LaunchedEffect(revision, open) {
        if (loaded && !open) return@LaunchedEffect
        val result = withContext(Dispatchers.IO) { runCatching { connection.cloudAccount() } }
        result.onSuccess { session = it; loaded = true }.onFailure { error = relayError(it) }
        val saved = result.getOrNull() ?: return@LaunchedEffect
        if (saved.signedIn && !withContext(Dispatchers.IO) { saved.checkSignIn() } && !busy) {
            val refreshed = withContext(Dispatchers.IO) { runCatching { connection.cloudAccount() } }
            refreshed.onSuccess { session = it }.onFailure { error = relayError(it) }
        }
    }
    val current = session
    val subtitle = when {
        error.isNotBlank() -> error
        !loaded -> null
        current == null -> mobileText(R.string.cloud_optional)
        !current.signedIn -> mobileText(R.string.cloud_expired)
        else -> mobileText(R.string.cloud_signed_in)
    }
    Surface(shape = RoundedCornerShape(16.dp), color = MaterialTheme.colorScheme.surfaceContainerHigh) {
        SettingsRow(mobileText(R.string.cloud_title), Icons.Outlined.AccountCircle, subtitle, kind = SettingsRowKind.Action,
            enabled = loaded && !busy, tag = "cloud-account", divider = false) { error = ""; open = true }
    }
    if (!open) return
    AlertDialog(
        properties = privateDialog,
        onDismissRequest = { if (!busy) open = false },
        title = { Text(mobileText(R.string.cloud_title)) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (current != null) Text(current.login, style = MaterialTheme.typography.titleMedium)
                Text(mobileText(if (current?.signedIn == true) R.string.cloud_sign_out_hint else R.string.cloud_sign_in_hint))
                if (error.isNotEmpty()) Text(error, color = MaterialTheme.colorScheme.error)
                if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
            }
        },
        dismissButton = { TextButton(enabled = !busy, onClick = { open = false }) { Text(mobileText(R.string.relay_cancel)) } },
        confirmButton = {
            if (current?.signedIn != true) TextButton(modifier = Modifier.testTag("cloud-sign-in"), onClick = { open = false; signIn() }) {
                Text(mobileText(if (current == null) R.string.cloud_sign_in else R.string.cloud_sign_in_again))
            } else TextButton(modifier = Modifier.testTag("cloud-sign-out"), enabled = !busy, onClick = {
                busy = true
                scope.launch {
                    val result = withContext(Dispatchers.IO) { runCatching { connection.signOutCloud(current) } }
                    busy = false
                    result.onSuccess {
                        open = false
                        if (!it.confirmed) error = mobileText(R.string.cloud_signed_out_locally)
                        changed(it.disconnectedId)
                    }.onFailure { error = relayError(it) }
                }
            }) { Text(mobileText(R.string.cloud_sign_out)) }
        },
    )
}
