package app.uselexora.mobile.ui

import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import org.json.JSONObject

private enum class ServicePage { Connect, Manage, Details, Rename, Remove, Add }

@Composable
internal fun ServiceSwitcher(state: MobileUiState, onAction: (MobileAction, JSONObject?) -> Unit, close: () -> Unit) {
    val devices = state.devices
    val current = devices.firstOrNull { it.selected }
    var page by remember(current?.id) { mutableStateOf(if (state.pairingPrompt is PairingPrompt.Manual) ServicePage.Add else ServicePage.Connect) }
    var managedId by remember { mutableStateOf<String?>(null) }
    var removed by remember { mutableStateOf<String?>(null) }
    val managed = devices.firstOrNull { it.id == managedId }
    fun details(device: MobileDeviceItem) { managedId = device.id; page = ServicePage.Details }
    fun back() {
        page = when (page) {
            ServicePage.Remove, ServicePage.Rename -> ServicePage.Details
            ServicePage.Details -> if (devices.size > 1) ServicePage.Manage else ServicePage.Connect
            else -> ServicePage.Connect
        }
    }
    fun act(action: MobileAction, device: MobileDeviceItem? = null) {
        if (action != MobileAction.ShowRelay && action != MobileAction.PairWithPin) close()
        onAction(action, device?.let { JSONObject().put("id", it.id) })
    }
    val prompt = state.pairingPrompt
    if (prompt != null) {
        key(prompt) {
            PairingDialog(prompt, dismiss = { onAction(MobileAction.ClosePairing, null); close() }) { onAction(MobileAction.ClosePairing, null) }
        }
        return
    }
    if (current != null && current.id == state.relayDeviceId) {
        val payload = JSONObject().put("id", current.id)
        RelaySettings(current, state, enable = { onAction(MobileAction.EnableRelay, payload) },
            changed = { onAction(MobileAction.RelayChanged, payload) }, back = { state.relayDeviceId = null },
            dismiss = { state.relayDeviceId = null; close() })
        return
    }
    val title = when (page) {
        ServicePage.Connect -> mobileText(R.string.label_connect_service)
        ServicePage.Add -> mobileText(R.string.service_add)
        ServicePage.Manage -> mobileText(R.string.label_manage_services)
        ServicePage.Details -> managed?.label
        ServicePage.Rename -> mobileText(R.string.mobile_rename)
        ServicePage.Remove -> mobileText(if (managed?.selected == true) R.string.service_remove else R.string.service_remove_phone)
    }
    fun connect() {
        when (current?.recovery(state)) {
            ServiceRecovery.Relay -> act(MobileAction.ShowRelay, current)
            ServiceRecovery.Scan -> act(MobileAction.ScanDevice)
            ServiceRecovery.Reconnect -> act(MobileAction.SelectDevice, current)
            null -> Unit
        }
    }
    ServiceSheet(title.orEmpty(), close, if (page == ServicePage.Connect) null else ::back, page = page,
        action = {
            if (page == ServicePage.Connect && devices.isNotEmpty()) {
                IconButton(onClick = {
                    if (devices.size == 1) details(devices.single()) else page = ServicePage.Manage
                }, modifier = Modifier.testTag("manage-services")) {
                    Icon(Icons.Outlined.Settings, mobileText(R.string.label_manage_services), Modifier.size(26.dp))
                }
            }
        }) {
        when {
            page == ServicePage.Connect -> ConnectionPage(state, removed, add = { page = ServicePage.Add },
                resume = { act(MobileAction.ResumePairing) }, relay = { act(MobileAction.ShowRelay, current) },
                connect = ::connect, select = { act(MobileAction.SelectDevice, it) })
            page == ServicePage.Add -> AddService(scan = { act(MobileAction.ScanDevice) }, pin = { act(MobileAction.PairWithPin) })
            page == ServicePage.Manage -> ServiceList(devices, state.connectionPhase, ::details)
            managed == null -> LaunchedEffect(Unit) { page = ServicePage.Connect }
            page == ServicePage.Rename -> RenameService(managed, ::back) { name ->
                onAction(MobileAction.RenameDevice, JSONObject().put("id", managed.id).put("name", name))
                back()
            }
            page == ServicePage.Remove -> RemoveService(managed, ::back) { revoke ->
                if (managed.selected) close()
                onAction(MobileAction.RemoveDevice, JSONObject().put("id", managed.id).put("selected", managed.selected).put("revoke", revoke))
                if (!managed.selected && state.devices.none { it.id == managed.id }) {
                    removed = managed.label
                    page = ServicePage.Connect
                }
            }
            else -> ServiceDetails(managed, state, rename = { page = ServicePage.Rename }, remove = { page = ServicePage.Remove },
                disconnect = { onAction(MobileAction.Disconnect, JSONObject().put("id", managed.id)) }, connect = ::connect)
        }
    }
}

@Composable
private fun ConnectionPage(
    state: MobileUiState, removed: String?, add: () -> Unit, resume: () -> Unit, relay: () -> Unit,
    connect: () -> Unit, select: (MobileDeviceItem) -> Unit,
) {
    val devices = state.devices
    val current = devices.firstOrNull { it.selected }
    if (current != null) {
        val failure = state.serviceAttention
        val recovery = current.recovery(state)
        Column(Modifier.testTag("service-${current.id}").semantics { selected = true }, verticalArrangement = Arrangement.spacedBy(10.dp)) {
            ConnectionRoute(current, current.status(state.connectionPhase))
            if (current.hasDuplicateName(devices)) ServiceAddress(current)
            if (recovery != null) {
                failure?.let { Text(it.connectionMessage(), color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium) }
                if (recovery != ServiceRecovery.Relay) {
                    Button(onClick = connect, shape = rememberMobileDialogSkin().buttonShape,
                        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("connect-service-${current.id}")) {
                        Text(mobileText(failure?.scanLabel ?: R.string.service_reconnect))
                    }
                }
            }
        }
        ServiceCard { RelayEntry(current, failure, relay) }
    }
    if (state.hasPendingPairing) ServiceCard {
        SettingsRow(mobileText(R.string.pairing_resume), Icons.Outlined.Link, tag = "resume-pairing", divider = false, action = resume)
    }
    val others = devices.filterNot { it.selected }
    if (others.isNotEmpty()) Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (current != null) Text(mobileText(R.string.service_others), Modifier.padding(start = 12.dp).semantics { heading() },
            style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
        ServiceCard {
            others.forEachIndexed { index, device ->
                if (index > 0) HorizontalDivider(Modifier.padding(horizontal = 16.dp))
                ServiceChoice(device, device.hasDuplicateName(devices), current != null) { select(device) }
            }
        }
    }
    removed?.let { Text(mobileText(R.string.service_removed, it), Modifier.semantics { liveRegion = LiveRegionMode.Polite }, style = MaterialTheme.typography.bodyMedium) }
    if (devices.isEmpty()) Text(mobileText(R.string.service_welcome), Modifier.fillMaxWidth().padding(vertical = 10.dp),
        textAlign = TextAlign.Center, color = MaterialTheme.colorScheme.onSurfaceVariant)
    ServiceCard {
        Column(Modifier.fillMaxWidth().testTag("add-service").clickable(role = Role.Button, onClick = add)
            .padding(horizontal = 12.dp, vertical = 12.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Icon(Icons.Outlined.Add, null, tint = MaterialTheme.colorScheme.primary)
                Text(mobileText(R.string.service_add), color = MaterialTheme.colorScheme.primary, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
            }
            Text(mobileText(R.string.service_add_hint), style = MaterialTheme.typography.bodyMedium, textAlign = TextAlign.Center, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

internal fun MobileDeviceItem.hasDuplicateName(devices: List<MobileDeviceItem>) = devices.any { it.id != id && it.label == label }

@Composable
internal fun ServiceAddress(device: MobileDeviceItem) {
    Text(device.address ?: mobileText(R.string.service_relay_only), style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
}

@Composable
private fun ServiceChoice(device: MobileDeviceItem, duplicate: Boolean, switching: Boolean, connect: () -> Unit) {
    val description = mobileText(if (switching) R.string.service_switch_named else R.string.service_connect_named, device.label)
    val colors = MaterialTheme.colorScheme
    Row(Modifier.fillMaxWidth().testTag("service-${device.id}").semantics { selected = false }.padding(horizontal = 12.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        ServiceBadge(30.dp)
        Column(Modifier.weight(1f)) {
            Text(device.label, style = MaterialTheme.typography.titleMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
            if (duplicate) ServiceAddress(device)
        }
        val shape = rememberMobileDialogSkin().badgeShape
        Box(Modifier.testTag("connect-service-${device.id}").clip(shape).semantics { contentDescription = description }
            .clickable(role = Role.Button, onClick = connect).sizeIn(minWidth = 48.dp, minHeight = 48.dp), contentAlignment = Alignment.Center) {
            Text(mobileText(if (switching) R.string.service_switch else R.string.service_connect),
                Modifier.border(1.dp, colors.primary, shape).padding(horizontal = 16.dp, vertical = 6.dp),
                style = MaterialTheme.typography.labelLarge, color = colors.primary)
        }
    }
}

@Composable
private fun AddService(scan: () -> Unit, pin: () -> Unit) {
    ServiceBanner { muted, _ ->
        Row(Modifier.fillMaxWidth().padding(vertical = 10.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(14.dp)) {
            ServiceIcon(Modifier.size(36.dp))
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(mobileText(R.string.service_desktop_open), style = MaterialTheme.typography.bodyMedium)
                Text(mobileText(R.string.service_desktop_path), style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                Text(mobileText(R.string.service_scan_desktop_code), style = MaterialTheme.typography.bodyMedium, color = muted)
            }
        }
    }
    val shape = rememberMobileDialogSkin().buttonShape
    val button = Modifier.fillMaxWidth().heightIn(min = 52.dp)
    Button(onClick = scan, modifier = button.testTag("scan-service"), shape = shape) {
        Icon(Icons.Outlined.QrCodeScanner, null); Spacer(Modifier.width(10.dp)); Text(mobileText(R.string.label_scan_to_connect))
    }
    OutlinedButton(onClick = pin, modifier = button.testTag("pair-with-pin"), shape = shape) {
        Icon(Icons.Outlined.Dialpad, null); Spacer(Modifier.width(10.dp)); Text(mobileText(R.string.pin_pair))
    }
}
