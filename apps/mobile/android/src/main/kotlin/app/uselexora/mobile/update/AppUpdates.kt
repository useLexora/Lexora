package app.uselexora.mobile.update

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.ContextCompat
import androidx.core.content.edit
import app.uselexora.mobile.BuildConfig
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.util.concurrent.TimeUnit

internal enum class UpdateStatus { Idle, Checking, Current, CheckFailed, Available, Downloading, Ready, DownloadFailed, Invalid }

internal class UpdatePreferences(context: Context) {
    private val prefs = context.getSharedPreferences("app-updates", Context.MODE_PRIVATE)
    var automatic by mutableStateOf(prefs.getBoolean("automatic", true))
        private set

    fun enable(value: Boolean) {
        automatic = value
        prefs.edit { putBoolean("automatic", value) }
    }

    fun due(now: Long) = automatic && now - prefs.getLong("lastCheck", 0) !in 0 until TimeUnit.DAYS.toMillis(1)
    fun checked(now: Long) = prefs.edit { putLong("lastCheck", now) }
    fun saved() = prefs.getString("release", null)
    fun save(manifest: String?) = prefs.edit { putString("release", manifest) }

    fun shouldPrompt(code: Int, now: Long) = automatic &&
        (prefs.getInt("deferred", 0) != code || now >= prefs.getLong("remindAt", 0))

    fun defer(code: Int, skip: Boolean, now: Long) = prefs.edit {
        putInt("deferred", code)
        putLong("remindAt", if (skip) Long.MAX_VALUE else now + TimeUnit.DAYS.toMillis(3))
    }
}

internal class AppUpdates(private val context: Context, private val source: UpdateSource = UpdateSource()) {
    val preferences = UpdatePreferences(context)
    val packages = UpdatePackages(context)
    val supported = context.packageName == AndroidRelease.APPLICATION_ID
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    var release by mutableStateOf<AndroidRelease?>(null)
        private set
    var status by mutableStateOf(UpdateStatus.Idle)
        private set
    var downloaded by mutableLongStateOf(0L)
        private set
    var visible by mutableStateOf(false)
        private set
    var pending by mutableStateOf(false)
        private set
    private var manual = false
    private var restoredCleanup: Job? = null
    private var verified: AndroidRelease? = null
    var transfer: UpdateSource? = null
        private set

    private fun restore() {
        if (restoredCleanup != null) return
        val saved = preferences.saved()?.let { runCatching { AndroidRelease.parse(it, BuildConfig.VERSION_CODE) }.getOrNull() }
        release = saved
        if (saved != null) status = if (packages.file(saved).isFile) UpdateStatus.Ready else UpdateStatus.Available
        restoredCleanup = scope.launch(Dispatchers.IO) { packages.clean(saved) }
    }

    suspend fun temporaryPackage(): File {
        restoredCleanup?.join()
        return packages.temporary()
    }

    fun foreground() {
        if (!supported) return
        restore()
        if (visible || transfer != null) return
        val now = System.currentTimeMillis()
        if (preferences.due(now)) check(false)
        else if (status == UpdateStatus.Ready || status == UpdateStatus.Available) offer(now)
    }

    private fun offer(now: Long) {
        pending = release?.let { preferences.shouldPrompt(it.versionCode, now) } == true
    }

    fun check(fromSettings: Boolean) {
        if (transfer != null) {
            open()
            return
        }
        manual = manual || fromSettings
        if (status == UpdateStatus.Checking) return
        preferences.checked(System.currentTimeMillis())
        val previous = status
        status = UpdateStatus.Checking
        pending = false
        scope.launch {
            try {
                val (text, next) = withContext(Dispatchers.IO) {
                    val text = source.manifest()
                    val next = AndroidRelease.parse(text, BuildConfig.VERSION_CODE)
                    restoredCleanup?.join()
                    packages.clean(next)
                    text to next
                }
                preferences.save(text.takeIf { next != null })
                release = next
                status = when {
                    next == null -> UpdateStatus.Current
                    packages.file(next).isFile -> UpdateStatus.Ready
                    else -> UpdateStatus.Available
                }
                if (next != null && manual) open() else offer(System.currentTimeMillis())
            } catch (_: Exception) {
                status = if (manual && previous != UpdateStatus.Ready) UpdateStatus.CheckFailed else previous
                if (previous == UpdateStatus.Ready) {
                    if (manual) open() else offer(System.currentTimeMillis())
                }
            } finally { manual = false }
        }
    }

    fun leaveSettings() { manual = false }

    fun openTransfer() {
        if (!supported) return
        restore()
        if (status == UpdateStatus.Checking && release?.let { packages.file(it).isFile } == true) manual = true
        else if (status in setOf(UpdateStatus.Downloading, UpdateStatus.Ready, UpdateStatus.DownloadFailed, UpdateStatus.Invalid)) open()
    }

    fun open() {
        if (release == null || status == UpdateStatus.Checking || status == UpdateStatus.CheckFailed) return
        pending = false
        visible = true
        context.getSystemService(NotificationManager::class.java)?.cancel(AppUpdateService.RESULT_ID)
    }

    fun dismiss(skip: Boolean = false) {
        visible = false
        pending = false
        if (status != UpdateStatus.Downloading) release?.let { preferences.defer(it.versionCode, skip, System.currentTimeMillis()) }
    }

    fun download() {
        if (!supported || transfer != null || release == null || status !in setOf(UpdateStatus.Available, UpdateStatus.DownloadFailed, UpdateStatus.Invalid)) return
        transfer = UpdateSource()
        downloaded = 0L
        status = UpdateStatus.Downloading
        try { ContextCompat.startForegroundService(context, Intent(context, AppUpdateService::class.java)) }
        catch (_: Exception) { finish(UpdateStatus.DownloadFailed) }
    }

    fun progress(bytes: Long) { downloaded = bytes }

    fun cancel() {
        val active = transfer ?: return
        active.cancel()
        finish(UpdateStatus.Available)
        dismiss()
    }

    suspend fun prepareInstall(target: AndroidRelease): Boolean {
        if (!supported || release != target || status != UpdateStatus.Ready) return false
        val file = packages.file(target)
        val needsVerification = verified != target
        val valid = withContext(Dispatchers.IO) {
            try {
                if (needsVerification) packages.verify(target, file)
                file.isFile && file.length() == target.size
            } catch (_: Exception) { false }
        }
        if (target != release || !visible) return false
        if (valid) verified = target
        else {
            file.delete()
            finish(UpdateStatus.Invalid)
        }
        return valid
    }

    fun finish(result: UpdateStatus) {
        transfer = null
        verified = release.takeIf { result == UpdateStatus.Ready }
        status = result
        if (!visible && result == UpdateStatus.Ready) pending = true
    }
}
