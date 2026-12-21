package app.uselexora.mobile.ui

import app.uselexora.mobile.i18n.MobileStrings
import app.uselexora.mobile.i18n.mobileText
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import android.Manifest
import android.content.ClipData
import android.content.pm.PackageManager
import android.provider.MediaStore
import androidx.activity.ComponentActivity
import androidx.activity.viewModels
import androidx.activity.compose.setContent
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts.OpenMultipleDocuments
import androidx.activity.result.contract.ActivityResultContracts.PickMultipleVisualMedia
import androidx.activity.result.contract.ActivityResultContracts.PickVisualMedia
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import android.content.Intent
import android.graphics.Color
import android.content.res.ColorStateList
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.net.ConnectivityManager
import android.net.Uri
import android.text.Editable
import android.text.TextWatcher
import android.text.Spanned
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.*
import app.uselexora.mobile.R
import app.uselexora.mobile.BuildConfig
import app.uselexora.mobile.MobileApplication
import app.uselexora.mobile.notifications.NotificationSettings
import app.uselexora.mobile.preview.PreviewPolicy
import app.uselexora.mobile.preview.PreviewActivity
import androidx.core.content.FileProvider
import app.uselexora.mobile.network.ApprovalDocuments
import app.uselexora.mobile.network.MobileFiles
import app.uselexora.mobile.storage.TransferStore
import app.uselexora.mobile.storage.panelIds
import app.uselexora.mobile.network.MobileConnection
import app.uselexora.mobile.network.RelayLoginBinding
import app.uselexora.mobile.network.RelaySession
import app.uselexora.mobile.network.relayOrigin
import app.uselexora.mobile.session.MobileConnectionPhase
import app.uselexora.mobile.session.MobileConnectionSession
import app.uselexora.mobile.session.AcceptedInputEcho
import app.uselexora.mobile.session.MobileComposerSession
import app.uselexora.mobile.session.MobileOperations
import app.uselexora.mobile.session.MobileOperationOwner
import app.uselexora.mobile.session.MobileOperationFailure
import app.uselexora.mobile.session.MobileTaskReadModel
import app.uselexora.mobile.network.ProductClient
import app.uselexora.mobile.protocol.ExecutionMode
import app.uselexora.mobile.protocol.DraftContext
import app.uselexora.mobile.protocol.ExecutionSettings
import app.uselexora.mobile.protocol.NewTaskDefaults
import app.uselexora.mobile.protocol.MobileMessageDetail
import app.uselexora.mobile.storage.LocalDraft
import app.uselexora.mobile.protocol.CommandOutbox
import app.uselexora.mobile.protocol.CommandReceipt
import app.uselexora.mobile.protocol.ConversationTarget
import app.uselexora.mobile.protocol.workbenchOverviewTopic
import app.uselexora.mobile.protocol.TaskModelLane
import app.uselexora.mobile.protocol.TaskModelTarget
import app.uselexora.mobile.protocol.TaskModelEdit
import app.uselexora.mobile.protocol.HistorySource
import app.uselexora.mobile.protocol.MobileContentAdapter
import app.uselexora.mobile.protocol.MobileMessagePresentation
import app.uselexora.mobile.protocol.ProductIdentity
import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.protocol.ProtocolSchemas
import app.uselexora.mobile.protocol.ProductSubscription
import app.uselexora.mobile.storage.PhotoStore
import app.uselexora.mobile.storage.DocumentExport
import app.uselexora.mobile.storage.LocalFiles
import app.uselexora.mobile.storage.ComposerEdit
import app.uselexora.mobile.storage.ComposerMemory
import app.uselexora.mobile.storage.MaterialDrafts
import app.uselexora.mobile.storage.LocalStore
import app.uselexora.mobile.storage.ReadCache
import app.uselexora.mobile.watch.WatchRuntime
import app.uselexora.mobile.notifications.NotificationTarget
import app.uselexora.mobile.notifications.TaskNotificationKind
import app.uselexora.mobile.watch.WatchStatus
import com.google.zxing.integration.android.IntentIntegrator
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors

class MainActivity : ComponentActivity() {
    private val ui = MobileUiState()
    private val relaySignIn by viewModels<RelaySignIn>()
    private val screenHistory = ArrayDeque<MobileScreen>()
    private var details by androidx.compose.runtime.mutableStateOf<Map<String, MobileMessageDetail>>(emptyMap())
    private val navigationStore by lazy { getSharedPreferences("mobile-navigation", MODE_PRIVATE) }
    private lateinit var composer: EditText
    private lateinit var store: LocalStore
    private lateinit var schemas: ProtocolSchemas
    private lateinit var avatars: ReaderAvatars
    private lateinit var connection: MobileConnection
    private var pairingActive = false
    private lateinit var transfers: TransferStore
    private lateinit var files: MobileFiles
    private lateinit var attachmentWork: ComposerAttachmentWork
    private val registering = mutableMapOf<String, JSONObject>()
    private var displayedInputId: String? = null
    private var attachmentRead = 0L
    private var refreshScheduled = false
    private lateinit var downloadActions: DownloadActions
    private val taskFileCopies by lazy { TaskFileCopies(this, transfers, store) }
    private val downloadingResources = mutableSetOf<String>()
    private lateinit var operations: TaskOperations
    private lateinit var questions: MobileQuestions
    private var messageItems = listOf<JSONObject>()
    private val acceptedEchoes = mutableMapOf<String, AcceptedInputEcho>()
    private var localEcho: LocalInputEcho? = null
        set(value) { field = value; displayedMessages = null }
    private var reading = ConversationReadingWindow()
    private val liveMessages get() = reading.latest.messages
    private var projectedTurnWindow = false
    private var readyContext: String? = null
    private var historyRequest = 0L
    private var latestRequest = 0L
    private var discoveryOwner = ""
    private var executionPickerOwner: String? = null
    private var executionPickerScope: String? = null
    private val discoveryController by lazy { TaskDiscoveryController(ui, { client }, { "$partition:$connectionGeneration:${ui.screen}:${workbenchOverviewTopic(ui.selectedSpaceId)}:${ui.taskFilter}:${selectedTask?.optString("id")}:${ui.discovery.archived}" }, ::work, ::onUi) }
    private fun liveContext() = "$partition:$connectionGeneration:$activeTopic"
    private val network = Executors.newSingleThreadExecutor()
    private lateinit var input: MobileComposerSession
    private var saveFeedbackClear: Runnable? = null
    private var resultReadKey: String? = null
    private var notificationResultRun: String? = null
    private var readerResumed by androidx.compose.runtime.mutableStateOf(false)
    @Volatile private var readerFocused = false
    private val readResults = java.util.concurrent.ConcurrentHashMap.newKeySet<Pair<Long, Triple<String, String, String>>>()
    private val suppressedReadResults = java.util.concurrent.ConcurrentHashMap.newKeySet<Triple<String, String, String>>()
    private lateinit var session: MobileConnectionSession
    private val client get() = session.client
    private val subscription get() = session.subscription
    private val connectionGeneration get() = session.generation
    private val foreground get() = session.foreground
    private lateinit var readModel: MobileTaskReadModel
    private var projectedTaskSource: JSONObject? = null
    private val taskPager by lazy { pager(ui.taskPage) }
    private val materialPager by lazy { pager(ui.materialPage) }
    private fun pager(page: WorkbenchTaskPage) = WorkbenchTaskPager(page, readModel, { partition }, { client }, ::work, ::onUi)
    private var overviewScope: Pair<String, String>? = null
    private var selection: Pair<ProductClient, String>? = null
    private var warmedTaskSource: List<JSONObject>? = null
    private var displayedMessages: List<JSONObject>? = null
    private var displayedTask: JSONObject? = null
    private var conversationTarget: ConversationTarget? = null
    private val activeTopic get() = conversationTarget?.topic ?: workbenchOverviewTopic(ui.selectedSpaceId)
    private var partition: String
        get() = input.scope.partition
        set(value) { input.select(value, input.scope.target); if (::downloadActions.isInitialized) downloadActions.bind(value) }
    private var scope: String
        get() = input.scope.target
        set(value) { input.select(input.scope.partition, value) }
    private var writingView = false
    private var selectedTask: JSONObject? = null
    private var model: JSONObject? = null
    private var inheritedModel: JSONObject? = null
    private var modelContextKey = ""
    private var modelContextRequest = 0L
    private var savedExecution: JSONObject? = null
    private var openingNewTaskDraft = false
    private class NewTaskEntry(val owner: MobileOperationOwner, var readingDefaults: Boolean,
        var defaults: NewTaskDefaults? = null, var failed: Boolean = false)
    private var newTaskEntry: NewTaskEntry? = null
    private val currentEntry get() = newTaskEntry?.takeIf { isCurrent(it.owner) }
    private val executionConfig get() = savedExecution ?: currentEntry?.defaults?.execution
    private var changingExecution = false
    private var spaceId: String? = null
    private var spaceName: String? = null
    private var demo = false
    private var readerBenchmark: MobileReaderBenchmark? = null
    @Volatile private var destroyed = false
    private var disconnecting = false
    private val streamHandler = Handler(Looper.getMainLooper())
    private val taskItems get() = ui.taskPage.rows
    private var navigation = 0L
    private var pendingFileTarget: JSONObject? = null
    private var pendingCapturePath: String? = null
    private var pendingSave: JSONObject? = null
    private var pendingInstall: JSONObject? = null
    private var pendingPreview: JSONObject? = null
    private val incomingMaterials = ArrayDeque<IncomingMaterial>()
    private var pendingNotification: JSONObject? = null
    private var taskFeed: ProductSubscription? = null
    private var unsupportedAttentionOwner: String? = null

    override fun attachBaseContext(base: android.content.Context) {
        super.attachBaseContext(MobileStrings.localizedContext(base))
    }
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        MobileAppearance.load(this)
        store = LocalStore(this)
        schemas = MobileApplication.schemas(this)
        avatars = ReaderAvatars(this, schemas)
        connection = (application as MobileApplication).connection
        transfers = TransferStore(this)
        ui.inputThumbnails = InputThumbnails(applicationContext, transfers)
        input = MobileComposerSession(store, ComposerMemory(store, transfers), disk, streamHandler, ::onUi)
        files = MobileFiles(this, transfers, store, connection)
        attachmentWork = ComposerAttachmentWork(store, transfers, files, ::attachmentChanged) { record, failure ->
            onUi { if (ownsVisibleSlot(record)) showNotice(MobileFailurePresentation.message(failure)) }
        }
        downloadActions = DownloadActions(this, ui, connection, taskFileCopies, app.uselexora.mobile.storage.SavedDownloadFiles(this, transfers, store), ::operationOwner, ::showNotice, state)
        pendingFileTarget = state?.getString("fileTarget")?.let { JSONObject(it) }
        pendingCapturePath = state?.getString("capturePath")
        pendingSave = state?.getString("pendingSave")?.let { JSONObject(it) }
        pendingPreview = state?.getString("pendingPreview")?.let { JSONObject(it) }
        state?.getString("incomingMaterials")?.let { raw -> val values = JSONArray(raw); for (index in 0 until values.length()) incomingMaterials.addLast(IncomingMaterial.restore(values.getJSONObject(index))) }
        operations = TaskOperations(this, store, ::connected, ApprovalDocuments(connection), schemas, ::work, ::onUi) { receipt ->
            if (receipt == null) {
                if (conversationTarget == null) refreshTasks()
                else if (subscription != null) bindPrimary(force = true) else selectedTask?.let { showTask(it) }
            } else {
                val topic = activeTopic
                val current = client
                val owner = partition
                if (current != null) work {
                    val target = receipt.getJSONObject("target")
                    val task = current.call("conversations.get", JSONObject().put("conversationId", target.getString("conversationId")))
                    val destination = ConversationTarget.fromTarget(target)
                    onUi { if (activeTopic == topic && partition == owner && client === current) showTask(task, target = destination) }
                }
            }
        }
        operations.onReadStateChanged = { state, read ->
            val key = Triple(partition, state.getString("conversationId"), state.optString("resultRunId"))
            if (!read) suppressedReadResults.add(key) else suppressedReadResults.remove(key)
        }
        questions = MobileQuestions(this, store, schemas, ::work, ::onUi, { ui.questions = it }, ::showNotice)
        readModel = MobileTaskReadModel(ReadCache(File(cacheDir, "product-read-v1")), schemas, streamHandler,
            context = { MobileTaskReadModel.Context(partition, activeTopic, client, connectionGeneration) }, onUi = ::onUi,
            catalogChanged = { ui.models = it.items; ui.modelProviders = it.providers; ui.modelsLoading = it.loading; ui.modelsError = it.error },
            cachedConversation = { items, branches ->
                branches?.let { if (ui.branches.isEmpty()) ui.branches = it }
                if (items != null && !ui.historyPinned && !ui.historyDetached && readyContext != liveContext()) {
                    projectedTurnWindow = items.any { it.optString("entity") in setOf("historyWindow", "activityGroup") }
                    ui.activityGroups = entities(items, "activityGroup")
                    messageItems = entities(items, "message").filter(::isVisibleReaderMessage)
                    ui.awaitingCachedStructure = needsFreshCachedStructure(projectedTurnWindow, messageItems) { client?.supports(it) == true }
                    ui.readingCached = true; syncUi()
                }
            })
        session = MobileConnectionSession(connection, schemas, getSystemService(ConnectivityManager::class.java), streamHandler,
            enabled = { !demo && !disconnecting && !pairingActive }, topic = { activeTopic }, work = ::work, onUi = ::onUi,
            metadataChanged = ::refreshDevices,
            allowHandoff = { NotificationSettings(this).read().watchEnabled },
            released = {
                if (foreground && !demo) WatchRuntime.display.reportForeground(WatchStatus.Offline())
                taskFeed?.close(); taskFeed = null
                resultReadKey = null; ui.resultRead = null
                selection = null
                taskPager.disconnected(); materialPager.disconnected()
                historyRequest++; reading.disconnected(); ui.historyLoading = false
                if (ui.latestLoading) ui.latestError = MobileFailurePresentation.NETWORK_UNAVAILABLE_NOTICE
                latestRequest++; ui.latestLoading = false
                operations.closeReview(); questions.close()
            },
            connected = { authenticated, identity ->
                ui.connectionPhase = MobileConnectionPhase.Idle
                ui.connectionFailure = null
                if (partition != identity.partition) restoreNavigation(identity.partition)
                partition = identity.partition; restoreInput(); refreshDevices(); refreshSpaces(); refreshPendingOperations()
                if (ui.notice == MobileFailurePresentation.NETWORK_UNAVAILABLE_NOTICE || ui.notice == mobileText(R.string.error_not_connected)) ui.notice = ""
                bindPrimary(); bindQuestions(); if (conversationTarget != null) loadBranches()
                if (ui.screen == MobileScreen.Tasks) loadTaskPage()
                startTaskFeed(authenticated, identity.partition)
                checkInputReceipts(authenticated)
                attachmentWork.connected(identity.partition, authenticated)
                openNotificationTarget()
                if (incomingMaterials.isNotEmpty() && !ui.importingMaterial) ui.incomingMaterial = incomingMaterials.first()
                syncUi()
            },
            status = { phase, failure ->
                ui.connectionPhase = phase; ui.connectionFailure = failure
                if (foreground && !demo) WatchRuntime.display.reportForeground(WatchStatus.Offline(phase))
                if (client?.isConnected != true && ui.devices.any { it.connected }) ui.devices = ui.devices.map { it.copy(connected = false) }
                syncUi()
            },
            synchronization = { state ->
                ui.synchronization = state
                if (state != "SYNCHRONIZED") { readyContext = null; ui.conversationReady = false }
                if (state == "SYNCING") ui.syncFailure = ""
                if (conversationTarget == null && state == "UNSYNCHRONIZED") ui.overviewError = mobileText(R.string.mobile_task_update_failed)
                if (conversationTarget != null && state == "UNSYNCHRONIZED" && ui.syncFailure.isBlank()) ui.syncFailure = mobileText(R.string.mobile_sync_failed_input)
                if (state == "SYNCHRONIZED" && ui.pairingPhase == "syncing") ui.pairingPhase = "ready"
                syncUi()
            },
            projection = { topic, items, serial -> readyContext = liveContext(); ui.readingCached = false; ui.syncFailure = ""; renderProjection(topic, items, serial); syncUi() },
            synchronizationFailure = { error ->
                val notice = MobileFailurePresentation.message(MobileOperationFailure.from(error))
                if (conversationTarget == null) ui.overviewError = notice else ui.syncFailure = notice
                readyContext = null; ui.conversationReady = false
            })
        demo = BuildConfig.PROBE_ENABLED && intent.getBooleanExtra("fixture", false)
        if (state != null) session.reconnectAllowed = state.getBoolean("reconnectAllowed", true)
        val savedIdentity = runCatching { if (demo) null else connection.description() }
        partition = if (demo) "fixture:service:profile:generation:device" else savedIdentity.getOrNull()?.let { ProductIdentity.partition(it) } ?: "unpaired-local"
        val savedState = state?.takeIf { it.getString("partition") == partition }
        scope = savedState?.getString("scope") ?: "global"
        selectedTask = savedState?.getString("task")?.let { JSONObject(it) }
        conversationTarget = runCatching { savedState?.getString("topic")?.let(ConversationTarget::fromTopic) }.getOrNull()
        if (savedState == null && !demo && partition != "unpaired-local") restoreNavigation(partition)
        savedState?.getStringArrayList("screenHistory")?.forEach { value -> MobileScreen.entries.firstOrNull { it.name == value }?.let(screenHistory::addLast) }
        buildLayout()
        attachmentWork.reconcile(partition, null)
        if (savedState != null) {
            ui.selectedSpaceId = savedState.getString("selectedSpaceId")
            ui.discovery.archived = savedState.getBoolean("listArchived")
            ui.viewingArchived = savedState.getBoolean("viewingArchived")
            ui.selectedSpaceLabel = when (ui.selectedSpaceId) { null -> mobileText(R.string.label_all_spaces); "" -> mobileText(R.string.label_no_space); else -> savedState.getString("selectedSpaceLabel").orEmpty() }
            ui.taskFilter = MobileTaskFilter.entries.firstOrNull { it.name == savedState.getString("taskFilter") } ?: MobileTaskFilter.All
        }
        savedState?.getString("screen")?.let { value -> MobileScreen.entries.firstOrNull { it.name == value }?.let { ui.screen = it } }
        if (!demo && conversationTarget == null) {
            bindPrimary()
            if (ui.screen == MobileScreen.Tasks) loadTaskPage()
        }
        if (savedIdentity.isFailure) ui.notice = mobileText(R.string.mobile_unable_to_read_the_phone_s_connection_identity_your)
        if (state?.getBoolean("relaySignIn") == true && relaySignIn.pending == null) ui.notice = mobileText(R.string.relay_login_failed)
        restoreInput(); refreshPendingOperations()
        if (demo) {
            loadFixture()
            val seconds = intent.getIntExtra("readerBenchmarkSeconds", 0)
            if (seconds in 10..180) {
                showTask(taskItems.first())
                readerBenchmark = MobileReaderBenchmark(this, seconds) { messages, runs -> messageItems = messages; ui.runs = runs; syncUi() }.also { it.start() }
            }
        } else if (selectedTask != null && activeTopic.startsWith("conversation:")) restoreCachedConversation()
        if (state == null) receiveMaterial(intent)
        if (state == null) pendingNotification = app.uselexora.mobile.notifications.NotificationTarget.read(intent)
        else ui.incomingMaterial = incomingMaterials.firstOrNull()
    }

    private fun buildLayout() {
        composer = EditText(this).apply {
            id = INPUT_ID
            isSaveEnabled = false
            hint = mobileText(R.string.label_what_would_you_like_lexora_to_do)
            textSize = 16f; gravity = Gravity.TOP
            minLines = 1; maxLines = 4; setPadding(0, dp(10), 0, dp(6))
            background = null
            inputType = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_FLAG_MULTI_LINE or android.text.InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
            imeOptions = android.view.inputmethod.EditorInfo.IME_ACTION_NONE or android.view.inputmethod.EditorInfo.IME_FLAG_NO_EXTRACT_UI or android.view.inputmethod.EditorInfo.IME_FLAG_NO_FULLSCREEN
            addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
                override fun afterTextChanged(s: Editable?) {
                    if (!writingView) { localEcho?.nextEdit = true; persistInput(s ?: "", keepSettings = false) }
                    syncUi()
                }
            })
        }
        ui.screen = MobileScreen.Workbench
        refreshDevices()
        setContent {
            LexoraTheme {
                val connectedClient = if (ui.connected) client else null
                val readerClient = connectedClient.takeUnless { ui.historyDetached }
                val localDownloads = androidx.compose.runtime.remember(ui.downloadRecords) {
                    ui.downloadRecords.orEmpty().filter { record ->
                        record.state == app.uselexora.mobile.network.DownloadState.COMPLETED && !record.customFolder &&
                            record.uri?.authority == android.provider.MediaStore.AUTHORITY && (record.totalBytes ?: 0L) in 1..THUMBNAIL_SOURCE_LIMIT &&
                            (!record.resourceId.startsWith("attachment:") || record.contentVersion == record.revision)
                    }.associateBy { ReaderArtifactKey(it.partition, it.resourceId, it.revision) }
                }
                ui.incomingMaterial?.let { IncomingMaterialPanel(it, ui, ::chooseMaterialDestination, ::dismissMaterial) }
                MobileShell(ui, composer, ::handleAction, avatars, onDownloadAction = downloadActions::select) { modifier ->
                    WebMessageTimeline(ui.messages, ui.readerTopic, modifier, details, if (demo) ui.runs else ui.readerRuns,
                        anchorMessageId = ui.anchorMessageId, anchorRequestId = ui.anchorRequestId,
                        hasLaterMessages = ui.historyPinned || ui.historyDetached, onLatest = ::returnLatest,
                        avatarContext = avatars,
                        artifactDownloadLevels = androidx.compose.runtime.remember(ui.downloadRecords) {
                            ui.downloadRecords.orEmpty().mapNotNull { record ->
                                val size = record.totalBytes ?: return@mapNotNull null
                                if (record.state != app.uselexora.mobile.network.DownloadState.RUNNING || size <= 0) return@mapNotNull null
                                ReaderArtifactKey(record.partition, record.resourceId, record.revision) to (record.bytes.toDouble() / size).coerceIn(0.0, 1.0)
                            }.toMap()
                        },
                        artifactContext = ReaderArtifactContext(partition, ui.viewBranchId.orEmpty(), readerClient, schemas,
                            localFile = { owner, resource ->
                                taskFileCopies.forThumbnail(owner, resource) ?: localDownloads[ReaderArtifactKey(owner,
                                    resource.getString("resourceId"), resource.getString("revision"))]?.let(downloadActions::preview)
                            },
                            inputThumbnail = { ui.inputThumbnails?.cached(it) }, previewEpoch = ui.previewEpoch, savedCopies = localDownloads.keys,
                        ) { connection, resource ->
                            val owner = connection.identity?.partition ?: throw ProtocolFailure("NOT_CONNECTED")
                            taskFileCopies.forThumbnail(owner, resource) ?: files.download(connection, resource, previewOnly = true)
                        }, onResourceActions = ::resourceActions,
                        branches = ui.branches, selectedBranchId = ui.viewBranchId, onBranch = ::selectBranch,
                        onMessageMenu = { message, anchor, contextual, group -> prepareMessageAction(message, null, anchor, contextual, group) },
                        turn = ReaderTurnContext(conversationTarget, readerClient, ui.turnWindow, ui.activityGroups,
                            ui.historyHasMore && ui.connected && ui.conversationReady, ui.historyLoading, ui.historyError.ifBlank { null }, ui.historyPage,
                            latestLoading = ui.latestLoading, latestError = ui.latestError.ifBlank { null },
                            composer = ui.composerSource, onComposerActivity = { ui.composerActivity = it }),
                        onOlder = { retry -> if (retry || ui.historyError.isBlank()) moreHistory() },
                        transcripts = if (ui.turnWindow) emptyMap() else transcriptRecords, onLoadTranscript = runTranscripts::request,
                        resultRunId = ui.resultRead?.onlyRun.takeIf { readerResumed && ui.conversationReady && !ui.historyDetached },
                        resultReadToken = ui.resultRead?.token.takeIf { readerResumed && ui.conversationReady && !ui.historyDetached }, onReadResult = ::readVisibleResult, onMessageAction = ::messageActions, onQuickAction = ::messageQuickAction, onResource = ::openResource, onLoadDetail = ::loadMessageDetail)
                }
                RelaySignInPanel(relaySignIn, readerResumed, connection, ::finishRelaySignIn)
            }
        }
        syncUi()
    }

    internal fun handleAction(action: MobileAction, payload: JSONObject?) {
        when (action) {
            MobileAction.SearchTasks -> payload?.let { discoveryController.search(it.optString("query"), it.optBoolean("more")) }
            MobileAction.ToggleArchives -> { ui.discovery.archived = !ui.discovery.archived; ui.discovery.results = emptyList(); loadTaskPage() }
            MobileAction.LoadTaskPage -> if (ui.screen == MobileScreen.Tasks) taskPager.next()
            MobileAction.RetryTaskPage -> if (ui.screen == MobileScreen.Tasks) taskPager.retry()
            MobileAction.OpenArchivedTask -> payload?.let { archived ->
                val id = archived.getString("id")
                if (client?.isConnected == true) openDiscoveryHit(JSONObject().put("kind", "task").put("conversationId", id).put("archived", true))
                else {
                    val branch = navigationStore.getString(branchPreference(partition, id), null)
                    if (branch != null) { showTask(archived, target = ConversationTarget(id, branch)); ui.viewingArchived = true }
                    else showNotice(mobileText(R.string.mobile_connect_to_view_tasks))
                }
            }
            MobileAction.OpenSearchHit -> payload?.let { openDiscoveryHit(JSONObject(it.toString()).put("archived", ui.discovery.archived)) }
            MobileAction.RestoreArchivedTask -> payload?.let(::restoreArchivedTask)
            MobileAction.ShowMembers -> discoveryController.members()
            MobileAction.AddMember, MobileAction.RemoveMember, MobileAction.SelectBuddy -> payload?.let { changeMember(action, it) }
            MobileAction.ReturnLatest -> returnLatest()
            MobileAction.ExitHistoryInput -> conversationTarget?.let { scope = it.localKey; restoreInput() }
            MobileAction.ClosePairing -> { ui.pairingPhase = null; ui.pairingError = ""; ui.retryPairing = null; ui.pairingPrompt = null }
            MobileAction.NewTask -> newTask()
            MobileAction.OpenTask -> payload?.let(::openTask)
            MobileAction.OpenTaskQuestions -> payload?.let { task -> openTaskAt(task) { it.optInt("pendingQuestionCount") > 0 } }
            MobileAction.OpenRunningTask -> payload?.let { task -> openTaskAt(task) { it.optInt("runningCount") > 0 } }
            MobileAction.OpenTaskResult -> payload?.let { task -> openTaskAt(task) { it.optString("id") == task.optString("resultBranchId") } }
            MobileAction.ShowTasks -> showTaskFilter(MobileTaskFilter.All)
            MobileAction.ShowTaskFilter -> MobileTaskFilter.entries.firstOrNull { it.name == payload?.optString("filter") }?.let(::showTaskFilter)
            MobileAction.ShowWorkbench -> { showRoot(MobileScreen.Workbench) }
            MobileAction.ShowSpaces -> { showRoot(MobileScreen.Spaces) }
            MobileAction.OpenSpace -> { ui.discovery.archived = false; ui.taskFilter = MobileTaskFilter.All; selectSpaceFilter(payload); navigate(MobileScreen.Tasks); refreshTasks() }
            MobileAction.ChooseSpaceFilter -> chooseSpaceFilter()
            MobileAction.Back -> goBack()
            MobileAction.ReviewTaskApproval -> payload?.optString("id")?.let { operations.approvalsForTask(it) }
            MobileAction.ShowPending -> showRoot(MobileScreen.Workbench)
            MobileAction.ShowDevices -> { navigate(MobileScreen.Devices); refreshDevices() }
            MobileAction.ScanDevice -> IntentIntegrator(this).setCaptureActivity(PairingCaptureActivity::class.java).setDesiredBarcodeFormats(IntentIntegrator.QR_CODE).setPrompt(mobileText(R.string.mobile_scan_the_pairing_qr_code_from_your_lexora_service)).setBeepEnabled(false).initiateScan()
            MobileAction.PairWithPin -> if (!pairingActive) showPinPairing()
            MobileAction.ResumePairing -> onPairingCode(null)
            MobileAction.SelectDevice -> payload?.optString("id")?.let(::switchDevice)
            MobileAction.ManageDevice -> payload?.optString("id")?.let(::manageDevice)
            MobileAction.Approvals -> showApprovals()
            MobileAction.InspectOrphanDownloads -> inspectOrphanDownloads()
            MobileAction.RecoverDownloads -> showLocalFiles()
            MobileAction.Files -> selectedTask?.let { showTaskFiles(it.getString("id")) } ?: showDraftFiles()
            MobileAction.DraftAttachments -> showDraftFiles()
            MobileAction.LocalFileRecords -> showFileRecords()
            MobileAction.OpenResource -> payload?.let { value ->
                val resource = value.optJSONObject("resource")
                if (resource == null) openResource(value)
                else value.optInt("fileAction").takeIf { it in setOf(R.string.preview_action, R.string.save_to_files, R.string.share_file_title, R.string.open_other_app, R.string.install_apk) }?.let { downloadFile(resource, it) }
            }
            MobileAction.ResourceActions -> payload?.let(::resourceActions)
            MobileAction.MoreFiles -> ui.taskFiles?.let { loadTaskFiles(it) }
            MobileAction.AttachFile -> selectAttachments(imagesOnly = false)
            MobileAction.AttachImages -> selectAttachments(imagesOnly = true)
            MobileAction.TakePhoto -> capturePhoto()
            MobileAction.ChooseModel -> chooseModel()
            MobileAction.ToggleFast -> {
                if (MobileModelControls.supportsFast(ui.modelSelection, ui.models)) ui.modelSelection?.let { selection ->
                    chooseModel(JSONObject(selection.toString()).put("serviceTier", if (selection.optString("serviceTier") == "priority") JSONObject.NULL else "priority"))
                }
            }
            MobileAction.ApplyModel -> payload?.let(::applyModel)
            MobileAction.ApplyExecution -> payload?.let { chooseExecution(it) }
            MobileAction.ChooseExecution -> chooseExecution()
            MobileAction.ChooseSpace -> chooseSpace()
            MobileAction.Send -> send()
            MobileAction.MoreHistory -> moreHistory()
            MobileAction.Refresh -> if (isNewTaskPage()) restoreInput(retryDefaults = true) else {
                refreshSpaces()
                if (ui.screen == MobileScreen.Conversation && selectedTask != null) refreshConversation()
                else refreshTasks()
            }
            MobileAction.Reconnect -> resumeConnection()
            MobileAction.TaskControls -> conversationTarget?.let(operations::runs)
            MobileAction.TaskQueue -> conversationTarget?.let(operations::queue)
            MobileAction.CheckInputReceipt -> client?.let { checkInputReceipts(it, scope) }
            MobileAction.QueueInput -> if (selectedTask != null && scope.startsWith("conversation:")) send("chat.queue.enqueue")
            MobileAction.OpenOnDesktop -> openOnDesktop()
            MobileAction.ReadState -> selectedTask?.let { operations.readState(JSONObject(it.toString())) }
            MobileAction.Disconnect -> disconnect()
            MobileAction.LoginCloud -> startRelaySignIn(RelayDestination.Account)
            MobileAction.EnableRelay -> payload?.optString("id")?.let { startRelaySignIn(RelayDestination.Service(it)) }
            MobileAction.RelayChanged -> {
                ui.relayRevision++
                if (payload != null && payload.optString("id") == connection.activeDeviceId()) {
                    if (client?.usingRelay == true || client?.isConnected != true) {
                        session.invalidate()
                        resumeConnection()
                    }
                    refreshDevices()
                }
            }
            MobileAction.MessageActions -> payload?.let(::messageActions)
            MobileAction.CopyMessage, MobileAction.EditMessage, MobileAction.ContinueMessage, MobileAction.RegenerateMessage, MobileAction.OpenMessageDetail, MobileAction.JumpToMessageBranch -> performMessageAction(action, payload)
            MobileAction.DismissNotice -> ui.notice = ""
            MobileAction.StopRun -> payload?.let { run -> operations.stopRun(run) { id ->
                if (ui.runs.any { it.optString("id") == id && it.optString("status") in setOf("queued", "running") }) ui.stoppingRunId = id
            } }
            MobileAction.ReviewApproval -> payload?.let(operations::review)
            MobileAction.AnswerQuestion -> payload?.let(questions::show)
            MobileAction.OpenAttachment -> payload?.optString("id")?.let(::openAttachment)
            MobileAction.RemoveAttachment -> payload?.optString("id")?.let(::removeAttachment)
        }
        syncUi()
    }
    private var transcriptRecords by androidx.compose.runtime.mutableStateOf<Map<String, JSONObject>>(emptyMap())
    private val runTranscripts = MobileRunTranscripts { transcriptRecords = it }

    private fun startTaskFeed(current: ProductClient, owner: String) {
        taskFeed?.close(); taskFeed = null
        if (demo || owner == "unpaired-local") return
        val generation = connectionGeneration
        taskFeed = WatchRuntime.shared(this).subscribe(current, owner) {
            foreground && !destroyed && generation == connectionGeneration && client === current && partition == owner && !WatchRuntime.display.watching
        }
        if (taskFeed == null && unsupportedAttentionOwner != owner) showNotice(mobileText(R.string.notification_attention_unsupported))
        unsupportedAttentionOwner = owner.takeIf { taskFeed == null }
    }
    private fun openNotificationTarget() {
        val target = pendingNotification ?: return
        val current = client?.takeIf { it.isConnected } ?: return
        val owner = current.identity?.partition ?: return
        pendingNotification = null
        if (target.optString("partition") != owner) { showNotice(mobileText(R.string.notification_other_service)); return }
        val conversationId = target.getString("conversationId")
        val kind = target.optString("kind")
        val objectId = target.optString("objectId")
        val generation = ++navigation
        work {
            val task = current.callValue("conversations.get", JSONObject().put("conversationId", conversationId)) as? JSONObject
            val branches = if (task != null) readBranches(current, conversationId) else emptyList()
            val branchId = target.optString("branchId").ifEmpty { task?.optString("activeBranchId").orEmpty() }
            val destination = ConversationTarget(conversationId, branchId).takeIf { branches.any { branch -> branch.optString("id") == branchId } }
            val action = destination?.let { NotificationTarget.pendingAction(current, it, kind, objectId) }
            val resultClick = kind == TaskNotificationKind.Result.name
            val run = if (resultClick && destination != null && objectId.isNotEmpty() && current.supports("runs.get"))
                (current.callValue("runs.get", JSONObject().put("runId", objectId)) as? JSONObject)?.takeIf {
                    it.optString("id") == objectId && it.optString("conversationId") == conversationId && it.optString("branchId") == branchId
                } else null
            // A stale notification may refer to a run older than the tail. Navigate without acknowledging it.
            val window = if (run != null && destination != null)
                app.uselexora.mobile.notifications.locateResultNotification(destination, run, current::supports, current::call) else null
            onUi {
                if (client !== current || !current.isConnected || partition != owner || navigation != generation) return@onUi
                if (task == null) { showNotice(mobileText(R.string.notification_target_missing)); return@onUi }
                if (destination == null) { showNotice(mobileText(R.string.notification_branch_missing)); return@onUi }
                if (resultClick && (target.optString("branchId").isEmpty() || objectId.isEmpty() || (current.supports("runs.get") && run == null))) {
                    showNotice(mobileText(R.string.notification_target_missing)); return@onUi
                }
                showTask(task, branches, destination)
                if (resultClick) {
                    notificationResultRun = objectId
                    if (run != null && window != null) {
                        val page = readPage(window).copy(runs = listOf(run))
                        reading.pin(page); ui.historyPinned = true
                        ui.anchorMessageId = window.getString("anchorMessageId")
                        ui.anchorRequestId = java.util.UUID.randomUUID().toString(); displayReading()
                    }
                }
                if (objectId.isNotEmpty() && kind in setOf(TaskNotificationKind.Approval.name, TaskNotificationKind.Question.name)) {
                    if (action == null) showNotice(mobileText(R.string.notification_action_inactive))
                    else if (kind == TaskNotificationKind.Approval.name) operations.review(action) else questions.show(action)
                }
            }
        }
    }
    private fun syncUi() {
        val online = demo || client?.isConnected == true
        if (online != ui.connected) attachmentChanged(partition)
        ui.connected = online
        if (!ui.connected || ui.syncFailure.isNotBlank()) ui.awaitingCachedStructure = false
        ui.partition = partition
        WatchRuntime.existing()?.suppress(if (ui.screen == MobileScreen.Conversation) conversationTarget else null)
        avatars.bind(partition, client.takeIf { foreground })
        if (discoveryOwner != partition) {
            discoveryOwner = partition; ui.discovery = TaskDiscoveryState(); ui.membersOpen = false; ui.members = null
            readModel.bindCatalogOwner(partition)
        }
        ui.discovery.supported = client?.supports("conversations.search") == true
        ui.discovery.archiveSupported = client?.supports("conversations.listArchived") == true
        ui.membersSupported = client?.supports("conversations.listMembers") == true && client?.supports("buddies.list") == true
        ui.memberActions = mapOf(MobileAction.AddMember to "conversations.addMember", MobileAction.RemoveMember to "conversations.removeMember", MobileAction.SelectBuddy to "conversations.setBuddy").filterValues { client?.supports(it) == true }.keys
        ui.conversationReady = demo || (ui.connected && !ui.readingCached && (conversationTarget == null || (session.isSynchronized && readyContext == liveContext())))
        ui.historyInput = scope.startsWith("message-edit:") || scope.startsWith("message-followup:")
        ui.questionsSupported = client?.supports("questions.list") == true
        if (warmedTaskSource !== taskItems) {
            warmedTaskSource = taskItems
            avatars.warmRecent(taskItems.asSequence().mapNotNull { it.opt("buddyId") as? String }.distinct().take(8).toSet())
        }
        if (localEcho?.belongsTo(operationOwner()) == false) localEcho = null
        localEcho?.takeIf { it.failure != null }?.let { echo ->
            val detail = details[echo.id]
            val canReturn = composer.isEnabled && composer.text.isEmpty()
            if (detail != null && detail.canReturnToComposer != canReturn)
                details = details + (echo.id to detail.copy(canReturnToComposer = canReturn))
        }
        if (displayedMessages !== messageItems) {
            displayedMessages = messageItems
            val confirmed = if (ui.historyPinned || ui.historyDetached || acceptedEchoes.isEmpty()) messageItems else messageItems + acceptedEchoes.values
                .filter { it.target == conversationTarget && !it.isProjected(messageItems, ui.runs) }.map { it.row }
            ui.messages = if (ui.historyDetached) confirmed else localEcho?.display(confirmed) ?: confirmed
        }
        ui.submittingInput = input.isSubmitting
        ui.showingAcceptedInput = localEcho != null || (acceptedEchoes.isNotEmpty() && !ui.historyPinned && !ui.historyDetached)
        if (displayedTask !== selectedTask) { displayedTask = selectedTask; ui.selectedTask = selectedTask?.let { JSONObject(it.toString()) } }
        ui.viewBranchId = conversationTarget?.branchId
        ui.topic = "$partition:$activeTopic:$scope"
        ui.readerTopic = if (conversationTarget == null) "$partition:$scope" else "$partition:$activeTopic"
        ui.turnWindow = conversationTarget != null && (if (client?.isConnected == true) client?.supports("conversations.getTurnWindow") == true else projectedTurnWindow)
        runTranscripts.update("$partition:$activeTopic:${ui.turnWindow}", client.takeUnless { ui.turnWindow || ui.historyDetached }, if (ui.turnWindow || ui.historyDetached) emptyList() else ui.runs)
        val entry = currentEntry
        ui.newTaskOpening = localEcho == null && isNewTaskPage() && (openingNewTaskDraft || (ui.connected && entry?.readingDefaults == true))
        ui.newTaskDefaultsFailed = entry?.failed == true && ui.connected
        renderExecution()
        renderSpace()
        ui.inputEnabled = composer.isEnabled
        ui.configEnabled = localModelScope() || (ui.conversationReady && !ui.viewingArchived)
        ui.hasInput = composer.text.isNotBlank() || ui.attachmentCount > 0
        val waiting = pendingInputScopes[input.scope]
        val issue = sendIssue?.takeIf { it.first == input.scope }?.second
        ui.sendFeedback = when {
            waiting != null && !input.isSubmitting -> mobileText(if (waiting) R.string.send_check_original else R.string.error_command_result_unknown)
            issue != null -> issue
            else -> ""
        }
        ui.canCheckInputReceipt = waiting != null && !input.isSubmitting && ui.connected && checkingReceipts !== client
        val readyToSend = !attachmentsBlockSend() && !ui.newTaskOpening && canStartInput() && composer.isEnabled && ui.hasInput && waiting == null && !input.isSubmitting && !writingCurrentModel() && ui.conversationReady && !ui.viewingArchived
        ui.sendEnabled = readyToSend && executionConfig != null
        ui.choosePermissionToSend = readyToSend && isNewTaskPage() && ui.executionEnabled && executionConfig == null
        val fallback = if (isNewTaskPage()) entry?.defaults?.model else inheritedModel.takeIf { modelContextKey == modelKey() }
        val selection = model ?: selectedTask?.optJSONObject("modelSelection") ?: fallback
        if (ui.modelPickerOpen) {
            val error = modelEditProblem()
            ui.modelConfirmEnabled = error == null && (localModelScope() || modelPickerEdit != null) && modelWriting == null
            ui.modelConfirmError = error ?: modelReadError
        }
        val resolvedModel = selection?.let { MobileModelControls.resolve(it, ui.models) }
        if (ui.modelSelection?.toString() != resolvedModel?.toString()) ui.modelSelection = resolvedModel
        ui.modelLabel = entry?.defaults?.nameFor(selection) ?: MobileModelControls.model(ui.modelSelection, ui.models)?.optString("displayName")?.takeIf { it.isNotBlank() }
            ?: ui.modelSelection?.optString("modelId")?.takeIf { it.isNotBlank() } ?: mobileText(R.string.label_choose_model)
        ui.spaceLabel = spaceName ?: mobileText(R.string.label_no_space)
        val taskSpace = selectedTask?.opt("spaceId") as? String
        ui.selectedTaskSpaceLabel = if (taskSpace == null) mobileText(R.string.label_no_space) else ui.spaces.firstOrNull { it.optString("id") == taskSpace }?.optString("name") ?: mobileText(R.string.mobile_space_temporarily_unavailable)
    }
    private fun navigate(screen: MobileScreen) {
        if (ui.screen == MobileScreen.Conversation && screen != ui.screen) input.flush()
        if (screen != ui.screen) {
            if (ui.screen == MobileScreen.Tasks) taskPager.disconnected()
            screenHistory.addLast(ui.screen); ui.screen = screen
        }
        if (screen != MobileScreen.Conversation) hideKeyboard()
    }
    private fun showRoot(screen: MobileScreen) {
        input.flush()
        screenHistory.clear(); ui.screen = screen; hideKeyboard()
        refreshTasks(); refreshSpaces(); refreshPendingOperations()
    }
    private fun goBack() {
        input.flush()
        hideKeyboard()
        ui.screen = screenHistory.removeLastOrNull() ?: MobileScreen.Workbench
        if (isNewTaskPage()) restoreInput()
        if (ui.screen in setOf(MobileScreen.Workbench, MobileScreen.Tasks, MobileScreen.Spaces)) { refreshTasks(); refreshPendingOperations() }
    }
    private fun showTaskFilter(filter: MobileTaskFilter) {
        ui.discovery.archived = false
        ui.taskFilter = filter
        navigate(MobileScreen.Tasks)
        refreshTasks()
        rememberNavigation()
    }
    private fun selectSpaceFilter(value: JSONObject?) {
        val previous = ui.selectedSpaceId
        ui.selectedSpaceId = value?.opt("id") as? String
        ui.selectedSpaceLabel = value?.optString("name")?.takeIf { it.isNotBlank() } ?: mobileText(R.string.label_all_spaces)
        if (previous != ui.selectedSpaceId) {
            if (conversationTarget == null) bindPrimary()
            if (ui.screen == MobileScreen.Tasks) loadTaskPage()
        }
        rememberNavigation()
    }
    private fun chooseSpaceFilter() {
        val values = listOf(JSONObject().put("id", JSONObject.NULL).put("name", mobileText(R.string.label_all_spaces)), JSONObject().put("id", "").put("name", mobileText(R.string.label_no_space))) + ui.spaces
        val selectedIndex = values.indexOfFirst { (it.opt("id") as? String) == ui.selectedSpaceId }
        MobileDialog.showList(
            activity = this,
            title = mobileText(R.string.mobile_view_spaces),
            icon = Icons.Outlined.FolderOpen,
            singleChoice = true,
            items = values.mapIndexed { index, space ->
                MobileDialogListItem(
                    title = space.getString("name"),
                    selected = index == selectedIndex,
                    icon = Icons.Outlined.FolderOpen,
                )
            },
            negative = MobileDialogAction(mobileText(R.string.label_cancel)),
            onSelect = { index -> selectSpaceFilter(values[index]) },
        )
    }
    private fun refreshSpaces() {
        val current = client?.takeIf { it.isConnected } ?: return
        val owner = partition
        work {
            val spaces = mutableListOf<JSONObject>()
            var cursor: String? = null
            do {
                val page = current.call("spaces.list", JSONObject().put("cursor", cursor ?: JSONObject.NULL))
                spaces.addAll(objects(page.getJSONArray("items")))
                cursor = page.optString("nextCursor").takeUnless { it.isBlank() || it == "null" }
            } while (cursor != null)
            onUi {
                if (client !== current || partition != owner) return@onUi
                ui.spaces = spaces
                val selected = ui.selectedSpaceId
                if (!selected.isNullOrEmpty()) {
                    val item = spaces.firstOrNull { it.getString("id") == selected }
                    if (item == null) selectSpaceFilter(null) else ui.selectedSpaceLabel = item.getString("name")
                }
            }
        }
    }
    private fun hideKeyboard() {
        getSystemService(android.view.inputmethod.InputMethodManager::class.java).hideSoftInputFromWindow(composer.windowToken, 0)
        composer.clearFocus()
    }
    private fun refreshDevices() {
        if (demo) {
            ui.deviceLabel = mobileText(R.string.mobile_my_lexora_service)
            ui.devices = listOf(MobileDeviceItem("fixture", mobileText(R.string.mobile_my_lexora_service), mobileText(R.string.mobile_local_interface_demo), true, true))
            return
        }
        val devices = connection.savedDevices()
        ui.hasPendingPairing = connection.hasPendingPairing()
        ui.devices = devices.map { MobileDeviceItem(it.id, it.name, it.endpoint ?: mobileText(R.string.relay_title), it.selected,
            it.selected && client?.isConnected == true, platform = it.platform, usingRelay = it.selected && client?.usingRelay == true) }
        val selected = devices.firstOrNull { it.selected }
        ui.deviceLabel = selected?.name ?: mobileText(R.string.label_connect_service)
        ui.devicePlatform = selected?.platform
        if (foreground && client?.isConnected == true) WatchRuntime.display.reportForeground(WatchStatus.Connected(selected?.name))
    }
    private fun rememberNavigation() {
        if (partition == "unpaired-local" || demo) return
        val value = JSONObject().put("scope", scope).put("topic", activeTopic).put("task", selectedTask ?: JSONObject.NULL)
            .put("selectedSpaceId", ui.selectedSpaceId ?: JSONObject.NULL).put("selectedSpaceLabel", ui.selectedSpaceLabel).put("taskFilter", ui.taskFilter.name)
        navigationStore.edit().putString(partition, value.toString()).apply()
    }
    private fun restoreNavigation(owner: String) {
        val saved = navigationStore.getString(owner, null)?.let { runCatching { JSONObject(it) }.getOrNull() }
        partition = owner; scope = saved?.optString("scope")?.takeIf { it.isNotEmpty() } ?: "global"
        selectedTask = null; conversationTarget = null
        clearConversationState()
        messageItems = emptyList(); taskPager.clear(); materialPager.clear(); details = emptyMap()
        ui.hasOrphanDownloads = false
        ui.spaces = emptyList(); overviewScope = null; ui.overview = null; ui.overviewError = ""; ui.workbenchUnsupported = false
        ui.taskFilter = MobileTaskFilter.entries.firstOrNull { it.name == saved?.optString("taskFilter") } ?: MobileTaskFilter.All
        ui.selectedSpaceId = saved?.opt("selectedSpaceId") as? String
        ui.selectedSpaceLabel = when (ui.selectedSpaceId) { null -> mobileText(R.string.label_all_spaces); "" -> mobileText(R.string.label_no_space); else -> saved?.optString("selectedSpaceLabel").orEmpty() }
    }
    private fun switchDevice(id: String) {
        if (disconnecting) return
        if (id == connection.activeDeviceId()) { if (client?.isConnected != true) resumeConnection(); return }
        rememberNavigation()
        val pending = input.flush()
        disconnecting = true; composer.isEnabled = false; navigation++
        session.invalidate()
        ui.connectionPhase = MobileConnectionPhase.Idle; ui.connectionFailure = null
        work {
            try {
                pending?.get()
                connection.selectDevice(id)
                val description = connection.description() ?: throw ProtocolFailure("NOT_CONNECTED")
                onUi {
                    app.uselexora.mobile.notifications.MobileNotifier(this).clearAll()
                    restoreNavigation(ProductIdentity.partition(description))
                    bindPrimary()
                    screenHistory.clear(); ui.screen = MobileScreen.Workbench
                    restoreInput(); refreshDevices(); refreshPendingOperations(); disconnecting = false; resumeConnection()
                }
            } finally { onUi { if (disconnecting) { disconnecting = false; restoreInput() } } }
        }
    }
    private fun manageDevice(id: String) {
        val device = connection.savedDevices().firstOrNull { it.id == id } ?: return
        val actions = if (device.selected) arrayOf(R.string.mobile_rename, R.string.mobile_connection_settings, R.string.mobile_unpair) else arrayOf(R.string.mobile_connect_to_this_service, R.string.mobile_rename, R.string.mobile_remove_phone_connection)
        MobileDialog.showList(
            activity = this,
            title = device.name,
            subtitle = device.endpoint.takeUnless { device.selected },
            icon = Icons.Outlined.Dns,
            items = actions.map { actionId ->
                MobileDialogListItem(
                    title = mobileText(actionId),
                    icon = when (actionId) {
                        R.string.mobile_connect_to_this_service -> Icons.Outlined.Link
                        R.string.mobile_rename -> Icons.Outlined.Edit
                        R.string.mobile_connection_settings -> Icons.Outlined.Settings
                        else -> Icons.Outlined.LinkOff
                    },
                )
            },
            negative = MobileDialogAction(mobileText(R.string.review_close)),
            onSelect = { index ->
                when (actions[index]) {
                    R.string.mobile_connect_to_this_service -> switchDevice(id)
                    R.string.mobile_connection_settings -> showConnection()
                    R.string.mobile_unpair -> leavePairing(connection.description())
                    R.string.mobile_rename -> {
                        MobileDialog.showInput(
                            activity = this,
                            title = mobileText(R.string.mobile_service_name),
                            initialValue = device.name,
                            maxLength = 80,
                            confirmLabel = mobileText(R.string.save_file),
                            cancelLabel = mobileText(R.string.label_cancel),
                            icon = Icons.Outlined.Edit,
                        ) { name ->
                            connection.renameDevice(id, name)
                            refreshDevices()
                        }
                    }
                    else -> MobileDialog.showMessage(
                        activity = this,
                        title = mobileText(R.string.mobile_remove, device.name),
                        message = mobileText(R.string.mobile_only_the_connection_on_this_phone_will_be_removed),
                        icon = Icons.Outlined.DeleteOutline,
                        negative = MobileDialogAction(mobileText(R.string.mobile_keep)),
                        positive = MobileDialogAction(mobileText(R.string.mobile_remove_2), destructive = true) {
                            connection.forgetDevice(id)
                            refreshDevices()
                        },
                    )
                }
            },
        )
    }
    private fun disconnect() {
        session.disconnect()
        ui.connectionPhase = MobileConnectionPhase.Idle; ui.connectionFailure = null
        refreshDevices()
    }
    private var pendingInputScopes = emptyMap<MobileComposerSession.Scope, Boolean>()
    private var sendIssue: Pair<MobileComposerSession.Scope, String>? = null
    private var checkingReceipts: ProductClient? = null

    private fun refreshPendingOperations() {
        val owner = partition
        disk.execute {
            val pending = store.pendingComposerCommands(owner)
            val inputs = pending.mapNotNull { item -> item.inputScope?.let { MobileComposerSession.Scope(owner, it) to (item.state == "not_found") } }.toMap()
            val models = pending.filter { it.method == TaskModelTarget.WRITE }.mapNotNull { item -> item.envelope.optJSONObject("intent")?.let { TaskModelLane.of(item.method, it) } }
            onUi {
                if (partition != owner) return@onUi
                pendingTaskModels = owner to models
                sendIssue?.let { (target, message) ->
                    if (target in pendingInputScopes && target !in inputs && message == mobileText(R.string.error_command_result_unknown)) sendIssue = null
                }
                pendingInputScopes = inputs
            }
        }
    }
    private fun checkInputReceipts(current: ProductClient, targetScope: String? = null) {
        val owner = current.identity?.partition ?: return
        val generation = connectionGeneration
        if (!foreground || checkingReceipts === current || partition != owner) return
        checkingReceipts = current
        work {
            try {
                val pending = store.pendingComposerCommands(owner)
                for (item in pending) {
                    if (!foreground || connectionGeneration != generation || !current.isConnected) break
                    val source = item.inputScope ?: continue
                    if (targetScope != null && source != targetScope) continue
                    val checked = try { CommandOutbox(store).reconcile(current, item) } catch (_: Exception) { continue }
                    val echo = recoveredEcho(checked)
                    onUi {
                        if (partition != owner || client !== current || !foreground || scope != source) return@onUi
                        when (checked.state) {
                            "accepted" -> when (checked.localEffect?.optString("kind")) {
                                "taskModel" -> { useConfirmedTaskModel(owner, source); refreshModelContext() }
                                "submit", "send" -> acceptRecoveredInput(checked, echo)
                                else -> restoreInput()
                            }
                            "not_found" -> if (targetScope != null) reviewMissingInput(current, checked)
                            "rejected", "not_received" -> {
                                val reason = if (checked.state == "not_received") mobileText(R.string.send_not_received)
                                    else MobileFailurePresentation.message(MobileOperationFailure.from(ProtocolFailure(checked.receipt!!.optString("errorCode"))))
                                if (checked.method == "chat.submitInput") failLocalEcho(reason) else sendIssue = input.scope to reason
                            }
                        }
                    }
                }
                if (pending.isNotEmpty()) attachmentWork.reconcile(owner, current)
            } finally { onUi { if (checkingReceipts === current) checkingReceipts = null; refreshPendingOperations() } }
        }
    }
    private fun reviewMissingInput(current: ProductClient, checked: app.uselexora.mobile.storage.OutboxItem) {
        val owner = operationOwner()
        MobileDialog.showMessage(
            activity = this,
            message = mobileText(R.string.send_review_missing),
            icon = Icons.Outlined.History,
            negative = MobileDialogAction(mobileText(R.string.label_cancel)),
            positive = MobileDialogAction(mobileText(R.string.send_back_to_edit)) {
                if (isCurrent(owner) && foreground && current.isConnected) work {
                    val fresh = CommandOutbox(store).reconcile(current, checked)
                    if (fresh.state == "not_found") store.releaseComposerCommand(fresh, reviewed = true)
                    val echo = recoveredEcho(fresh)
                    onUi {
                        refreshPendingOperations()
                        if (isCurrent(owner) && fresh.state == "accepted") {
                            if (fresh.localEffect?.optString("kind") in setOf("send", "submit")) acceptRecoveredInput(fresh, echo)
                            else restoreInput()
                        } else if (isCurrent(owner) && fresh.state in setOf("not_found", "not_received")) {
                            localEcho = null; sendIssue = null; restoreInput()
                        } else if (isCurrent(owner) && fresh.state == "rejected") {
                            failLocalEcho(MobileFailurePresentation.message(MobileOperationFailure.from(ProtocolFailure(fresh.receipt!!.getString("errorCode")))))
                        }
                    }
                }
            },
        )
    }
    private fun loadMessageDetail(message: JSONObject) {
        val id = message.getString("id")
        if (details[id]?.loading == true) return
        val topic = ui.topic
        val sourceBody = MobileMessagePresentation.detailKey(message)
        val owner = partition
        val current = client
        details = details + (id to MobileMessageDetail(loading = true, sourceBody = sourceBody))
        work {
            var resource: JSONObject? = null
            try {
                if (current?.isConnected != true) throw ProtocolFailure("NOT_CONNECTED")
                val body = message.getJSONObject("body")
                val resourceId = body.optString("resourceId").takeIf { it.isNotEmpty() }
                    ?: body.optJSONObject("content")?.optString("contentReference")?.takeIf { it.isNotEmpty() }
                    ?: "message:$id"
                val resolved = current.callValue("resources.get", JSONObject().put("resourceId", resourceId)) as? JSONObject ?: throw ProtocolFailure("RESOURCE_UNAVAILABLE")
                if (resolved.optString("availability") != "ready") throw ProtocolFailure("RESOURCE_UNAVAILABLE")
                resource = resolved
                val presentation = app.uselexora.mobile.protocol.MobileMessagePresentation
                val result = if (resolved.getString("sizeBytes").toLong() > presentation.MAX_INLINE_DETAIL_BYTES) {
                    MobileMessageDetail(resource = resolved, notice = mobileText(R.string.mobile_this_content_is_long_preview_save_or_share_it))
                } else {
                    presentation.readDetail(files.download(current, resolved, previewOnly = true), resolved, schemas, objects(message.optJSONArray("resources") ?: JSONArray()))
                }
                if (result.text != null && !presentation.matchesSavedText(message, result.text)) throw ProtocolFailure("SOURCE_CHANGED")
                onUi { if (ui.topic == topic && partition == owner && client === current) details = details + (id to result.copy(sourceBody = sourceBody)) }
            } catch (failure: Exception) {
                val error = when ((failure as? ProtocolFailure)?.code) {
                    "NOT_CONNECTED", "SERVICE_UNREACHABLE", "CONNECTION_CLOSED" -> mobileText(R.string.mobile_connection_interrupted_reconnect_and_try_again)
                    "RESOURCE_UNAVAILABLE", "OBJECT_DELETED" -> mobileText(R.string.mobile_this_message_is_temporarily_unavailable_try_again_later)
                    "LOCAL_CACHE_FULL", "LOCAL_STORAGE_FAILED" -> mobileText(R.string.mobile_phone_storage_is_full_or_unwritable_free_up_space)
                    "CONTENT_HASH_MISMATCH", "SOURCE_CHANGED" -> mobileText(R.string.mobile_content_changed_or_verification_failed_load_it_again)
                    "FILE_TOO_LARGE" -> mobileText(R.string.mobile_content_exceeds_the_current_download_limit_try_again_later)
                    else -> mobileText(R.string.mobile_could_not_load_details_please_retry)
                }
                onUi { if (ui.topic == topic && partition == owner && client === current) details = details + (id to MobileMessageDetail(error = error, resource = resource, sourceBody = sourceBody)) }
            }
        }
    }
    private fun fixtureMessages(): List<JSONObject> = listOf(
        JSONObject().put("id", "demo-user").put("role", "user").put("body", JSONObject().put("kind", "text").put("text", mobileText(R.string.mobile_help_me_review_the_mobile_redesign_especially_service_switching))),
        JSONObject().put("id", "demo-start").put("role", "assistant").put("body", JSONObject().put("kind", "text").put("text", mobileText(R.string.mobile_i_will_review_tasks_services_and_input_then_suggest))),
        JSONObject().put("id", "demo-tool").put("role", "tool").put("runId", "demo-run").put("tool", JSONObject().put("name", "read").put("isError", false)).put("body", JSONObject().put("kind", "text").put("text", mobileText(R.string.mobile_checked_the_task_page_and_service_list))),
        JSONObject().put("id", "demo-result").put("role", "assistant").put("body", JSONObject().put("kind", "text").put("text", mobileText(R.string.mobile_keep_common_actions_close_the_task_list_highlights_progress)))
    )
    private fun persistInput(text: CharSequence, keepSettings: Boolean = true) {
        if (!composer.isEnabled || (localEcho?.nextEdit == false && text.isEmpty())) return
        if (!keepSettings && sendIssue?.first == input.scope) sendIssue = null
        saveFeedback("")
        val selection = model; val execution = executionConfig; val space = spaceId; val name = spaceName
        if (keepSettings || text.isNotEmpty()) savedExecution = execution
        val startsNextBody = localEcho?.nextEdit == true && !keepSettings
        input.persist({ ComposerEdit(text.toString(), selection?.toString(), execution?.toString(), space, name, keepSettings, startsNextBody) }, saved = { saveFeedback(mobileText(R.string.mobile_saved_on_phone)) }, failed = { saveFeedback(mobileText(R.string.mobile_save_failed_keep_this_input_open), false) })
    }
    private fun clearConversationState() {
        ui.taskFiles = null
        readyContext = null; ui.conversationReady = false; ui.viewingArchived = false
        acceptedEchoes.clear(); displayedMessages = null; ui.syncFailure = ""
        historyRequest++; ui.membersChanging = false; ui.membersLoading = false; ui.membersError = ""
        reading = ConversationReadingWindow(); ui.activityGroups = emptyList(); ui.readerRuns = emptyList()
        ui.composerSources = emptyList(); ui.composerActivity = null
        projectedTurnWindow = false; ui.historyDetached = false; latestRequest++; ui.latestLoading = false; ui.latestError = ""
        ui.historyPinned = false; ui.historyCursor = null; ui.historyHasMore = false; ui.historyLoading = false; ui.historyError = ""
        ui.anchorMessageId = null; ui.anchorRequestId = null; ui.membersOpen = false; ui.members = null
        readModel.resetTopic(); ui.readingCached = false; projectedTaskSource = null
        resultReadKey = null; ui.resultRead = null; notificationResultRun = null
        readResults.clear(); suppressedReadResults.clear()
        questions.close(); ui.questions = emptyList(); ui.runs = emptyList(); ui.queueItems = emptyList(); ui.approvalItems = emptyList(); ui.stoppingRunId = null
        ui.branches = emptyList()
    }
    private fun bindQuestions() {
        val target = conversationTarget?.takeIf { ui.screen == MobileScreen.Conversation }
        questions.bind(client, target?.conversationId, target?.branchId)
    }
    private fun newTask() {
        navigation++
        clearConversationState()
        scope = DraftContext.newTaskKey(ui.selectedSpaceId); selectedTask = null; messageItems = emptyList(); conversationTarget = null
        bindPrimary()
        navigate(MobileScreen.Conversation)
        restoreInput(); syncUi(); ui.notice = ""
    }
    private fun isNewTaskPage() = ui.screen == MobileScreen.Conversation && selectedTask == null && conversationTarget == null
    private fun restoreInput(retryDefaults: Boolean = false, afterSend: Boolean = false) {
        val target = scope
        if (!demo && ui.screen == MobileScreen.Conversation) readModel.restoreCatalogs()
        val task = selectedTask?.let { JSONObject(it.toString()) }
        val newTask = task == null && conversationTarget == null
        if (!input.displayingScope) savedExecution = null
        val opening = isNewTaskPage()
        if (opening && currentEntry == null) openingNewTaskDraft = true
        if (opening) prepareNewTaskEntry(retryDefaults) else {
            newTaskEntry = null
            if (!newTask) refreshModelContext()
        }
        if (!input.displayingScope) {
            displayedInputId = null
            writingView = true; composer.setText(""); writingView = false
            composer.isEnabled = false; ui.sendEnabled = false; ui.inputEnabled = false; ui.executionEnabled = false; ui.spaceEnabled = false; model = null; ui.attachments = emptyList(); ui.attachmentCount = 0; saveFeedback(if (newTask || afterSend) "" else mobileText(R.string.mobile_opening_draft), false)
        }
        val online = demo || client?.isConnected == true
        input.restore({ attachmentWork.items(it, online) }, ready = { current, attachments ->
            openingNewTaskDraft = false
            writingView = true
            val echo = localEcho?.takeIf { it.belongsTo(operationOwner()) }
            composer.setText(if (echo?.nextEdit == false) "" else current?.value?.optJSONObject("content")?.let { MobileContentAdapter.text(it) }.orEmpty())
            composer.setSelection(composer.text.length)
            composer.isEnabled = current == null || MobileContentAdapter.canEditAsText(current.value.getJSONObject("content"))
            ui.inputEnabled = composer.isEnabled
            writingView = false
            displayedInputId = current?.value?.optString("inputId")?.takeIf(String::isNotEmpty)
            displayAttachments(attachments)
            saveFeedback(if (!composer.isEnabled) mobileText(R.string.mobile_edit_this_content_on_the_desktop) else "", false)
            model = current?.value?.optJSONObject("modelSelection")
            savedExecution = if (newTask && !demo) current?.value?.optJSONObject("executionConfig") else ExecutionSettings.resolve(current?.value, task)
            spaceId = if (current == null && target == DraftContext.newTaskKey(ui.selectedSpaceId)) ui.selectedSpaceId?.takeIf { it.isNotBlank() }
                else DraftContext.spaceId(current?.value)
            spaceName = current?.value?.optString("spaceName")?.takeUnless { it.isEmpty() || it == "null" }
                ?: ui.spaces.firstOrNull { it.optString("id") == spaceId }?.optString("name")
                ?: ui.selectedSpaceLabel.takeIf { spaceId != null && spaceId == ui.selectedSpaceId }
            renderSpace()
            renderExecution()
            when (HistorySource.fromScope(DraftContext.target(target))?.kind) {
                HistorySource.Kind.Followup -> ui.notice = mobileText(R.string.mobile_continuing_a_previous_reply_sending_creates_a_new_branch)
                HistorySource.Kind.Edit -> ui.notice = mobileText(R.string.mobile_editing_previous_input_sending_creates_a_new_branch)
                null -> Unit
            }

        }, failed = { openingNewTaskDraft = false; saveFeedback(mobileText(R.string.mobile_could_not_open_the_draft_please_retry), false) })
    }
    private fun resumeConnection() = session.resume()
    private fun openDiscoveryHit(hit: JSONObject) {
        val current = client?.takeIf { it.isConnected } ?: run { ui.notice = MobileFailurePresentation.NETWORK_UNAVAILABLE_NOTICE; return }
        val owner = partition; val visit = ++navigation
        val archived = hit.optBoolean("archived")
        work {
            val task = current.callValue("conversations.get", JSONObject().put("conversationId", hit.getString("conversationId"))) as? JSONObject ?: throw ProtocolFailure("OBJECT_DELETED")
            val target = ConversationTarget(task.getString("id"), hit.optString("branchId").ifBlank { task.getString("activeBranchId") })
            val window = if (hit.optString("kind") == "message") current.call("conversations.getMessageWindow", target.params().put("messageId", hit.getString("messageId")).put("limit", 50)) else null
            onUi {
                if (partition != owner || client !== current || visit != navigation) return@onUi
                showTask(task, target = target)
                ui.viewingArchived = archived
                if (window != null) {
                    reading.pin(readPage(window))
                    ui.historyPinned = true
                    ui.anchorMessageId = window.getString("anchorMessageId"); ui.anchorRequestId = java.util.UUID.randomUUID().toString()
                    displayReading(); renderRows()
                }
                syncUi()
            }
        }
    }
    private fun restoreArchivedTask(task: JSONObject) {
        val current = client?.takeIf { it.isConnected && it.supports("conversations.restoreArchive") } ?: return
        val owner = operationOwner()
        MobileDialog.showMessage(
            activity = this,
            title = mobileText(R.string.mobile_restore_task),
            message = mobileText(R.string.mobile_restore_task_confirm),
            icon = Icons.Outlined.Unarchive,
            negative = MobileDialogAction(mobileText(R.string.label_cancel)),
            positive = MobileDialogAction(mobileText(R.string.mobile_restore_task)) {
                if (!isCurrent(owner) || client !== current) return@MobileDialogAction
                work {
                    requireAccepted(CommandOutbox(store).submit(current, "conversations.restoreArchive", JSONObject().put("conversationId", task.getString("id")).put("expectedRevision", task.getString("revision"))))
                    onUi { if (isCurrent(owner)) { loadTaskPage() } }
                }
            },
        )
    }
    private fun changeMember(action: MobileAction, member: JSONObject) {
        val current = client?.takeIf { it.isConnected } ?: return
        val snapshot = ui.members ?: return
        val task = selectedTask ?: return
        if (ui.membersChanging || ui.viewingArchived || !ui.conversationReady || !session.isSynchronized) return
        if (input.isSubmitting) { ui.membersError = mobileText(R.string.error_command_result_unknown); return }
        val method = when (action) { MobileAction.AddMember -> "conversations.addMember"; MobileAction.RemoveMember -> "conversations.removeMember"; else -> "conversations.setBuddy" }
        if (!current.supports(method)) return
        val owner = operationOwner()
        val intent = JSONObject().put("conversationId", task.getString("id")).put("buddyId", if (action == MobileAction.AddMember) member.getString("id") else member.getString("actorId")).put("expectedRevision", snapshot.getString("revision"))
        val submit = {
            if (isCurrent(owner) && client === current && !ui.membersChanging) {
                ui.membersChanging = true
                work {
                    try {
                        store.draft(owner.partition, owner.inputScope)?.let { if (store.hasPendingDraftCommand(it)) throw ProtocolFailure("COMMAND_RESULT_UNKNOWN") }
                        requireAccepted(CommandOutbox(store).submit(current, method, intent))
                        onUi {
                            if (isCurrent(owner)) {
                                ui.membersChanging = false
                                if (action == MobileAction.SelectBuddy) { model = null; persistInput(composer.text.toString()); refreshModelContext() }
                                discoveryController.members()
                            }
                        }
                    } catch (error: Exception) { onUi { if (isCurrent(owner)) { ui.membersChanging = false; ui.membersError = MobileFailurePresentation.message(MobileOperationFailure.from(error)) } } }
                }
            }
        }
        if (action == MobileAction.RemoveMember) MobileDialog.showMessage(
            activity = this,
            title = mobileText(R.string.mobile_remove_partner),
            message = mobileText(R.string.mobile_remove_partner_confirm),
            icon = Icons.Outlined.PersonRemove,
            negative = MobileDialogAction(mobileText(R.string.label_cancel)),
            positive = MobileDialogAction(mobileText(R.string.mobile_remove_partner), destructive = true) { submit() },
        )
        else submit()
    }
    private fun returnLatest() {
        if (ui.latestLoading || (!ui.historyPinned && !ui.historyDetached)) return
        if (ui.historyDetached && ui.conversationReady && readyContext == liveContext()) {
            resumeLatest(reading.latest); return
        }
        val target = conversationTarget ?: return
        val current = client?.takeIf { it.isConnected } ?: run { ui.latestError = MobileFailurePresentation.NETWORK_UNAVAILABLE_NOTICE; return }
        val context = liveContext(); val visit = navigation; val request = ++latestRequest
        ui.latestLoading = true; ui.latestError = ""
        work {
            try {
                val turn = current.supports("conversations.getTurnWindow")
                val result = when {
                    turn -> current.call("conversations.getTurnWindow", target.params())
                    current.supports("conversations.getRecentWindow") -> current.call("conversations.getRecentWindow", target.params())
                    else -> current.call("conversations.listMessages", target.params().put("limit", 50))
                }
                val rows = readPage(result)
                onUi {
                    if (context != liveContext() || visit != navigation || latestRequest != request) return@onUi
                    val streaming = liveMessages.filter { it.has("textRange") && it.optJSONObject("body")?.optString("kind") == "text" }
                    projectedTurnWindow = turn
                    val page = when {
                        !ui.conversationReady -> rows
                        turn -> rows.prepend(ConversationPage(messages = streaming, runs = reading.latest.runs, next = rows.next))
                        else -> rows.copy(runs = ui.runs)
                    }
                    resumeLatest(page)
                    subscription?.subscribe(activeTopic)
                }
            } catch (error: Exception) { onUi { if (context == liveContext() && visit == navigation && latestRequest == request) { ui.latestLoading = false; ui.latestError = MobileFailurePresentation.message(MobileOperationFailure.from(error)) } } }
        }
    }
    private fun resumeLatest(page: ConversationPage) {
        historyRequest++; ui.historyLoading = false; ui.historyError = ""
        ui.latestLoading = false; ui.latestError = ""
        ui.historyPinned = false; ui.anchorMessageId = null; ui.anchorRequestId = null
        notificationResultRun = null
        reading.resume(page); displayReading(); refreshReaderResult(); renderRows()
    }
    private fun bindPrimary(force: Boolean = false) {
        val topic = activeTopic
        val current = client?.takeIf { it.isConnected && it.identity?.partition == partition }
        if (conversationTarget == null) {
            val owner = partition to topic
            if (overviewScope != owner) {
                readModel.resetTopic()
                overviewScope = owner; ui.overview = null; ui.overviewError = ""
                if (!demo && partition != "unpaired-local") readModel.restoreOverview(topic) {
                    if (overviewScope == owner && ui.overview == null) ui.overview = WorkbenchCounts.from(it, ui.selectedSpaceId)
                }
            }
            ui.workbenchUnsupported = current != null && !current.supports("workbench.listTasks")
            if (ui.workbenchUnsupported) {
                if (selection != null) subscription?.clearSelection()
                selection = null
                if (ui.pairingPhase == "syncing") ui.pairingPhase = "ready"
                return
            }
        }
        if (current == null) return
        val next = current to topic
        if (force || next != selection) { selection = next; subscription?.subscribe(topic) }
    }
    private fun loadTaskPage() {
        if (demo) { loadFixture(); return }
        taskPager.open(WorkbenchListQuery(ui.selectedSpaceId, ui.taskFilter, ui.discovery.archived))
    }
    private fun refreshTasks() {
        navigation++; clearConversationState(); selectedTask = null; conversationTarget = null
        if (demo) { loadFixture(); return }
        if (ui.screen != MobileScreen.Tasks) taskPager.clear()
        bindPrimary(force = ui.overviewError.isNotBlank())
        if (ui.screen == MobileScreen.Tasks) loadTaskPage()
    }
    private fun branchPreference(owner: String, taskId: String) = "view-branch:$owner:$taskId"
    private fun readBranches(current: ProductClient, taskId: String): List<JSONObject> {
        val result = mutableListOf<JSONObject>()
        var cursor: String? = null
        val method = if (current.supports("conversations.listBranchVersions")) "conversations.listBranchVersions" else "conversations.listBranches"
        do {
            val page = current.call(method, JSONObject().put("conversationId", taskId).put("cursor", cursor ?: JSONObject.NULL))
            result.addAll(objects(page.getJSONArray("items")))
            cursor = page.optString("nextCursor").takeUnless { it.isBlank() || it == "null" }
        } while (cursor != null)
        return result
    }
    private fun openTask(task: JSONObject) {
        val saved = navigationStore.getString(branchPreference(partition, task.getString("id")), null)
        val target = if (saved != null && !demo) ConversationTarget(task.getString("id"), saved) else ConversationTarget.fromTask(task)
        showTask(task, target = target)
    }
    private fun openTaskAt(task: JSONObject, matching: (JSONObject) -> Boolean) {
        val current = client?.takeIf { it.isConnected } ?: run { openTask(task); return }
        val owner = partition; val generation = ++navigation
        val preferred = navigationStore.getString(branchPreference(owner, task.getString("id")), null)
        work {
            val branches = readBranches(current, task.getString("id"))
            val matchingBranches = branches.filter(matching)
            val chosen = matchingBranches.firstOrNull { it.optString("id") == preferred } ?: matchingBranches.firstOrNull()
                ?: branches.firstOrNull { it.optString("id") == preferred }
            val target = chosen?.let { ConversationTarget(task.getString("id"), it.getString("id")) } ?: ConversationTarget.fromTask(task)
            onUi { if (client === current && partition == owner && navigation == generation) { showTask(task, branches, target) } }
        }
    }
    private fun loadBranches() {
        val target = conversationTarget ?: return
        val task = selectedTask?.takeIf { it.getString("id") == target.conversationId } ?: return
        val current = client?.takeIf { it.isConnected } ?: return
        val owner = partition; val visit = navigation
        work {
            val branches = readBranches(current, target.conversationId)
            readModel.rememberBranches(owner, target.conversationId, branches)
            onUi {
                if (client !== current || partition != owner || navigation != visit || conversationTarget != target) return@onUi
                ui.branches = branches
                if (branches.isNotEmpty() && branches.none { it.optString("id") == target.branchId }) {
                    val activeBranch = task.optString("activeBranchId")
                    val fallback = branches.firstOrNull { it.optString("id") == activeBranch } ?: branches.first()
                    showTask(task, branches, ConversationTarget(target.conversationId, fallback.getString("id")))
                }
            }
        }
    }
    private fun selectBranch(branch: JSONObject) {
        val task = selectedTask ?: return
        if (branch.optString("conversationId") != task.getString("id") || ui.branches.none { it.optString("id") == branch.optString("id") }) return
        if (branch.getString("id") == conversationTarget?.branchId) return
        val branches = ui.branches
        showTask(task, branches, ConversationTarget(task.getString("id"), branch.getString("id")))
    }
    private fun refreshConversation() {
        val task = selectedTask ?: return
        if (subscription != null) bindPrimary(force = true) else showTask(JSONObject(task.toString()))
        questions.close(); bindQuestions(); loadBranches(); refreshPendingOperations()
    }
    private fun showTask(task: JSONObject, branches: List<JSONObject>? = null, target: ConversationTarget = conversationTarget?.takeIf { it.conversationId == task.getString("id") } ?: ConversationTarget.fromTask(task)) {
        openConversation(target, task, branches)
    }
    private fun openConversation(target: ConversationTarget, task: JSONObject?, branches: List<JSONObject>? = null, echo: AcceptedInputEcho? = null) {
        if (task != null && target.conversationId != task.getString("id")) throw ProtocolFailure("SOURCE_CHANGED")
        val knownBranches = branches ?: ui.branches.takeIf { selectedTask?.optString("id") == target.conversationId } ?: emptyList()
        val archived = (ui.viewingArchived && selectedTask?.optString("id") == target.conversationId) || (task != null && !task.isNull("archivedAt"))
        clearConversationState()
        ui.viewingArchived = archived
        val generation = ++navigation
        selectedTask = task
        conversationTarget = target
        if (!demo && task != null) app.uselexora.mobile.notifications.MobileNotifier(this).clearConversation(target.conversationId, target.branchId, includeResults = false)
        if (!demo) navigationStore.edit().putString(branchPreference(partition, target.conversationId), target.branchId).apply()
        messageItems = emptyList(); details = emptyMap(); navigate(MobileScreen.Conversation)
        scope = target.localKey
        if (echo != null) acceptedEchoes[echo.runId] = echo
        if (task != null) restoreInput(afterSend = echo != null) else {
            writingView = true; composer.setText(""); writingView = false
            composer.isEnabled = false; ui.attachments = emptyList(); ui.attachmentCount = 0; saveFeedback("")
        }
        restoreCachedConversation()
        bindQuestions()
        ui.branches = knownBranches
        if (knownBranches.none { it.optString("id") == target.branchId }) loadBranches()
        if (demo) { messageItems = fixtureMessages(); renderRows(); return }
        val current = client?.takeIf { it.isConnected } ?: return
        if (subscription != null) { bindPrimary(force = true); return }
        work {
            val metadata = if (task == null) current.call("conversations.get", JSONObject().put("conversationId", target.conversationId)) else null
            val turn = current.supports("conversations.getTurnWindow")
            val result = current.call(if (turn) "conversations.getTurnWindow" else "conversations.listMessages", target.params())
            val messages = objects(result.getJSONArray("items")).filter(::isVisibleReaderMessage)
            onUi {
                if (generation != navigation || client !== current) return@onUi
                metadata?.let(::acceptTaskProjection)
                acceptedEchoes.values.removeAll { it.isProjected(messages, emptyList()) }
                if (!ui.historyPinned && !ui.historyDetached) {
                    ui.readingCached = false; projectedTurnWindow = turn; reading.resume(readPage(result, messages)); displayReading()
                }
                renderRows(); ui.notice = ""
            }
        }
    }
    private fun renderProjection(topic: String, items: List<JSONObject>, serial: Long) {
        if (topic != activeTopic) return
        if (conversationTarget == null) {
            val counts = items.singleOrNull()?.let { WorkbenchCounts.from(it, ui.selectedSpaceId) }
            if (counts == null) { ui.overviewError = mobileText(R.string.mobile_task_update_failed); return }
            ui.overview = counts; ui.overviewError = ""; readModel.committed(topic, items)
        } else {
            readModel.committed(topic, items)
            val turn = client?.supports("conversations.getTurnWindow") == true
            projectedTurnWindow = turn
            val window = items.firstOrNull { it.optString("entity") == "historyWindow" }?.getJSONObject("value")
            ui.runs = entities(items, "run")
            val (messages, hidden) = entities(items, "message").partition(::isVisibleReaderMessage)
            val readerRuns = if (turn) readerRunsWithPendingAuthors(ui.runs, hidden) else ui.runs
            val rows = ConversationPage(messages.sortedWith(compareBy<JSONObject> { it.optString("createdAt") }.thenBy { it.getString("id") }),
                entities(items, "activityGroup"), readerRuns, window?.opt("nextCursor") as? String)
            ui.composerSources = conversationTarget?.let { projectComposerRuns(rows, it.conversationId, it.branchId) }.orEmpty()
            if (reading.project(serial, rows)) {
                ui.historyPage++
                historyRequest++; ui.historyLoading = false; ui.historyError = ""
                if (ui.latestLoading) {
                    latestRequest++; ui.latestLoading = false; ui.latestError = mobileText(R.string.mobile_reading_previous_window)
                }
                if (reading.mode == ConversationReadingWindow.Mode.Detached) { messageActionRequest++; ui.messageMenu = null }
            }
            displayReading()
            if (acceptedEchoes.values.removeAll { it.isProjected(liveMessages, ui.runs) }) displayedMessages = null
            ui.queueItems = items.filter { it.optString("entity") == "queue" }.map { it.getJSONObject("value") }
            ui.approvalItems = items.filter { it.optString("entity") == "approval" }.map { it.getJSONObject("value") }
            if (ui.runs.none { it.optString("id") == ui.stoppingRunId && it.optString("status") in setOf("queued", "running") }) ui.stoppingRunId = null
            items.firstOrNull { it.optString("entity") == "task" }?.getJSONObject("value")?.let {
                if (projectedTaskSource !== it) { projectedTaskSource = it; acceptTaskProjection(it) }
            }
            if (modelTaskRevision != selectedTask?.optString("revision")) refreshModelContext()
            refreshReaderResult(); bindQuestions(); renderRows()
        }
    }
    private fun refreshReaderResult() {
        val target = conversationTarget ?: return
        val current = client?.takeIf { it.identity?.partition == partition && it.supports("taskMarks.states") } ?: return
        val exact = current.supports(ResultReadObservation.ACKNOWLEDGE)
        if (!exact && !current.supports(ResultReadObservation.SET_READ)) return // paired reader without write access
        val completed = ui.runs.filter { it.optString("branchId") == target.branchId && it.optString("executionKind") == "root" && it.optString("status") in setOf("completed", "failed") }.map { it.getString("id") }.sorted()
        val owner = partition; val generation = connectionGeneration; val visit = navigation; val requested = notificationResultRun
        val key = JSONArray(listOf(owner, target.topic, generation, visit, requested, JSONArray(completed))).toString()
        if (resultReadKey == key) return
        resultReadKey = key; ui.resultRead = null
        work {
            val states = current.callValue("taskMarks.states", JSONObject().put("conversationIds", JSONArray().put(target.conversationId))) as? JSONArray ?: throw ProtocolFailure("PROTOCOL_INCOMPATIBLE")
            val state = objects(states).singleOrNull { it.optString("conversationId") == target.conversationId } ?: return@work
            val latest = (state.opt("resultRunId") as? String)?.takeIf { state.optBoolean("unread") }
            onUi {
                if (resultReadKey == key && client === current && partition == owner && conversationTarget == target && connectionGeneration == generation && navigation == visit && (exact || (latest != null && (requested == null || requested == latest)))) {
                    ui.resultRead = ResultReadObservation(target, state.getString("readRevision"), exact, latest, requested, visit)
                }
            }
        }
    }
    private fun readVisibleResult(runId: String, messageId: String?, token: String?, stillVisible: () -> Boolean) {
        val observation = ui.resultRead?.takeIf { it.token == token && it.visit == navigation && it.accepts(runId) } ?: return
        val current = client?.takeIf { it.supports(observation.method) } ?: return
        val owner = partition; val generation = connectionGeneration; val visit = navigation; val target = observation.target
        val key = Triple(owner, target.conversationId, runId)
        val visitKey = visit to key
        fun currentVisit() = stillVisible() && !demo && !destroyed && foreground && readerResumed && readerFocused && ui.screen == MobileScreen.Conversation &&
            ui.conversationReady && !ui.readingCached && !ui.historyDetached && !ui.viewingArchived && ui.resultRead === observation &&
            client === current && current.identity?.partition == owner && current.isConnected && connectionGeneration == generation && navigation == visit && conversationTarget == target && key !in suppressedReadResults
        if (!currentVisit() || visitKey in readResults) return
        val message = messageId?.let { id -> ui.messages.firstOrNull { it.optString("id") == id && it.optString("branchId") == target.branchId && it.optString("runId") == runId && it.optString("role") == "assistant" } ?: return }
        val projected = ui.readerRuns.firstOrNull { it.optString("id") == runId }
        val transcript = transcriptRecords[runId]
        work {
            if (visitKey in readResults) return@work
            val receipt = observation.acknowledgeVisible(runId, message, projected, transcript, ::currentVisit, current::supports, current::callValue) {
                method, intent -> CommandOutbox(store).submit(current, method, intent)
            } ?: return@work
            if (receipt.optString("decision") == "accepted") {
                readResults.add(visitKey)
                app.uselexora.mobile.notifications.MobileNotifier(this).retract(owner, "result:$runId")
            } else if (receipt.optString("errorCode") == "SOURCE_CHANGED") {
                readResults.add(visitKey) // don't upgrade the revision after manual unread in this visit
            }
        }
    }
    private fun renderRows() { syncUi() }
    private fun send(method: String = "chat.startTurn", reviewed: LocalDraft? = null) {
        if (!demo && client?.isConnected != true) {
            showNotice(mobileText(R.string.send_offline))
            syncUi()
            return
        }
        if (attachmentsBlockSend() || ui.newTaskOpening || !canStartInput() || input.scope in pendingInputScopes || input.isSubmitting) return
        if (writingCurrentModel()) {
            if (pendingModel()) { sendIssue = input.scope to mobileText(R.string.error_command_result_unknown); syncUi() }
            return
        }
        if (!composer.isEnabled) { sendIssue = input.scope to mobileText(R.string.mobile_input_is_being_restored_or_requires_desktop_editing_the); syncUi(); return }
        if (!demo && (!ui.conversationReady || ui.viewingArchived || (conversationTarget != null && (!session.isSynchronized || readyContext != liveContext())))) {
            syncUi(); return
        }
        if (demo) { val text = composer.text.toString(); if (text.isBlank()) return; input.flush(); messageItems = messageItems + JSONObject().put("id", store.newId()).put("role", "user").put("body", JSONObject().put("kind", "text").put("text", text)); syncUi(); ui.notice = mobileText(R.string.mobile_demo_accepted_no_service_task_will_run); streamFixture(); return }
        val sendingClient = client?.takeIf { it.isConnected && it.identity?.partition == partition && foreground } ?: return
        val owner = operationOwner()
        sendIssue = null
        val execution = executionConfig ?: run { if (ui.choosePermissionToSend) chooseExecution(); return }
        val snapshots = ui.attachments.associate { it.id to it.snapshot }
        val visibleRunIds = activeRuns(ui).mapTo(mutableSetOf()) { it.getString("id") }
        val sendingWhileWorking = method == "chat.startTurn" && scope.startsWith("conversation:") && visibleRunIds.isNotEmpty()
        val echo = if (method == "chat.startTurn" && !sendingWhileWorking) {
            val text = reviewed?.value?.optJSONObject("content")?.let { MobileContentAdapter.text(it) } ?: composer.text.toString()
            val attachments = ui.attachments.filter { it.ready }
            if (text.isBlank() && attachments.isEmpty()) return
            LocalInputEcho(owner, text, attachments, ui.messages)
        } else null
        input.submit(sendingClient, method, visibleRunIds, execution, ::work, reviewed = reviewed, attachments = snapshots, queued = { unchanged ->
            ui.inputThumbnails?.handOff(snapshots.values)
            if (echo != null && isCurrent(owner)) {
                localEcho?.let { details = details - it.id }; localEcho = echo
                echo.nextEdit = !unchanged
                if (unchanged) { writingView = true; composer.setText(""); writingView = false }
                displayAttachments(ui.attachments)
                saveFeedback("")
            }
        }, accepted = { result ->
            if (isCurrent(owner)) {
                if (echo == null && result.inputUnchanged && conversationTarget == result.target && scope == result.target.localKey) {
                    writingView = true; composer.setText(""); writingView = false
                    composer.isEnabled = false
                }
                acceptedInput(result.target, result.echo, result.queued)
            }
        }, failed = { failure ->
            if (isCurrent(owner)) {
                val review = failure.cause as? app.uselexora.mobile.storage.SubmittedTextReview
                if (review == null) {
                    val reason = MobileFailurePresentation.message(failure)
                    if (failure.code == "COMMAND_RESULT_UNKNOWN") {
                        pendingInputScopes = pendingInputScopes + (input.scope to false)
                        sendIssue = input.scope to reason
                    } else if (echo != null && localEcho === echo) failLocalEcho(reason)
                    else sendIssue = input.scope to mobileText(R.string.send_failed_reason, reason)
                } else {
                    localEcho = null; restoreInput()
                    MobileDialog.showMessage(
                        activity = this,
                        message = mobileText(R.string.send_review_text),
                        icon = Icons.Outlined.Refresh,
                        negative = MobileDialogAction(mobileText(R.string.send_back_to_edit)),
                        positive = MobileDialogAction(mobileText(R.string.send_again)) {
                            if (isCurrent(owner)) send(method, reviewed = review.draft)
                        },
                    )
                }
            }
        }, settled = {
            refreshAttachments()
            if (echo != null && localEcho === echo && !isCurrent(owner)) { localEcho = null; restoreInput() }
            refreshPendingOperations()
        })
        syncUi()
    }
    private fun canStartInput() = !ui.historyDetached && (localEcho?.let { it.failure != null && it.nextEdit } ?: true)
    private fun failLocalEcho(reason: String) {
        val failure = mobileText(R.string.send_failed_reason, reason)
        sendIssue = input.scope to failure
        val echo = localEcho?.takeIf { it.failure == null } ?: return
        echo.failure = failure
        details = details + (echo.id to MobileMessageDetail(error = failure))
        displayedMessages = null
        displayAttachments(ui.attachments + echo.attachments)
    }
    private fun recoveredEcho(item: app.uselexora.mobile.storage.OutboxItem): AcceptedInputEcho? {
        val receipt = item.receipt?.takeIf { item.state == "accepted" } ?: return null
        val intent = item.envelope.optJSONObject("intent") ?: return null
        val submitted = intent.optJSONObject("input") ?: return null
        val content = submitted.optJSONObject("content") ?: return null
        val method = when (intent.optString("operation")) { "start" -> "chat.startTurn"; "edit" -> "chat.editUserMessage"; else -> return null }
        val items = attachmentWork.boundItems(item.partition, item.inputScope.orEmpty(), submitted.optString("inputId"), content.panelIds(), false)
        return AcceptedInputEcho.from(receipt, method, content, items.associate { it.id to it.snapshot })
    }
    private fun acceptRecoveredInput(item: app.uselexora.mobile.storage.OutboxItem, echo: AcceptedInputEcho?) {
        val destination = item.receipt?.getJSONObject("target") ?: return
        acceptedInput(ConversationTarget.fromTarget(destination), echo, destination.has("queueId"))
    }
    private fun acceptedInput(target: ConversationTarget, echo: AcceptedInputEcho?, queued: Boolean) {
        if (localEcho?.attachments?.isNotEmpty() == true) ui.previewEpoch++
        localEcho = null; sendIssue = null
        if (ui.screen != MobileScreen.Conversation) return
        if (conversationTarget == target && scope == target.localKey) {
            if (queued) sendIssue = input.scope to mobileText(R.string.send_queue_accepted)
            if (echo != null && !echo.isProjected(liveMessages, ui.runs)) {
                acceptedEchoes[echo.runId] = echo; displayedMessages = null
            }
            restoreInput(afterSend = true)
            return
        }
        val known = selectedTask?.takeIf { it.optString("id") == target.conversationId } ?: taskItems.firstOrNull { it.optString("id") == target.conversationId }
        openConversation(target, known, echo = echo)
    }
    private fun renderSpace() {
        ui.spaceVisible = selectedTask == null && scope.startsWith("draft:")
        ui.spaceEnabled = composer.isEnabled
        ui.spaceLabel = spaceName ?: mobileText(R.string.label_no_space)
    }
    private fun chooseSpace(cursor: String? = null) {
        val owner = partition
        val target = scope
        if (!target.startsWith("draft:") || selectedTask != null || !composer.isEnabled) return
        work {
            val current = connected()
            if (current.identity?.partition != owner) throw ProtocolFailure("DATA_GENERATION_CHANGED")
            val result = current.call("spaces.list", JSONObject().put("cursor", cursor ?: JSONObject.NULL))
            val spaces = objects(result.getJSONArray("items"))
            onUi {
                if (partition != owner || scope != target || selectedTask != null || !composer.isEnabled) return@onUi
                val labels = arrayOf(mobileText(R.string.label_no_space)) + spaces.map { it.getString("name") }.toTypedArray()
                MobileDialog.showList(
                    activity = this,
                    title = mobileText(R.string.mobile_choose_an_existing_service_space),
                    icon = Icons.Outlined.FolderOpen,
                    items = labels.mapIndexed { index, label ->
                        val itemId = spaces.getOrNull(index - 1)?.getString("id")
                        MobileDialogListItem(
                            title = label,
                            selected = itemId == spaceId,
                            icon = Icons.Outlined.FolderOpen,
                        )
                    },
                    singleChoice = true,
                    negative = MobileDialogAction(mobileText(R.string.label_cancel)),
                    neutral = if (!result.isNull("nextCursor")) {
                        MobileDialogAction(mobileText(R.string.next_page)) {
                            if (partition == owner && scope == target) chooseSpace(result.getString("nextCursor"))
                        }
                    } else null,
                    onSelect = { index ->
                        if (partition == owner && scope == target && composer.isEnabled) {
                            val selected = spaces.getOrNull(index - 1)
                            spaceId = selected?.getString("id"); spaceName = selected?.getString("name")
                            renderSpace(); persistInput(composer.text.toString())
                        }
                    },
                )
            }
        }
    }
    private var modelPickerOwner: MobileOperationOwner? = null
    private var modelPickerTask: TaskModelTarget? = null
    private var modelPickerEdit: TaskModelEdit? = null
    private var modelPickerRequest = 0L
    private var modelReadError = ""
    private var modelWriting: MobileOperationOwner? = null
    private var pendingTaskModels: Pair<String, List<TaskModelLane>>? = null
    private fun pendingModel(actorId: String? = null): Boolean {
        val id = conversationTarget?.conversationId ?: return false
        return pendingTaskModels?.takeIf { it.first == partition }?.second?.any { it.overlaps(TaskModelLane(id, actorId)) } == true
    }
    private fun useConfirmedTaskModel(owner: String, target: String) {
        disk.execute { onUi { if (partition == owner && scope == target) model = null } }
    }
    private fun writingCurrentModel() = pendingModel() || modelWriting?.let { it.partition == partition && it.inputScope == scope } == true
    private fun localModelScope() = demo || scope.startsWith("message-edit:") || scope.startsWith("message-followup:") || (selectedTask == null && conversationTarget == null && (scope == "global" || scope.startsWith("draft:") || scope.startsWith("space:")))
    private fun modelKey() = "$partition:$scope:${selectedTask?.optString("buddyId")}:${selectedTask?.optString("revision")}"
    private fun modelTarget() = TaskModelTarget.capture(selectedTask, conversationTarget, scope)
    private fun acceptTaskProjection(value: JSONObject) {
        val previous = selectedTask
        if (previous != null && previous.optString("id") == value.optString("id") && previous.optLong("revision", -1) > value.optLong("revision", -1)) return
        selectedTask = JSONObject(value.toString())
        if (previous == null && conversationTarget != null) { restoreInput(afterSend = true); loadBranches() }
    }
    private fun modelEditProblem(): String? {
        if (modelPickerOwner != operationOwner()) return mobileText(R.string.error_source_changed)
        if (localModelScope()) return null
        val current = client ?: return mobileText(R.string.error_not_connected)
        return when {
            !current.isConnected || current.identity?.partition != partition -> mobileText(R.string.error_not_connected)
            ui.viewingArchived -> mobileText(R.string.mobile_archived_read_only)
            !ui.conversationReady || !session.isSynchronized || readyContext != liveContext() -> mobileText(R.string.mobile_sync_required)
            !current.supports(TaskModelTarget.READ) -> mobileText(R.string.error_method_not_available)
            !current.supports(TaskModelTarget.WRITE) -> mobileText(R.string.error_not_authorized)
            modelPickerTask == null || modelTarget() != modelPickerTask -> mobileText(R.string.error_source_changed)
            input.isSubmitting || ui.membersChanging || pendingModel(modelPickerTask?.actorId) -> mobileText(R.string.error_command_result_unknown)
            else -> null
        }
    }
    private var modelTaskRevision: String? = null
    private fun refreshModelContext(refreshCatalog: Boolean = false) {
        val current = client?.takeIf { it.isConnected } ?: return
        val owner = partition; val target = scope; val task = selectedTask
        val request = ++modelContextRequest
        modelTaskRevision = task?.optString("revision")
        val key = modelKey()
        if (modelContextKey != key) { inheritedModel = null; modelContextKey = key }
        refreshModelCatalog(current, refreshCatalog)
        work {
            try {
                val selection = if (current.supports("providers.getInputSelection")) current.call("providers.getInputSelection", JSONObject().apply { task?.let { put("conversationId", it.getString("id")) } }).optJSONObject("modelSelection") else task?.optJSONObject("modelSelection")
                onUi {
                    if (client === current && partition == owner && scope == target && modelKey() == key && request == modelContextRequest) {
                        inheritedModel = selection
                    }
                }
            } catch (_: Exception) {
                onUi { if (client === current && partition == owner && scope == target && request == modelContextRequest) { ui.modelsLoading = false; ui.modelsError = mobileText(R.string.models_load_failed) } }
            }
        }
    }
    private fun refreshModelCatalog(current: ProductClient, force: Boolean = false) = readModel.refreshCatalog(current, force)
    private fun restoreCachedConversation() {
        ui.readingCached = false
        if (!demo) selectedTask?.getString("id")?.let(readModel::restoreConversation)
    }
    private fun chooseModel(quickSelection: JSONObject? = null) {
        hideKeyboard()
        val owner = operationOwner()
        val target = modelTarget()
        val request = ++modelPickerRequest
        modelPickerOwner = owner; modelPickerTask = target; modelPickerEdit = null; modelReadError = ""
        ui.modelPickerOpen = true
        if (demo) {
            if (ui.models.isEmpty()) ui.models = listOf(JSONObject().put("modelId", "demo").put("providerId", "demo").put("displayName", mobileText(R.string.mobile_demo_model)).put("reasoningOptions", JSONArray()).put("serviceTiers", JSONArray()))
            ui.modelsLoading = false
        } else if (isNewTaskPage()) client?.takeIf { it.isConnected }?.let { refreshModelCatalog(it, force = true) }
        else refreshModelContext(refreshCatalog = true)
        modelEditProblem()?.let { modelReadError = it; return }
        if (localModelScope()) { quickSelection?.let(::applyModel); return }
        val current = owner.connection ?: return
        if (target == null) return
        work {
            try {
                val edit = target.bind(current.call(TaskModelTarget.READ, target.params()))
                onUi {
                    if (!isCurrent(owner) || modelPickerRequest != request || !ui.modelPickerOpen) return@onUi
                    modelPickerEdit = edit
                    quickSelection?.let(::applyModel)
                }
            } catch (error: Exception) { onUi {
                if (isCurrent(owner) && modelPickerRequest == request) modelReadError = MobileFailurePresentation.message(MobileOperationFailure.from(error))
            } }
        }
    }
    private fun applyModel(selection: JSONObject) {
        if (!ui.modelPickerOpen || !composer.isEnabled || modelWriting != null || modelEditProblem() != null) return
        val selected = ui.models.firstOrNull { it.optString("modelId") == selection.optString("modelId") && it.optString("providerId") == selection.optString("providerId") } ?: return
        val reasoning = selection.opt("reasoning") as? String
        val tier = selection.opt("serviceTier") as? String
        val options = selected.optJSONArray("reasoningOptions") ?: JSONArray()
        if (reasoning != null && (0 until options.length()).none { options.optString(it) == reasoning }) return
        if (tier != null && objects(selected.optJSONArray("serviceTiers") ?: JSONArray()).none { it.optString("id") == tier }) return
        val choice = MobileModelControls.parameters(selected, reasoning, tier)
        if (localModelScope()) {
            model = choice
            ui.modelPickerOpen = false
            persistInput(composer.text.toString())
            return
        }
        val edit = modelPickerEdit ?: return
        val owner = modelPickerOwner ?: return
        val current = owner.connection ?: return
        val intent = edit.intent(choice)
        modelWriting = owner
        ui.modelPickerOpen = false
        work {
            try {
                if (current.identity?.partition != owner.partition || !current.supports(TaskModelTarget.WRITE)) throw ProtocolFailure("NOT_CONNECTED")
                store.draft(owner.partition, owner.inputScope)?.let { if (store.hasPendingDraftCommand(it)) throw ProtocolFailure("COMMAND_RESULT_UNKNOWN") }
                val effect = JSONObject().put("kind", "taskModel").put("scope", owner.inputScope)
                val receipt = CommandOutbox(store).submit(current, TaskModelTarget.WRITE, intent, effect)
                val revision = edit.target.acceptedRevision(receipt)
                useConfirmedTaskModel(owner.partition, owner.inputScope)
                val taskId = edit.target.conversation.conversationId
                val updated = current.call("conversations.get", JSONObject().put("conversationId", taskId))
                if (updated.optString("id") != taskId || updated.getString("revision").toLong() < revision) throw ProtocolFailure("SOURCE_CHANGED")
                onUi {
                    if (isCurrent(owner)) {
                        acceptTaskProjection(updated)
                        refreshModelContext()
                    }
                }
            } finally { onUi { if (modelWriting == owner) modelWriting = null; refreshPendingOperations() } }
        }
    }
    private fun prepareNewTaskEntry(retry: Boolean) {
        val owner = operationOwner()
        currentEntry?.let { if (!retry || it.readingDefaults) return }
        val current = owner.connection?.takeIf { !demo && it.isConnected && it.identity?.partition == partition }
        val entry = NewTaskEntry(owner, readingDefaults = current != null)
        newTaskEntry = entry
        if (current != null) work {
            val result = runCatching { NewTaskDefaults.read(current) }
            onUi {
                if (newTaskEntry !== entry) return@onUi
                entry.defaults = result.getOrNull()
                entry.failed = result.isFailure
                entry.readingDefaults = false
            }
        }
    }
    private fun renderExecution() {
        val config = executionConfig
        if (ui.executionSelection.toString() != (config?.toString() ?: "{}")) ui.executionSelection = config ?: JSONObject()
        ui.executionLabel = config?.let(ExecutionSettings::label) ?: mobileText(R.string.permissions_not_selected)
        ui.executionEnabled = composer.isEnabled && !changingExecution && !ui.viewingArchived && (conversationTarget == null || ui.conversationReady)
    }
    private fun chooseExecution(selection: JSONObject? = null) {
        if (selection == null) {
            executionPickerOwner = partition; executionPickerScope = scope; hideKeyboard(); ui.executionPickerOpen = true; return
        }
        if (!ui.executionEnabled || executionPickerOwner != partition || executionPickerScope != scope) return
        val owner = partition
        val target = scope
        val task = selectedTask?.let { JSONObject(it.toString()) }
        fun apply(mode: ExecutionMode) {
            if (partition != owner || scope != target || !composer.isEnabled) return
            val config = mode.config()
            if (task == null || demo) {
                savedExecution = config
                renderExecution()
                persistInput(composer.text.toString())
                return
            }
            changingExecution = true
            renderExecution()
            work {
                try {
                    val targetClient = connected()
                    if (targetClient.identity?.partition != owner) throw ProtocolFailure("DATA_GENERATION_CHANGED")
                    val intent = JSONObject(config.toString()).put("conversationId", task.getString("id")).put("expectedRevision", task.getString("revision"))
                    requireAccepted(CommandOutbox(store).submit(targetClient, "conversations.setPermissionSettings", intent))
                    val updated = targetClient.call("conversations.get", JSONObject().put("conversationId", task.getString("id")))
                    val acceptedConfig = ExecutionSettings.resolve(null, updated)
                    onUi {
                        if (partition == owner && scope == target) {
                            acceptTaskProjection(updated)
                            savedExecution = ExecutionSettings.resolve(null, selectedTask)
                            renderExecution()
                            persistInput(composer.text.toString())
                            ui.notice = mobileText(R.string.mobile_the_service_updated_this_task_s_execution_mode)
                        } else disk.execute {
                            store.updateExecutionConfig(owner, target, acceptedConfig)
                        }
                    }
                } finally { onUi { changingExecution = false; renderExecution() } }
            }
        }
        val mode = ExecutionSettings.modes.firstOrNull { it.matches(selection) } ?: return
        ui.executionPickerOpen = false
        apply(mode)
    }

    private fun showConnection() = work {
        val current = connection.description()
        val hasSaved = connection.hasSavedIdentity()
        onUi {
            MobileDialog.showMessage(
                activity = this,
                title = mobileText(R.string.label_current_service),
                message = if (current == null) {
                    mobileText(R.string.mobile_pairing_incomplete_scan_the_service_s_pairing_qr_code)
                } else {
                    val status = ui.connectionFailure?.connectionMessage() ?: mobileText(ui.workbenchServiceLabel)
                    (current.opt("endpoint") as? String)?.let { mobileText(R.string.mobile_address, it, status) } ?: status
                },
                icon = Icons.Outlined.Dns,
                selectable = true,
                negative = MobileDialogAction(mobileText(R.string.review_close)),
                positive = when {
                    current == null && ui.hasPendingPairing -> MobileDialogAction(mobileText(R.string.pairing_resume)) { handleAction(MobileAction.ResumePairing, null) }
                    ui.connectionFailure?.code?.startsWith("RELAY_") == true -> MobileDialogAction(mobileText(R.string.relay_title)) { handleAction(MobileAction.ShowDevices, null) }
                    current != null && client?.isConnected != true -> MobileDialogAction(mobileText(ui.connectionFailure?.scanLabel ?: R.string.label_scan_to_connect)) { handleAction(MobileAction.ScanDevice, null) }
                    else -> null
                },
                neutral = if (hasSaved) {
                    MobileDialogAction(
                        label = if (current == null) mobileText(R.string.mobile_cancel_pairing) else mobileText(R.string.mobile_unpair),
                        destructive = true,
                    ) { leavePairing(current) }
                } else null,
            )
        }
    }
    private fun leavePairing(expected: JSONObject?) {
        val actions = if (expected == null) arrayOf(mobileText(R.string.mobile_remove_incomplete_pairing)) else arrayOf(mobileText(R.string.mobile_revoke_service_access_and_unpair), mobileText(R.string.mobile_remove_phone_connection_only))
        MobileDialog.showList(
            activity = this,
            title = mobileText(R.string.mobile_unpair_from_this_service),
            icon = Icons.Outlined.LinkOff,
            items = actions.map { MobileDialogListItem(title = it, icon = Icons.Outlined.LinkOff) },
            negative = MobileDialogAction(mobileText(R.string.label_cancel)),
            onSelect = { index ->
                val revoke = expected != null && index == 0
                MobileDialog.showMessage(
                    activity = this,
                    title = if (revoke) mobileText(R.string.mobile_revoke_access_and_unpair) else mobileText(R.string.mobile_remove_phone_connection_2),
                    message = if (revoke) mobileText(R.string.mobile_this_revokes_this_phone_s_access_to_the_service) else mobileText(R.string.mobile_this_deletes_the_local_connection_credentials_and_keeps_local),
                    icon = Icons.Outlined.WarningAmber,
                    negative = MobileDialogAction(mobileText(R.string.label_cancel)),
                    positive = MobileDialogAction(
                        label = if (revoke) mobileText(R.string.mobile_revoke_and_unpair) else mobileText(R.string.mobile_remove_connection),
                        destructive = true,
                    ) {
                        if (disconnecting) return@MobileDialogAction
                        disconnecting = true
                        session.invalidate()
                        ui.notice = if (revoke) mobileText(R.string.mobile_revoking_service_access) else mobileText(R.string.mobile_removing_phone_connection)
                        work {
                            try {
                                val revoked = if (revoke) connection.logout(expected!!) else { connection.forget(expected); false }
                                onUi {
                                    app.uselexora.mobile.notifications.MobileNotifier(this).clearAll()
                                    partition = "unpaired-local"; scope = "global"; selectedTask = null; conversationTarget = null
                                    navigation++; acceptedEchoes.clear(); displayedMessages = null; taskPager.clear(); materialPager.clear(); messageItems = emptyList()
                                    ui.overview = null; ui.overviewError = ""; ui.workbenchUnsupported = false; overviewScope = null
                                    ui.selectedSpaceId = null; ui.spaces = emptyList(); ui.taskFilter = MobileTaskFilter.All; syncUi()
                                    ui.screen = MobileScreen.Devices; refreshDevices(); restoreInput()
                                    ui.connectionPhase = MobileConnectionPhase.Idle; ui.connectionFailure = null
                                    ui.notice = if (revoked) mobileText(R.string.mobile_service_access_revoked_local_inputs_remain_available_in_draft) else mobileText(R.string.mobile_phone_connection_removed_service_access_revocation_is_unconfirmed)
                                }
                            } finally { onUi { disconnecting = false } }
                        }
                    },
                )
            },
        )
    }
    private fun showApprovals() {
        if (demo) {
            MobileDialog.showMessage(
                activity = this,
                title = mobileText(R.string.mobile_review_operation),
                message = mobileText(R.string.mobile_source_demo_task_operation_read_an_authorized_directory_scope),
                icon = Icons.Outlined.Shield,
                negative = MobileDialogAction(mobileText(R.string.review_deny), destructive = true) { ui.notice = mobileText(R.string.mobile_demo_approval_denied) },
                positive = MobileDialogAction(mobileText(R.string.mobile_allow_this_time)) { ui.notice = mobileText(R.string.mobile_demo_approval_completed) },
            )
            return
        }
        conversationTarget?.let { operations.approvalsForTask(it.conversationId, it.branchId) } ?: operations.approvals()
    }
    private var messageMenuOwner = ""
    private var messageActionRequest = 0L
    private fun messageActions(message: JSONObject) = prepareMessageAction(message, null, contextual = true)
    private fun messageQuickAction(message: JSONObject, action: String) {
        val selected = when (action) {
            "edit" -> MobileAction.EditMessage
            "regenerate" -> MobileAction.RegenerateMessage
            "followup" -> MobileAction.ContinueMessage
            else -> return
        }
        prepareMessageAction(message, selected)
    }
    private fun visibleReplyCandidate(message: JSONObject): Boolean {
        val runId = message.opt("runId") as? String ?: return false
        return message.optString("role") == "assistant" && ui.messages.lastOrNull {
            it.optString("role") == "assistant" && it.optString("runId") == runId
        }?.optString("id") == message.optString("id")
    }
    private fun prepareMessageAction(message: JSONObject, quick: MobileAction?, anchor: androidx.compose.ui.unit.IntRect? = null, contextual: Boolean = false, branchGroup: MessageBranchGroup? = null) {
        if (ui.historyDetached) { ui.notice = mobileText(R.string.mobile_reading_previous_window); return }
        localEcho?.takeIf { it.row === message }?.let { echo ->
            if (quick == MobileAction.EditMessage && echo.failure != null && composer.isEnabled && composer.text.isEmpty()) {
                localEcho = null; details = details - echo.id
                composer.setText(echo.text); composer.setSelection(composer.length())
                displayAttachments(ui.attachments + echo.attachments); syncUi()
            }
            return
        }
        if (acceptedEchoes.values.any { it.row === message }) return
        hideKeyboard()
        val presentation = MobileMessagePresentation.message(message)
        val detail = MobileMessagePresentation.matchingDetail(message, details[presentation.id])
        val text = detail?.text ?: presentation.text
        val body = message.getJSONObject("body")
        val editable = presentation.role == "user" && body.optString("kind") == "user" && MobileContentAdapter.canEditAsText(body.getJSONObject("content"))
        val runId = message.opt("runId") as? String
        val owner = "$partition:$activeTopic"
        messageMenuOwner = owner
        val request = ++messageActionRequest
        val copyable = text.isNotBlank() && MobileMessagePresentation.canCopy(text) && (detail?.text != null ||
            (!presentation.needsDetail && (message.optJSONObject("textRange")?.optLong("start") ?: 0L) == 0L))
        val candidate = visibleReplyCandidate(message) && client != null && !demo
        val menu = MobileMessageMenu(message, text, copyable, editable,
            presentation.needsDetail && detail?.text == null, loading = candidate, anchor = anchor, contextual = contextual, branchGroup = branchGroup)
        fun deliver(value: MobileMessageMenu) {
            if (request != messageActionRequest || "$partition:$activeTopic" != owner) return
            if (quick == null) {
                ui.messageMenu = value.takeIf { it.loading || it.hasMessageActions }
                if (ui.messageMenu == null && !contextual) ui.notice = mobileText(R.string.mobile_this_message_is_temporarily_unavailable_for_actions_please_retry)
            } else applyMessageAction(quick, value)
        }
        if (quick == null) deliver(menu) else ui.messageMenu = null
        if (quick == MobileAction.EditMessage) { deliver(menu); return }
        if (runId != null && candidate) {
            val current = client ?: return
            val target = conversationTarget
            work {
                try {
                    val run = (current.callValue("runs.get", JSONObject().put("runId", runId)) as? JSONObject)?.takeIf {
                        it.optString("id") == runId && it.optString("conversationId") == target?.conversationId && it.optString("branchId") == message.optString("branchId")
                    }
                    val terminal = run?.optString("status") in setOf("completed", "cancelled", "failed")
                    val verify = terminal && run?.optString("executionKind", "root") == "root" && target != null
                    val verified = if (verify && current.supports("conversations.getReplyTarget")) {
                        runCatching { current.call("conversations.getReplyTarget", target!!.params().put("messageId", presentation.id)).opt("resultRunId") == runId }.getOrDefault(false)
                    } else null
                    val execution = if (verify && verified != false && current.supports("runs.getExecutionState"))
                        runCatching { current.callValue("runs.getExecutionState", JSONObject().put("runId", runId)) as? JSONObject }.getOrNull() else null
                    onUi {
                        if (client === current && (quick != null || ui.messageMenu === menu)) {
                            val reply = verify && visibleReplyCandidate(message) && (verified ?: confirmedLegacyReply(message, run, transcriptRecords[runId]))
                            deliver(menu.copy(run = run, canRegenerate = reply && releasedReplyRun(run, execution),
                                canFollowup = reply && run?.optString("status") == "completed", loading = false))
                        }
                    }
                } catch (_: Exception) { onUi { if (request == messageActionRequest && "$partition:$activeTopic" == owner) { if (quick == null && ui.messageMenu === menu) deliver(menu.copy(loading = false)) else if (quick != null) ui.notice = mobileText(R.string.mobile_this_message_is_temporarily_unavailable_for_actions_please_retry) } } }
            }
        }
    }
    private fun performMessageAction(action: MobileAction, payload: JSONObject?) {
        val menu = ui.messageMenu ?: return
        ui.messageMenu = null
        if (messageMenuOwner != "$partition:$activeTopic") return
        if (action == MobileAction.JumpToMessageBranch) {
            val id = menu.branchGroup?.target(payload?.optInt("ordinal")) ?: return
            ui.branches.firstOrNull { it.optString("id") == id }?.let(::selectBranch)
        } else applyMessageAction(action, menu)
    }
    private fun applyMessageAction(action: MobileAction, menu: MobileMessageMenu) {
        val message = menu.message
        when (action) {
            MobileAction.CopyMessage -> if (menu.canCopy) {
                (getSystemService(CLIPBOARD_SERVICE) as android.content.ClipboardManager).setPrimaryClip(ClipData.newPlainText("Lexora", menu.text))
                Toast.makeText(this, mobileText(R.string.copied), Toast.LENGTH_SHORT).show()
            }
            MobileAction.OpenMessageDetail -> loadMessageDetail(message)
            MobileAction.EditMessage -> if (menu.canEdit) selectedTask?.let { beginHistoryInput(JSONObject(it.toString()), message, HistorySource.Kind.Edit) }
            MobileAction.ContinueMessage -> if (menu.canFollowup && visibleReplyCandidate(message)) selectedTask?.let { beginHistoryInput(JSONObject(it.toString()), message, HistorySource.Kind.Followup) }
            MobileAction.RegenerateMessage -> if (menu.canRegenerate && visibleReplyCandidate(message)) menu.run?.let { operations.command("chat.regenerateAssistant", JSONObject().put("conversationId", it.getString("conversationId")).put("sourceRunId", it.getString("id"))) }
            else -> Unit
        }
    }
    private fun beginHistoryInput(task: JSONObject, message: JSONObject, kind: HistorySource.Kind) {
        val owner = partition
        val source = ConversationTarget(task.getString("id"), message.getString("branchId")).history(message.getString("id"), kind)
        val target = source.localKey
        scope = target
        val value = JSONObject().put("content", if (kind == HistorySource.Kind.Followup) MobileContentAdapter.textContent("") else message.getJSONObject("body").getJSONObject("content").getJSONObject("content"))
            .put("modelSelection", task.opt("modelSelection") ?: JSONObject.NULL).put("executionConfig", ExecutionSettings.resolve(null, task))
        disk.execute {
            try { if (kind == HistorySource.Kind.Edit && store.draft(owner, target) == null) store.edit(owner, target, value) }
            catch (_: Exception) { onUi { if (partition == owner && scope == target) ui.notice = mobileText(R.string.mobile_previous_input_could_not_be_saved_select_its_source) } }
        }
        restoreInput()
    }
    private fun openOnDesktop() {
        val intent = JSONObject().put("kind", "tasks")
        selectedTask?.let { intent.put("conversationId", it.getString("id")) }
        val current = client ?: return
        val owner = operationOwner()
        work {
            val receipt = CommandOutbox(store).submit(current, "desktop.open", intent)
            requireAccepted(receipt)
            val result = receipt.getJSONObject("result").getJSONObject("desktop")
            onUi { if (!isCurrent(owner)) return@onUi; ui.notice = if (result.getBoolean("targetVisible") && result.getBoolean("visible")) mobileText(R.string.mobile_the_service_opened_the_requested_page) else mobileText(R.string.mobile_the_service_received_the_request_the_requested_page_is) }
        }
    }
    private fun moreHistory(cursor: String? = ui.historyCursor) {
        val target = conversationTarget ?: return
        val current = client?.takeIf { it.isConnected } ?: return
        if (ui.historyLoading || !ui.historyHasMore || cursor == null || !ui.conversationReady) return
        val context = liveContext(); val visit = navigation; val request = ++historyRequest
        val pageRequest = reading.request()?.takeIf { it.cursor == cursor } ?: return
        val pinned = ui.historyPinned
        ui.historyLoading = true; ui.historyError = ""
        work {
            try {
                val turn = !pinned && current.supports("conversations.getTurnWindow")
                val result = if (turn) current.call("conversations.getTurnWindow", target.params().put("cursor", cursor))
                    else current.call("conversations.listMessages", target.params().put("limit", 100).put("cursor", cursor))
                if (result.opt("nextCursor") == cursor) throw ProtocolFailure("SYNC_INVALID")
                val page = readPage(result)
                onUi {
                    if (context != liveContext() || visit != navigation || historyRequest != request || pinned != ui.historyPinned) return@onUi
                    ui.historyLoading = false
                    if (reading.append(pageRequest, page)) { displayReading(); renderRows() }
                }
            } catch (error: Exception) { onUi { if (context == liveContext() && visit == navigation && historyRequest == request) { ui.historyLoading = false; ui.historyError = MobileFailurePresentation.message(MobileOperationFailure.from(error)) } } }
        }
    }
    private fun entities(items: List<JSONObject>, name: String) = items.filter { it.optString("entity") == name }.map { it.getJSONObject("value") }
    private fun readPage(result: JSONObject, messages: List<JSONObject> = objects(result.getJSONArray("items")).filter(::isVisibleReaderMessage)) = ConversationPage(messages,
        result.optJSONArray("groups")?.let(::objects).orEmpty(), result.optJSONArray("runs")?.let(::objects).orEmpty(), result.opt("nextCursor") as? String)
    private fun displayReading() {
        messageItems = reading.display.messages; ui.activityGroups = reading.display.groups
        val detached = reading.mode == ConversationReadingWindow.Mode.Detached
        ui.readerRuns = when {
            reading.mode == ConversationReadingWindow.Mode.Search -> (ui.runs + reading.display.runs).distinctBy { it.getString("id") }
            detached -> {
                val latest = ui.runs.associateBy { it.getString("id") }
                val historical = reading.display.runs.mapNotNull { run ->
                    latest[run.getString("id")] ?: run.takeUnless { it.optString("status") in setOf("running", "queued") }
                }
                (historical + activeRuns(ui)).distinctBy { it.getString("id") }
            }
            else -> reading.display.runs
        }
        if (ui.historyDetached != detached) displayedMessages = null
        ui.historyDetached = detached
        val cursor = reading.request()?.cursor
        if (ui.historyCursor != cursor) ui.historyPage++
        ui.historyCursor = cursor; ui.historyHasMore = cursor != null
    }
    private fun messageText(message: JSONObject): String {
        val body = message.getJSONObject("body")
        val author = when (message.getString("role")) { "user" -> mobileText(R.string.mobile_me); "assistant" -> "Lexora"; else -> mobileText(R.string.review_tool) }
        val text = if (body.optString("kind") == "user") MobileContentAdapter.text(body.getJSONObject("content")) else body.optString("text", body.optString("previewText"))
        val resources = message.optJSONArray("resources") ?: JSONArray()
        val content = if (text.isNotBlank()) text else if (resources.length() > 0) (0 until resources.length()).joinToString("\n") { mobileText(R.string.mobile_attachment_3, resources.getJSONObject(it).optString("name", mobileText(R.string.file_label))) } else ""
        val notice = when {
            body.optBoolean("interrupted") -> mobileText(R.string.mobile_this_reply_did_not_complete_check_the_run_result)
            body.optBoolean("truncated") || body.optString("kind") == "resource" -> if (message.optString("role") == "tool") mobileText(R.string.mobile_tap_to_view_full_content) else mobileText(R.string.mobile_tap_to_view_the_full_reply)
            else -> ""
        }
        return "$author\n${(content + notice).trim()}"
    }
    private fun localWork(operation: () -> Unit) {
        val owner = operationOwner()
        disk.execute {
            try { operation() }
            catch (error: Exception) { onUi { if (isCurrent(owner)) showNotice(MobileFailurePresentation.message(MobileOperationFailure.from(error))) } }
        }
    }
    private fun inspectOrphanDownloads() {
        if (demo || ui.devices.any { it.selected }) { ui.hasOrphanDownloads = false; return }
        val owner = partition
        localWork {
            val downloads = LocalFiles(this, transfers, store).hasRetainedDownload()
            onUi { if (partition == owner && ui.screen == MobileScreen.Tasks && ui.devices.none { it.selected }) ui.hasOrphanDownloads = downloads }
        }
    }

    private fun showLocalFiles() = LocalFilesPanel(this, LocalFiles(this, transfers, store) { setOfNotNull(pendingCapturePath, pendingSave?.optString("path")) },
        ::work, ::onUi) { entry, action -> useFile(entry.file, entry.name, entry.mime, action) }.show(partition)

    private fun showFileRecords() {
        val options = listOf(R.string.upload_history to ::showTransfers, R.string.draft_attachments to ::showDraftFiles, R.string.local_files_storage to ::showLocalFiles)
        MobileDialog.showList(
            activity = this,
            title = mobileText(R.string.mobile_local_files_and_uploads),
            icon = Icons.Outlined.FolderOpen,
            items = options.map { (resId, _) ->
                MobileDialogListItem(
                    title = mobileText(resId),
                    icon = when (resId) {
                        R.string.upload_history -> Icons.Outlined.CloudUpload
                        R.string.draft_attachments -> Icons.Outlined.AttachFile
                        else -> Icons.Outlined.Storage
                    },
                )
            },
            negative = MobileDialogAction(mobileText(R.string.review_close)),
            onSelect = { index -> options[index].second() },
        )
    }
    private fun captureFileTarget(): Boolean {
        if (!composer.isEnabled) { ui.notice = mobileText(R.string.mobile_this_input_contains_preserved_content_add_attachments_on_the); return false }
        if (composer.text.isEmpty() && (model != null || spaceId != null || ui.selectedSpaceId != null || executionConfig?.let { !ExecutionSettings.modes[2].matches(it) } == true)) persistInput(composer.text)
        input.flush()
        val target = DraftContext.scope(JSONObject().put("spaceId", spaceId ?: JSONObject.NULL), DraftContext.target(scope))
        pendingFileTarget = JSONObject().put("partition", partition).put("scope", scope).put("targetScope", target)
            .put("resumeOnReturn", client?.isConnected == true)
        return true
    }
    private fun selectAttachments(imagesOnly: Boolean) {
        if (!captureFileTarget()) return
        val target = pendingFileTarget!!
        val opening = input.scope
        localWork {
            val id = store.inputId(opening.partition, opening.target)
            onUi {
                if (pendingFileTarget !== target || input.scope != opening || ui.screen != MobileScreen.Conversation) return@onUi
                target.put("inputId", id)
                try {
                    val picker = if (imagesOnly) PickMultipleVisualMedia(IncomingMaterial.MAX_FILES).createIntent(this, PickVisualMediaRequest(PickVisualMedia.ImageOnly))
                        else OpenMultipleDocuments().createIntent(this, arrayOf("*/*")).addCategory(Intent.CATEGORY_OPENABLE)
                    startActivityForResult(picker, FILE_REQUEST)
                } catch (_: android.content.ActivityNotFoundException) { pendingFileTarget = null; ui.notice = mobileText(R.string.mobile_no_file_picker_available_your_input_is_retained) }
                catch (_: SecurityException) { pendingFileTarget = null; ui.notice = mobileText(R.string.mobile_could_not_open_the_file_picker_check_system_permissions) }
            }
        }
    }
    private fun capturePhoto() {
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.CAMERA), CAMERA_PERMISSION)
            return
        }
        if (!captureFileTarget()) return
        val target = JSONObject(pendingFileTarget!!.toString())
        work {
            val photos = PhotoStore(this, transfers)
            val record = synchronized(TransferStore.fileLock) {
                store.publishAttachment(target.getString("partition"), target.getString("scope"), null) { id -> photos.create(target.put("inputId", id)) }
            }
            val capture = photos.file(record)
            val uri = FileProvider.getUriForFile(this, "$packageName.files", capture)
            onUi {
                pendingFileTarget = record
                val intent = Intent(MediaStore.ACTION_IMAGE_CAPTURE).putExtra(MediaStore.EXTRA_OUTPUT, uri)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
                intent.clipData = ClipData.newRawUri("Photo", uri)
                try { pendingCapturePath = capture.absolutePath; startActivityForResult(intent, CAMERA_REQUEST) }
                catch (_: android.content.ActivityNotFoundException) { pendingCapturePath = null; pendingFileTarget = null; work { photos.discard(record) }; ui.notice = mobileText(R.string.mobile_no_camera_app_available_choose_an_image_from_files) }
                catch (_: SecurityException) { pendingCapturePath = null; pendingFileTarget = null; work { photos.discard(record) }; ui.notice = mobileText(R.string.mobile_camera_permission_changed_grant_permission_again_or_choose_a) }
            }
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == CAMERA_PERMISSION) {
            if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) capturePhoto()
            else ui.notice = mobileText(R.string.mobile_camera_permission_not_granted_you_can_attach_a_file)
        }
    }
    override fun onSaveInstanceState(state: Bundle) {
        input.flush()
        state.putStringArrayList("screenHistory", ArrayList(screenHistory.map { it.name }))
        state.putString("screen", ui.screen.name)
        state.putString("selectedSpaceId", ui.selectedSpaceId)
        state.putBoolean("listArchived", ui.discovery.archived)
        state.putBoolean("viewingArchived", ui.viewingArchived)
        state.putString("selectedSpaceLabel", ui.selectedSpaceLabel)
        state.putString("taskFilter", ui.taskFilter.name)
        downloadActions.saveState(state)
        state.putString("fileTarget", pendingFileTarget?.toString())
        state.putString("capturePath", pendingCapturePath); state.putString("pendingSave", pendingSave?.toString())
        state.putString("pendingPreview", pendingPreview?.toString())
        state.putString("incomingMaterials", JSONArray(incomingMaterials.map { it.json() }).toString())
        state.putString("partition", partition); state.putString("scope", scope); state.putString("topic", activeTopic)
        state.putString("task", selectedTask?.toString())
        state.putBoolean("reconnectAllowed", session.reconnectAllowed)
        state.putBoolean("relaySignIn", relaySignIn.pending != null)
        super.onSaveInstanceState(state)
    }
    @Deprecated("Android activity result compatibility")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        val scan = IntentIntegrator.parseActivityResult(requestCode, resultCode, data)
        if (scan != null) { scan.contents?.let { onPairingCode(it) }; return }
        if (requestCode == PREVIEW_REQUEST) {
            val target = pendingPreview; pendingPreview = null
            if (target?.optBoolean("gallery") == true) ui.previewEpoch++
            if (resultCode == RESULT_OK && target?.has("scope") == true && data != null) {
                target.put("path", data.getStringExtra("path")).put("name", data.getStringExtra("name")).put("mime", data.getStringExtra("mime"))
                continueFromPreview(target, data.getStringExtra("quote").orEmpty())
            }
            return
        }
        if (requestCode == SAVE_REQUEST) {
            val pending = pendingSave; pendingSave = null
            if (resultCode != RESULT_OK || data?.data == null) ui.notice = mobileText(R.string.mobile_save_cancelled_the_phone_copy_is_retained)
            if (resultCode == RESULT_OK && data?.data != null) {
                if (pending == null) { ui.notice = mobileText(R.string.mobile_save_source_not_found_save_again_from_the_phone); return }
                val uri = data.data!!
                work {
                    DocumentExport(this).save(File(pending.getString("path")), uri)
                    onUi { ui.notice = mobileText(R.string.file_saved) }
                }
            }
            return
        }
        if (requestCode == INSTALL_REQUEST) {
            val pending = pendingInstall; pendingInstall = null
            if (!ApkInstall.allowed(this)) { ui.notice = mobileText(R.string.install_permission_required); return }
            pending?.let { useFile(File(it.getString("path")), it.getString("name"), ApkInstall.MIME, R.string.install_apk) }
            return
        }
        if (requestCode != FILE_REQUEST && requestCode != CAMERA_REQUEST) return
        val target = pendingFileTarget
        pendingFileTarget = null
        val capture = if (requestCode == CAMERA_REQUEST) pendingCapturePath?.let { File(it) } else null
        if (requestCode == CAMERA_REQUEST) pendingCapturePath = null
        if (resultCode != RESULT_OK || target == null) { if (target?.optString("kind") == "capture") work { PhotoStore(this, transfers).discard(target) } else capture?.delete(); ui.notice = if (target == null && resultCode == RESULT_OK) mobileText(R.string.mobile_attachment_destination_not_found_select_it_again_your_input) else mobileText(R.string.mobile_attachment_cancelled_your_input_is_retained); return }
        if (requestCode == CAMERA_REQUEST) {
            if (ownsVisibleSlot(target)) displayAttachments(ui.attachments + placeholderAttachmentItem(target.getString("id"), editable = true))
            uploadTransfer(target)
            syncUi()
            return
        }
        val uris = OpenMultipleDocuments().parseResult(resultCode, data)
        when {
            uris.isEmpty() -> ui.notice = mobileText(R.string.mobile_selected_file_unavailable_select_it_again)
            uris.size > IncomingMaterial.MAX_FILES || (target.has("replaceSelection") && uris.size != 1) -> ui.notice = mobileText(R.string.incoming_file_limit)
            uris.any { it.scheme != "content" || it.authority == "$packageName.files" } -> ui.notice = mobileText(R.string.mobile_selected_file_unavailable_select_it_again)
            else -> addPickedAttachments(target, uris)
        }
    }
    private fun addPickedAttachments(target: JSONObject, uris: List<Uri>) {
        val replacement = target.optString("replaceSelection").takeIf(String::isNotEmpty)
        val selections = uris.associateBy { replacement ?: store.newId() }
        selections.keys.forEach { registering[it] = target }
        if (ownsVisibleSlot(target)) { displayAttachments(ui.attachments); syncUi() }
        val current = client
        disk.execute {
            try {
                if (replacement == null) attachmentWork.register(target, selections.keys.toList())
                attachmentWork.prepare(target, selections, current)
            } catch (error: Exception) {
                onUi { if (ownsVisibleSlot(target)) showNotice(MobileFailurePresentation.message(MobileOperationFailure.from(error))) }
            } finally {
                onUi {
                    selections.keys.forEach(registering::remove)
                    if (ownsVisibleSlot(target)) refreshAttachments()
                }
            }
        }
    }
    private fun uploadTransfer(record: JSONObject) = attachmentWork.resume(record, client)

    private fun showTransfers() {
        val items = transfers.list(partition).filter { it.optString("kind") == "upload" || it.optString("kind") == "capture" && it.optString("state") == "captured" }
        items.filter { store.uploadSubmitted(it) }.forEach { it.put("state", "adopted"); transfers.save(it) }
        val states = mapOf("captured" to mobileText(R.string.mobile_photo_saved_on_phone_ready_to_attach), "staged" to mobileText(R.string.mobile_saved_on_phone_2), "receiving" to mobileText(R.string.mobile_upload_pending), "ready" to mobileText(R.string.mobile_attachment_ready), "adopted" to mobileText(R.string.mobile_submitted), "cancelled" to mobileText(R.string.mobile_cancelled))
        MobileDialog.showList(
            activity = this,
            title = mobileText(R.string.upload_history),
            icon = Icons.Outlined.CloudUpload,
            items = items.map { item ->
                MobileDialogListItem(
                    title = "${item.getJSONObject("file").getString("name")} · ${states[item.optString("state")] ?: mobileText(R.string.mobile_unconfirmed)}",
                    icon = if (item.optString("kind") == "capture") Icons.Outlined.PhotoCamera else Icons.Outlined.AttachFile,
                )
            },
            negative = MobileDialogAction(mobileText(R.string.review_close)),
            onSelect = { index ->
                val transfer = items[index]
                val positive = when {
                    transfer.optString("kind") == "capture" -> MobileDialogAction(mobileText(R.string.mobile_continue_adding_photo)) {
                        uploadTransfer(transfer)
                    }
                    transfer.optString("state") !in setOf("adopted", "cancelled") -> {
                        if (transfer.optString("state") == "ready" && !transfer.has("inputId")) {
                            MobileDialogAction(mobileText(R.string.mobile_review_draft_and_attach)) { reviewTransfer(transfer) }
                        } else {
                            MobileDialogAction(if (transfer.optString("state") == "ready") mobileText(R.string.mobile_refresh_attachment) else mobileText(R.string.mobile_resume_upload)) {
                                uploadTransfer(transfer)
                            }
                        }
                    }
                    else -> null
                }
                val neutral = when {
                    transfer.optString("kind") == "capture" -> MobileDialogAction(mobileText(R.string.mobile_delete_phone_photo), destructive = true) {
                        MobileDialog.showMessage(
                            activity = this,
                            title = mobileText(R.string.mobile_delete_this_unuploaded_photo),
                            message = mobileText(R.string.mobile_delete_the_app_s_saved_photo_your_input_is),
                            icon = Icons.Outlined.DeleteOutline,
                            negative = MobileDialogAction(mobileText(R.string.mobile_keep)),
                            positive = MobileDialogAction(mobileText(R.string.review_delete), destructive = true) {
                                work { PhotoStore(this, transfers).discard(transfer); onUi { showTransfers() } }
                            },
                        )
                    }
                    transfer.optString("state") !in setOf("adopted", "cancelled") -> MobileDialogAction(mobileText(R.string.mobile_cancel_upload), destructive = true) {
                        work { files.cancel(connected(), transfer); onUi { showTransfers() } }
                    }
                    else -> null
                }
                MobileDialog.showMessage(
                    activity = this,
                    title = transfer.getJSONObject("file").getString("name"),
                    message = mobileText(R.string.mobile_this_file_still_belongs_to_the_draft_selected_when),
                    icon = Icons.Outlined.AttachFile,
                    negative = MobileDialogAction(mobileText(R.string.review_close)),
                    neutral = neutral,
                    positive = positive,
                )
            },
        )
    }
    private fun reviewTransfer(transfer: JSONObject) = work {
        val current = connected()
        val reviewed = files.reviewAdoption(current, transfer)
        onUi {
            MobileDialog.showMessage(
                activity = this,
                title = mobileText(R.string.mobile_add_attachment_to_the_original_draft),
                message = mobileText(R.string.mobile_content_currently_saved_on_the_service_only_will_be, MobileContentAdapter.text(reviewed.getJSONObject("content")), transfer.getJSONObject("file").getString("name")),
                icon = Icons.Outlined.AttachFile,
                negative = MobileDialogAction(mobileText(R.string.mobile_keep_attachment)),
                positive = MobileDialogAction(mobileText(R.string.mobile_attach_to_this_version)) {
                    work {
                        if (client !== current) throw ProtocolFailure("REVIEW_CHANGED")
                        files.adoptReviewed(current, transfer, reviewed)
                        onUi { if (partition == transfer.getString("partition") && scope == transfer.getString("scope")) restoreInput(); showNotice(mobileText(R.string.mobile_attachment_added)) }
                    }
                },
            )
        }
    }
    private fun showTaskFiles(conversationId: String) {
        val panel = MobileTaskFiles(store.newId(), conversationId)
        ui.taskFiles = panel
        loadTaskFiles(panel)
    }
    private fun loadTaskFiles(panel: MobileTaskFiles) {
        val owner = operationOwner()
        ui.taskFiles = panel.copy(loading = true, error = null)
        work {
            try {
                if (!isCurrent(owner)) throw ProtocolFailure("SOURCE_CHANGED")
                val current = owner.connection?.takeIf { it.isConnected && it.identity?.partition == owner.partition } ?: throw ProtocolFailure("NOT_CONNECTED")
                val result = current.call("resources.list", JSONObject().put("conversationId", panel.conversationId).put("cursor", panel.nextCursor ?: JSONObject.NULL))
                val items = (panel.items + objects(result.getJSONArray("items"))).distinctBy { it.getString("resourceId") }
                val local = taskFileCopies.confirmed(owner.partition, items)
                onUi {
                    val latest = ui.taskFiles
                    if (partition == owner.partition && latest?.id == panel.id) ui.taskFiles = if (!isCurrent(owner)) latest.copy(loading = false, error = mobileText(R.string.error_source_changed))
                    else latest.copy(items = items, loading = false, nextCursor = result.optString("nextCursor").takeUnless { it.isBlank() || it == "null" },
                        transfers = latest.transfers + local.associateWith { id -> (latest.transfers[id] ?: TaskFileTransferState()).copy(localCopy = true) })
                }
            } catch (error: Exception) {
                onUi { if (partition == owner.partition && ui.taskFiles?.id == panel.id) ui.taskFiles = ui.taskFiles?.copy(loading = false, error = MobileFailurePresentation.message(MobileOperationFailure.from(error))) }
            }
        }
    }
    private fun ownsVisibleSlot(record: JSONObject): Boolean {
        if (ui.screen != MobileScreen.Conversation || partition != record.optString("partition")) return false
        val id = record.optString("inputId").takeIf(String::isNotEmpty)
        return if (id != null && displayedInputId != null) displayedInputId == id else scope == record.optString("scope")
    }

    private fun attachmentsBlockSend() = registering.values.any(::ownsVisibleSlot) || ui.attachments.any { !it.ready }

    private fun displayAttachments(items: List<MobileAttachmentItem>) {
        val hidden = localEcho?.takeUnless { it.failure != null }?.attachments.orEmpty().mapTo(mutableSetOf()) { it.id }
        val placeholders = registering.filterValues(::ownsVisibleSlot).keys.map { placeholderAttachmentItem(it, editable = true) }
        ui.attachments = (items + placeholders).distinctBy { it.id }.filterNot { it.id in hidden }
        ui.attachmentCount = ui.attachments.count { it.ready }
    }

    private fun attachmentChanged(owner: String) {
        streamHandler.post {
            if (!destroyed && partition == owner && ui.screen == MobileScreen.Conversation && !refreshScheduled) {
                refreshScheduled = true
                streamHandler.postDelayed({ refreshScheduled = false; refreshAttachments() }, 120L)
            }
        }
    }

    private fun refreshAttachments() {
        if (!input.displayingScope || ui.screen != MobileScreen.Conversation) return
        val original = input.scope
        val request = ++attachmentRead
        val online = demo || client?.isConnected == true
        localWork {
            val draft = store.draft(original.partition, original.target)
            val items = attachmentWork.items(draft, online)
            onUi {
                if (request == attachmentRead && original == input.scope && input.displayingScope) {
                    displayedInputId = draft?.value?.optString("inputId")?.takeIf(String::isNotEmpty)
                    displayAttachments(items)
                }
            }
        }
    }

    private fun ownsTransfer(record: JSONObject, draft: LocalDraft?): Boolean =
        draft != null && record.optString("partition") == draft.partition &&
            (record.optString("inputId").takeIf(String::isNotEmpty)?.let { it == draft.value.optString("inputId") }
                ?: (record.optString("scope") == draft.scope))

    private fun openAttachment(id: String) {
        val item = ui.attachments.firstOrNull { it.id == id } ?: return
        val owner = partition; val targetScope = scope; val current = client
        val transferId = item.transferId
        if (transferId != null) {
            val record = transfers.get(transferId)?.takeIf { ownsTransfer(it, store.draft(owner, targetScope)) } ?: return
            MobileDialog.showMessage(
                activity = this,
                title = item.name,
                message = item.stateLabel,
                icon = Icons.Outlined.AttachFile,
                negative = MobileDialogAction(mobileText(R.string.review_close)),
                positive = item.retry?.let { retry ->
                    MobileDialogAction(mobileText(retry.labelRes),
                        enabled = item.canRemove && !input.isSubmitting) {
                        if (ui.screen == MobileScreen.Conversation && ownsTransfer(record, store.draft(partition, scope)) && !input.isSubmitting) {
                            if (retry == AttachmentRetry.ChooseFile) replaceAttachment(record) else uploadTransfer(record)
                        }
                    }
                },
            )
            return
        }
        val draft = store.draft(owner, targetScope) ?: return
        inspectAttachment(draft, id, current)
    }
    private fun replaceAttachment(record: JSONObject) {
        val target = JSONObject(record.toString()).put("replaceSelection", record.getString("id")).put("resumeOnReturn", client?.isConnected == true)
        pendingFileTarget = target
        try {
            startActivityForResult(androidx.activity.result.contract.ActivityResultContracts.OpenDocument().createIntent(this, arrayOf("*/*")), FILE_REQUEST)
        } catch (error: android.content.ActivityNotFoundException) {
            pendingFileTarget = null; showNotice(mobileText(R.string.mobile_no_file_picker_available_your_input_is_retained))
        } catch (error: SecurityException) {
            pendingFileTarget = null; showNotice(mobileText(R.string.mobile_could_not_open_the_file_picker_check_system_permissions))
        }
    }
    private fun inspectAttachment(draft: LocalDraft, binding: String, current: ProductClient?) {
        val ids = draft.value.getJSONObject("content").getJSONArray("panelResourceIds")
        if ((0 until ids.length()).none { ids.getString(it) == binding }) return
        val inputId = draft.value.optString("inputId")
        work {
            fun online() = current?.takeIf { it.isConnected && it.identity?.partition == draft.partition } ?: throw ProtocolFailure("NOT_CONNECTED")
            val upload = transfers.list(draft.partition).singleOrNull {
                inputId.isNotBlank() && it.optString("kind") == "upload" && it.optString("inputId") == inputId && it.optString("resourceId") == binding
            }
            val resource = if (upload != null) {
                val record = if (upload.isNull("attachmentId") || upload.isNull("contentVersion")) files.refreshPreviewBinding(online(), upload) else upload
                JSONObject(record.getJSONObject("file").toString()).put("resourceId", "attachment:${record.getString("attachmentId")}")
                    .put("revision", record.getString("contentVersion")).put("bindingId", binding).put("localInputId", inputId).put("localScope", draft.scope)
            } else {
                val draftId = draft.value.optString("draftId").takeIf { it.isNotEmpty() } ?: throw ProtocolFailure("RESOURCE_UNAVAILABLE")
                val old = online().callValue("composerDrafts.get", JSONObject().put("draftId", draftId)) as? JSONObject
                old?.optJSONArray("resources")?.let { objects(it).singleOrNull { item -> item.optString("bindingId") == binding } }
                    ?: throw ProtocolFailure("RESOURCE_UNAVAILABLE")
            }
            onUi { if (partition == draft.partition && scope == draft.scope && client === current &&
                store.draft(partition, scope)?.value?.optString("inputId") == inputId) openResource(resource) }
        }
    }
    private fun removeAttachment(id: String) {
        val item = ui.attachments.firstOrNull { it.id == id && it.canRemove } ?: return
        if (input.isSubmitting || !composer.isEnabled) return
        val original = input.scope
        val expectedInput = store.draft(partition, scope)?.value?.optString("inputId") ?: return
        input.flush()
        val current = client
        localWork {
            try {
                val draft = store.draft(original.partition, original.target) ?: throw ProtocolFailure("EMPTY_DRAFT")
                if (draft.value.optString("inputId") != expectedInput) throw ProtocolFailure("DRAFT_CONFLICT")
                val transferId = item.transferId
                if (transferId != null) store.removePendingAttachment(draft, transferId, transfers)
                else ComposerMemory(store, transfers).detach(original.partition, original.target, expectedInput, item.id)
                onUi {
                    if (input.scope == original) { refreshAttachments(); showNotice(mobileText(R.string.attachment_removed_from_input)) }
                }
                if (transferId != null) attachmentWork.reconcile(original.partition, current)
            } catch (error: Exception) {
                onUi { if (input.scope == original) { refreshAttachments(); showNotice(MobileFailurePresentation.message(MobileOperationFailure.from(error))) } }
            }
        }
    }
    private fun showDraftFiles() {
        val draft = store.draft(partition, scope) ?: return
        val resources = draft.value.getJSONObject("content").getJSONArray("panelResourceIds")
        val ids = (0 until resources.length()).map { resources.getString(it) }.distinct()
        if (ids.isEmpty()) { ui.notice = mobileText(R.string.mobile_no_attachments_in_the_current_input); return }
        val current = client
        work {
            val names = transfers.list(draft.partition).filter { it.optString("kind") == "upload" && ownsTransfer(it, draft) }
                .associate { it.optString("resourceId") to it.optJSONObject("file")?.optString("name") }
            val labels = ids.map { names[it]?.takeIf(String::isNotBlank) ?: mobileText(R.string.mobile_file_attached) }
            onUi {
                if (partition == draft.partition && scope == draft.scope && client === current) {
                    MobileDialog.showList(
                        activity = this,
                        title = mobileText(R.string.mobile_current_input_attachments),
                        icon = Icons.Outlined.AttachFile,
                        items = labels.map { MobileDialogListItem(title = it, icon = Icons.Outlined.AttachFile) },
                        negative = MobileDialogAction(mobileText(R.string.review_close)),
                        onSelect = { index ->
                            if (partition == draft.partition && scope == draft.scope && client === current) inspectAttachment(draft, ids[index], current)
                        },
                    )
                }
            }
        }
    }
    private fun openResource(resource: JSONObject) {
        val smallEnough = resource.optString("sizeBytes").toLongOrNull()?.let { it <= PreviewPolicy.MAX_FILE_BYTES } != false
        val active = ui.downloadRecords.orEmpty().any { it.resourceId == resource.optString("resourceId") && it.revision == resource.optString("revision") &&
            it.state !in setOf(app.uselexora.mobile.network.DownloadState.COMPLETED, app.uselexora.mobile.network.DownloadState.CANCELLED) }
        if (!active && smallEnough && PreviewPolicy.kind(resource.getString("name"), resource.optString("mimeType")) != null) downloadFile(resource, R.string.preview_action)
        else resourceActions(resource)
    }
    private fun resourceActions(resource: JSONObject) {
        val owner = operationOwner()
        ui.resourceMenu = ResourceMenuUi(resource) { action ->
            if (isCurrent(owner)) when (action) {
                R.string.download_file, R.string.download_choose_folder -> downloadActions.download(resource, action == R.string.download_choose_folder)
                else -> downloadFile(resource, action)
            }
        }
    }
    private fun downloadFile(resource: JSONObject, action: Int) {
        val owner = operationOwner()
        val resourceId = resource.getString("resourceId")
        val saved = downloadActions.completedFor(resource)
        if (saved != null && action != R.string.preview_action) { downloadActions.use(saved, action); return }
        val request = "${owner.partition}:$resourceId:${resource.getString("revision")}"
        if (!downloadingResources.add(request)) return
        val panel = ui.taskFiles?.takeIf { it.items.any { item -> item.optString("resourceId") == resourceId } }
        if (panel != null) ui.taskFiles = panel.copy(transfers = panel.transfers + (resourceId to (panel.transfers[resourceId] ?: TaskFileTransferState()).copy(loading = true, error = null, retryAction = action)))
        val preparingNotice = if (panel == null) mobileText(R.string.file_preparing_copy).also(::showNotice) else null
        val followup = if (selectedTask != null && composer.isEnabled) JSONObject().put("id", store.newId()).put("partition", partition).put("scope", scope) else null
        val gallery = if (action == R.string.preview_action) ReaderMessagePhotos.gallery(ui.messages, resource) else null
        work {
            val result = runCatching {
                taskFileCopies.forAction(owner.partition, resource, retain = action != R.string.preview_action) ?: saved?.let(downloadActions::preview) ?: run {
                    if (!isCurrent(owner)) throw ProtocolFailure("SOURCE_CHANGED")
                    val target = owner.connection?.takeIf { it.isConnected && it.identity?.partition == owner.partition }
                        ?: throw ProtocolFailure("LOCAL_COPY_UNAVAILABLE")
                    files.download(target, resource, previewOnly = action == R.string.preview_action)
                }
            }
            onUi {
                downloadingResources.remove(request)
                if (downloadingResources.isEmpty() && ui.notice == preparingNotice) ui.notice = ""
                val failure = result.exceptionOrNull()?.let { MobileFailurePresentation.fileMessage(MobileOperationFailure.from(it)) }
                val latest = ui.taskFiles
                if (partition == owner.partition && panel != null && latest?.id == panel.id) ui.taskFiles = latest.copy(transfers = latest.transfers +
                    (resourceId to TaskFileTransferState(error = failure, localCopy = result.isSuccess, retryAction = action)))
                if (!isCurrent(owner) || panel != null && ui.taskFiles?.id != panel.id) return@onUi
                result.fold({ file ->
                    if (action == R.string.preview_action) ui.previewEpoch++
                    useFile(file, resource.getString("name"), resource.optString("mimeType").takeUnless { it.isBlank() || it == "null" } ?: "application/octet-stream", action, followup, gallery)
                }, {
                    if (panel == null) MobileDialog.showMessage(
                        activity = this,
                        title = resource.getString("name"),
                        message = failure.orEmpty(),
                        icon = Icons.Outlined.ErrorOutline,
                        negative = MobileDialogAction(mobileText(R.string.review_close)),
                        positive = MobileDialogAction(mobileText(R.string.label_retry)) { if (isCurrent(owner)) downloadFile(resource, action) },
                    )
                })
            }
        }
    }
    private fun useFile(file: File, name: String, mime: String, action: Int, followup: JSONObject? = null, gallery: JSONObject? = null) {
        if (action != R.string.share_file_title && action != R.string.save_to_files && action != R.string.preview_action && ApkInstall.matches(name, mime)) { installFile(file, name); return }
        val uri = FileProvider.getUriForFile(this, "$packageName.files", file, name)
        when (action) {
            R.string.preview_action -> {
                val intent = Intent(this, PreviewActivity::class.java).putExtra("path", file.absolutePath).putExtra("name", name).putExtra("mime", mime)
                if (followup == null && gallery == null) startActivity(intent)
                else {
                    if (gallery != null) intent.putExtra("gallery", gallery.put("partition", partition).toString())
                    pendingPreview = (followup ?: JSONObject()).put("gallery", gallery != null)
                    startActivityForResult(intent.putExtra("canFollowup", followup != null), PREVIEW_REQUEST)
                }
            }
            R.string.save_to_files -> {
                pendingSave = JSONObject().put("path", file.absolutePath)
                try { startActivityForResult(Intent(Intent.ACTION_CREATE_DOCUMENT).setType(mime).addCategory(Intent.CATEGORY_OPENABLE).putExtra(Intent.EXTRA_TITLE, name), SAVE_REQUEST) }
                catch (_: android.content.ActivityNotFoundException) { pendingSave = null; ui.notice = mobileText(R.string.mobile_no_file_saver_available_the_phone_copy_is_retained) }
                catch (_: SecurityException) { pendingSave = null; ui.notice = mobileText(R.string.mobile_could_not_open_the_save_location_the_phone_copy) }
            }
            else -> {
                val intent = if (action == R.string.open_other_app) Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime) else Intent(Intent.ACTION_SEND).setType(mime).putExtra(Intent.EXTRA_STREAM, uri)
                intent.clipData = ClipData.newRawUri(name, uri)
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                try { startActivity(Intent.createChooser(intent, mobileText(action))) }
                catch (_: android.content.ActivityNotFoundException) { ui.notice = mobileText(R.string.mobile_no_compatible_app_available_save_to_a_file_instead) }
                catch (_: SecurityException) { ui.notice = mobileText(R.string.mobile_could_not_grant_another_app_read_access_the_phone) }
            }
        }
    }
    private fun installFile(file: File, name: String) {
        if (!ApkInstall.allowed(this)) {
            pendingInstall = JSONObject().put("path", file.absolutePath).put("name", name)
            try { startActivityForResult(ApkInstall.settings(this), INSTALL_REQUEST) }
            catch (_: android.content.ActivityNotFoundException) { pendingInstall = null; ui.notice = mobileText(R.string.install_permission_required) }
            return
        }
        val uri = FileProvider.getUriForFile(this, "$packageName.files", file, name)
        try { startActivity(ApkInstall.intent(uri, name)) }
        catch (_: android.content.ActivityNotFoundException) { ui.notice = mobileText(R.string.mobile_no_compatible_app_available_save_to_a_file_instead) }
        catch (_: SecurityException) { ui.notice = mobileText(R.string.mobile_could_not_grant_another_app_read_access_the_phone) }
    }
    private fun continueFromPreview(target: JSONObject, quote: String) {
        if (quote.length > 8000 || target.optString("partition") != partition) { showNotice(mobileText(R.string.preview_service_changed)); return }
        val owner = target.getString("partition")
        val destination = target.getString("scope")
        val id = target.getString("id")
        val file = runCatching { PreviewPolicy.exportedFile(File(filesDir, "exports"), target.getString("path")) }.getOrElse { showNotice(mobileText(R.string.preview_copy_missing)); return }
        val name = target.getString("name")
        val text = mobileText(R.string.file_followup_prompt, name) + if (quote.isBlank()) "\n" else "\n\n${mobileText(R.string.file_quote_prompt)}\n> ${quote.replace("\n", "\n> ")}\n\n${mobileText(R.string.file_revision_prompt)}\n"
        if (scope == destination) {
            input.flush()
            composer.isEnabled = false; ui.sendEnabled = false; ui.inputEnabled = false
        }
        val appended = disk.submit<LocalDraft> { MaterialDrafts.append(store, owner, destination, id, text) }
        work {
            try {
                val draft = appended.get()
                val uri = FileProvider.getUriForFile(this, "$packageName.files", file, name)
                val transfer = files.stageMaterial(uri, owner, destination, id, draft.value.getString("inputId"), name, target.getString("mime"))
                onUi {
                    if (partition == owner && scope == destination) { ui.taskFiles = null; composer.requestFocus() }
                    showNotice(mobileText(R.string.file_context_added))
                    if (client?.identity?.partition == owner) uploadTransfer(transfer)
                }
            } finally { onUi { if (partition == owner && scope == destination) restoreInput() } }
        }
    }
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        receiveMaterial(intent)
        app.uselexora.mobile.notifications.NotificationTarget.read(intent)?.let { target ->
            pendingNotification = target
            openNotificationTarget()
        }
    }
    private fun receiveMaterial(intent: Intent) {
        try {
            val material = IncomingMaterial.read(intent, packageName) ?: return
            incomingMaterials.addLast(material)
            if (!ui.importingMaterial) ui.incomingMaterial = incomingMaterials.first()
            ui.materialError = ""
        } catch (error: Exception) { showNotice(mobileText((error as? IncomingMaterialFailure)?.messageResource ?: R.string.incoming_read_failed)) }
    }

    private fun dismissMaterial() {
        if (ui.importingMaterial) return
        incomingMaterials.removeFirstOrNull(); materialPager.clear()
        ui.incomingMaterial = incomingMaterials.firstOrNull(); ui.materialError = ""
    }
    private fun chooseMaterialDestination(choice: String, task: JSONObject?) {
        val material = ui.incomingMaterial ?: return
        if (ui.importingMaterial) return
        if (choice == "connect") { ui.incomingMaterial = null; navigate(MobileScreen.Devices); refreshDevices(); return }
        when (choice) {
            "list" -> {
                if (demo) { ui.materialPage.rows = taskItems; ui.materialPage.loaded = true }
                else materialPager.open(WorkbenchListQuery(null, MobileTaskFilter.All))
                return
            }
            "more" -> { materialPager.next(); return }
            "retryList" -> { materialPager.retry(); return }
        }
        if (choice != "retry") {
            input.flush()
            when (choice) {
                "new" -> newTask()
                "task" -> {
                    if (task == null || ui.materialPage.rows.none { it.optString("id") == task.optString("id") }) return
                    val branch = navigationStore.getString(branchPreference(partition, task.getString("id")), null) ?: task.getString("activeBranchId")
                    showTask(task, target = ConversationTarget(task.getString("id"), branch))
                }
                "current" -> if (!composer.isEnabled) return
                else -> return
            }
        }
        val selected = if (material.partition == null) material.copy(partition = partition, scope = scope) else material
        if (selected.partition != partition) { ui.materialError = mobileText(R.string.incoming_original_service); return }
        incomingMaterials.removeFirst(); incomingMaterials.addFirst(selected)
        ui.incomingMaterial = selected; ui.importingMaterial = true; ui.materialError = ""
        composer.isEnabled = false
        val owner = selected.partition!!; val destination = selected.scope!!
        val initialSpace = ui.selectedSpaceId?.takeIf { destination == DraftContext.newTaskKey(it) && it.isNotBlank() }
        val initialSpaceName = ui.spaces.firstOrNull { it.optString("id") == initialSpace }?.optString("name")
        work {
            try {
                val draft = disk.submit<LocalDraft> { MaterialDrafts.append(store, owner, destination, selected.id, selected.text, initialSpace, initialSpaceName) }.get()
                val staged = selected.uris.mapIndexed { index, uri -> files.stageMaterial(uri, owner, destination, "${selected.id}:$index", draft.value.getString("inputId")) }
                onUi {
                    incomingMaterials.removeAll { it.id == selected.id }; materialPager.clear()
                    ui.importingMaterial = false; ui.incomingMaterial = incomingMaterials.firstOrNull()
                    if (partition == owner && scope == destination) restoreInput()
                    showNotice(mobileText(R.string.incoming_saved))
                    if (client?.identity?.partition == owner) staged.forEach(::uploadTransfer)
                }
            } catch (error: Exception) {
                onUi {
                    ui.importingMaterial = false
                    ui.materialError = mobileText(R.string.incoming_partial, (MobileFailurePresentation.message(MobileOperationFailure.from(error))))
                    if (partition == owner && scope == destination) restoreInput()
                }
            }
        }
        syncUi()
    }
    private fun startRelaySignIn(destination: RelayDestination) {
        if (disconnecting || pairingActive || !foreground) return
        try {
            relaySignIn.start(this, destination, connection)
            ui.pairingPrompt = null
        } catch (error: Exception) { showNotice(relayError(error)) }
    }
    private fun finishRelaySignIn(attempt: RelaySignIn.Attempt) {
        val account = attempt.session
        val destination = attempt.destination
        val service = (destination as? RelayDestination.Service)?.takeIf { account != null }
        handleAction(MobileAction.RelayChanged, service?.let { JSONObject().put("id", it.id) })
        when (destination) {
            RelayDestination.Account, is RelayDestination.Service -> Unit
            is RelayDestination.Scan -> if (account == null) promptRelayPairing(destination.code)
                else onPairingCode(destination.code, account, attempt.binding)
            RelayDestination.Pin -> showPinPairing(account, attempt.binding)
        }
    }
    private fun promptRelayPairing(value: String?) {
        ui.pairingPrompt = PairingPrompt.Login { startRelaySignIn(RelayDestination.Scan(value)) }
    }
    private fun showPinPairing(account: RelaySession? = null, binding: RelayLoginBinding? = null) {
        ui.pairingPrompt = PairingPrompt.Manual(account, { startRelaySignIn(RelayDestination.Pin) }, connection::pairingCode) { code, relay ->
            onPairingCode(code, relay, binding)
        }
    }
    private fun onPairingCode(value: String?, relay: RelaySession? = null, binding: RelayLoginBinding? = null) {
        if (disconnecting || pairingActive) return
        rememberNavigation()
        val flushed = input.flush()
        val previous = connection.activeDeviceId()
        val generation = session.invalidate()
        pairingActive = true
        ui.pairingPrompt = null; ui.retryPairing = null
        ui.connectionPhase = MobileConnectionPhase.Idle; ui.connectionFailure = null
        ui.pairingPhase = "verifying"; ui.pairingError = ""
        work {
            val result = runCatching {
                flushed?.get()
                if (relay != null && binding != null) connection.pairAfterLogin(value, relay, binding)
                else if (value == null) connection.resumePairing(relay) ?: throw ProtocolFailure("PAIRING_EXPIRED")
                else connection.pair(value, relay)
            }
            val failure = result.exceptionOrNull()?.let(MobileOperationFailure::from)
            val origin = if (failure?.code == "RELAY_LOGIN_REQUIRED" || failure?.code == "RELAY_FORBIDDEN") runCatching {
                if (value == null) connection.pendingRelayOrigin() else JSONObject(value).relayOrigin()
            }.getOrNull() else null
            onUi {
                pairingActive = false
                refreshDevices()
                if (generation != connectionGeneration) {
                    ui.pairingPhase = null
                    if (!disconnecting && foreground && session.reconnectAllowed) resumeConnection()
                    return@onUi
                }
                if (failure == null) {
                    if (ui.pairingPhase != null) ui.pairingPhase = "syncing"
                    ui.notice = ""; resumeConnection()
                    return@onUi
                }
                val message = when (failure.code) {
                    "NOT_AUTHORIZED", "DATA_GENERATION_CHANGED" -> mobileText(R.string.pairing_existing_invalid)
                    else -> failure.connectionMessage()
                }
                if (ui.pairingPhase == null) ui.notice = message
                else if (origin != null && failure.code == "RELAY_LOGIN_REQUIRED") {
                    ui.pairingPhase = null
                    promptRelayPairing(value)
                } else {
                    ui.pairingPhase = "failed"; ui.pairingError = message
                    if (origin != null) ui.retryPairing = {
                        ui.pairingPhase = null; ui.retryPairing = null
                        promptRelayPairing(value)
                    } else if (failure.code in setOf("SERVICE_UNREACHABLE", "RELAY_UNAVAILABLE", "RELAY_RATE_LIMITED")) ui.retryPairing = { onPairingCode(value, relay, binding) }
                }
                if (previous != null && previous == connection.activeDeviceId()) resumeConnection()
            }
        }
    }
    private fun loadFixture() {
        ui.taskPage.rows = (1..1000).map { JSONObject().put("id", "task-$it").put("activeBranchId", "branch-$it").put("title", mobileText(R.string.mobile_task_input_and_recovery, it)) }
        ui.taskPage.loaded = true
        ui.overview = WorkbenchCounts(1000, 0, 0, 0, 0)
        if (selectedTask != null) messageItems = fixtureMessages()
        renderRows(); ui.notice = ""
    }
    private fun streamFixture() { var count = 0; val update = object : Runnable { override fun run() { if (destroyed || count++ >= 100) return; ui.notice = mobileText(R.string.mobile_demo_streaming_frame, count); streamHandler.postDelayed(this, 50) } }; streamHandler.post(update) }
    private fun connected(): ProductClient = client ?: throw ProtocolFailure("NOT_CONNECTED")
    private fun requireAccepted(receipt: JSONObject) { CommandReceipt.requireAccepted(receipt) }
    private fun operationOwner() = MobileOperationOwner(partition, activeTopic, scope, navigation, if (::session.isInitialized) connectionGeneration else -1, if (::session.isInitialized) client else null, ui.screen.name)
    private fun isCurrent(owner: MobileOperationOwner) = !destroyed && operationOwner() == owner
    private val operationRunner by lazy {
        MobileOperations(network, ::operationOwner, { runOnUiThread(it) }, { !destroyed }) { failure ->
            ui.notice = MobileFailurePresentation.message(failure)
            syncUi()
        }
    }
    private fun work(operation: () -> Unit) = operationRunner.execute(operation)
    private fun onUi(operation: () -> Unit) { runOnUiThread { if (!destroyed) { operation(); syncUi() } } }
    private fun saveFeedback(message: String, transient: Boolean = true) {
        saveFeedbackClear?.let { streamHandler.removeCallbacks(it) }
        ui.inputFeedback = message
        saveFeedbackClear = if (transient && message.isNotEmpty()) Runnable { ui.inputFeedback = "" }.also { streamHandler.postDelayed(it, 2500) } else null
    }
    private fun showNotice(message: String) {
        ui.notice = message
        streamHandler.postDelayed({ if (!destroyed && ui.notice == message) ui.notice = "" }, 3000)
    }
    private fun objects(array: JSONArray) = (0 until array.length()).map { array.getJSONObject(it) }
    private fun dp(value: Int) = (resources.displayMetrics.density * value).toInt()
    override fun onStart() {
        super.onStart()
        session.start(!demo)
    }
    override fun onResume() { super.onResume(); readerResumed = true }
    override fun onPause() { readerResumed = false; super.onPause() }
    override fun onWindowFocusChanged(hasFocus: Boolean) { super.onWindowFocusChanged(hasFocus); readerFocused = hasFocus }
    override fun onStop() {
        input.flush(); readerBenchmark?.close(); readModel.flush(); rememberNavigation()
        if (!demo) WatchRuntime.display.reportForeground(WatchStatus.Offline())
        session.stop()
        ui.connected = false; avatars.bind(partition, null)
        super.onStop()
    }
    override fun onDestroy() {
        taskFeed?.close(); taskFeed = null
        destroyed = true; attachmentWork.stopObserving(); downloadActions.close(); avatars.close(); input.close(); readerBenchmark?.close(); runTranscripts.close(); session.close(); streamHandler.removeCallbacksAndMessages(null)
        network.execute { disk.execute { attachmentWork.close { store.close(); transfers.close() } } }; network.shutdown(); readModel.close(); super.onDestroy() }
    companion object { private val disk = Executors.newSingleThreadExecutor(); const val INPUT_ID = 0x2101; const val EXECUTION_ID = 0x2102; const val SPACE_ID = 0x2103; const val SEND_ID = 0x2104; const val HISTORY_ID = 0x2105; const val FILE_REQUEST = 4001; const val CAMERA_REQUEST = 4002; const val PREVIEW_REQUEST = 4005; const val SAVE_REQUEST = 4003; const val CAMERA_PERMISSION = 4004; const val INSTALL_REQUEST = 4006 }
}
