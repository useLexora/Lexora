package app.uselexora.mobile.ui

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.os.SystemClock
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.core.net.toUri
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import app.uselexora.mobile.BuildConfig
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.network.*
import app.uselexora.mobile.protocol.ProtocolFailure
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Call
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

internal sealed interface RelayDestination {
    object Account : RelayDestination
    class Service(val id: String) : RelayDestination
    class Scan(val code: String?) : RelayDestination
    object Pin : RelayDestination
}

internal class RelaySignIn : ViewModel() {
    class Attempt(val destination: RelayDestination, val binding: RelayLoginBinding) {
        val authorization = RelayAuthorization(BuildConfig.APPLICATION_ID, SystemClock.elapsedRealtime())
        var reply by mutableStateOf<RelayReply?>(null)
        var exchanging by mutableStateOf(false)
        var failure by mutableStateOf("")
        var session by mutableStateOf<RelaySession?>(null)
        private val terminal = AtomicBoolean()
        @Volatile private var request: Call? = null
        fun bind(call: Call) {
            request = call
            val remaining = authorization.remainingMs(SystemClock.elapsedRealtime())
            if (terminal.get() || remaining == 0L) throw ProtocolFailure("RELAY_LOGIN_TIMEOUT")
            call.timeout().deadline(remaining, TimeUnit.MILLISECONDS)
        }
        fun claim() = terminal.compareAndSet(false, true)
        fun cancel(): Boolean {
            if (!claim()) return failure.isNotEmpty()
            request?.cancel()
            return true
        }
    }

    var pending by mutableStateOf<Attempt?>(null)
        private set
    private var timer: Job? = null

    fun start(activity: Activity, destination: RelayDestination, connection: MobileConnection) {
        if (pending != null) return
        val binding = connection.bindRelayLogin((destination as? RelayDestination.Service)?.id,
            destination is RelayDestination.Scan && destination.code == null)
        val attempt = Attempt(destination, binding)
        pending = attempt
        if (binding.account != null) return
        waiting?.expire()
        waiting = this
        try {
            activity.startActivity(Intent(Intent.ACTION_VIEW, attempt.authorization.url.toString().toUri())
                .addCategory(Intent.CATEGORY_BROWSABLE).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            timer = viewModelScope.launch { delay(RelayAuthorization.TIMEOUT_MS); expire() }
        } catch (_: RuntimeException) {
            stopWaiting()
            attempt.failure = mobileText(R.string.relay_browser_failed)
        }
    }

    private fun stopWaiting() {
        if (waiting === this) waiting = null
        pending?.authorization?.cancel()
        timer?.cancel()
        timer = null
    }

    private fun expire() {
        val attempt = pending ?: return
        stopWaiting()
        attempt.failure = mobileText(R.string.relay_login_timeout)
    }

    fun resume(connection: MobileConnection) {
        val attempt = pending ?: return
        if (attempt.exchanging || attempt.failure.isNotEmpty() || attempt.session != null) return
        val reply = attempt.reply
        val existing = attempt.binding.account
        when {
            reply == RelayReply.Denied -> return clear()
            reply == RelayReply.Expired || attempt.authorization.expired(SystemClock.elapsedRealtime()) -> return expire()
            existing == null && reply !is RelayGrant -> return
        }
        attempt.exchanging = true
        viewModelScope.launch {
            val result = withContext(Dispatchers.IO) {
                runCatching {
                    connection.checkRelayLogin(attempt.binding)
                    if (existing != null && attempt.destination == RelayDestination.Account) return@runCatching existing
                    existing?.checkRelayAccess(attempt::bind)
                    val session = existing ?: RelaySession.exchange(reply as RelayGrant, bind = attempt::bind)
                    try {
                        if (!isActive || attempt.authorization.expired(SystemClock.elapsedRealtime()) || !attempt.claim())
                            throw ProtocolFailure("RELAY_LOGIN_TIMEOUT")
                        connection.loginCloud(attempt.binding, session)
                    } catch (error: Exception) {
                        if (existing == null) runCatching { session.signOut() }
                        throw error
                    }
                }
            }
            if (pending !== attempt) return@launch
            result.onSuccess { attempt.session = it }.onFailure {
                if (attempt.authorization.expired(SystemClock.elapsedRealtime())) expire() else attempt.failure = relayError(it)
            }
            attempt.exchanging = false
        }
    }

    fun clear() {
        stopWaiting()
        pending = null
    }

    override fun onCleared() {
        pending?.cancel()
        clear()
    }

    companion object {
        private var waiting: RelaySignIn? = null
        fun receive(uri: String): Boolean {
            val owner = waiting ?: return false
            val attempt = owner.pending ?: return false
            val reply = attempt.authorization.receive(uri, SystemClock.elapsedRealtime()) ?: return false
            owner.stopWaiting()
            attempt.reply = reply
            return true
        }
    }
}

class RelayCallbackActivity : Activity() {
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        if (intent.action == Intent.ACTION_VIEW && RelaySignIn.receive(intent.dataString.orEmpty())) {
            startActivity(Intent(this, MainActivity::class.java).addFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
        }
        finish()
    }
}

@Composable
internal fun RelaySignInPanel(model: RelaySignIn, resumed: Boolean, connection: MobileConnection, finish: (RelaySignIn.Attempt) -> Unit) {
    val attempt = model.pending ?: return
    LaunchedEffect(attempt, resumed, attempt.reply, attempt.session) {
        if (!resumed || model.pending !== attempt) return@LaunchedEffect
        if (attempt.session == null) model.resume(connection)
        else { model.clear(); finish(attempt) }
    }
    if (attempt.reply == RelayReply.Denied) return
    fun cancel() {
        if (model.pending !== attempt || attempt.session != null || !attempt.cancel()) return
        model.clear()
        if (attempt.failure.isNotEmpty()) finish(attempt)
    }
    AlertDialog(
        onDismissRequest = ::cancel,
        title = { Text(mobileText(R.string.cloud_title)) },
        text = {
            Column {
                if (attempt.failure.isNotEmpty()) Text(attempt.failure, color = MaterialTheme.colorScheme.error)
                else if (attempt.exchanging || attempt.binding.account != null) LinearProgressIndicator(Modifier.fillMaxWidth())
                else Text(mobileText(R.string.relay_login_waiting))
            }
        },
        confirmButton = {
            TextButton(onClick = ::cancel) {
                Text(mobileText(if (attempt.failure.isEmpty()) R.string.relay_cancel else R.string.review_close))
            }
        },
    )
}
