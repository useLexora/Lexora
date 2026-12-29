package app.uselexora.mobile.ui

import android.text.format.Formatter
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.SystemUpdate
import androidx.compose.material.icons.outlined.Update
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.withResumed
import app.uselexora.mobile.BuildConfig
import app.uselexora.mobile.MobileApplication
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.update.AppUpdates
import app.uselexora.mobile.update.UpdateStatus

@Composable
internal fun appUpdates() = (LocalContext.current.applicationContext as MobileApplication).updates

@Composable
internal fun UpdateSettings(updates: AppUpdates = appUpdates()) {
    DisposableEffect(updates) { onDispose(updates::leaveSettings) }
    val status = updates.status
    val detail = when (status) {
        UpdateStatus.Checking -> mobileText(R.string.update_checking)
        UpdateStatus.Current -> mobileText(R.string.update_current)
        UpdateStatus.CheckFailed -> mobileText(R.string.update_check_failed)
        UpdateStatus.Downloading -> mobileText(R.string.update_downloading)
        UpdateStatus.Ready -> null
        UpdateStatus.DownloadFailed, UpdateStatus.Invalid -> mobileText(R.string.download_failed)
        UpdateStatus.Available -> updates.release?.versionName
        UpdateStatus.Idle -> null
    }
    if (status == UpdateStatus.Ready) SettingsRow(mobileText(R.string.update_install), Icons.Outlined.SystemUpdate,
        updates.release?.versionName, kind = SettingsRowKind.Action, tag = "install-update", action = updates::open)
    SettingsRow(mobileText(R.string.update_check), Icons.Outlined.SystemUpdate, detail,
        kind = SettingsRowKind.Action, enabled = status != UpdateStatus.Checking, tag = "check-update", divider = updates.supported) {
        updates.check(fromSettings = true)
    }
    if (updates.supported) SettingsSwitchRow(mobileText(R.string.update_auto), null, Icons.Outlined.Update,
        updates.preferences.automatic, tag = "automatic-updates", divider = false, onChange = updates.preferences::enable)
}

@Composable
internal fun AppUpdateDialog(updates: AppUpdates) {
    val release = updates.release ?: return
    val context = LocalContext.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val links = LocalUriHandler.current
    val status = updates.status
    val downloading = status == UpdateStatus.Downloading
    val ready = status == UpdateStatus.Ready
    val failed = status == UpdateStatus.DownloadFailed || status == UpdateStatus.Invalid
    var installRequested by remember(release) { mutableStateOf(false) }
    var installing by remember(release) { mutableStateOf(false) }
    fun notice(id: Int) = Toast.makeText(context, mobileText(id), Toast.LENGTH_SHORT).show()
    fun close() = updates.dismiss()
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        if (ApkInstall.allowed(context)) installRequested = true else notice(R.string.install_permission_required)
    }
    DisposableEffect(lifecycle) {
        val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_PAUSE) installRequested = false }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }
    LaunchedEffect(ready, installRequested) {
        if (!ready || !installRequested) return@LaunchedEffect
        installing = true
        try {
            if (!updates.prepareInstall(release)) return@LaunchedEffect
            lifecycle.withResumed {
                if (installRequested && updates.visible) {
                    if (!ApkInstall.allowed(context)) permission.launch(ApkInstall.settings(context))
                    else {
                        context.startActivity(ApkInstall.intent(updates.packages.uri(release), release.fileName))
                        close()
                    }
                }
            }
        } catch (_: android.content.ActivityNotFoundException) { notice(R.string.update_install_failed) }
        catch (_: SecurityException) { notice(R.string.update_install_failed) }
        finally { installRequested = false; installing = false }
    }
    val title = when {
        downloading -> R.string.update_downloading
        ready -> R.string.update_ready
        failed -> R.string.download_failed
        else -> R.string.update_available
    }
    val primary = when {
        !updates.supported -> R.string.review_close
        downloading -> R.string.update_background
        installing -> R.string.download_verifying
        ready -> R.string.update_install
        failed -> R.string.label_retry
        else -> R.string.update_now
    }
    fun size(bytes: Long) = Formatter.formatShortFileSize(context, bytes).replace(' ', '\u00A0')
    SkinnedAlertDialog(
        onDismissRequest = ::close, onClose = ::close, title = mobileText(title),
        subtitle = if (downloading) "Lexora ${release.versionName}" else mobileText(R.string.update_version, BuildConfig.VERSION_NAME, release.versionName, size(release.size)),
        icon = Icons.Outlined.SystemUpdate,
        neutralLabel = if (!downloading && !failed && updates.supported) mobileText(R.string.update_skip) else null,
        neutralTag = "update-skip", onNeutral = { updates.dismiss(skip = true) },
        dismissLabel = if (!updates.supported) null else mobileText(when {
            downloading -> R.string.download_cancel
            failed -> R.string.review_close
            else -> R.string.update_later
        }),
        dismissTag = "update-dismiss", onDismiss = { if (downloading) updates.cancel() else close() },
        confirmLabel = mobileText(primary), confirmTag = "update-confirm", confirmEnabled = !installing,
        onConfirm = {
            if (downloading || !updates.supported) close()
            else {
                installRequested = true
                if (!ready) updates.download()
            }
        },
    ) {
        if (downloading) {
            val bytes = updates.downloaded
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text(if (bytes == release.size) mobileText(R.string.download_verifying) else mobileText(R.string.download_progress, size(bytes), size(release.size)), Modifier.weight(1f))
                Spacer(Modifier.width(8.dp))
                Text("${bytes * 100 / release.size}%")
            }
            LinearProgressIndicator(progress = { bytes.toFloat() / release.size },
                modifier = Modifier.fillMaxWidth().height(8.dp).testTag("update-progress"),
                trackColor = MaterialTheme.colorScheme.outlineVariant, gapSize = 0.dp, drawStopIndicator = {})
        } else {
            if (!updates.supported) Text(mobileText(R.string.update_official_only))
            if (failed) Text(mobileText(if (status == UpdateStatus.Invalid) R.string.update_invalid else R.string.update_download_error), color = MaterialTheme.colorScheme.error)
            TextButton(modifier = Modifier.testTag("update-changelog"), contentPadding = PaddingValues(horizontal = 0.dp), onClick = {
                try { links.openUri(release.changelog) } catch (_: IllegalArgumentException) { notice(R.string.mobile_could_not_open_link) }
            }) {
                Text(mobileText(R.string.update_changelog))
                Spacer(Modifier.width(6.dp))
                Icon(Icons.AutoMirrored.Outlined.OpenInNew, null, Modifier.size(16.dp))
            }
        }
    }
}
