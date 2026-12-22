package app.uselexora.mobile.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.outlined.AccountCircle
import androidx.compose.material.icons.rounded.Person
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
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
internal fun CloudAccountCard(subtitle: String?, signedIn: Boolean, enabled: Boolean, onClick: () -> Unit) = BoxWithConstraints {
    val home = currentSkinHome()
    val compact = maxWidth / LocalDensity.current.fontScale.coerceAtLeast(1f) < 320.dp
    val click = onClick.takeIf { enabled }
    val card = Modifier.fillMaxWidth().testTag("cloud-account").semantics(mergeDescendants = true) {
        role = Role.Button
        if (!enabled) disabled()
    }
    val signIn = if (enabled && !signedIn) mobileText(R.string.cloud_sign_in_short) else null
    if (home == null) {
        val palette = paperPalette()
        val ink = Color(BuiltinSkins.current(LocalContext.current).variant(LocalMobileDarkTheme.current).connectionSignal)
        PaperSurface(PaperFoldShape(22.dp), card, palette.ribbon, 4.dp, click) {
            Row(Modifier.fillMaxWidth().padding(horizontal = if (compact) 14.dp else 20.dp, vertical = 19.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(if (compact) 9.dp else 14.dp)) {
                PaperSurface(RoundedCornerShape(7.dp), Modifier.size(if (compact) 36.dp else 42.dp).rotate(-5f), palette.sheet, 2.dp) {
                    Icon(Icons.Rounded.Person, null, Modifier.align(Alignment.Center).size(27.dp), tint = ink)
                }
                AccountLabel(subtitle, compact)
                if (signIn != null) {
                    PaperSurface(PaperBookmarkShape, colors = listOf(ink), elevation = 1.dp) {
                        Text(signIn, Modifier.padding(start = 12.dp, end = 20.dp, top = 7.dp, bottom = 7.dp),
                            style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.surface)
                    }
                } else if (enabled) Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null, Modifier.size(24.dp))
            }
            PaperCurl(Modifier.size(24.dp).align(Alignment.BottomEnd))
        }
        return@BoxWithConstraints
    }
    val technical = home.iconStyle == "technical"
    val panel = if (technical) home["approvals"] else home["all"].copy(
        shape = home["allBadge"].shape, fill = SkinFill(listOf(home["approvals"].icon), 90f),
    )
    WithSkinTypography(home.typography) {
        SkinSurface(panel, card, click) {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = if (compact) 16.dp else 26.dp, vertical = if (technical) 32.dp else 19.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(if (compact) 6.dp else 12.dp),
            ) {
                if (technical) {
                    Icon(Icons.Outlined.AccountCircle, null, Modifier.size(if (compact) 34.dp else 42.dp))
                } else {
                    SkinSurface(home["approvals"], Modifier.size(if (compact) 36.dp else 48.dp)) {
                        Icon(Icons.Rounded.Person, null, Modifier.align(Alignment.Center).padding(top = 5.dp).size(if (compact) 22.dp else 26.dp), tint = Color(home["approvals"].icon))
                    }
                }
                AccountLabel(subtitle, compact, home.typography)
                if (signIn != null) {
                    SkinSurface(home[if (technical) "badge" else "allBadge"]) {
                        Text(signIn, Modifier.padding(horizontal = if (compact && !technical) 10.dp else 16.dp, vertical = 8.dp),
                            fontFamily = LocalSkinTypefaces.current.body, fontWeight = FontWeight(home.typography.weight),
                            style = MaterialTheme.typography.labelLarge,
                            color = if (technical) Color(home["background"].fill.colors.first()) else LocalContentColor.current)
                    }
                } else if (enabled) SkinIcon(SkinGlyph.Next, home.iconStyle, Modifier.size(20.dp))
            }
        }
    }
}

@Composable
private fun RowScope.AccountLabel(subtitle: String?, compact: Boolean, type: SkinHomeTypography? = null) {
    val fonts = LocalSkinTypefaces.current
    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(mobileText(R.string.cloud_title), style = MaterialTheme.typography.titleMedium,
            fontFamily = fonts.brand, fontWeight = FontWeight(type?.brandWeight ?: 600),
            fontStyle = if (type?.brandItalic == true) FontStyle.Italic else FontStyle.Normal,
            fontSize = if (compact) 15.sp else 18.sp)
        if (subtitle != null) Text(subtitle, style = MaterialTheme.typography.bodySmall, fontFamily = fonts.body)
    }
}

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
    val signedIn = current?.signedIn == true
    val subtitle = when {
        error.isNotBlank() -> error
        !loaded -> null
        current == null -> mobileText(R.string.cloud_optional)
        !signedIn -> mobileText(R.string.cloud_expired)
        else -> mobileText(R.string.cloud_signed_in)
    }
    CloudAccountCard(subtitle, signedIn, enabled = loaded && !busy) { error = ""; open = true }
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
