package app.uselexora.mobile.ui

import android.text.InputType
import android.view.View
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.widget.doAfterTextChanged
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.network.BrowserPrivateResponses
import app.uselexora.mobile.protocol.BrowserAccount
import app.uselexora.mobile.protocol.BrowserPrivateRequest
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

@Composable
internal fun BrowserPasswordInput(
    request: BrowserPrivateRequest,
    responses: BrowserPrivateResponses,
    busy: Boolean,
    isCurrent: () -> Boolean,
    onSubmit: (BrowserAccount?, EditText) -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val skin = rememberMobileDialogSkin()
    val colors = MaterialTheme.colorScheme
    var length by remember { mutableIntStateOf(0) }
    val editor = remember {
        EditText(context).apply {
            isSaveEnabled = false
            isSaveFromParentEnabled = false
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
            isSingleLine = true
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            imeOptions = EditorInfo.IME_ACTION_DONE or EditorInfo.IME_FLAG_NO_EXTRACT_UI or
                EditorInfo.IME_FLAG_NO_FULLSCREEN or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
            doAfterTextChanged { length = it?.length ?: 0 }
        }
    }
    var accounts by remember { mutableStateOf<List<BrowserAccount>?>(null) }
    var loading by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    val label = mobileText(R.string.review_browser_password)
    Text(label, style = MaterialTheme.typography.labelLarge, color = colors.primary)
    AndroidView(
        factory = { editor },
        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
        update = {
            it.contentDescription = label
            it.setTextColor(colors.onSurface.toArgb())
            it.isEnabled = !busy
        },
        onRelease = { it.text.clear() },
    )
    if (length > BrowserPrivateRequest.MAX_PASSWORD_LENGTH) {
        Text(mobileText(R.string.review_browser_password_limit), color = colors.error, style = MaterialTheme.typography.bodySmall)
    }
    SkinnedPrimaryButton(
        label = mobileText(R.string.review_browser_send),
        enabled = !busy && !loading && length in 1..BrowserPrivateRequest.MAX_PASSWORD_LENGTH,
        modifier = Modifier.fillMaxWidth(), skin = skin,
        onClick = { onSubmit(null, editor) },
    )
    if (!request.interaction.allowsAccounts || !responses.canListAccounts) return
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
                            val result = responses.accounts(request)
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
        else -> accounts.orEmpty().forEach { account ->
            SkinnedSecondaryButton(
                label = mobileText(R.string.review_browser_use_account, account.username.ifBlank { mobileText(R.string.review_browser_unnamed_account) }),
                enabled = !busy, modifier = Modifier.fillMaxWidth(), skin = skin, maxLines = Int.MAX_VALUE,
                onClick = { onSubmit(account, editor) },
            )
        }
    }
}
