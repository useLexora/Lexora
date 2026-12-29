package app.uselexora.mobile

import android.app.Activity
import android.app.Application
import android.content.Context
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import app.uselexora.mobile.i18n.MobileStrings
import app.uselexora.mobile.network.MobileConnection
import app.uselexora.mobile.notifications.NotificationSettings
import app.uselexora.mobile.preview.PreviewActivity
import app.uselexora.mobile.protocol.ProtocolSchemas
import app.uselexora.mobile.ui.MobileAppearance
import app.uselexora.mobile.update.AppUpdates
import app.uselexora.mobile.watch.MobileWatchService
import app.uselexora.mobile.watch.WatchRuntime
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONObject

class MobileApplication : Application() {
    internal val updates by lazy { AppUpdates(this) }
    internal val connection by lazy { MobileConnection(this, schemas(this), BuildConfig.VERSION_NAME) }
    internal val inForeground get() = startedActivities > 0
    private val handler = Handler(Looper.getMainLooper())
    private var startedActivities = 0
    private val previewTask = MutableStateFlow<Int?>(null)
    internal val visiblePreviewTask = previewTask.asStateFlow()
    private val resumeWatch = Runnable {
        if (!NotificationSettings(this).read().watchEnabled) {
            MobileWatchService.suspendForUi(this)
            return@Runnable
        }
        MobileWatchService.ensureRunning(this, connect = true)
    }

    override fun onCreate() {
        super.onCreate()
        MobileStrings.initialize(this)
        if (android.os.Process.myUid() == applicationInfo.uid) {
            MobileAppearance.load(this)
            registerActivityLifecycleCallbacks(Foreground())
        }
    }

    private inner class Foreground : Application.ActivityLifecycleCallbacks {
        override fun onActivityStarted(activity: Activity) {
            if (activity is PreviewActivity) previewTask.value = activity.taskId
            handler.removeCallbacks(resumeWatch)
            startedActivities++
            if (startedActivities != 1) return
            WatchRuntime.existing()?.pause()
            MobileWatchService.ensureRunning(this@MobileApplication, connect = false)
        }

        override fun onActivityStopped(activity: Activity) {
            if (activity is PreviewActivity && previewTask.value == activity.taskId) previewTask.value = null
            startedActivities = (startedActivities - 1).coerceAtLeast(0)
            if (startedActivities != 0) return
            handler.removeCallbacks(resumeWatch)
            handler.postDelayed(resumeWatch, WATCH_HANDOFF_DELAY_MS)
        }

        override fun onActivityCreated(activity: Activity, state: Bundle?) {}
        override fun onActivityResumed(activity: Activity) {}
        override fun onActivityPaused(activity: Activity) {}
        override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) {}
        override fun onActivityDestroyed(activity: Activity) {}
    }

    companion object {
        private const val WATCH_HANDOFF_DELAY_MS = 400L
        @Volatile private var cached: ProtocolSchemas? = null

        fun schemas(context: Context): ProtocolSchemas = cached ?: synchronized(this) {
            cached ?: ProtocolSchemas(JSONObject(context.applicationContext.assets.open("protocol-schema.json")
                .bufferedReader().use { it.readText() })).also { cached = it }
        }
    }
}
