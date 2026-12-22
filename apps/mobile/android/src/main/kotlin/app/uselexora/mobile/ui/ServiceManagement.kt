package app.uselexora.mobile.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.session.MobileConnectionPhase

@Composable
internal fun ServiceList(devices: List<MobileDeviceItem>, phase: MobileConnectionPhase, details: (MobileDeviceItem) -> Unit) {
    val colors = MaterialTheme.colorScheme
    ServiceCard {
        devices.forEachIndexed { index, device ->
            if (index > 0) HorizontalDivider(Modifier.padding(horizontal = 16.dp))
            Row(Modifier.fillMaxWidth().testTag("service-details-${device.id}").clickable(role = Role.Button) { details(device) }
                .padding(horizontal = 14.dp, vertical = 14.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                ServiceBadge()
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    Text(device.label, style = MaterialTheme.typography.titleMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    val status = mobileText(device.status(phase))
                    Text(if (device.selected && !device.connected) mobileText(R.string.service_current_status, status) else status,
                        style = MaterialTheme.typography.bodyMedium, color = if (device.connected) colors.secondary else colors.onSurfaceVariant)
                    if (device.hasDuplicateName(devices)) ServiceAddress(device)
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(mobileText(R.string.service_details), style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant)
                    Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null, tint = colors.onSurfaceVariant)
                }
            }
        }
    }
}

@Composable
internal fun ServiceDetails(
    device: MobileDeviceItem, state: MobileUiState, rename: () -> Unit, remove: () -> Unit,
    disconnect: () -> Unit, connect: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val status = device.status(state.connectionPhase)
    val current = state.devices.firstOrNull { it.selected }
    val recovery = device.recovery(state)
    ServiceBanner { muted, success ->
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(14.dp)) {
            ServiceBadge(38.dp)
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(mobileText(status), style = MaterialTheme.typography.titleMedium, color = if (device.connected) success else LocalContentColor.current)
                if (!device.selected && current != null) Text(mobileText(if (current.connected) R.string.service_still_connected else R.string.service_current_name, current.label),
                    style = MaterialTheme.typography.bodyMedium, color = muted)
                if (device.selected || device.hasDuplicateName(state.devices)) {
                    val address = when {
                        device.address == null -> mobileText(R.string.service_relay_only)
                        device.connected && device.usingRelay -> mobileText(R.string.service_direct_address, device.address)
                        else -> device.address
                    }
                    SelectionContainer { Text(address, style = MaterialTheme.typography.bodyMedium, color = muted) }
                }
            }
        }
    }
    ServiceCard {
        SettingsRow(mobileText(R.string.mobile_rename), Icons.Outlined.Edit, tag = "rename-service", divider = device.connected || recovery != null, action = rename)
        if (device.connected) SettingsRow(mobileText(R.string.label_disconnect), Icons.Outlined.LinkOff, mobileText(R.string.service_disconnect_hint),
            kind = SettingsRowKind.Action, tag = "disconnect-service", divider = false, action = disconnect)
        else if (recovery != null) {
            val relay = recovery == ServiceRecovery.Relay
            val label = if (relay) R.string.relay_manage else state.serviceAttention?.scanLabel ?: R.string.service_reconnect
            val hint = state.serviceAttention?.connectionMessage() ?: mobileText(if (relay) R.string.relay_enable_required else R.string.service_reconnect_hint)
            SettingsRow(mobileText(label), if (relay) Icons.Outlined.Cloud else Icons.Outlined.Link, hint,
                kind = SettingsRowKind.Action, tag = "connect-service-${device.id}", divider = false, tint = colors.primary, action = connect)
        }
    }
    ServiceCard {
        SettingsRow(mobileText(if (device.selected) R.string.service_remove else R.string.service_remove_phone), Icons.Outlined.RemoveCircleOutline,
            mobileText(if (device.selected) R.string.service_remove_hint else R.string.service_remove_phone_hint),
            tag = "remove-service", divider = false, tint = colors.error, action = remove)
    }
}

@Composable
internal fun RenameService(device: MobileDeviceItem, cancel: () -> Unit, save: (String) -> Unit) {
    var name by remember(device.id) { mutableStateOf(device.label) }
    OutlinedTextField(name, { if (it.length <= 80 && it.none(Char::isISOControl)) name = it },
        modifier = Modifier.fillMaxWidth().testTag("service-name-input"), singleLine = true,
        label = { Text(mobileText(R.string.mobile_service_name)) })
    SkinnedPrimaryButton(mobileText(R.string.save_file), { save(name.trim()) }, Modifier.fillMaxWidth().testTag("service-save"),
        enabled = name.isNotBlank() && name.trim() != device.label)
    SkinnedTextButton(mobileText(R.string.label_cancel), cancel, Modifier.fillMaxWidth())
}

private enum class Removal { Local, Revoke }

@Composable
internal fun RemoveService(device: MobileDeviceItem, cancel: () -> Unit, remove: (Boolean) -> Unit) {
    var choice by remember(device.id, device.selected) { mutableStateOf<Removal?>(if (device.selected) null else Removal.Local) }
    Row(Modifier.padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        ServiceBadge()
        Text(device.label, style = MaterialTheme.typography.titleMedium)
    }
    Text(mobileText(R.string.service_remove_impact), Modifier.padding(horizontal = 12.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
    if (device.selected) ServiceCard {
        Column(Modifier.selectableGroup()) {
            for (option in Removal.entries) {
                val revoke = option == Removal.Revoke
                Row(Modifier.fillMaxWidth().testTag(if (revoke) "remove-revoke" else "remove-local")
                    .selectable(choice == option, role = Role.RadioButton) { choice = option }.padding(14.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    RadioButton(choice == option, onClick = null)
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(mobileText(if (revoke) R.string.service_revoke else R.string.service_local), style = MaterialTheme.typography.titleMedium)
                        Text(mobileText(if (revoke) R.string.service_revoke_hint else R.string.service_local_hint),
                            style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }
        }
    } else ServiceCard {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(mobileText(R.string.service_no_revoke), style = MaterialTheme.typography.titleMedium)
            Text(mobileText(R.string.service_other_revoke_hint, device.label), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
    val confirm = when (choice) {
        null -> R.string.service_remove_confirm
        Removal.Local -> R.string.service_local
        Removal.Revoke -> R.string.service_revoke_confirm
    }
    Button(enabled = choice != null, onClick = { remove(choice == Removal.Revoke) }, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("confirm-remove"),
        shape = rememberMobileDialogSkin().buttonShape, colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error, contentColor = MaterialTheme.colorScheme.onError)) {
        Text(mobileText(confirm))
    }
    SkinnedTextButton(mobileText(R.string.label_cancel), cancel, Modifier.fillMaxWidth().testTag("cancel-remove"))
}
