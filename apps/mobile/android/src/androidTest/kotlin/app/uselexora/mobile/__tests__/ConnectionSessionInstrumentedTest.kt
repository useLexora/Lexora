package app.uselexora.mobile

import android.net.ConnectivityManager
import android.os.Handler
import android.os.Looper
import androidx.test.platform.app.InstrumentationRegistry
import app.uselexora.mobile.network.MobileConnection
import app.uselexora.mobile.protocol.ProtocolSchemas
import app.uselexora.mobile.session.MobileConnectionPhase
import app.uselexora.mobile.session.MobileConnectionSession
import app.uselexora.mobile.session.MobileOperationFailure
import app.uselexora.mobile.storage.SecretStore
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.util.UUID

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
