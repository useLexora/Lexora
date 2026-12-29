package app.uselexora.mobile.ui

import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.R
import app.uselexora.mobile.session.InputAttachment
import app.uselexora.mobile.session.InputFile
import app.uselexora.mobile.session.MobileOperationFailure
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import org.json.JSONObject

enum class MobileScreen { Workbench, Spaces, Tasks, Conversation }

enum class MobileTaskFilter { All, Approvals, Questions, Unread, Marked }

enum class MobileAction {
    LoadTaskPage, RetryTaskPage, SearchTasks, OpenSearchHit, ToggleArchives, OpenArchivedTask, RestoreArchivedTask,
    ShowMembers, AddMember, RemoveMember, SelectBuddy, ReturnLatest, ExitHistoryInput, ClosePairing,
    NewTask, OpenTask, OpenTaskQuestions, OpenRunningTask, OpenTaskResult, ShowTasks, ShowPending,
    ShowWorkbench, ShowSpaces, OpenSpace, ChooseSpaceFilter, ShowTaskFilter, Back, ReviewTaskApproval,
    ScanDevice, PairWithPin, ResumePairing, SelectDevice, RenameDevice, RemoveDevice,
    Approvals, InspectOrphanDownloads, RecoverDownloads, Files, DraftAttachments, LocalFileRecords, AttachImages, AttachFile, TakePhoto, OpenResource, ResourceActions, MoreFiles,
    ChooseModel, ToggleFast, ApplyModel, ChooseExecution, ApplyExecution, ChooseSpace, Send,
    MoreHistory, Refresh, Reconnect, TaskControls, TaskQueue,
    QueueInput, CheckInputReceipt, OpenOnDesktop, ReadState, Disconnect, LoginCloud, ShowRelay, EnableRelay, RelayChanged, MessageActions, DismissNotice,
    CopyMessage, EditMessage, ContinueMessage, RegenerateMessage, OpenMessageDetail, JumpToMessageBranch,
    StopRun, ReviewApproval, AnswerQuestion, OpenAttachment, RemoveAttachment,
}

data class MobileDeviceItem(
    val id: String,
    val label: String,
    val address: String?,
    val selected: Boolean = false,
    val connected: Boolean = false,
    val platform: String? = null,
    val usingRelay: Boolean = false,
    val relayEnabled: Boolean = false,
) {
    val connectionLabel get() = if (usingRelay) R.string.relay_active else R.string.relay_direct
}

enum class AttachmentRetry(val labelRes: Int) {
    Resume(R.string.incoming_retry), ChooseFile(R.string.attachment_choose_again),
}

enum class AttachmentStatus { Ready, Busy, Waiting, Attention }

data class MobileAttachmentItem(
    val id: String,
    val name: String,
    val mimeType: String,
    val stateLabel: String,
    val canRemove: Boolean,
    val retry: AttachmentRetry? = null,
    val file: InputFile? = null,
    val progress: Float? = null,
    val status: AttachmentStatus = AttachmentStatus.Ready,
) {
    val snapshot get() = InputAttachment(id, name, mimeType, file)
    val transferId: String? get() = id.takeIf { it.startsWith("transfer:") }?.removePrefix("transfer:")
    val ready: Boolean get() = transferId == null
}

data class MessageBranchGroup(val ids: List<String>, val index: Int) {
    fun target(ordinal: Int?): String? = ordinal?.takeIf { it in 1..ids.size && it != index }?.let { ids[it - 1] }
}

data class MobileMessageMenu(
    val message: JSONObject,
    val text: String,
    val canCopy: Boolean,
    val canEdit: Boolean,
    val needsDetail: Boolean,
    val run: JSONObject? = null,
    val canRegenerate: Boolean = false,
    val canFollowup: Boolean = false,
    val loading: Boolean = false,
    val anchor: androidx.compose.ui.unit.IntRect? = null,
    val contextual: Boolean = false,
    val branchGroup: MessageBranchGroup? = null,
)

data class MobileTaskFiles(
    val id: String,
    val conversationId: String,
    val items: List<JSONObject> = emptyList(),
    val loading: Boolean = true,
    val error: String? = null,
    val nextCursor: String? = null,
    val transfers: Map<String, TaskFileTransferState> = emptyMap(),
)

class MobileUiState {
    var discovery by mutableStateOf(TaskDiscoveryState())
    internal var composerSources by mutableStateOf<List<ComposerRun>>(emptyList())
    internal var composerActivity by mutableStateOf<ComposerActivity?>(null)
    var readerTopic by mutableStateOf("")
    var membersOpen by mutableStateOf(false)
    var membersLoading by mutableStateOf(false)
    var membersError by mutableStateOf("")
    var members by mutableStateOf<JSONObject?>(null)
    var buddyCatalog by mutableStateOf<List<JSONObject>>(emptyList())
    var membersSupported by mutableStateOf(false)
    var memberActions by mutableStateOf<Set<MobileAction>>(emptySet())
    var membersChanging by mutableStateOf(false)
    var synchronization by mutableStateOf("SYNCING")
    var syncFailure by mutableStateOf("")
    var conversationReady by mutableStateOf(false)
    var viewingArchived by mutableStateOf(false)
    var historyLoading by mutableStateOf(false)
    var historyError by mutableStateOf("")
    var historyCursor by mutableStateOf<String?>(null)
    var historyPage by mutableIntStateOf(0)
    var historyHasMore by mutableStateOf(false)
    var submittingInput by mutableStateOf(false)
    var showingAcceptedInput by mutableStateOf(false)
    var historyPinned by mutableStateOf(false)
    var historyDetached by mutableStateOf(false)
    var readerRuns by mutableStateOf<List<JSONObject>>(emptyList())
    var historyInputLabel by mutableStateOf<String?>(null)
    var anchorMessageId by mutableStateOf<String?>(null)
    var anchorRequestId by mutableStateOf<String?>(null)
    var pairingPhase by mutableStateOf<String?>(null)
    var pairingError by mutableStateOf("")
    internal var pairingPrompt by mutableStateOf<PairingPrompt?>(null)
    internal var relayRevision by mutableStateOf(0)
    internal var servicesOpen by mutableStateOf(false)
    internal var relayDeviceId by mutableStateOf<String?>(null)
    internal var retryPairing by mutableStateOf<(() -> Unit)?>(null)
    internal var hasPendingPairing by mutableStateOf(false)
    var incomingMaterial by mutableStateOf<IncomingMaterial?>(null)
    var importingMaterial by mutableStateOf(false)
    var materialError by mutableStateOf("")
    internal var downloadRecords by mutableStateOf<List<app.uselexora.mobile.network.DownloadRecord>?>(null)
    internal var resourceMenu by mutableStateOf<ResourceMenuUi?>(null)
    var taskFiles by mutableStateOf<MobileTaskFiles?>(null)
    var messageMenu by mutableStateOf<MobileMessageMenu?>(null)
    var screen by mutableStateOf(MobileScreen.Workbench)
    var notice by mutableStateOf("")
    var connectionFailure by mutableStateOf<MobileOperationFailure?>(null)
    var devicePlatform by mutableStateOf<String?>(null)
    var connectionPhase by mutableStateOf(app.uselexora.mobile.session.MobileConnectionPhase.Idle)
    var deviceLabel by mutableStateOf(mobileText(R.string.label_choose_service))
    var connected by mutableStateOf(false)
    var partition by mutableStateOf("")
    internal var overview by mutableStateOf<WorkbenchCounts?>(null)
    internal var overviewError by mutableStateOf("")
    internal var workbenchUnsupported by mutableStateOf(false)
    internal var serviceUpgrade by mutableStateOf<ServiceUpgrade?>(null)
    internal val taskPage = WorkbenchTaskPage()
    internal val materialPage = WorkbenchTaskPage()
    var taskFilter by mutableStateOf(MobileTaskFilter.All)
    var spaces by mutableStateOf<List<JSONObject>>(emptyList())
    var selectedSpaceId by mutableStateOf<String?>(null)
    var selectedSpaceLabel by mutableStateOf(mobileText(R.string.label_all_spaces))
    var selectedTaskSpaceLabel by mutableStateOf(mobileText(R.string.label_no_space))
    var readingCached by mutableStateOf(false)
    var awaitingCachedStructure by mutableStateOf(false)
    var messages by mutableStateOf<List<JSONObject>>(emptyList())
    var turnWindow by mutableStateOf(false)
    var activityGroups by mutableStateOf<List<JSONObject>>(emptyList())
    var latestLoading by mutableStateOf(false)
    var latestError by mutableStateOf("")
    var runs by mutableStateOf<List<JSONObject>>(emptyList())
    var queueItems by mutableStateOf<List<JSONObject>>(emptyList())
    var approvalItems by mutableStateOf<List<JSONObject>>(emptyList())
    var questions by mutableStateOf<List<JSONObject>>(emptyList())
    var questionsSupported by mutableStateOf(false)
    var branches by mutableStateOf<List<JSONObject>>(emptyList())
    internal var inputThumbnails: InputThumbnails? = null
    internal var previewEpoch by mutableIntStateOf(0)
    var attachments by mutableStateOf<List<MobileAttachmentItem>>(emptyList())
    internal var resultRead by mutableStateOf<ResultReadObservation?>(null)
    var stoppingRunId by mutableStateOf<String?>(null)
    var selectedTask by mutableStateOf<JSONObject?>(null)
    var viewBranchId by mutableStateOf<String?>(null)
    var topic by mutableStateOf("workbenchOverview")
    var devices by mutableStateOf<List<MobileDeviceItem>>(emptyList())
    var hasInput by mutableStateOf(false)
    var modelPickerOpen by mutableStateOf(false)
    var modelConfirmEnabled by mutableStateOf(true)
    var modelConfirmError by mutableStateOf("")
    var modelsLoading by mutableStateOf(false)
    var modelsError by mutableStateOf("")
    var models by mutableStateOf<List<JSONObject>>(emptyList())
    var modelProviders by mutableStateOf<List<JSONObject>>(emptyList())
    var modelSelection by mutableStateOf<JSONObject?>(null)
    var executionSelection by mutableStateOf(JSONObject())
    var executionPickerOpen by mutableStateOf(false)
    var modelLabel by mutableStateOf(mobileText(R.string.label_choose_model))
    var executionLabel by mutableStateOf(mobileText(R.string.permissions_not_selected))
    var choosePermissionToSend by mutableStateOf(false)
    var spaceLabel by mutableStateOf(mobileText(R.string.mobile_choose_space))
    var inputEnabled by mutableStateOf(true)
    var sendEnabled by mutableStateOf(false)
    var configEnabled by mutableStateOf(true)
    var executionEnabled by mutableStateOf(true)
    var spaceVisible by mutableStateOf(true)
    var spaceEnabled by mutableStateOf(true)
    var newTaskOpening by mutableStateOf(false)
    var newTaskDefaultsFailed by mutableStateOf(false)
    var inputFeedback by mutableStateOf("")
    var sendFeedback by mutableStateOf("")
    var canCheckInputReceipt by mutableStateOf(false)
    var attachmentCount by mutableStateOf(0)
    var hasOrphanDownloads by mutableStateOf(false)
}
