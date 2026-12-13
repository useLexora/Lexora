package app.uselexora.mobile

import android.net.ConnectivityManager
import android.os.Handler
import android.os.Looper
import androidx.test.platform.app.InstrumentationRegistry
import app.uselexora.mobile.network.MobileConnection
import app.uselexora.mobile.network.ProductClient
import app.uselexora.mobile.protocol.ProtocolSchemas
import app.uselexora.mobile.session.MobileConnectionPhase
import app.uselexora.mobile.session.MobileConnectionSession
import app.uselexora.mobile.session.MobileOperationFailure
import app.uselexora.mobile.storage.SecretStore
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

class ConnectionSessionInstrumentedTest {
    @Test fun unpairedForegroundAndBackgroundRemainIdle() = withSession { session, _, work, current ->
        session.start(false)
        session.resume()
        work.removeFirst().invoke()
        assertEquals(MobileConnectionPhase.Idle to null, current())
        session.stop()
        session.requestReconnect()
        assertTrue("Background does not retry", work.isEmpty())
        assertEquals(MobileConnectionPhase.Idle to null, current())
    }

    @Test fun savedServiceOnlyShowsConnectingAfterAnAttemptStarts() = withSession { session, secrets, work, current ->
        secrets.write(savedCredential())
        session.start(false)
        session.stop()
        assertEquals(MobileConnectionPhase.Idle to null, current())
        assertTrue(work.isEmpty())
        session.start(false)
        session.requestReconnect()
        assertEquals(MobileConnectionPhase.Connecting to null, current())
    }

    @Test fun pausedRecoveryPreservesItsFailureAcrossLifecycleChanges() = withSession { session, secrets, work, current ->
        secrets.write(savedCredential().put("endpoint", "http://127.0.0.1:1"))
        session.start(false)
        session.requestReconnect()
        work.removeFirst().invoke()
        val failure = current()
        assertEquals(MobileConnectionPhase.Unavailable, failure.first)
        assertEquals("INVALID_ENDPOINT", failure.second?.code)
        session.stop()
        session.start(false)
        session.requestReconnect()
        assertEquals(failure, current())
        assertTrue("A permanent failure must not retry automatically", work.isEmpty())
    }

    @Test fun foregroundAndWatchShareAuthenticationWhileOptionalMetadataIsPending() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val schemas = MobileApplication.schemas(context)
        val secrets = SecretStore(context, "test-handoff-${UUID.randomUUID()}")
        val connection = MobileConnection(context, schemas, BuildConfig.VERSION_NAME, secrets)
        val executor = Executors.newSingleThreadExecutor()
        val main = Handler(Looper.getMainLooper())
        val metadata = CompletableFuture<SyntheticProductService.Call>()
        val secondProfile = CompletableFuture<SyntheticProductService.Call>()
        val renamed = CompletableFuture<String>()
        val unavailable = CompletableFuture<String?>()
        val connected = LinkedBlockingQueue<ProductClient>()
        var handoff = true
        fun session() = MobileConnectionSession(connection, schemas, context.getSystemService(ConnectivityManager::class.java), main,
            enabled = { true }, topic = { "taskAttention" }, work = { executor.execute(it) }, onUi = { main.post(it) },
            released = {}, connected = { client, _ -> connected.add(client) },
            status = { phase, error -> if (phase == MobileConnectionPhase.Unavailable) unavailable.complete(error?.code) },
            synchronization = {}, projection = { _, _, _ -> }, allowHandoff = { handoff },
            metadataChanged = { renamed.complete(connection.savedDevices().single().name) })
        val ui = session()
        val watch = session()
        fun activate(owner: MobileConnectionSession, previous: MobileConnectionSession? = null): ProductClient {
            instrumentation.runOnMainSync { previous?.stop(); owner.start(false); owner.requestReconnect() }
            return requireNotNull(connected.poll(6, TimeUnit.SECONDS)) { "Connection failed: ${unavailable.getNow(null)}" }
        }
        SyntheticProductService(schemas, listOf("service.info")) { call ->
            if (!metadata.complete(call)) secondProfile.complete(call)
        }.use { service ->
            try {
                secrets.write(service.credential())
                val initial = activate(ui)
                val pending = metadata.get(3, TimeUnit.SECONDS)
                assertSame(initial, activate(watch, ui))
                assertSame(initial, activate(ui, watch))
                assertEquals(1, service.connectionCount)
                pending.reply(JSONObject().put("name", "home"))
                assertEquals("home", renamed.get(4, TimeUnit.SECONDS))
                handoff = false
                instrumentation.runOnMainSync { ui.stop() }
                assertFalse(initial.isConnected)
                val fresh = activate(ui)
                assertNotSame(initial, fresh)
                assertEquals(2, service.connectionCount)
                service.revoked = true
                secondProfile.get(3, TimeUnit.SECONDS).disconnect()
                assertEquals("NOT_AUTHORIZED", unavailable.get(6, TimeUnit.SECONDS))
                assertFalse(fresh.isConnected)
                instrumentation.runOnMainSync { ui.stop(); watch.start(false); watch.requestReconnect() }
                assertFalse(watch.reconnectAllowed)
            } finally {
                instrumentation.runOnMainSync { ui.close(); watch.close() }
                executor.shutdownNow()
                secrets.clear()
            }
        }
    }

    @Test fun slowEndpointDoesNotDelayVerifiedFallbackOrReplaceIdentityOnFailure() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val schemas = MobileApplication.schemas(context)
        val secrets = SecretStore(context, "test-endpoints-${UUID.randomUUID()}")
        val connection = MobileConnection(context, schemas, BuildConfig.VERSION_NAME, secrets)
        SyntheticProductService(schemas, emptyList()) { error(it.method) }.use { service ->
            java.net.ServerSocket(0, 1, java.net.InetAddress.getByName("127.0.0.1")).use { stalled ->
                val first = "https://127.0.0.1:${stalled.localPort}"
                val saved = service.credential().put("endpoint", first).put("alternateEndpoint", service.endpoint)
                try {
                    secrets.write(saved)
                    val start = System.nanoTime()
                    val client = requireNotNull(connection.connect())
                    try {
                        val elapsed = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start)
                        println("Verified alternate endpoint in ${elapsed}ms")
                        assertTrue("Waited for stalled primary: ${elapsed}ms", elapsed < 4000)
                        assertEquals(service.endpoint, connection.description()!!.getString("endpoint"))
                        assertEquals(first, secrets.read()!!.getString("alternateEndpoint"))
                        connection.release(client, handoff = true)
                        secrets.write(saved.put("dataGeneration", "changed"))
                        val failure = runCatching { connection.connect() }.exceptionOrNull()!!
                        assertEquals("DATA_GENERATION_CHANGED", MobileOperationFailure.from(failure).code)
                        assertFalse(client.isConnected)
                        assertEquals(first, connection.description()!!.getString("endpoint"))
                    } finally { client.close() }
                } finally { secrets.clear() }
            }
        }
    }

    private fun savedCredential() = JSONObject().put("stage", "active").put("endpoint", "https://127.0.0.1:1")
        .put("serviceId", "synthetic-service").put("profileId", "synthetic-profile")
        .put("dataGeneration", "synthetic-generation").put("deviceId", "synthetic-device").put("credential", "synthetic")

    private fun withSession(test: (MobileConnectionSession, SecretStore, ArrayDeque<() -> Unit>, () -> Pair<MobileConnectionPhase, MobileOperationFailure?>) -> Unit) {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val secrets = SecretStore(context, "test-session-${UUID.randomUUID()}")
        val schemas = ProtocolSchemas(JSONObject(context.assets.open("protocol-schema.json").bufferedReader().use { it.readText() }))
        instrumentation.runOnMainSync {
            val work = ArrayDeque<() -> Unit>()
            lateinit var current: Pair<MobileConnectionPhase, MobileOperationFailure?>
            val session = MobileConnectionSession(MobileConnection(context, schemas, BuildConfig.VERSION_NAME, secrets), schemas,
                context.getSystemService(ConnectivityManager::class.java), Handler(Looper.getMainLooper()),
                enabled = { true }, topic = { "taskIndex" }, work = { work.addLast(it) }, onUi = { it() },
                released = {}, connected = { _, _ -> fail("No service should connect") },
                status = { phase, failure -> current = phase to failure },
                synchronization = {}, projection = { _, _, _ -> })
            try { test(session, secrets, work) { current } }
            finally { session.close(); secrets.clear() }
        }
    }
}
