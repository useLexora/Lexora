package app.uselexora.mobile.ui

import android.app.Activity
import android.os.Handler
import android.os.Looper
import android.widget.Toast
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.network.BrowserPrivateResponses
import app.uselexora.mobile.protocol.ApprovalReview
import app.uselexora.mobile.protocol.BrowserInteraction
import app.uselexora.mobile.protocol.BrowserPrivateReply
import app.uselexora.mobile.protocol.BrowserPrivateRequest
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.time.Duration
import java.time.Instant

object ApprovalDialog {
    fun show(
        activity: Activity,
        approval: JSONObject,
        now: () -> Instant,
        decide: (String) -> Unit,
        onClosed: () -> Unit = {},
        taskTitle: String? = null,
        privateResponses: BrowserPrivateResponses? = null,
        refreshStatus: () -> Unit = {},
    ): Session = Session(activity, approval, now, decide, onClosed, taskTitle, privateResponses, refreshStatus)

    class Session(
        private val activity: Activity,
        approval: JSONObject,
        private val now: () -> Instant,
        private val decide: (String) -> Unit,
        private val onClosed: () -> Unit,
        private val taskTitle: String?,
        private val privateResponses: BrowserPrivateResponses?,
        private val refreshStatus: () -> Unit,
    ) {
        private enum class Delivery(val message: Int) {
            Checking(R.string.review_syncing), Sending(R.string.review_browser_sending),
            Accepted(R.string.review_browser_delivered), Refused(R.string.review_browser_refused),
            Unknown(R.string.review_browser_unknown), Invalid(R.string.review_invalid),
        }
        private val interaction = ApprovalReview.browserInteraction(approval)
        private var delivery by mutableStateOf<Delivery?>(null)
        private var snapshotState = mutableStateOf(JSONObject(approval.toString()))
        private var outcomeState = mutableStateOf<JSONObject?>(null)
        private var synchronizedState = mutableStateOf(true)
        private var invalidState = mutableStateOf<String?>(null)
        private var tickState = mutableIntStateOf(0)
        private var closed = false
        private var details: MobileDialogHandle? = null
        private val handler = Handler(Looper.getMainLooper())
        private val expiry = Runnable { if (!closed) { tickState.intValue += 1; scheduleExpiry() } }
        private val dialog: MobileDialogHandle

        init {
            dialog = MobileDialog.showCustom(
                activity = activity,
                secure = interaction is BrowserInteraction.Password,
                onDismiss = { close() },
            ) { dismiss ->
                RenderApproval(dismiss)
            }
            scheduleExpiry()
        }

        fun update(latest: JSONObject, decision: JSONObject? = null) {
            if (closed) return
            val current = snapshotState.value
            if (listOf("id", "runId", "kind").any { latest.optString(it) != current.optString(it) } ||
                latest.optJSONObject("review")?.optString("reviewVersion") != current.optJSONObject("review")?.optString("reviewVersion") ||
                ApprovalReview.browserInteraction(latest) != interaction
            ) {
                invalidate(mobileText(R.string.review_changed))
                return
            }
            snapshotState.value = JSONObject(latest.toString())
            outcomeState.value = decision?.let { JSONObject(it.toString()) }
            scheduleExpiry()
        }

        fun setSynchronized(value: Boolean) {
            if (!closed) {
                synchronizedState.value = value
                scheduleExpiry()
            }
        }

        fun invalidate(message: String = mobileText(R.string.review_invalid)) {
            if (closed) return
            invalidState.value = message
            handler.removeCallbacks(expiry)
        }

        fun close() {
            if (closed) return
            closed = true
            if (delivery == Delivery.Sending || (delivery == Delivery.Unknown && privateResponses?.available != true)) {
                Toast.makeText(activity, mobileText(R.string.review_browser_unknown), Toast.LENGTH_LONG).show()
            }
            handler.removeCallbacks(expiry)
            details?.dismiss(); details = null
            dialog.dismiss()
            onClosed()
        }

        private fun decisions(): List<String> =
            if (closed || !synchronizedState.value || invalidState.value != null || delivery != null) emptyList()
            else runCatching { ApprovalReview.decisions(snapshotState.value, now()) }.getOrDefault(emptyList())

        private fun decideIfCurrent(decision: String) {
            if (decision !in decisions()) return invalidate()
            close()
            decide(decision)
        }

        private fun privateRequest(): BrowserPrivateRequest? {
            if (closed || !synchronizedState.value || invalidState.value != null || interaction !is BrowserInteraction.Password) return null
            return runCatching { ApprovalReview.privateRequest(snapshotState.value, now()) }.getOrNull()
        }

        private fun submit(scope: CoroutineScope, request: BrowserPrivateRequest, readReply: () -> BrowserPrivateReply, clear: () -> Unit) {
            val responses = privateResponses ?: return
            if (delivery != null || !responses.available || privateRequest() != request) return
            delivery = Delivery.Checking
            scope.launch {
                try {
                    val accepted = responses.respond(request, readReply) {
                        check(dialog.isShowing && privateRequest() == request)
                        clear()
                        delivery = Delivery.Sending
                    }
                    delivery = if (accepted) Delivery.Accepted else Delivery.Refused
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    delivery = if (delivery == Delivery.Sending) Delivery.Unknown else Delivery.Invalid
                } finally { clear() }
                if (!closed) refreshStatus()
            }
        }

        private fun scheduleExpiry() {
            handler.removeCallbacks(expiry)
            val snapshot = snapshotState.value
            if (closed || invalidState.value != null || snapshot.optString("status") != "pending") return
            val remaining = runCatching {
                Duration.between(now(), Instant.parse(snapshot.getJSONObject("review").getString("expiresAt"))).toMillis()
            }.getOrNull()
            if (remaining != null && remaining > 0) handler.postDelayed(expiry, remaining + 1)
        }

        @OptIn(ExperimentalLayoutApi::class)
        @Composable
        private fun RenderApproval(dismiss: () -> Unit) {
            val skin = rememberMobileDialogSkin()
            val colors = MaterialTheme.colorScheme
            @Suppress("UNUSED_VARIABLE")
            val tick = tickState.intValue
            val snapshot = snapshotState.value
            val outcome = outcomeState.value
            val synchronized = synchronizedState.value
            val invalid = invalidState.value
            val remaining = runCatching {
                Duration.between(now(), Instant.parse(snapshot.getJSONObject("review").getString("expiresAt"))).toMillis()
            }.getOrNull()
            val notice = invalid ?: when {
                remaining == null -> mobileText(R.string.review_invalid)
                snapshot.optString("status") != "pending" -> null
                remaining <= 0 -> mobileText(R.string.review_expired)
                !synchronized -> mobileText(R.string.review_syncing)
                else -> null
            }
            val status = snapshot.optString("status")
            val browser = snapshot.opt("kind") == "browser"
            val offered = decisions()
            val browserScopes = if (browser && interaction == null) offered.filter { it.startsWith("approved_for_") } else emptyList()
            val request = privateRequest()
            val scope = rememberCoroutineScope()
            val warning = when (interaction) {
                is BrowserInteraction.Certificate -> R.string.review_browser_certificate_warning
                is BrowserInteraction.Password -> when {
                    interaction.certificate != null -> R.string.review_browser_exception_warning
                    interaction.origin.startsWith("http://") -> R.string.review_browser_http_warning
                    else -> null
                }
                null -> null
            }
            val sections = listOfNotNull(taskTitle?.takeIf { it.isNotBlank() }?.let { mobileText(R.string.review_task) to it }) +
                ApprovalReview.sections(snapshot, outcome) +
                listOfNotNull(notice?.let { mobileText(R.string.review_status) to it })
            val argumentsLabel = mobileText(R.string.review_arguments)
            val desktopLabel = mobileText(R.string.review_requires_desktop_review)

            SkinnedDialogSurface(skin = skin, maxHeightFraction = if (browser) 1f else 0.82f) {
                Column(Modifier.fillMaxWidth()) {
                    SkinnedDialogHeader(
                        title = when {
                            interaction is BrowserInteraction.Certificate -> mobileText(R.string.review_browser_certificate_title)
                            interaction is BrowserInteraction.Password -> mobileText(R.string.review_browser_input_title)
                            browser -> mobileText(R.string.review_browser_interaction)
                            else -> snapshot.getString("summary")
                        },
                        subtitle = if (browser) interaction?.origin else taskTitle?.takeIf { it.isNotBlank() },
                        icon = when {
                            invalid != null || status == "denied" -> Icons.Outlined.GppBad
                            status == "approved" -> Icons.Outlined.VerifiedUser
                            else -> Icons.Outlined.Shield
                        },
                        tone = when {
                            invalid != null || status == "denied" -> colors.error
                            status == "approved" -> colors.secondary
                            else -> colors.primary
                        },
                        onClose = dismiss,
                        skin = skin,
                    )
                    Column(
                        modifier = Modifier
                            .weight(1f, fill = false)
                            .fillMaxWidth()
                            .verticalScroll(rememberScrollState())
                            .padding(horizontal = 20.dp, vertical = 14.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        if (notice != null) {
                            SkinnedDialogStatusBanner(
                                text = notice,
                                isError = notice != mobileText(R.string.review_syncing),
                                isLoading = notice == mobileText(R.string.review_syncing),
                                skin = skin,
                            )
                        }
                        if (warning != null && status == "pending") {
                            SkinnedDialogStatusBanner(text = mobileText(warning), isError = true, skin = skin)
                        }
                        SelectionContainer {
                            val filtered = sections.filterNot { (label, value) -> label == mobileText(R.string.review_status) && value == notice }
                            val warnings = filtered.filter { (label, _) -> label == desktopLabel }
                            val blocks = filtered.filter { (label, value) -> label != desktopLabel && (label == argumentsLabel || value.contains('\n') || value.length > 48) }
                            val metadata = filtered.filter { (label, value) -> label != desktopLabel && label != argumentsLabel && !value.contains('\n') && value.length <= 48 }

                            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                warnings.forEach { (label, value) ->
                                    Surface(
                                        modifier = Modifier.fillMaxWidth(),
                                        shape = skin.cardShape,
                                        color = colors.tertiaryContainer,
                                        border = BorderStroke(1.dp, colors.tertiary.copy(alpha = 0.45f)),
                                    ) {
                                        Column(
                                            modifier = Modifier.padding(horizontal = 13.dp, vertical = 10.dp),
                                            verticalArrangement = Arrangement.spacedBy(3.dp),
                                        ) {
                                            Text(
                                                text = label,
                                                style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                                color = colors.onTertiaryContainer,
                                            )
                                            Text(
                                                text = value,
                                                style = MaterialTheme.typography.bodySmall,
                                                color = colors.onTertiaryContainer,
                                            )
                                        }
                                    }
                                }
                                if (metadata.isNotEmpty()) {
                                    Surface(
                                        modifier = Modifier.fillMaxWidth(),
                                        shape = skin.cardShape,
                                        color = colors.surface.scaleAlpha(if (skin.kind == MobileDialogKind.Paper) 0.65f else 0.78f),
                                        border = BorderStroke(1.dp, colors.outlineVariant),
                                    ) {
                                        Column(Modifier.fillMaxWidth()) {
                                            metadata.forEachIndexed { index, (label, value) ->
                                                Row(
                                                    modifier = Modifier
                                                        .fillMaxWidth()
                                                        .padding(horizontal = 13.dp, vertical = 9.dp),
                                                    verticalAlignment = Alignment.Top,
                                                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                                                ) {
                                                    Text(
                                                        text = label,
                                                        style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                                        color = colors.primary,
                                                        modifier = Modifier.widthIn(min = 68.dp, max = if (browser) 124.dp else Dp.Unspecified),
                                                    )
                                                    Text(
                                                        text = value,
                                                        style = MaterialTheme.typography.bodyMedium,
                                                        color = colors.onSurface,
                                                        modifier = Modifier.weight(1f),
                                                    )
                                                }
                                                if (index < metadata.lastIndex) {
                                                    HorizontalDivider(
                                                        modifier = Modifier.padding(horizontal = 13.dp),
                                                        color = colors.outlineVariant.scaleAlpha(0.55f),
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }
                                blocks.forEach { (label, value) ->
                                    val isCode = label == argumentsLabel
                                    Surface(
                                        modifier = Modifier.fillMaxWidth(),
                                        shape = skin.cardShape,
                                        color = if (isCode) colors.surfaceVariant else colors.surface.scaleAlpha(if (skin.kind == MobileDialogKind.Paper) 0.65f else 0.78f),
                                        border = BorderStroke(1.dp, colors.outlineVariant),
                                    ) {
                                        Column(
                                            modifier = Modifier.padding(horizontal = 13.dp, vertical = 10.dp),
                                            verticalArrangement = Arrangement.spacedBy(4.dp),
                                        ) {
                                            Text(
                                                text = label,
                                                style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                                color = colors.primary,
                                            )
                                            Text(
                                                text = value,
                                                style = if (isCode) {
                                                    MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace)
                                                } else {
                                                    MaterialTheme.typography.bodyMedium
                                                },
                                                color = colors.onSurface,
                                            )
                                        }
                                    }
                                }
                            }
                        }
                        if (request != null && (delivery == null || delivery == Delivery.Checking)) {
                            if (privateResponses?.available == true) {
                                key(request) {
                                    BrowserPasswordInput(
                                        request,
                                        loadAccounts = if (privateResponses.canListAccounts) privateResponses::accounts else null,
                                        busy = delivery != null,
                                        isCurrent = { privateRequest() == request && delivery == null },
                                        onSubmit = { readReply, clear -> submit(scope, request, readReply, clear) },
                                    )
                                }
                            } else SkinnedDialogStatusBanner(mobileText(R.string.review_browser_unavailable), isError = true, skin = skin)
                        }
                    }
                    HorizontalDivider(color = colors.outlineVariant.scaleAlpha(0.65f))
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 12.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        delivery?.let {
                            SkinnedDialogStatusBanner(
                                text = mobileText(it.message),
                                isSuccess = it == Delivery.Accepted,
                                isLoading = it == Delivery.Checking || it == Delivery.Sending,
                                isError = it == Delivery.Unknown || it == Delivery.Refused || it == Delivery.Invalid,
                                skin = skin,
                            )
                        }
                        if (offered.isNotEmpty()) {
                            val approvals = offered.filter { it != "denied" && it !in browserScopes }
                            val deny = offered.firstOrNull { it == "denied" }
                            approvals.forEachIndexed { index, decision ->
                                val label = ApprovalReview.decisionLabel(decision, interaction, browser)
                                val click = { decideIfCurrent(decision) }
                                if (index == 0) {
                                    SkinnedPrimaryButton(label = label, onClick = click, modifier = Modifier.fillMaxWidth(), skin = skin)
                                } else {
                                    SkinnedSecondaryButton(label = label, onClick = click, modifier = Modifier.fillMaxWidth(), skin = skin)
                                }
                            }
                            if (deny != null) {
                                SkinnedSecondaryButton(
                                    label = ApprovalReview.decisionLabel(deny, interaction),
                                    destructive = true,
                                    modifier = Modifier.fillMaxWidth(),
                                    skin = skin,
                                    onClick = { decideIfCurrent(deny) },
                                )
                            }
                        }
                        FlowRow(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            if (browserScopes.isNotEmpty()) {
                                var expanded by remember { mutableStateOf(false) }
                                Box {
                                    SkinnedTextButton(mobileText(R.string.review_browser_more), onClick = { expanded = true }, skin = skin)
                                    DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
                                        browserScopes.forEach { decision ->
                                            DropdownMenuItem(
                                                text = {
                                                    val label = ApprovalReview.decisionLabel(decision, null, browser = true)
                                                    if (decision == "approved_for_turn") Text(label, color = MaterialTheme.colorScheme.error)
                                                    else Text(label)
                                                },
                                                onClick = { expanded = false; decideIfCurrent(decision) },
                                            )
                                        }
                                        if ("approved_for_turn" in browserScopes) {
                                            Text(
                                                text = mobileText(R.string.review_turn_hint),
                                                style = MaterialTheme.typography.bodySmall,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                                modifier = Modifier.widthIn(max = 280.dp).padding(horizontal = 16.dp, vertical = 8.dp),
                                            )
                                        }
                                    }
                                }
                            }
                            SkinnedTextButton(
                                label = mobileText(R.string.review_technical),
                                onClick = { showDetails() },
                                skin = skin,
                            )
                            SkinnedTextButton(
                                label = mobileText(R.string.review_close),
                                onClick = dismiss,
                                skin = skin,
                            )
                        }
                    }
                }
            }
        }

        private fun showDetails() {
            val snapshot = snapshotState.value
            val outcome = outcomeState.value
            val fields = mutableListOf(
                mobileText(R.string.review_run_id, snapshot.optString("runId")),
                mobileText(R.string.review_version, snapshot.optJSONObject("review")?.optString("reviewVersion") ?: mobileText(R.string.unknown)),
            )
            if (ApprovalReview.decisionSections(snapshot, outcome).isNotEmpty()) {
                outcome?.optJSONObject("actor")?.optString("id")?.let { fields.add(mobileText(R.string.review_device_id, it)) }
            }
            details?.dismiss()
            details = MobileDialog.showMessage(
                activity = activity,
                title = mobileText(R.string.review_technical),
                message = fields.joinToString("\n\n"),
                icon = Icons.Outlined.Code,
                selectable = true,
                positive = MobileDialogAction(mobileText(R.string.review_close)),
            )
        }
    }
}
