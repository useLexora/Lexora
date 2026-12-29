package app.uselexora.mobile.update

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.os.IBinder
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import app.uselexora.mobile.MobileApplication
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.notifications.MobileNotifier
import app.uselexora.mobile.ui.MainActivity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

class AppUpdateService : Service() {
    private val updates get() = (application as MobileApplication).updates
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val notifier by lazy { MobileNotifier(this) }
    private var running: UpdateSource? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val transfer = updates.transfer
        val release = updates.release
        if (transfer == null || release == null) {
            stopSelf(startId)
            return START_NOT_STICKY
        }
        if (running === transfer) return START_NOT_STICKY
        running = transfer
        scope.launch {
            var temp: File? = null
            try {
                getSystemService(NotificationManager::class.java).createNotificationChannel(
                    NotificationChannel(CHANNEL, mobileText(R.string.update_channel), NotificationManager.IMPORTANCE_LOW))
                startForeground(PROGRESS_ID, notification(release, 0))
                withContext(Dispatchers.IO) {
                    val file = updates.temporaryPackage()
                    temp = file
                    var sentAt = 0L
                    transfer.download(release, file) { bytes ->
                        val next = (bytes * 100 / release.size).toInt()
                        val now = SystemClock.elapsedRealtime()
                        if (now - sentAt >= 350L || bytes == release.size) {
                            sentAt = now
                            scope.launch {
                                if (updates.transfer === transfer) {
                                    updates.progress(bytes)
                                    runCatching { notifier.post(PROGRESS_ID, notification(release, next)) }
                                }
                            }
                        }
                    }
                    updates.packages.verify(release, file)
                }
                if (updates.transfer !== transfer) return@launch
                if (!requireNotNull(temp).renameTo(updates.packages.file(release))) throw java.io.IOException()
                updates.finish(UpdateStatus.Ready)
            } catch (error: Exception) {
                if (updates.transfer !== transfer) return@launch
                updates.finish(if (error is InvalidUpdate) UpdateStatus.Invalid else UpdateStatus.DownloadFailed)
            } finally {
                temp?.delete()
                if (running === transfer) {
                    running = null
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    stopSelf(startId)
                }
            }
            if (!updates.visible || !(application as MobileApplication).inForeground) {
                runCatching { notifier.post(RESULT_ID, notification(release, null)) }
            }
        }
        return START_NOT_STICKY
    }

    private fun notification(release: AndroidRelease, percent: Int?) = NotificationCompat.Builder(this, CHANNEL)
        .setSmallIcon(R.drawable.ic_notification)
        .setContentTitle("Lexora ${release.versionName}")
        .setContentText(mobileText(when {
            percent == 100 -> R.string.download_verifying
            percent != null -> R.string.update_downloading
            updates.status == UpdateStatus.Ready -> R.string.update_ready
            else -> R.string.download_failed
        }))
        .setContentIntent(PendingIntent.getActivity(this, PROGRESS_ID,
            Intent(this, MainActivity::class.java).setAction(OPEN).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT))
        .setOngoing(percent != null).setAutoCancel(percent == null).setOnlyAlertOnce(true)
        .apply { if (percent != null) setProgress(100, percent, false) }
        .build()

    override fun onTimeout(startId: Int, fgsType: Int) { stopSelf(startId) }

    override fun onDestroy() {
        running?.let {
            it.cancel()
            if (updates.transfer === it) updates.finish(UpdateStatus.DownloadFailed)
        }
        scope.cancel()
        super.onDestroy()
    }

    companion object {
        const val OPEN = "app.uselexora.mobile.SHOW_APP_UPDATE"
        private const val CHANNEL = "app-updates"
        private const val PROGRESS_ID = 0x2A10
        internal const val RESULT_ID = 0x2A11
    }
}
