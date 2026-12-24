package app.uselexora.mobile.ui

import android.content.Context
import android.text.InputType
import android.view.View
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.Checkbox
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.widget.doAfterTextChanged
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.protocol.BrowserAccount
import app.uselexora.mobile.protocol.BrowserInputField
import app.uselexora.mobile.protocol.BrowserInputMode
import app.uselexora.mobile.protocol.BrowserPrivateReply
import app.uselexora.mobile.protocol.BrowserPrivateRequest
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

private class PrivateEditor(context: Context, val field: BrowserInputField) {
    var valid by mutableStateOf<Boolean?>(null)
        private set
    val view = EditText(context).apply {
        isSaveEnabled = false
        isSaveFromParentEnabled = false
        importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
        isSingleLine = true
        val username = field == BrowserInputField.Username
        val variation = if (username) InputType.TYPE_TEXT_VARIATION_NORMAL else InputType.TYPE_TEXT_VARIATION_PASSWORD
        inputType = InputType.TYPE_CLASS_TEXT or variation or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        val action = if (username) EditorInfo.IME_ACTION_NEXT else EditorInfo.IME_ACTION_DONE
        imeOptions = action or EditorInfo.IME_FLAG_NO_EXTRACT_UI or EditorInfo.IME_FLAG_NO_FULLSCREEN or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
        doAfterTextChanged { valid = if (it.isNullOrEmpty()) null else field.accepts(it) }
    }
}

@Composable
private fun PrivateField(editor: PrivateEditor, busy: Boolean) {
    val colors = MaterialTheme.colorScheme
    val label = mobileText(when (editor.field) {
        BrowserInputField.Username -> R.string.review_browser_username
        BrowserInputField.Password -> R.string.review_browser_password
        BrowserInputField.Code -> R.string.review_browser_code
    })
    Text(label, style = MaterialTheme.typography.labelLarge, color = colors.primary)
    AndroidView(
        factory = { editor.view },
        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
        update = {
            it.contentDescription = label
            it.setTextColor(colors.onSurface.toArgb())
            it.isEnabled = !busy
        },
        onRelease = { it.text.clear() },
    )
    if (editor.valid == false) {
        Text(mobileText(R.string.review_browser_input_limit, editor.field.limit), color = colors.error, style = MaterialTheme.typography.bodySmall)
    }
}

@Composable
private fun PrivateConsent(label: String, checked: Boolean, enabled: Boolean, change: (Boolean) -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).toggleable(checked, enabled, Role.Checkbox, onValueChange = change),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Checkbox(checked, onCheckedChange = null, enabled = enabled)
        Text(label, style = MaterialTheme.typography.bodyMedium)
    }
}

@Composable
internal fun BrowserPasswordInput(
    request: BrowserPrivateRequest,
    loadAccounts: (suspend (BrowserPrivateRequest) -> List<BrowserAccount>)?,
    busy: Boolean,
    isCurrent: () -> Boolean,
    onSubmit: (readReply: () -> BrowserPrivateReply, clear: () -> Unit) -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val skin = rememberMobileDialogSkin()
    val colors = MaterialTheme.colorScheme
    val interaction = request.interaction
    val mode = interaction.mode
    val username = if (mode == BrowserInputMode.Login) remember { PrivateEditor(context, BrowserInputField.Username) } else null
    val secret = remember { PrivateEditor(context, if (mode == BrowserInputMode.Otp) BrowserInputField.Code else BrowserInputField.Password) }
    var submit by remember { mutableStateOf(false) }
    var reuse by remember { mutableStateOf(false) }
    var accounts by remember { mutableStateOf<List<BrowserAccount>?>(null) }
    var loading by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    val ready = !busy && !loading && (!interaction.submit || submit)

    fun send(account: BrowserAccount? = null) {
        if (!isCurrent() || busy || loading || submit != interaction.submit) return
        val consent = submit
        val grant = reuse
        onSubmit({
            check(secret.view.isAttachedToWindow && username?.view?.isAttachedToWindow != false)
            when {
                account != null -> BrowserPrivateReply.Account(account, grant, consent)
                username != null -> BrowserPrivateReply.Login(username.view.text, secret.view.text, consent)
                mode == BrowserInputMode.Otp -> BrowserPrivateReply.Otp(secret.view.text, consent)
                else -> BrowserPrivateReply.Password(secret.view.text, consent)
            }
        }, {
            username?.view?.text?.clear()
            secret.view.text.clear()
        })
    }

    if (username != null) PrivateField(username, busy)
    PrivateField(secret, busy)
    if (interaction.submit) {
        PrivateConsent(mobileText(R.string.review_browser_consent_submit), submit, !busy) { submit = it }
    }
    SkinnedPrimaryButton(
        label = mobileText(when {
            interaction.submit -> R.string.review_browser_fill_submit
            mode == BrowserInputMode.Login -> R.string.review_browser_fill_login
            mode == BrowserInputMode.Otp -> R.string.review_browser_fill_code
            else -> R.string.review_browser_fill_password
        }),
        enabled = ready && secret.valid == true && (username == null || username.valid == true),
        modifier = Modifier.fillMaxWidth(), skin = skin,
        onClick = { send() },
    )
    if (!interaction.allowsAccounts || loadAccounts == null) return
    when {
        loading -> SkinnedDialogStatusBanner(mobileText(R.string.review_browser_accounts_loading), isLoading = true, skin = skin)
        failed -> Text(mobileText(R.string.review_browser_accounts_failed), color = colors.error, style = MaterialTheme.typography.bodySmall)
        accounts == null -> SkinnedSecondaryButton(
            label = mobileText(R.string.review_browser_accounts), enabled = !busy,
            modifier = Modifier.fillMaxWidth(), skin = skin,
            onClick = {
                if (!loading && !busy && isCurrent()) {
                    loading = true
                    scope.launch {
                        try {
                            val result = loadAccounts(request)
                            if (isCurrent()) accounts = result
                        } catch (e: CancellationException) {
                            throw e
                        } catch (_: Exception) {
                            failed = true
                        } finally { loading = false }
                    }
                }
            },
        )
        accounts.isNullOrEmpty() -> Text(mobileText(R.string.review_browser_accounts_empty), style = MaterialTheme.typography.bodySmall)
        else -> {
            if (interaction.allowReuse) {
                val consent = if (interaction.submit) R.string.review_browser_reuse_submit else R.string.review_browser_reuse
                PrivateConsent(mobileText(consent), reuse, !busy) { reuse = it }
                Text(mobileText(R.string.review_browser_reuse_scope), style = MaterialTheme.typography.bodySmall)
                if (reuse) Text(mobileText(R.string.review_browser_revoke), style = MaterialTheme.typography.bodySmall)
            }
            accounts.orEmpty().forEach { account ->
                val action = if (interaction.submit) R.string.review_browser_submit_account else R.string.review_browser_use_account
                SkinnedSecondaryButton(
                    label = mobileText(action, account.username.ifBlank { mobileText(R.string.review_browser_unnamed_account) }),
                    enabled = ready, modifier = Modifier.fillMaxWidth(), skin = skin, maxLines = Int.MAX_VALUE,
                    onClick = { send(account) },
                )
            }
        }
    }
}
