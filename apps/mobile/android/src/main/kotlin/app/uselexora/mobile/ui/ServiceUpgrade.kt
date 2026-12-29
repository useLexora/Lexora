package app.uselexora.mobile.ui

import android.content.Context
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Computer
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import androidx.core.content.edit
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.protocol.NewTaskDefaults

internal data class ServiceUpgrade(val key: String, val message: Int) {
    fun acknowledge(context: Context) {
        context.getSharedPreferences("service-upgrades", Context.MODE_PRIVATE).edit { putBoolean(key, true) }
    }
}

internal fun serviceUpgrade(context: Context, serviceId: String, supports: (String) -> Boolean): ServiceUpgrade? {
    val issue = when {
        !supports("workbench.listTasks") -> ServiceUpgrade("workbench:$serviceId", R.string.update_service_workbench)
        supports("chat.submitInput") && !supports(NewTaskDefaults.METHOD) -> ServiceUpgrade("defaults:$serviceId", R.string.update_service_defaults)
        else -> return null
    }
    return issue.takeUnless { context.getSharedPreferences("service-upgrades", Context.MODE_PRIVATE).getBoolean(it.key, false) }
}

@Composable
internal fun ServiceUpgradeDialog(upgrade: ServiceUpgrade, label: String, onDismiss: () -> Unit) {
    val context = LocalContext.current
    var help by remember(upgrade) { mutableStateOf(false) }
    fun close() {
        upgrade.acknowledge(context)
        onDismiss()
    }
    SkinnedAlertDialog(
        onDismissRequest = ::close, onClose = ::close, icon = Icons.Outlined.Computer,
        title = mobileText(if (help) R.string.update_service_help else R.string.update_service_title), subtitle = label,
        dismissLabel = if (help) null else mobileText(R.string.update_continue), dismissTag = "service-update-continue",
        confirmLabel = mobileText(if (help) R.string.review_close else R.string.update_service_help), confirmTag = "service-update-help",
        onConfirm = { if (help) close() else help = true },
    ) {
        Text(mobileText(if (help) R.string.update_service_steps else upgrade.message))
    }
}
