package app.uselexora.mobile.session

import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.os.Handler
import android.os.Looper
import app.uselexora.mobile.network.MobileConnection
import app.uselexora.mobile.network.ProductClient
import app.uselexora.mobile.protocol.ProductIdentity
import app.uselexora.mobile.protocol.ProductResumePoint
import app.uselexora.mobile.protocol.SubscriptionProjection
import app.uselexora.mobile.protocol.ProductSubscription
import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.protocol.ProtocolSchemas
import org.json.JSONObject
import java.util.concurrent.FutureTask
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import kotlin.random.Random

enum class MobileConnectionPhase { Idle, Connecting, Retrying, Unavailable }

class MobileConnectionSession(
    private val connection: MobileConnection,
    private val schemas: ProtocolSchemas,
    private val connectivity: ConnectivityManager,
    private val handler: Handler,
    private val enabled: () -> Boolean,
    private val topic: () -> String,
    private val work: (() -> Unit) -> Unit,
    private val onUi: (() -> Unit) -> Unit,
    private val released: () -> Unit,
    private val connected: (ProductClient, ProductIdentity) -> Unit,
    private val status: (MobileConnectionPhase, MobileOperationFailure?) -> Unit,
    private val synchronization: (String) -> Unit,
    private val projection: (String, List<JSONObject>, Long) -> Unit,
    private val synchronizationFailure: (Exception) -> Unit = {},
    private val allowHandoff: () -> Boolean = { false },
    private val metadataChanged: () -> Unit = {},
) {
    @Volatile var client: ProductClient? = null
        private set
    var subscription: ProductSubscription? = null
        private set
    val isSynchronized: Boolean get() = client?.isConnected == true && subscription?.isSynchronized == true
    @Volatile var generation = 0L
        private set
    @Volatile var foreground = false
        private set
    var reconnectAllowed: Boolean
        get() = connection.reconnectAllowed
        set(value) { connection.reconnectAllowed = value }
    private var attempt: FutureTask<Unit>? = null
    private val publication = Handler(handler.looper)
    @Volatile private var closed = false
    private var reconnectRequested = false
    private var reconnectAttempts = 0
    private var observer: ConnectivityManager.NetworkCallback? = null
    private var observedNetwork: Network? = null
    private val retry = Runnable { requestReconnect() }
    private val snapshotSerials = AtomicLong()
    private var backgroundPoint: ProductResumePoint? = null
    private data class Update(val client: ProductClient, val generation: Long, val topic: String, val items: List<JSONObject>, val snapshotSerial: Long)
    private val pending = AtomicReference<Update?>()
    private val scheduled = AtomicBoolean(false)
    private val flushProjection = Runnable {
        scheduled.set(false)
        val update = pending.getAndSet(null)
        if (!closed && update != null && client === update.client && generation == update.generation && topic() == update.topic)
            projection(update.topic, update.items, update.snapshotSerial)
    }
    private fun networkChanges() = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            if (observer !== this) return
            val changed = observedNetwork != network
            observedNetwork = network
            if (changed) connection.networkChanged(network)
            if (changed && (client != null || attempt != null)) reset(preserveCheckpoint = true)
            requestReconnect()
        }
        override fun onLost(network: Network) {
            if (observer !== this || observedNetwork != network) return
            observedNetwork = null
            connection.networkChanged(null)
            if (foreground && reconnectAllowed && enabled()) {
                reset(preserveCheckpoint = true)
                if (connection.hasSavedIdentity()) status(MobileConnectionPhase.Retrying, null)
            }
        }
        override fun onLinkPropertiesChanged(network: Network, properties: LinkProperties) {
            if (observer === this && observedNetwork == network) requestReconnect()
        }
    }

    fun start(observeNetwork: Boolean = true) {
        if (closed) return
        foreground = true
        if (!observeNetwork) return
        if (observer == null) {
            observedNetwork = connectivity.activeNetwork
            observer = networkChanges().also { connectivity.registerDefaultNetworkCallback(it, handler) }
        }
        requestReconnect()
    }
    fun stop() {
        foreground = false
        observer?.let { connectivity.unregisterNetworkCallback(it) }
        observer = null
        observedNetwork = null
        reset(preserveCheckpoint = !closed, handoff = !closed && reconnectAllowed && allowHandoff())
        if (enabled() && reconnectAllowed) status(MobileConnectionPhase.Idle, null)
    }
    fun invalidate(): Long = reset(preserveCheckpoint = false)
    private fun reset(preserveCheckpoint: Boolean, handoff: Boolean = false): Long {
        backgroundPoint = if (preserveCheckpoint) backgroundPoint ?: subscription?.checkpoint?.copy(recordedAt = System.nanoTime()) else null
        generation++
        handler.removeCallbacks(retry)
        reconnectRequested = false
        attempt?.cancel(true)
        attempt = null
        released()
        subscription?.close(); subscription = null
        client?.let { connection.release(it, handoff) }
        client = null
        pending.set(null)
        return generation
    }
    fun disconnect() { reconnectAllowed = false; invalidate() }
    fun resume() { reconnectAllowed = true; requestReconnect() }
    fun requestReconnect() {
        if (!foreground || !enabled() || !reconnectAllowed || closed || client?.isConnected == true) return
        if (attempt != null) { reconnectRequested = true; return }
        if (client != null) reset(preserveCheckpoint = true)
        if (connection.hasSavedIdentity()) status(if (reconnectAttempts > 0) MobileConnectionPhase.Retrying else MobileConnectionPhase.Connecting, null)
        handler.removeCallbacks(retry)
        reconnectRequested = false
        val requestedGeneration = generation
        val network = observedNetwork
        val task = FutureTask {
            val result = runCatching { connection.connect(network) { generation == requestedGeneration } }
            if (Looper.myLooper() == publication.looper) finish(requestedGeneration, result)
            else publication.post { finish(requestedGeneration, result) }
            Unit
        }
        attempt = task
        work { task.run() }
    }
    private fun finish(requestedGeneration: Long, result: Result<ProductClient?>) {
        val candidate = result.getOrNull()
        if (closed || !foreground || requestedGeneration != generation) {
            candidate?.let { connection.release(it, false) }
            return
        }
        attempt = null
        val identity = candidate?.identity
        if (candidate != null && identity != null && candidate.isConnected) {
            attach(candidate, identity)
            return
        }
        candidate?.let { connection.release(it, false) }
        if (result.isSuccess && candidate == null) {
            status(MobileConnectionPhase.Idle, null)
            return
        }
        val failure = MobileOperationFailure.from(result.exceptionOrNull() ?: ProtocolFailure("SERVICE_UNREACHABLE"))
        val temporaryRelay = failure.code == "RELAY_UNAVAILABLE" || failure.code == "RELAY_RATE_LIMITED"
        if (failure.code != "SERVICE_UNREACHABLE" && !temporaryRelay) {
            if (failure.code != "RELAY_LOGIN_REQUIRED" && failure.code != "RELAY_FORBIDDEN") reconnectAllowed = false
            status(MobileConnectionPhase.Unavailable, failure)
            return
        }
        status(MobileConnectionPhase.Retrying, failure.takeIf { temporaryRelay })
        if (reconnectRequested && !temporaryRelay) requestReconnect()
        else {
            val delay = if (failure.code == "RELAY_RATE_LIMITED") 15000L else (1000L shl reconnectAttempts.coerceAtMost(4)).coerceAtMost(15000L)
            val jitter = if (temporaryRelay) Random.nextLong(delay / 10) else 0L
            reconnectAttempts++
            handler.postDelayed(retry, delay + jitter)
        }
    }
    private fun attach(candidate: ProductClient, identity: ProductIdentity) {
        val requestedGeneration = generation
        fun current() = client === candidate && generation == requestedGeneration
        val view = SubscriptionProjection(identity, snapshotSerials::incrementAndGet, publish = { topic, items, serial ->
            val update = Update(candidate, requestedGeneration, topic, items, serial)
            pending.updateAndGet { previous -> if (current()) update else previous }
            if (scheduled.compareAndSet(false, true)) handler.postDelayed(flushProjection, 16)
        })
        view.inherit(backgroundPoint)
        backgroundPoint = null
        client = candidate
        subscription = ProductSubscription(candidate, schemas, view,
            state = { state -> onUi { if (current()) synchronization(if (state == "RESYNC_REQUIRED") "UNSYNCHRONIZED" else state) } },
            failure = { error -> onUi { if (current()) synchronizationFailure(error) } })
        candidate.onMetadataChanged = { onUi { if (current() && candidate.isConnected) metadataChanged() } }
        candidate.onDisconnected = { onUi { if (current()) requestReconnect() } }
        reconnectAttempts = 0
        if (candidate.isConnected) connected(candidate, identity) else requestReconnect()
    }
    fun close() {
        if (closed) return
        closed = true
        stop()
        handler.removeCallbacks(flushProjection)
        scheduled.set(false)
    }
}
