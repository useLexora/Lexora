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
import java.util.concurrent.TimeUnit

internal sealed interface RelayDestination {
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
        if (attempt.authorization.expired(SystemClock.elapsedRealtime())) return expire()
        when (val reply = attempt.reply) {
            null -> return
            RelayReply.Expired -> expire()
            RelayReply.Denied -> attempt.failure = mobileText(R.string.relay_login_cancelled)
            is RelayGrant -> {
                attempt.exchanging = true
                viewModelScope.launch {
                    val result = withContext(Dispatchers.IO) {
                        runCatching {
                            connection.checkRelayLogin(attempt.binding)
                            val session = RelaySession.exchange(reply) { call ->
                                val remaining = attempt.authorization.remainingMs(SystemClock.elapsedRealtime())
                                if (!isActive || remaining == 0L) throw ProtocolFailure("RELAY_LOGIN_TIMEOUT")
                                call.timeout().deadline(remaining, TimeUnit.MILLISECONDS)
                            }
                            if (!isActive || attempt.authorization.expired(SystemClock.elapsedRealtime())) {
                                runCatching { session.signOut() }
                                throw ProtocolFailure("RELAY_LOGIN_TIMEOUT")
                            }
                            if (attempt.destination is RelayDestination.Service) connection.loginRelay(attempt.binding, session)
                            session
                        }
                    }
                    result.onSuccess { attempt.session = it }.onFailure {
                        if (attempt.authorization.expired(SystemClock.elapsedRealtime())) expire() else attempt.failure = relayError(it)
                    }
                    attempt.exchanging = false
                }
            }
        }
    }

    fun clear() {
        stopWaiting()
        pending = null
    }

    override fun onCleared() = clear()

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
    fun cancel() {
        if (attempt.exchanging || attempt.session != null) return
        model.clear()
        finish(attempt)
    }
    AlertDialog(
        onDismissRequest = ::cancel,
        title = { Text(mobileText(R.string.relay_title)) },
        text = {
            Column {
                if (attempt.failure.isNotEmpty()) Text(attempt.failure, color = MaterialTheme.colorScheme.error)
                else if (attempt.exchanging) LinearProgressIndicator(Modifier.fillMaxWidth())
                else Text(mobileText(R.string.relay_login_waiting))
            }
        },
        confirmButton = {
            if (!attempt.exchanging) TextButton(onClick = ::cancel) {
                Text(mobileText(if (attempt.failure.isEmpty()) R.string.relay_cancel else R.string.review_close))
            }
        },
    )
}
