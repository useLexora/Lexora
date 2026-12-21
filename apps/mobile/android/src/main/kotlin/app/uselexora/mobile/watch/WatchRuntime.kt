package app.uselexora.mobile.watch

import android.content.Context
import android.net.ConnectivityManager
import android.os.Handler
import android.os.Looper
import app.uselexora.mobile.MobileApplication
import app.uselexora.mobile.network.ProductClient
import app.uselexora.mobile.notifications.MobileNotifier
import app.uselexora.mobile.notifications.NotificationLedger
import app.uselexora.mobile.notifications.NotificationPolicy
import app.uselexora.mobile.notifications.NotificationSettings
import app.uselexora.mobile.notifications.TaskNotificationPolicy
import app.uselexora.mobile.notifications.TaskNotificationState
import app.uselexora.mobile.protocol.ConversationTarget
import app.uselexora.mobile.protocol.ProductProjection
import app.uselexora.mobile.protocol.ProductSubscription
import app.uselexora.mobile.session.MobileConnectionSession
import java.time.Instant
import java.time.ZoneId
import java.util.concurrent.Executors

internal class WatchRuntime private constructor(context: MobileApplication) {
    private val settings = NotificationSettings(context)
    private val ledger = NotificationLedger(context)
    private val notifier = MobileNotifier(context)
    private val handler = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    private val schemas = MobileApplication.schemas(context)
    private val connection = context.connection
    private var backgroundFeed: ProductSubscription? = null
    private var suppressed: ConversationTarget? = null

    private val session = MobileConnectionSession(
        connection, schemas, context.getSystemService(ConnectivityManager::class.java), handler,
        enabled = { display.watching && settings.read().watchEnabled },
        topic = { TOPIC },
        work = { operation -> worker.execute { operation() } },
        onUi = { operation -> handler.post { operation() } },
        released = {
            backgroundFeed?.close(); backgroundFeed = null
            display.reportBackground(WatchStatus.Offline())
        },
        connected = { client, identity -> onBackgroundConnected(client, identity.partition) },
        metadataChanged = ::reportConnected,
        allowHandoff = { settings.read().watchEnabled },
        status = { phase, _ -> display.reportBackground(WatchStatus.Offline(phase)) },
        synchronization = {}, projection = { _, _, _ -> },
    )

    fun resume() {
        if (!settings.read().watchEnabled) { pause(); return }
        notifier.ensureChannels()
        display.useBackground(true)
        if (!connection.hasSavedIdentity()) {
            notifier.clearAll()
            display.reportBackground(WatchStatus.Offline())
            return
        }
        session.start()
    }

    fun pause() {
        display.useBackground(false)
        session.stop()
    }

    fun suppress(target: ConversationTarget?) { suppressed = target }

    private fun onBackgroundConnected(current: ProductClient, owner: String) {
        val generation = session.generation
        backgroundFeed = subscribe(current, owner) { session.generation == generation && session.client === current && display.watching }
        reportConnected()
    }

    private fun reportConnected() {
        display.reportBackground(if (backgroundFeed == null) WatchStatus.Unsupported else
            WatchStatus.Connected(connection.savedDevices().firstOrNull { it.selected }?.name))
    }

    fun subscribe(current: ProductClient, owner: String, isCurrent: () -> Boolean): ProductSubscription? {
        if (!current.supports(CAPABILITY)) { notifier.clearAll(); return null }
        notifier.clearOtherOwners(owner)
        notifier.ensureChannels()
        val view = ProductProjection()
        fun publish(snapshot: Boolean) {
            val items = view.view().map(TaskNotificationState::from)
            handler.post {
                if (isCurrent() && current.isConnected && current.identity?.partition == owner) {
                    val now = runCatching { current.serverNow() }.getOrNull() ?: return@post
                    project(owner, items, snapshot, now)
                }
            }
        }
        return ProductSubscription(current, schemas,
            snapshot = { topic, items -> view.snapshot(topic, items); publish(true) },
            changes = { topic, changes -> view.apply(topic, changes); publish(false) },
            state = {}).also { it.subscribe(TOPIC) }
    }

    private fun project(owner: String, items: List<TaskNotificationState>, snapshot: Boolean, now: Instant) {
        val options = settings.read()
        val preferences = options.preferences()
        val quiet = NotificationPolicy.isQuiet(preferences, NotificationPolicy.minutesOfDay(System.currentTimeMillis(), ZoneId.systemDefault()))
        val update = TaskNotificationPolicy.evaluate(ledger.read(owner), items, snapshot, preferences, quiet,
            settings.mutedConversationIds(owner), if (display.watching) null else suppressed, now) { ledger.previouslyNotified(owner, it) }
        ledger.save(owner, update.next)
        update.retract.forEach { notifier.retract(owner, it) }
        if (snapshot) notifier.reconcile(owner, update.retain)
        for (item in update.show) notifier.show(owner, item, options, update.silent, now)
    }

    companion object {
        val display = WatchConnectionDisplay()
        private const val TOPIC = "taskAttention"
        private const val CAPABILITY = "attention.list"
        @Volatile private var shared: WatchRuntime? = null

        fun shared(context: Context): WatchRuntime = shared ?: synchronized(this) {
            shared ?: WatchRuntime(context.applicationContext as MobileApplication).also { shared = it }
        }

        fun existing(): WatchRuntime? = shared
    }
}
