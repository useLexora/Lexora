package app.uselexora.mobile.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.SecureFlagPolicy
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.session.MobileConnectionPhase

@OptIn(ExperimentalMaterial3Api::class, ExperimentalComposeUiApi::class)
@Composable
internal fun ServiceSheet(
    title: String, dismiss: () -> Unit, back: (() -> Unit)? = null,
    secure: Boolean = false, busy: Boolean = false, page: Any = title,
    action: @Composable () -> Unit = {}, content: @Composable ColumnScope.() -> Unit,
) {
    val locked by rememberUpdatedState(busy)
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true, confirmValueChange = { it != SheetValue.Hidden || !locked })
    val colors = MaterialTheme.colorScheme
    val scheme = if (LocalMobileDarkTheme.current && rememberMobileDialogSkin().kind == MobileDialogKind.Paper) {
        colors.copy(primary = MobileTheme.color(MobileTheme.palette(LocalContext.current, true), "accent-text"), onPrimary = colors.background)
    } else colors
    MaterialTheme(colorScheme = scheme) {
        SkinnedBottomSheet(
            onDismissRequest = dismiss, sheetState = sheet, containerColor = MaterialTheme.colorScheme.background,
            properties = ModalBottomSheetProperties(securePolicy = if (secure) privateDialog.securePolicy else SecureFlagPolicy.Inherit, shouldDismissOnBackPress = false),
        ) {
            BackHandler { if (!busy) (back ?: dismiss)() }
            Column(Modifier.fillMaxWidth().testTag("service-switcher").semantics { testTagsAsResourceId = true; paneTitle = title }) {
                Row(Modifier.fillMaxWidth().padding(start = if (back == null) 22.dp else 6.dp, end = 10.dp, bottom = 8.dp).heightIn(min = 54.dp),
                    verticalAlignment = Alignment.CenterVertically) {
                    if (back != null) IconButton(onClick = back, enabled = !busy, modifier = Modifier.testTag("service-back")) {
                        Icon(Icons.AutoMirrored.Outlined.ArrowBack, mobileText(R.string.label_back))
                    }
                    Text(title, Modifier.weight(1f).semantics { heading() }, style = MaterialTheme.typography.titleLarge,
                        fontWeight = FontWeight.Bold, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    action()
                }
                key(page) {
                    Column(Modifier.fillMaxWidth().weight(1f, fill = false).verticalScroll(rememberScrollState())
                        .padding(start = 14.dp, end = 14.dp, bottom = 18.dp), verticalArrangement = Arrangement.spacedBy(12.dp), content = content)
                }
            }
        }
    }
}

@Composable
internal fun ServiceCard(content: @Composable ColumnScope.() -> Unit) {
    Surface(Modifier.fillMaxWidth(), shape = rememberMobileDialogSkin().cardShape, color = MaterialTheme.colorScheme.surfaceContainerHigh) {
        Column(content = content)
    }
}

@Composable
internal fun ServiceBadge(size: Dp = 34.dp) {
    val home = currentSkinHome()
    val skin = rememberMobileDialogSkin()
    if (skin.kind == MobileDialogKind.ColorPlay && home != null) {
        Box(Modifier.size(size).background(skin.syncLine, CircleShape), contentAlignment = Alignment.Center) {
            ServiceIcon(Modifier.size(size * .76f), tint = Color(home["service"].icon))
        }
    } else ServiceIcon(Modifier.size(size))
}

@Composable
internal fun ServiceBanner(content: @Composable (muted: Color, connected: Color) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val skin = rememberMobileDialogSkin()
    val home = currentSkinHome()
    val modifier = Modifier.fillMaxWidth()
    when {
        skin.kind == MobileDialogKind.Paper -> {
            PaperSurface(PaperFoldShape(16.dp), modifier, skin.paperTint, 1.dp) {
                Box(Modifier.padding(horizontal = 16.dp, vertical = 14.dp)) { content(colors.onSurfaceVariant, colors.secondary) }
                PaperCurl(Modifier.size(18.dp).align(Alignment.BottomEnd))
            }
        }
        skin.kind == MobileDialogKind.Mecha && home != null -> {
            val style = home["service"]
            val success = MobileTheme.color(MobileTheme.palette(LocalContext.current, true), "success")
            SkinSurface(style, modifier.clip(skin.cardShape)) {
                SkinContentRegion(home.layout.serviceContentBounds, home.layout.serviceHeight) { content(Color(style.muted), success) }
            }
        }
        else -> Surface(modifier, shape = skin.cardShape, color = colors.primaryContainer, contentColor = colors.onSurface) {
            Box(Modifier.padding(horizontal = 16.dp, vertical = 14.dp)) { content(colors.onSurfaceVariant, colors.secondary) }
        }
    }
}

internal fun MobileDeviceItem.status(phase: MobileConnectionPhase) = when {
    !selected -> R.string.service_paired
    connected -> connectionLabel
    phase == MobileConnectionPhase.Connecting -> R.string.service_connecting
    phase == MobileConnectionPhase.Retrying -> R.string.service_reconnecting
    else -> R.string.service_disconnected
}

internal enum class ServiceRecovery { Scan, Relay, Reconnect }

internal fun MobileDeviceItem.recovery(state: MobileUiState): ServiceRecovery? = when {
    !selected || connected || state.connectionPhase == MobileConnectionPhase.Connecting || state.connectionPhase == MobileConnectionPhase.Retrying -> null
    state.serviceAttention?.scanLabel != null -> ServiceRecovery.Scan
    state.serviceAttention.requiresRelaySettings || address == null && !relayEnabled -> ServiceRecovery.Relay
    else -> ServiceRecovery.Reconnect
}

@Composable
internal fun ConnectionRoute(device: MobileDeviceItem, status: Int) {
    ServiceBanner { muted, success ->
        val connecting = status == R.string.service_connecting || status == R.string.service_reconnecting
        val tint = if (device.connected) success else muted
        val label = mobileText(status)
        BoxWithConstraints(Modifier.fillMaxWidth().semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite }) {
            val compact = maxWidth / LocalDensity.current.fontScale < 250.dp || device.connected && device.usingRelay || device.label.length > 10
            Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(5.dp)) {
                Row(Modifier.fillMaxWidth(if (compact) .73f else 1f).height(42.dp), verticalAlignment = Alignment.CenterVertically) {
                    Box(Modifier.weight(1f), contentAlignment = Alignment.Center) {
                        Box(Modifier.fillMaxWidth(.5f).align(Alignment.CenterEnd).padding(start = 18.dp).height(2.dp).background(tint))
                        Icon(painterResource(R.drawable.ic_current_device), null, Modifier.size(40.dp))
                    }
                    Row(Modifier.weight(1.2f), verticalAlignment = Alignment.CenterVertically) {
                        Box(Modifier.height(2.dp).weight(1f).background(tint))
                        when {
                            connecting -> CircularProgressIndicator(Modifier.padding(horizontal = 6.dp).size(22.dp), strokeWidth = 2.dp, color = tint)
                            !device.connected -> Icon(Icons.Outlined.LinkOff, null, Modifier.padding(horizontal = 4.dp).size(28.dp), tint = tint)
                            device.usingRelay -> Icon(Icons.Outlined.Cloud, null, Modifier.padding(horizontal = 4.dp).size(32.dp), tint = tint)
                            else -> Icon(Icons.Outlined.CheckCircle, null, Modifier.size(28.dp), tint = tint)
                        }
                        Box(Modifier.height(2.dp).weight(1f).background(tint))
                    }
                    Box(Modifier.weight(1f), contentAlignment = Alignment.Center) {
                        Box(Modifier.fillMaxWidth(.5f).align(Alignment.CenterStart).padding(end = 23.dp).height(2.dp).background(tint))
                        ServiceBadge(40.dp)
                    }
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.Center) {
                    Text(mobileText(R.string.label_current_device), Modifier.weight(1f), textAlign = TextAlign.Center, style = MaterialTheme.typography.titleSmall)
                    if (!compact) Text(label, Modifier.weight(1.2f), textAlign = TextAlign.Center, style = MaterialTheme.typography.titleSmall, color = tint, fontWeight = FontWeight.SemiBold)
                    Text(device.label, Modifier.weight(1f).testTag("service-name-${device.id}"), style = MaterialTheme.typography.titleSmall,
                        textAlign = TextAlign.Center, maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
                if (compact) Text(label, textAlign = TextAlign.Center, style = MaterialTheme.typography.titleSmall, color = tint, fontWeight = FontWeight.SemiBold)
            }
        }
    }
}
