package app.uselexora.mobile.ui

import android.app.Activity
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
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileQuantity
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.network.ApprovalDocuments
import app.uselexora.mobile.network.BrowserPrivateResponses
import app.uselexora.mobile.network.ProductClient
import app.uselexora.mobile.protocol.ApprovalReview
import app.uselexora.mobile.protocol.CommandOutbox
import app.uselexora.mobile.protocol.CommandReceipt
import app.uselexora.mobile.protocol.ConversationTarget
import app.uselexora.mobile.protocol.MobileContentAdapter
import app.uselexora.mobile.protocol.ProductIdentity
import app.uselexora.mobile.protocol.ProductSubscription
import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.protocol.ProtocolSchemas
import app.uselexora.mobile.session.MobileOperationFailure
import app.uselexora.mobile.storage.LocalStore
import org.json.JSONArray
import org.json.JSONObject

class TaskOperations(
    private val activity: Activity,
    private val store: LocalStore,
    private val client: () -> ProductClient,
    private val approvalDocuments: ApprovalDocuments,
    private val schemas: ProtocolSchemas,
    private val work: (() -> Unit) -> Unit,
    private val ui: (() -> Unit) -> Unit,
    private val changed: (JSONObject?) -> Unit,
) {
    private data class OperationOwner(val connection: ProductClient, val identity: ProductIdentity)
    private fun captureOwner(): OperationOwner? = runCatching { client().let { connection -> connection.identity?.let { OperationOwner(connection, it) } } }.getOrNull()
    private fun isCurrent(owner: OperationOwner): Boolean = owner.connection.isConnected && owner.connection.identity == owner.identity && runCatching { client() === owner.connection }.getOrDefault(false)
    private fun requireCurrent(owner: OperationOwner) { if (!isCurrent(owner)) throw ProtocolFailure("SOURCE_CHANGED") }
    private fun onOwner(expected: OperationOwner?, operation: (OperationOwner) -> Unit) = work {
        val owner = expected ?: throw ProtocolFailure("NOT_CONNECTED")
        requireCurrent(owner)
        operation(owner)
    }

    private var reviewSession: ApprovalDialog.Session? = null
    var onReadStateChanged: (JSONObject, Boolean) -> Unit = { _, _ -> }
    private var reviewSubscription: ProductSubscription? = null
    @Volatile private var reviewGeneration = 0L

    fun closeReview() {
        reviewGeneration++
        reviewSession?.close()
        reviewSession = null
        reviewSubscription?.close()
        reviewSubscription = null
    }

    fun approvals(cursor: String? = null): Unit = approvals(captureOwner(), cursor, null)
    fun approvalsForTask(conversationId: String, branchId: String? = null): Unit = approvals(captureOwner(), null, conversationId, branchId)

    private fun approvals(expected: OperationOwner?, cursor: String?, conversationId: String?, branchId: String? = null): Unit = onOwner(expected) { owner ->
        val params = JSONObject().put("status", "pending").put("cursor", cursor ?: JSONObject.NULL)
        conversationId?.let { params.put("conversationId", it) }
        branchId?.let { params.put("branchId", it) }
        val result = owner.connection.call("approvals.list", params)
        val items = result.getJSONArray("items")
        ui {
            if (!isCurrent(owner)) return@ui
            val entries = (0 until items.length()).map { index ->
                MobileDialogListItem(
                    title = items.getJSONObject(index).getString("summary"),
                    icon = Icons.Outlined.FactCheck,
                )
            }
            MobileDialog.showList(
                activity = activity,
                title = mobileText(R.string.mobile_operation_awaiting_review),
                icon = Icons.Outlined.Shield,
                items = entries,
                negative = MobileDialogAction(mobileText(R.string.review_close)),
                neutral = if (!result.isNull("nextCursor")) {
                    MobileDialogAction(mobileText(R.string.next_page)) {
                        approvals(owner, result.getString("nextCursor"), conversationId, branchId)
                    }
                } else null,
                onSelect = { index -> review(owner, items.getJSONObject(index)) },
            )
        }
    }

    fun review(approval: JSONObject) = review(captureOwner(), approval)

    private fun review(expected: OperationOwner?, approval: JSONObject) {
        closeReview()
        val generation = reviewGeneration
        onOwner(expected) { owner ->
            val current = owner.connection
            val fresh = approvalDocuments.get(current, approval.getString("id"))
            val conversationId = fresh.optString("conversationId").takeIf { it.isNotBlank() && it != "null" }
                ?: (current.callValue("runs.get", JSONObject().put("runId", fresh.getString("runId"))) as? JSONObject)?.getString("conversationId")
                ?: throw ProtocolFailure("OBJECT_DELETED")
            val task = current.callValue("conversations.get", JSONObject().put("conversationId", conversationId)) as? JSONObject ?: throw ProtocolFailure("OBJECT_DELETED")
            ui {
                if (generation != reviewGeneration || !isCurrent(owner)) return@ui
                lateinit var session: ApprovalDialog.Session
                fun active() = generation == reviewGeneration && isCurrent(owner)
                fun refresh() {
                    val latest = current.callValue("approvals.get", JSONObject().put("approvalId", fresh.getString("id"))) as? JSONObject
                    val attached = latest?.let { runCatching { ApprovalDocuments.attach(it, fresh) }.getOrNull() }
                    val decision = if (attached != null && attached.optString("status") != "pending" && current.supports("approvals.getDecision")) {
                        current.callValue("approvals.getDecision", JSONObject().put("approvalId", fresh.getString("id"))) as? JSONObject
                    } else null
                    ui {
                        if (active()) {
                            if (attached == null) session.invalidate(mobileText(R.string.review_changed))
                            else session.update(attached, decision)
                        }
                    }
                }
                session = ApprovalDialog.show(
                    activity = activity,
                    approval = fresh,
                    now = { current.serverNow() },
                    decide = { decision -> resolve(owner, fresh, decision, generation) },
                    onClosed = {
                        if (generation == reviewGeneration) {
                            reviewGeneration++
                            reviewSession = null
                            reviewSubscription?.close()
                            reviewSubscription = null
                        }
                    },
                    taskTitle = task.getString("title"),
                    privateResponses = BrowserPrivateResponses(current, schemas, fresh, ::active),
                    refreshStatus = { work { if (active()) refresh() } },
                )
                reviewSession = session
                session.setSynchronized(false)
                reviewSubscription = ProductSubscription(
                    current, schemas,
                    snapshot = { _, _ -> refresh() },
                    changes = { _, changes ->
                        if (changes.any { it.optString("id") == fresh.getString("id") || it.optJSONObject("value")?.optString("id") == fresh.getString("id") }) refresh()
                    },
                    state = { state -> ui { if (active()) session.setSynchronized(state == "SYNCHRONIZED") } },
                )
                reviewSubscription!!.subscribe("approvalInbox")
            }
        }
    }

    private fun resolve(expected: OperationOwner, reviewed: JSONObject, decision: String, generation: Long) = onOwner(expected) { owner ->
        val current = owner.connection
        fun revisit() = ui { if (generation == reviewGeneration && isCurrent(owner)) review(owner, reviewed) }
        val id = reviewed.getString("id")
        val latest = current.callValue("approvals.get", JSONObject().put("approvalId", id)) as? JSONObject ?: throw ProtocolFailure("OBJECT_DELETED")
        if (latest.getString("status") != "pending") { revisit(); return@onOwner }
        val version = reviewed.getJSONObject("review").getString("reviewVersion")
        if (latest.optJSONObject("review")?.optString("reviewVersion") != version ||
            latest.optString("runId") != reviewed.getString("runId") ||
            decision !in ApprovalReview.decisions(ApprovalDocuments.attach(latest, reviewed), current.serverNow())
        ) throw ProtocolFailure("REVIEW_CHANGED")
        val intent = JSONObject().put("approvalId", id).put("runId", reviewed.getString("runId")).put("reviewVersion", version).put("decision", decision)
        requireCurrent(owner)
        val receipt = CommandOutbox(store).submit(current, "approvals.resolve", intent)
        if (receipt.getString("decision") != "accepted") {
            if (receipt.optString("errorCode") == "APPROVAL_ALREADY_RESOLVED") { revisit(); return@onOwner }
            throw ProtocolFailure(receipt.optString("errorCode", "COMMAND_REJECTED"))
        }
        ui { if (isCurrent(owner)) changed(null) }
    }

    fun queue(task: ConversationTarget, cursor: String? = null): Unit = queue(captureOwner(), task, cursor)

    private fun queue(expected: OperationOwner?, task: ConversationTarget, cursor: String?): Unit = onOwner(expected) { owner ->
        val result = owner.connection.call("chat.queue.list", task.params().put("limit", 100).put("cursor", cursor ?: JSONObject.NULL))
        val items = result.getJSONArray("items")
        ui {
            if (!isCurrent(owner)) return@ui
            val entries = (0 until items.length()).map { index ->
                val item = items.getJSONObject(index)
                val paused = item.getString("state") == "paused"
                MobileDialogListItem(
                    title = "${if (paused) mobileText(R.string.mobile_paused) else mobileText(R.string.mobile_queued)} · ${queueSummary(item, true)}",
                    icon = if (paused) Icons.Outlined.PauseCircleOutline else Icons.Outlined.Schedule,
                )
            }
            MobileDialog.showList(
                activity = activity,
                title = mobileText(R.string.mobile_input_waiting_to_send),
                icon = Icons.Outlined.Queue,
                items = entries,
                negative = MobileDialogAction(mobileText(R.string.review_close)),
                neutral = if (!result.isNull("nextCursor")) {
                    MobileDialogAction(mobileText(R.string.next_page)) { queue(owner, task, result.getString("nextCursor")) }
                } else null,
                onSelect = { index -> queueItem(owner, task, cursor, items.getJSONObject(index)) },
            )
        }
    }

    private fun queueControl(owner: OperationOwner, task: ConversationTarget, id: String): JSONObject? {
        if (!owner.connection.supports("conversations.getQueueControls")) return null
        var cursor: String? = null
        val cursors = mutableSetOf<String>()
        do {
            requireCurrent(owner)
            val page = owner.connection.call("conversations.getQueueControls", task.params().put("limit", 100).put("cursor", cursor ?: JSONObject.NULL))
            val items = page.getJSONArray("items")
            for (index in 0 until items.length()) items.getJSONObject(index).let { if (it.getString("id") == id) return it }
            cursor = (page.opt("nextCursor") as? String)?.takeIf { it.isNotEmpty() }
            if (cursor != null && !cursors.add(cursor)) throw ProtocolFailure("PROTOCOL_INCOMPATIBLE")
        } while (cursor != null)
        return null
    }

    @OptIn(ExperimentalLayoutApi::class)
    private fun queueItem(owner: OperationOwner, task: ConversationTarget, cursor: String?, original: JSONObject) {
        if (!isCurrent(owner)) return
        val supportsControls = owner.connection.supports("conversations.getQueueControls")
        val itemState = mutableStateOf(JSONObject(original.toString()))
        val controlState = mutableStateOf<JSONObject?>(null)
        val statusTextState = mutableStateOf("")
        val statusIsErrorState = mutableStateOf(false)
        val busyState = mutableStateOf(false)
        val actionsState = mutableStateOf<List<String>>(emptyList())
        lateinit var shown: MobileDialogHandle

        fun render(message: String? = null, isError: Boolean = false) {
            val item = itemState.value
            val control = controlState.value
            val delivery = control?.optJSONObject("delivery")?.optString("mode")
            statusTextState.value = listOfNotNull(
                when (delivery) {
                    "current" -> mobileText(R.string.mobile_queue_delivery_current)
                    "next" -> mobileText(R.string.mobile_queue_delivery_next)
                    else -> null
                },
                message ?: if (!supportsControls) mobileText(R.string.mobile_queue_controls_upgrade)
                else if (!MobileQueueControls.matches(item, control)) mobileText(R.string.mobile_queue_controls_refresh)
                else queueBlockedReason(control),
            ).joinToString("\n\n")
            statusIsErrorState.value = isError
        }

        fun load(action: String? = null) {
            if (busyState.value || !shown.isShowing) return
            busyState.value = true
            actionsState.value = emptyList()
            work {
                try {
                    requireCurrent(owner)
                    val currentItem = itemState.value
                    val page = owner.connection.call("chat.queue.list", task.params().put("limit", 100).put("cursor", cursor ?: JSONObject.NULL)).getJSONArray("items")
                    val fresh = (0 until page.length()).map { page.getJSONObject(it) }.firstOrNull { it.getString("id") == currentItem.getString("id") }
                        ?: throw ProtocolFailure("QUEUE_CHANGED")
                    if (fresh.optString("conversationId") != task.conversationId || fresh.optString("branchId") != task.branchId) throw ProtocolFailure("SOURCE_CHANGED")
                    val latest = queueControl(owner, task, fresh.getString("id"))
                    val pending = store.outbox(owner.identity.partition).firstOrNull {
                        it.state !in setOf("accepted", "rejected") && it.method.startsWith("chat.queue.") &&
                            it.envelope.optJSONObject("intent")?.let { intent ->
                                intent.optString("id") == fresh.getString("id") &&
                                    intent.optString("conversationId") == task.conversationId &&
                                    intent.optString("branchId") == task.branchId
                            } == true
                    }
                    if (pending != null) {
                        val checked = CommandOutbox(store).reconcile(owner.connection, pending)
                        if (checked.state !in setOf("accepted", "rejected")) throw ProtocolFailure("COMMAND_RESULT_UNKNOWN")
                        if (action != null) throw ProtocolFailure("QUEUE_CHANGED")
                    }
                    val available = MobileQueueControls.actions(fresh, latest, supportsControls)
                    val currentControl = controlState.value
                    if (action != null && (fresh.getString("revision") != currentItem.getString("revision") || action !in available ||
                            (action == "steer" && !MobileQueueControls.sameSteerTarget(currentControl, latest)))
                    ) {
                        ui {
                            if (shown.isShowing && isCurrent(owner)) {
                                itemState.value = fresh
                                controlState.value = latest
                                render(mobileText(R.string.mobile_queue_controls_refresh))
                            }
                        }
                    } else if (action != null) {
                        requireCurrent(owner)
                        val intent = MobileQueueControls.intent(fresh, latest, action)
                        CommandReceipt.requireAccepted(CommandOutbox(store).submit(owner.connection, "chat.queue.$action", intent))
                        ui {
                            if (shown.isShowing && isCurrent(owner)) {
                                shown.dismiss()
                                changed(null)
                                if (action == "steer") {
                                    MobileDialog.showMessage(
                                        activity = activity,
                                        title = mobileText(R.string.mobile_supplement_request_accepted),
                                        message = mobileText(R.string.mobile_the_supplement_request_for_this_run_was_recorded_check),
                                        icon = Icons.Outlined.CheckCircle,
                                        positive = MobileDialogAction(mobileText(R.string.review_close)),
                                    )
                                }
                            }
                        }
                    } else {
                        ui {
                            if (shown.isShowing && isCurrent(owner)) {
                                itemState.value = fresh
                                controlState.value = latest
                                render()
                            }
                        }
                    }
                } catch (error: Exception) {
                    ui {
                        if (shown.isShowing) {
                            controlState.value = null
                            render(MobileFailurePresentation.message(MobileOperationFailure.from(error)), isError = true)
                        }
                    }
                } finally {
                    ui {
                        busyState.value = false
                        if (shown.isShowing && isCurrent(owner)) {
                            actionsState.value = MobileQueueControls.actions(itemState.value, controlState.value, supportsControls)
                        }
                    }
                }
            }
        }

        shown = MobileDialog.showCustom(activity = activity) { dismiss ->
            val skin = rememberMobileDialogSkin()
            val colors = MaterialTheme.colorScheme
            val item = itemState.value
            val statusText = statusTextState.value
            val busy = busyState.value
            val available = actionsState.value

            SkinnedDialogSurface(skin = skin) {
                Column(Modifier.fillMaxWidth()) {
                    SkinnedDialogHeader(
                        title = mobileText(R.string.mobile_handle_loaded_input),
                        icon = Icons.Outlined.Schedule,
                        onClose = dismiss,
                        skin = skin,
                    )
                    Column(
                        modifier = Modifier
                            .weight(1f, fill = false)
                            .fillMaxWidth()
                            .verticalScroll(rememberScrollState())
                            .padding(horizontal = 20.dp, vertical = 14.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Surface(
                            modifier = Modifier.fillMaxWidth(),
                            shape = skin.cardShape,
                            color = colors.surface.scaleAlpha(if (skin.kind == MobileDialogKind.Paper) 0.65f else 0.78f),
                            border = BorderStroke(1.dp, colors.outlineVariant),
                        ) {
                            SelectionContainer {
                                Text(
                                    text = queueSummary(item, false),
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = colors.onSurface,
                                    modifier = Modifier.padding(14.dp),
                                )
                            }
                        }
                        if (busy || statusText.isNotBlank()) {
                            SkinnedDialogStatusBanner(
                                text = statusText.ifBlank { mobileText(R.string.label_refresh) },
                                isError = !busy && statusIsErrorState.value,
                                isLoading = busy,
                                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                                skin = skin,
                            )
                        }
                        if (available.isNotEmpty()) {
                            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                available.forEach { actionKey ->
                                    val label = when (actionKey) {
                                        "cancel" -> mobileText(R.string.mobile_remove_this_input)
                                        "continue" -> mobileText(R.string.mobile_resume_this_input)
                                        else -> mobileText(R.string.mobile_send_to_the_current_run)
                                    }
                                    if (actionKey == "cancel") {
                                        SkinnedSecondaryButton(
                                            label = label,
                                            destructive = true,
                                            enabled = !busy,
                                            modifier = Modifier.fillMaxWidth(),
                                            skin = skin,
                                            onClick = { load(actionKey) },
                                        )
                                    } else {
                                        SkinnedPrimaryButton(
                                            label = label,
                                            enabled = !busy,
                                            modifier = Modifier.fillMaxWidth(),
                                            skin = skin,
                                            onClick = { load(actionKey) },
                                        )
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
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        SkinnedTextButton(
                            label = mobileText(R.string.label_refresh),
                            enabled = !busy,
                            onClick = { load() },
                            skin = skin,
                        )
                        SkinnedSecondaryButton(
                            label = mobileText(R.string.review_close),
                            onClick = dismiss,
                            skin = skin,
                        )
                    }
                }
            }
        }
        load()
    }

    private fun queueSummary(item: JSONObject, compact: Boolean): String {
        val body = MobileContentAdapter.text(item.getJSONObject("content")).ifBlank { mobileText(R.string.mobile_queue_no_text) }
        val attachments = MobileQueueControls.attachmentCount(item)
        return listOfNotNull(
            if (compact) MobileContentAdapter.summary(body, 160) else body,
            if (attachments > 0) mobileQuantity(R.plurals.mobile_queue_attachments, attachments) else null,
        ).joinToString("\n")
    }

    private fun queueBlockedReason(control: JSONObject?): String? = when (control?.optString("blockedReason")) {
        "target_unavailable" -> mobileText(R.string.mobile_queue_target_unavailable)
        "input_incompatible" -> mobileText(R.string.mobile_queue_input_incompatible)
        "busy" -> mobileText(R.string.mobile_queue_busy)
        "service_unavailable" -> mobileText(R.string.error_service_unreachable)
        "input_unavailable" -> mobileText(R.string.mobile_queue_input_unavailable)
        "archived" -> mobileText(R.string.mobile_queue_archived)
        else -> null
    }

    fun stopRun(run: JSONObject, onAccepted: (String) -> Unit) {
        val selected = JSONObject(run.toString())
        onOwner(captureOwner()) { owner ->
            val id = selected.getString("id")
            val generation = selected.getString("generation")
            ui {
                if (!isCurrent(owner)) return@ui
                MobileDialog.showMessage(
                    activity = activity,
                    title = mobileText(R.string.mobile_stop_this_run),
                    message = mobileText(R.string.mobile_only_this_run_will_stop_queued_inputs_will_not),
                    icon = Icons.Outlined.StopCircle,
                    negative = MobileDialogAction(mobileText(R.string.label_cancel)),
                    positive = MobileDialogAction(mobileText(R.string.mobile_stop_run), destructive = true) {
                        onOwner(owner) cancel@{ currentOwner ->
                            val current = currentOwner.connection.callValue("runs.get", JSONObject().put("runId", id)) as? JSONObject ?: throw ProtocolFailure("OBJECT_DELETED")
                            if (current.getString("generation") != generation || current.getString("conversationId") != selected.getString("conversationId") || current.getString("branchId") != selected.getString("branchId")) {
                                throw ProtocolFailure("SOURCE_CHANGED")
                            }
                            if (current.getString("status") !in setOf("queued", "running")) {
                                ui {
                                    if (isCurrent(currentOwner)) {
                                        MobileDialog.showMessage(
                                            activity = activity,
                                            title = mobileText(R.string.mobile_run_already_finished),
                                            message = mobileText(R.string.mobile_this_run_has_finished_and_no_longer_needs_to),
                                            icon = Icons.Outlined.Info,
                                            positive = MobileDialogAction(mobileText(R.string.review_close)),
                                        )
                                    }
                                }
                                return@cancel
                            }
                            requireCurrent(currentOwner)
                            val intent = JSONObject().put("runId", id).put("expectedRunGeneration", generation)
                            val receipt = CommandOutbox(store).submit(currentOwner.connection, "chat.cancel", intent)
                            CommandReceipt.requireAccepted(receipt)
                            ui { if (isCurrent(currentOwner)) onAccepted(id) }
                        }
                    },
                )
            }
        }
    }

    fun runs(task: ConversationTarget, cursor: String? = null): Unit = runs(captureOwner(), task, cursor)

    private fun runs(expected: OperationOwner?, task: ConversationTarget, cursor: String?): Unit = onOwner(expected) { owner ->
        val result = owner.connection.call("runs.list", task.params().put("cursor", cursor ?: JSONObject.NULL))
        val items = result.getJSONArray("items")
        ui {
            if (!isCurrent(owner)) return@ui
            val entries = (0 until items.length()).map { index ->
                val run = items.getJSONObject(index)
                val status = run.getString("status")
                MobileDialogListItem(
                    title = "${runStatus(status)} · ${run.getString("startedAt")}",
                    icon = when (status) {
                        "running", "queued" -> Icons.Outlined.PlayCircleOutline
                        "completed" -> Icons.Outlined.CheckCircle
                        "failed" -> Icons.Outlined.ErrorOutline
                        else -> Icons.Outlined.Cancel
                    },
                )
            }
            MobileDialog.showList(
                activity = activity,
                title = mobileText(R.string.mobile_task_run),
                icon = Icons.Outlined.History,
                items = entries,
                negative = MobileDialogAction(mobileText(R.string.review_close)),
                neutral = if (!result.isNull("nextCursor")) {
                    MobileDialogAction(mobileText(R.string.next_page)) { runs(owner, task, result.getString("nextCursor")) }
                } else null,
                onSelect = { index -> showRun(owner, items.getJSONObject(index).getString("id")) },
            )
        }
    }

    fun showRun(id: String, stopAccepted: Boolean = false): Unit = showRun(captureOwner(), id, stopAccepted)

    private fun showRun(expected: OperationOwner?, id: String, stopAccepted: Boolean = false): Unit = onOwner(expected) { owner ->
        val current = owner.connection
        val run = current.callValue("runs.get", JSONObject().put("runId", id)) as? JSONObject ?: throw ProtocolFailure("OBJECT_DELETED")
        val execution = if (current.supports("runs.getExecutionState")) current.callValue("runs.getExecutionState", JSONObject().put("runId", id)) as? JSONObject else null
        if (execution != null && execution.getString("generation") != run.getString("generation")) throw ProtocolFailure("SOURCE_CHANGED")
        val resources = when (execution?.optString("resources")) {
            "released" -> mobileText(R.string.mobile_released)
            "occupied" -> mobileText(R.string.mobile_still_in_use)
            else -> mobileText(R.string.mobile_not_yet_confirmed)
        }
        val phase = when (execution?.optString("phase")) {
            "queued" -> mobileText(R.string.mobile_queued)
            "preparing" -> mobileText(R.string.mobile_preparing)
            "working" -> mobileText(R.string.mobile_running)
            "waiting" -> mobileText(R.string.mobile_waiting)
            "closing" -> mobileText(R.string.mobile_finishing)
            "closed" -> mobileText(R.string.mobile_finished)
            else -> mobileText(R.string.unknown)
        }
        val details = mobileText(R.string.mobile_run_execution_phase_service_resources, runStatus(run.getString("status")), phase, resources) +
            if (execution?.optBoolean("cancelRequested") == true || stopAccepted) mobileText(R.string.mobile_stop_request_accepted_check_the_current_status_to_confirm) else ""
        ui {
            if (!isCurrent(owner)) return@ui
            val positive = when {
                run.getString("status") in setOf("queued", "running") && execution?.optBoolean("cancelRequested") != true -> {
                    MobileDialogAction(mobileText(R.string.mobile_stop_run), destructive = true) {
                        MobileDialog.showMessage(
                            activity = activity,
                            title = mobileText(R.string.mobile_stop_this_run),
                            message = mobileText(R.string.mobile_only_the_selected_run_will_stop_queued_inputs_will),
                            icon = Icons.Outlined.StopCircle,
                            negative = MobileDialogAction(mobileText(R.string.label_cancel)),
                            positive = MobileDialogAction(mobileText(R.string.mobile_stop_run), destructive = true) {
                                command(owner, "chat.cancel", JSONObject().put("runId", id).put("expectedRunGeneration", run.getString("generation")))
                            },
                        )
                    }
                }
                run.getString("status") !in setOf("queued", "running") && (execution == null || execution.optString("resources") == "released") -> {
                    MobileDialogAction(mobileText(R.string.label_regenerate)) {
                        MobileDialog.showMessage(
                            activity = activity,
                            title = mobileText(R.string.mobile_regenerate_this_reply),
                            message = mobileText(R.string.mobile_a_new_reply_will_be_generated_from_this_run),
                            icon = Icons.Outlined.Refresh,
                            negative = MobileDialogAction(mobileText(R.string.label_cancel)),
                            positive = MobileDialogAction(mobileText(R.string.label_regenerate)) {
                                command(owner, "chat.regenerateAssistant", JSONObject().put("conversationId", run.getString("conversationId")).put("sourceRunId", id))
                            },
                        )
                    }
                }
                else -> null
            }
            MobileDialog.showMessage(
                activity = activity,
                title = if (stopAccepted) mobileText(R.string.mobile_stop_request_accepted) else mobileText(R.string.mobile_this_run),
                message = details,
                icon = Icons.Outlined.Tune,
                selectable = true,
                negative = MobileDialogAction(mobileText(R.string.review_close)),
                neutral = MobileDialogAction(mobileText(R.string.mobile_refresh_status)) { showRun(owner, id) },
                positive = positive,
            )
        }
    }

    private fun runStatus(value: String) = when (value) {
        "queued" -> mobileText(R.string.mobile_queued)
        "running" -> mobileText(R.string.mobile_running_2)
        "completed" -> mobileText(R.string.mobile_completed)
        "failed" -> mobileText(R.string.mobile_execution_failed)
        "cancelled" -> mobileText(R.string.mobile_cancelled)
        else -> mobileText(R.string.mobile_unknown_status)
    }

    fun readState(task: JSONObject): Unit = onOwner(captureOwner()) { owner ->
        val items = owner.connection.callValue("taskMarks.states", JSONObject().put("conversationIds", JSONArray().put(task.getString("id")))) as? JSONArray
            ?: throw ProtocolFailure("PROTOCOL_INCOMPATIBLE")
        val state = (0 until items.length()).map { items.getJSONObject(it) }.firstOrNull { it.getString("conversationId") == task.getString("id") }
            ?: throw ProtocolFailure("OBJECT_DELETED")
        ui {
            if (!isCurrent(owner)) return@ui
            val unread = state.getBoolean("unread")
            MobileDialog.showMessage(
                activity = activity,
                title = if (unread) mobileText(R.string.mobile_this_task_has_unread_results) else mobileText(R.string.mobile_this_task_has_been_read),
                message = task.optString("title"),
                icon = if (unread) Icons.Outlined.MarkEmailUnread else Icons.Outlined.MarkEmailRead,
                negative = MobileDialogAction(mobileText(R.string.review_close)),
                positive = MobileDialogAction(if (unread) mobileText(R.string.mobile_mark_as_read) else mobileText(R.string.mobile_mark_as_unread)) {
                    if (!isCurrent(owner)) return@MobileDialogAction
                    onReadStateChanged(state, unread)
                    command(
                        owner,
                        "taskMarks.setRead",
                        JSONObject()
                            .put("conversationId", state.getString("conversationId"))
                            .put("resultRunId", state.get("resultRunId"))
                            .put("readRevision", state.getString("readRevision"))
                            .put("read", unread),
                    )
                },
            )
        }
    }

    fun command(method: String, intent: JSONObject) = command(captureOwner(), method, intent)

    private fun command(expected: OperationOwner?, method: String, intent: JSONObject) = onOwner(expected) { owner ->
        requireCurrent(owner)
        val receipt = CommandOutbox(store).submit(owner.connection, method, intent)
        CommandReceipt.requireAccepted(receipt)
        ui {
            if (!isCurrent(owner)) return@ui
            changed(if (method in setOf("chat.regenerateAssistant", "conversations.activateBranch")) receipt else null)
            if (method == "chat.cancel") showRun(owner, intent.getString("runId"), true)
            else if (method == "chat.queue.steer") {
                MobileDialog.showMessage(
                    activity = activity,
                    title = mobileText(R.string.mobile_supplement_request_accepted),
                    message = mobileText(R.string.mobile_the_supplement_request_for_this_run_was_recorded_check),
                    icon = Icons.Outlined.CheckCircle,
                    positive = MobileDialogAction(mobileText(R.string.review_close)),
                )
            }
        }
    }
}

internal object MobileQueueControls {
    fun matches(item: JSONObject, control: JSONObject?) = control != null && item.optString("id").isNotEmpty() &&
        item.optString("id") == control.optString("id") && item.optString("revision").isNotEmpty() && item.optString("revision") == control.optString("revision")

    fun actions(item: JSONObject, control: JSONObject?, supported: Boolean): List<String> {
        if (item.optString("state") !in setOf("waiting", "paused")) return emptyList()
        if (!supported) return listOf("cancel")
        if (!matches(item, control)) return emptyList()
        val allowed = control!!.optJSONArray("allowedActions") ?: return emptyList()
        val delivery = control.optJSONObject("delivery")
        val unavailableCurrent = delivery?.optString("mode") == "current" && delivery.optJSONObject("target") != null && control.optString("blockedReason") == "target_unavailable"
        val target = control.optJSONObject("steerTarget")
        return (0 until allowed.length()).map { allowed.getString(it) }.distinct().filter { action ->
            action == "cancel" || (!unavailableCurrent && (action == "continue" || action == "steer" && target != null && target.optString("runId").isNotBlank() && target.optString("generation").isNotBlank()))
        }
    }

    fun sameSteerTarget(previous: JSONObject?, current: JSONObject?): Boolean {
        val before = previous?.optJSONObject("steerTarget") ?: return false
        val after = current?.optJSONObject("steerTarget") ?: return false
        return before.optString("runId") == after.optString("runId") && before.optString("generation") == after.optString("generation")
    }

    fun intent(item: JSONObject, control: JSONObject?, action: String): JSONObject = JSONObject()
        .put("conversationId", item.getString("conversationId")).put("branchId", item.getString("branchId"))
        .put("id", item.getString("id")).put("expectedRevision", item.getString("revision")).apply {
            if (action == "steer") {
                val target = control!!.getJSONObject("steerTarget")
                put("targetRunId", target.getString("runId")); put("expectedRunGeneration", target.getString("generation"))
            }
        }

    fun attachmentCount(item: JSONObject): Int {
        val wrapper = item.optJSONObject("content") ?: return 0
        val content = if (wrapper.optString("kind") == "editable") wrapper.optJSONObject("content") ?: return 0 else wrapper
        val ids = mutableSetOf<String>()
        content.optJSONArray("panelResourceIds")?.let { panel -> for (index in 0 until panel.length()) ids.add(panel.getString(index)) }
        content.optJSONArray("body")?.let { body ->
            for (index in 0 until body.length()) body.optJSONObject(index)?.optJSONArray("content")?.let { nodes ->
                for (offset in 0 until nodes.length()) nodes.optJSONObject(offset)?.let { node ->
                    if (node.optString("type") == "resource_ref") node.optString("resourceId").takeIf { it.isNotEmpty() }?.let(ids::add)
                }
            }
        }
        return ids.size
    }
}
