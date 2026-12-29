package app.uselexora.mobile.ui

import android.app.Activity
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.CutCornerShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.text
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.network.ProductClient
import app.uselexora.mobile.protocol.CommandOutbox
import app.uselexora.mobile.protocol.ProductProjection
import app.uselexora.mobile.protocol.ProductSubscription
import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.protocol.ProtocolSchemas
import app.uselexora.mobile.session.MobileOperationFailure
import app.uselexora.mobile.storage.LocalStore
import app.uselexora.mobile.storage.OutboxItem
import org.json.JSONArray
import org.json.JSONObject

class MobileQuestions(
    private val activity: Activity,
    private val store: LocalStore,
    private val schemas: ProtocolSchemas,
    private val work: (() -> Unit) -> Unit,
    private val ui: (() -> Unit) -> Unit,
    private val changed: (List<JSONObject>) -> Unit,
    private val notice: (String) -> Unit,
) {
    private data class Owner(val client: ProductClient, val partition: String, val conversationId: String, val branchId: String)
    private data class OptionSpec(val id: String, val label: String, val description: String, val recommended: Boolean)
    private data class QuestionSpec(val id: String, val question: String, val kind: String, val options: List<OptionSpec>)
    private data class QuestionAnswerState(val selectedOptionIds: List<String>, val text: String)

    private var owner: Owner? = null
    private var subscription: ProductSubscription? = null
    private var dialog: MobileDialogHandle? = null
    private var openId: String? = null
    private var panelFailure: ((String) -> Unit)? = null
    private val drafts = activity.getSharedPreferences("question-inputs", Activity.MODE_PRIVATE)

    fun bind(client: ProductClient?, conversationId: String?, branchId: String?) {
        val next = if (client?.isConnected == true && client.supports("questions.list") && conversationId != null && branchId != null)
            Owner(client, client.identity!!.partition, conversationId, branchId) else null
        if (next == owner) return
        close()
        owner = next
        changed(emptyList())
        if (next == null) return
        val projection = ProductProjection()
        val topic = "questions:${android.net.Uri.encode(next.conversationId)}:${android.net.Uri.encode(next.branchId)}"
        fun publish() = ui {
            if (!current(next)) return@ui
            val items = projection.items()
            changed(items)
            val opened = openId
            if (opened != null && items.firstOrNull { it.optString("id") == opened }?.optString("status") != "pending") {
                dialog?.dismiss(); dialog = null; openId = null
                notice(if (items.any { it.optString("id") == opened }) mobileText(R.string.question_handled_elsewhere) else mobileText(R.string.question_unavailable))
            }
        }
        subscription = ProductSubscription(next.client, schemas,
            snapshot = { received, items -> projection.snapshot(received, items); publish() },
            changes = { received, changes -> projection.apply(received, changes); publish() },
            state = { state ->
                if (state !in setOf("SYNCING", "SYNCHRONIZED")) ui {
                    if (owner === next) {
                        val message = mobileText(R.string.question_sync_failed)
                        panelFailure?.invoke(message) ?: notice(message)
                    }
                }
            })
        subscription!!.subscribe(topic)
    }

    fun close() {
        owner = null
        subscription?.close(); subscription = null
        dialog?.dismiss(); dialog = null; openId = null; panelFailure = null
    }

    fun show(question: JSONObject) {
        val expected = owner ?: return
        if (!current(expected) || question.optString("conversationId") != expected.conversationId || question.optString("branchId") != expected.branchId) return
        val snapshot = JSONObject(question.toString())
        if (snapshot.optString("status") != "pending") {
            showResolved(expected, snapshot)
            return
        }
        showPending(expected, snapshot)
    }

    @OptIn(ExperimentalLayoutApi::class)
    private fun showResolved(expected: Owner, snapshot: JSONObject) {
        val failed = snapshot.optJSONObject("delivery")?.optString("state") == "failed"
        val delivery = snapshot.optJSONObject("delivery")?.optString("state")
        val status = snapshot.optString("status")
        val resultName = if (status == "cancelled") mobileText(R.string.question_skip_response) else mobileText(R.string.question_answers)
        val stateLabel = when {
            failed -> mobileText(R.string.question_response_saved, resultName)
            delivery == "pending" -> mobileText(R.string.question_response_pending, resultName)
            status == "cancelled" -> mobileText(R.string.question_cancelled)
            status == "interrupted" -> mobileText(R.string.question_interrupted)
            else -> mobileText(R.string.question_delivered)
        }
        val answers = snapshot.optJSONObject("response")?.optJSONArray("answers")
        val values = snapshot.getJSONArray("questions")
        val entries = (0 until values.length()).map { index ->
            val item = values.getJSONObject(index)
            val answer = answers?.let { records ->
                (0 until records.length()).map { records.getJSONObject(it) }.firstOrNull { it.optString("questionId") == item.getString("id") }
            }
            val selected = answer?.optJSONArray("selectedOptionIds")?.let { ids ->
                (0 until ids.length()).map { ids.getString(it) }.toSet()
            }.orEmpty()
            val options = item.getJSONArray("options")
            val labels = (0 until options.length()).map { options.getJSONObject(it) }.filter { it.getString("id") in selected }.map { it.getString("label") }
            Triple(item.getString("question"), labels, answer?.optString("text")?.takeIf { it.isNotBlank() })
        }
        val canRetry = failed && expected.client.supports("questions.retry")
        val failureState = mutableStateOf<String?>(null)
        val busyState = mutableStateOf(false)
        val retryLabelState = mutableStateOf(mobileText(R.string.question_retry))
        dialog?.dismiss()
        var currentHandle: MobileDialogHandle? = null
        currentHandle = MobileDialog.showCustom(
            activity = activity,
            onDismiss = {
                if (dialog === currentHandle) {
                    dialog = null
                    panelFailure = null
                }
            },
        ) { dismiss ->
            val skin = rememberMobileDialogSkin()
            val colors = MaterialTheme.colorScheme
            val scroll = rememberScrollState()
            val errorMessage = failureState.value
            val busy = busyState.value
            LaunchedEffect(errorMessage) { if (errorMessage != null) scroll.animateScrollTo(0) }
            SkinnedDialogSurface(skin = skin) {
                Column(Modifier.fillMaxWidth()) {
                    SkinnedDialogHeader(
                        title = mobileText(R.string.label_questions_answers),
                        subtitle = snapshot.optString("buddyName").takeIf { it.isNotBlank() },
                        icon = Icons.Outlined.QuestionAnswer,
                        tone = if (failed) colors.error else colors.primary,
                        onClose = dismiss,
                        skin = skin,
                    )
                    Column(
                        modifier = Modifier
                            .weight(1f, fill = false)
                            .fillMaxWidth()
                            .verticalScroll(scroll)
                            .padding(horizontal = 20.dp, vertical = 14.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        if (errorMessage != null) {
                            SkinnedDialogStatusBanner(
                                text = errorMessage,
                                isError = true,
                                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                                skin = skin,
                            )
                        }
                        SkinnedDialogStatusBanner(
                            text = if (busy) mobileText(R.string.question_submitting) else stateLabel,
                            isError = !busy && failed,
                            isSuccess = !busy && !failed && delivery != "pending" && status == "answered",
                            isLoading = busy,
                            skin = skin,
                        )
                        SelectionContainer {
                            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                entries.forEachIndexed { index, (prompt, labels, extra) ->
                                    Surface(
                                        modifier = Modifier.fillMaxWidth(),
                                        shape = skin.cardShape,
                                        color = colors.surface.scaleAlpha(if (skin.kind == MobileDialogKind.Paper) 0.65f else 0.78f),
                                        border = BorderStroke(1.dp, colors.outlineVariant),
                                    ) {
                                        Column(
                                            modifier = Modifier.padding(14.dp),
                                            verticalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            Row(
                                                verticalAlignment = Alignment.Top,
                                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                            ) {
                                                if (entries.size > 1) {
                                                    QuestionIndexBadge(index + 1, skin)
                                                }
                                                Text(
                                                    text = prompt,
                                                    style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                                                    color = colors.onSurface,
                                                )
                                            }
                                            if (labels.isNotEmpty()) {
                                                FlowRow(
                                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                                    verticalArrangement = Arrangement.spacedBy(6.dp),
                                                ) {
                                                    labels.forEach { label ->
                                                        Surface(
                                                            shape = skin.badgeShape,
                                                            color = colors.primaryContainer,
                                                            contentColor = colors.onPrimaryContainer,
                                                            border = BorderStroke(1.dp, colors.primary.copy(alpha = 0.28f)),
                                                        ) {
                                                            Text(
                                                                text = label,
                                                                style = MaterialTheme.typography.labelMedium,
                                                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
                                                            )
                                                        }
                                                    }
                                                }
                                            }
                                            if (!extra.isNullOrBlank()) {
                                                Text(
                                                    text = extra,
                                                    style = MaterialTheme.typography.bodyMedium,
                                                    color = colors.onSurface,
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    HorizontalDivider(color = colors.outlineVariant.scaleAlpha(0.65f))
                    FlowRow(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 12.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        SkinnedSecondaryButton(label = mobileText(R.string.review_close), onClick = dismiss, skin = skin)
                        if (canRetry) {
                            SkinnedPrimaryButton(
                                label = retryLabelState.value,
                                enabled = !busy,
                                skin = skin,
                                onClick = {
                                    busyState.value = true
                                    failureState.value = null
                                    submit(expected, snapshot, "questions.retry", null) { error ->
                                        if (dialog === currentHandle && currentHandle?.isShowing == true) {
                                            busyState.value = false
                                            if (error == null) currentHandle?.dismiss()
                                            else {
                                                retryLabelState.value = if (error.code == "COMMAND_RESULT_UNKNOWN") {
                                                    mobileText(R.string.question_check_status)
                                                } else {
                                                    mobileText(R.string.question_retry)
                                                }
                                                failureState.value = MobileFailurePresentation.message(error)
                                            }
                                        }
                                    }
                                },
                            )
                        }
                    }
                }
            }
        }
        dialog = currentHandle
        panelFailure = { message -> failureState.value = message }
    }

    @OptIn(ExperimentalLayoutApi::class)
    private fun showPending(expected: Owner, snapshot: JSONObject) {
        dialog?.dismiss()
        openId = snapshot.getString("id")
        val key = "${expected.partition}:${snapshot.getString("id")}"
        val saved = drafts.getString(key, null)?.let { runCatching { JSONObject(it) }.getOrNull() }
        val rawQuestions = snapshot.getJSONArray("questions")
        val specs = (0 until rawQuestions.length()).map { index ->
            val item = rawQuestions.getJSONObject(index)
            val rawOptions = item.getJSONArray("options")
            val options = (0 until rawOptions.length()).map { optionIndex ->
                val option = rawOptions.getJSONObject(optionIndex)
                OptionSpec(
                    id = option.getString("id"),
                    label = option.getString("label"),
                    description = option.optString("description"),
                    recommended = option.optBoolean("recommended"),
                )
            }
            QuestionSpec(
                id = item.getString("id"),
                question = item.getString("question"),
                kind = item.getString("kind"),
                options = options,
            )
        }
        val initialAnswers = specs.associate { spec ->
            val existing = saved?.optJSONArray("answers")?.let { values ->
                (0 until values.length()).map { values.getJSONObject(it) }.firstOrNull { it.optString("questionId") == spec.id }
            }
            val allowed = spec.options.map { it.id }.toSet()
            val selected = linkedSetOf<String>()
            existing?.optJSONArray("selectedOptionIds")?.let { values ->
                (0 until values.length()).map { values.getString(it) }.filter { it in allowed }.forEach(selected::add)
            }
            if (spec.kind == "single" && selected.size > 1) {
                val first = selected.first()
                selected.clear()
                selected.add(first)
            }
            spec.id to QuestionAnswerState(selected.toList(), existing?.optString("text").orEmpty())
        }

        val answerStates = mutableStateMapOf<String, QuestionAnswerState>().apply { putAll(initialAnswers) }
        val busyState = mutableStateOf(false)
        val checkingOriginalState = mutableStateOf(false)
        val feedbackState = mutableStateOf<String?>(null)
        val feedbackIsErrorState = mutableStateOf(false)
        val buddyName = snapshot.optString("buddyName").takeIf { it.isNotBlank() } ?: "Lexora"
        val canCancel = expected.client.supports("questions.cancel")
        var confirmation: MobileDialogHandle? = null

        fun buildAnswersJson(): JSONArray = JSONArray().apply {
            for (spec in specs) {
                val state = answerStates[spec.id] ?: QuestionAnswerState(emptyList(), "")
                put(
                    JSONObject()
                        .put("questionId", spec.id)
                        .put("selectedOptionIds", JSONArray(state.selectedOptionIds))
                        .put("text", state.text),
                )
            }
        }

        fun persist() {
            drafts.edit().putString(key, JSONObject().put("answers", buildAnswersJson()).toString()).apply()
        }

        fun isAnswered(spec: QuestionSpec): Boolean {
            val state = answerStates[spec.id] ?: return false
            return state.selectedOptionIds.isNotEmpty() || state.text.isNotBlank()
        }

        var currentHandle: MobileDialogHandle? = null
        currentHandle = MobileDialog.showCustom(
            activity = activity,
            onDismiss = {
                confirmation?.dismiss()
                confirmation = null
                if (dialog === currentHandle) {
                    dialog = null
                    openId = null
                    panelFailure = null
                }
            },
        ) { dismiss ->
            val skin = rememberMobileDialogSkin()
            val colors = MaterialTheme.colorScheme
            val scroll = rememberScrollState()
            val density = LocalDensity.current
            var editing by remember { mutableStateOf<String?>(null) }
            var bodyHeight by remember { mutableStateOf(0.dp) }
            val bodySize = if (editing != null && bodyHeight > 0.dp) {
                Modifier.height(bodyHeight)
            } else Modifier.onSizeChanged { bodyHeight = with(density) { it.height.toDp() } }
            val busy = busyState.value
            val checkingOriginal = checkingOriginalState.value
            val editable = !busy && !checkingOriginal
            val answeredCount = specs.count(::isAnswered)
            val allValid = answeredCount == specs.size
            val feedback = feedbackState.value

            LaunchedEffect(feedback) {
                if (feedback != null) scroll.animateScrollTo(0)
            }

            fun send(method: String, response: JSONObject?) {
                if (busyState.value) return
                busyState.value = true
                feedbackIsErrorState.value = false
                feedbackState.value = mobileText(R.string.question_submitting)
                submit(expected, snapshot, method, response) { error ->
                    if (dialog === currentHandle && currentHandle?.isShowing == true) {
                        busyState.value = false
                        if (error == null) currentHandle?.dismiss()
                        else {
                            checkingOriginalState.value = error.code in setOf("COMMAND_RESULT_UNKNOWN", "SERVICE_INSTANCE_CHANGED", "DATA_GENERATION_CHANGED")
                            feedbackIsErrorState.value = true
                            feedbackState.value = MobileFailurePresentation.message(error)
                        }
                    }
                }
            }

            SkinnedDialogSurface(skin = skin) {
                Column(Modifier.fillMaxWidth()) {
                    SkinnedDialogHeader(
                        title = mobileText(R.string.confirm_question, buddyName),
                        icon = Icons.Outlined.QuestionAnswer,
                        badge = if (specs.size > 1) "$answeredCount/${specs.size}" else null,
                        onClose = dismiss,
                        skin = skin,
                    )
                    Column(
                        modifier = Modifier
                            .weight(1f, fill = false)
                            .fillMaxWidth()
                            .then(bodySize)
                            .verticalScroll(scroll)
                            .padding(horizontal = 20.dp, vertical = 14.dp),
                        verticalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        if (feedback != null) {
                            SkinnedDialogStatusBanner(
                                text = feedback,
                                isError = feedbackIsErrorState.value,
                                isLoading = busy,
                                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                                skin = skin,
                            )
                        }
                        specs.forEachIndexed { index, spec ->
                            val currentAnswer = answerStates[spec.id] ?: QuestionAnswerState(emptyList(), "")
                            Column(
                                modifier = Modifier.fillMaxWidth(),
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.Top,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    if (specs.size > 1) {
                                        QuestionIndexBadge(index + 1, skin)
                                    }
                                    Text(
                                        text = spec.question,
                                        style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                                        color = colors.onSurface,
                                    )
                                }
                                if (spec.options.isNotEmpty()) {
                                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                        spec.options.forEach { option ->
                                            val isSelected = option.id in currentAnswer.selectedOptionIds
                                            QuestionOptionCard(
                                                option = option,
                                                single = spec.kind == "single",
                                                selected = isSelected,
                                                enabled = editable,
                                                skin = skin,
                                            ) { checked ->
                                                val nextSelected = if (spec.kind == "single") {
                                                    if (checked) listOf(option.id) else emptyList()
                                                } else {
                                                    val updated = currentAnswer.selectedOptionIds.toMutableList()
                                                    if (checked && option.id !in updated) updated.add(option.id)
                                                    else if (!checked) updated.remove(option.id)
                                                    updated
                                                }
                                                answerStates[spec.id] = currentAnswer.copy(selectedOptionIds = nextSelected)
                                                persist()
                                            }
                                        }
                                    }
                                }
                                OutlinedTextField(
                                    value = currentAnswer.text,
                                    onValueChange = { next ->
                                        val bounded = if (next.length > 8000) next.substring(0, 8000) else next
                                        answerStates[spec.id] = currentAnswer.copy(text = bounded)
                                        persist()
                                    },
                                    enabled = editable,
                                    modifier = Modifier.fillMaxWidth().onFocusChanged {
                                        if (it.isFocused) editing = spec.id
                                        else if (editing == spec.id) editing = null
                                    },
                                    minLines = if (spec.kind == "text") 2 else 1,
                                    maxLines = 5,
                                    shape = skin.cardShape,
                                    textStyle = MaterialTheme.typography.bodyMedium,
                                    placeholder = {
                                        Text(
                                            text = if (spec.kind == "text") mobileText(R.string.question_write) else mobileText(R.string.question_extra),
                                            style = MaterialTheme.typography.bodyMedium,
                                            color = colors.onSurfaceVariant.copy(alpha = 0.78f),
                                        )
                                    },
                                    colors = OutlinedTextFieldDefaults.colors(
                                        focusedBorderColor = colors.primary,
                                        unfocusedBorderColor = colors.outlineVariant,
                                        disabledBorderColor = colors.outlineVariant.scaleAlpha(0.55f),
                                        focusedContainerColor = colors.surface.scaleAlpha(0.75f),
                                        unfocusedContainerColor = colors.surface.scaleAlpha(0.5f),
                                        disabledContainerColor = colors.surface.scaleAlpha(0.35f),
                                    ),
                                )
                            }
                            if (index < specs.lastIndex) {
                                HorizontalDivider(color = colors.outlineVariant.scaleAlpha(0.65f))
                            }
                        }
                    }
                    HorizontalDivider(color = colors.outlineVariant.scaleAlpha(0.65f))
                    FlowRow(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 12.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        if (canCancel) {
                            SkinnedTextButton(
                                label = mobileText(R.string.question_decline),
                                enabled = editable,
                                skin = skin,
                                onClick = {
                                    if (!editable) return@SkinnedTextButton
                                    confirmation?.dismiss()
                                    confirmation = MobileDialog.showMessage(
                                        activity = activity,
                                        title = mobileText(R.string.question_skip_title),
                                        message = mobileText(R.string.question_skip_explanation),
                                        icon = Icons.Outlined.Block,
                                        negative = MobileDialogAction(mobileText(R.string.label_back)),
                                        positive = MobileDialogAction(
                                            label = mobileText(R.string.question_skip),
                                            destructive = true,
                                            onClick = { send("questions.cancel", null) },
                                        ),
                                    )
                                },
                            )
                        }
                        SkinnedSecondaryButton(
                            label = mobileText(R.string.question_later),
                            onClick = dismiss,
                            skin = skin,
                        )
                        SkinnedPrimaryButton(
                            label = mobileText(if (checkingOriginal) R.string.question_check_status else R.string.question_submit),
                            enabled = !busy && (checkingOriginal || allValid),
                            skin = skin,
                            onClick = {
                                if (!allValid && !checkingOriginal) return@SkinnedPrimaryButton
                                send("questions.answer", JSONObject().put("answers", buildAnswersJson()))
                            },
                        )
                    }
                }
            }
        }
        dialog = currentHandle
        panelFailure = { message ->
            feedbackIsErrorState.value = true
            feedbackState.value = message
        }
    }

    @Composable
    private fun QuestionIndexBadge(number: Int, skin: MobileDialogSkin) {
        val colors = MaterialTheme.colorScheme
        Surface(
            modifier = Modifier.padding(top = 2.dp),
            shape = skin.badgeShape,
            color = colors.primaryContainer,
            contentColor = colors.onPrimaryContainer,
            border = BorderStroke(1.dp, colors.primary.copy(alpha = 0.25f)),
        ) {
            Text(
                text = number.toString(),
                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Bold),
                modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
            )
        }
    }

    @Composable
    private fun QuestionOptionCard(
        option: OptionSpec,
        single: Boolean,
        selected: Boolean,
        enabled: Boolean,
        skin: MobileDialogSkin,
        onToggle: (Boolean) -> Unit,
    ) {
        val colors = MaterialTheme.colorScheme
        val containerColor = when {
            selected -> colors.primaryContainer
            skin.kind == MobileDialogKind.Paper -> colors.surface.scaleAlpha(0.68f)
            else -> colors.surface.scaleAlpha(0.82f)
        }
        val borderColor = when {
            selected -> colors.primary
            skin.kind == MobileDialogKind.Mecha -> skin.outline.scaleAlpha(0.55f)
            else -> colors.outlineVariant
        }
        val indicatorShape = when {
            single && !skin.cutCorners -> CircleShape
            skin.cutCorners -> CutCornerShape(4.dp)
            else -> RoundedCornerShape(6.dp)
        }
        val labelText = remember(option.label, option.recommended, colors.primary) {
            buildAnnotatedString {
                append(option.label)
                if (option.recommended) {
                    withStyle(SpanStyle(color = colors.primary, fontWeight = FontWeight.SemiBold)) {
                        append(mobileText(R.string.question_recommended))
                    }
                }
            }
        }
        val fullSemanticsText = remember(option.label, option.recommended, option.description) {
            buildAnnotatedString {
                append(option.label)
                if (option.recommended) append(mobileText(R.string.question_recommended))
                if (option.description.isNotBlank()) {
                    append("\n")
                    append(option.description)
                }
            }
        }
        Surface(
            modifier = Modifier.fillMaxWidth(),
            shape = skin.cardShape,
            color = containerColor,
            border = BorderStroke(if (selected) 1.5.dp else 1.dp, borderColor),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(skin.cardShape)
                    .clickable(enabled = enabled) { onToggle(!selected) }
                    .clearAndSetSemantics {
                        role = Role.Checkbox
                        toggleableState = ToggleableState(selected)
                        text = fullSemanticsText
                        if (!enabled) disabled()
                        onClick {
                            if (enabled) onToggle(!selected)
                            true
                        }
                    }
                    .heightIn(min = 50.dp)
                    .padding(horizontal = 14.dp, vertical = 12.dp),
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Box(
                    modifier = Modifier
                        .padding(top = 2.dp)
                        .size(20.dp)
                        .clip(indicatorShape)
                        .background(if (selected) colors.primary else colors.surface)
                        .border(
                            width = 1.5.dp,
                            color = if (selected) colors.primary else colors.outline,
                            shape = indicatorShape,
                        ),
                    contentAlignment = Alignment.Center,
                ) {
                    if (selected) {
                        if (single) {
                            Box(
                                Modifier
                                    .size(8.dp)
                                    .clip(if (skin.cutCorners) CutCornerShape(2.dp) else CircleShape)
                                    .background(colors.onPrimary),
                            )
                        } else {
                            Icon(Icons.Outlined.Check, null, Modifier.size(14.dp), tint = colors.onPrimary)
                        }
                    }
                }
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        text = labelText,
                        style = MaterialTheme.typography.bodyMedium.copy(fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium),
                        color = if (selected) colors.onPrimaryContainer else colors.onSurface,
                    )
                    if (option.description.isNotBlank()) {
                        Text(
                            text = option.description,
                            style = MaterialTheme.typography.bodySmall,
                            color = if (selected) colors.onPrimaryContainer.copy(alpha = 0.82f) else colors.onSurfaceVariant,
                        )
                    }
                }
            }
        }
    }

    private fun submit(expected: Owner, question: JSONObject, method: String, response: JSONObject?, complete: (MobileOperationFailure?) -> Unit) {
        val captured = response?.let { JSONObject(it.toString()) }
        work {
            try {
                requireCurrent(expected)
                val requestId = question.getString("id")
                val pending = MobileQuestionCommands.pending(store.outbox(expected.partition), expected.partition, expected.conversationId, expected.branchId, requestId)
                val actualMethod = pending?.method ?: method
                val actualResponse = if (pending == null) captured else pending.envelope.getJSONObject("intent").optJSONArray("answers")?.let { JSONObject().put("answers", JSONArray(it.toString())) }
                val outbox = CommandOutbox(store)
                val receipt = if (pending != null) outbox.retry(expected.client, pending) else {
                    val intent = JSONObject().put("conversationId", expected.conversationId).put("branchId", expected.branchId).put("requestId", requestId)
                    captured?.let { intent.put("answers", it.getJSONArray("answers")) }
                    outbox.submit(expected.client, method, intent)
                }
                if (receipt.optString("decision") != "accepted") throw ProtocolFailure(receipt.optString("errorCode", "COMMAND_REJECTED"))
                val key = "${expected.partition}:$requestId"
                if (actualResponse != null && drafts.getString(key, null) == actualResponse.toString()) drafts.edit().remove(key).apply()
                ui {
                    if (owner === expected) {
                        complete(null)
                        if (current(expected)) notice(mobileText(when (actualMethod) {
                            "questions.cancel" -> R.string.mobile_skip_choice_submitted
                            "questions.retry" -> R.string.inbox_redelivery_requested
                            else -> R.string.mobile_answer_submitted
                        }))
                    }
                }
            } catch (error: Exception) {
                val failure = MobileOperationFailure.from(error)
                ui { if (owner === expected) complete(failure) }
            }
        }
    }

    private fun current(expected: Owner) = owner === expected && expected.client.isConnected && expected.client.identity?.partition == expected.partition
    private fun requireCurrent(expected: Owner) { if (!current(expected)) throw ProtocolFailure("SOURCE_CHANGED") }
}

internal object MobileQuestionCommands {
    fun pending(items: List<OutboxItem>, partition: String, conversationId: String, branchId: String, requestId: String): OutboxItem? = items.firstOrNull { item ->
        item.partition == partition && item.state !in setOf("accepted", "rejected") && item.method in setOf("questions.answer", "questions.cancel", "questions.retry") &&
            item.envelope.optJSONObject("intent")?.let { intent ->
                intent.optString("conversationId") == conversationId && intent.optString("branchId") == branchId && intent.optString("requestId") == requestId
            } == true
    }
}
