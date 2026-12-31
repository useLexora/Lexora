import type { LocalConversationStatus } from '@buddy-shared/runs/conversationStatusApi'
import type { ArtifactChangeNotice, LocalArtifactText } from '../../shared/artifacts/artifactApi'
import type { LocalAutomation, LocalAutomationCreateRequest, LocalAutomationListRequest, LocalAutomationMutationRequest, LocalAutomationOccurrenceListRequest, LocalAutomationOccurrencePage, LocalAutomationPage, LocalAutomationPreviewRequest, LocalAutomationPreviewResult, LocalAutomationRunNowResult, LocalAutomationUpdateRequest } from '../../shared/automation/automationApi'
import type { BuddyCatalog, BuddyCreate, BuddyDefaultUpdate, BuddyMutation, BuddySummary, BuddyToolOption, BuddyUpdate, LocalBuddy } from '../../shared/buddies/buddyApi'
import type { ChangeOverviewRequest, ChangeSetChangeNotice, LocalChangeOverview, LocalChangeSetDetail } from '../../shared/changes/changeApi'
import type { ConnectorChangeNotice, LocalConnector, LocalConnectorConfig, LocalConnectorCredential, LocalConnectorCredentialMutation } from '../../shared/connectors/connectorApi'
import type { ConnectorRuntimeState, ConnectorToolSummary } from '../../shared/connectors/connectorState'
import type { LocalChatCommandRequest, LocalStartTurnRequest, LocalTurnStart } from '../../shared/conversation/chatApi'
import type { LocalChatQueueItem, LocalChatQueueReceipt, LocalChatQueueScope, LocalChatQueueSteerResult, LocalChatQueueSteerTarget, LocalChatQueueTarget } from '../../shared/conversation/chatQueueApi'
import type { ComposerResourcesChanged, LocalComposerDraft, LocalComposerDraftDiscard, LocalComposerDraftLookupBranch, LocalComposerDraftOpen, LocalComposerDraftSave } from '../../shared/conversation/composerApi'
import type {
  BuddyComposerResource,
  BuddyComposerResourceAccept,
  BuddyComposerResourceComplete,
  BuddyComposerResourceTarget,
  BuddyComposerSourceList,
  BuddyComposerSourceListResponse,
  BuddyComposerSourceSelect,
  BuddyComposerSourcesSelect,
  BuddyComposerSpaceFileSelect,
} from '../../shared/conversation/composerResource'
import type { LocalContextUsageSnapshot, LocalContextUsageSnapshotRequest } from '../../shared/conversation/contextApi'
import type { ConversationListFilter, ConversationModelControls, ConversationModelMutationTarget, ConversationTimelineChangeNotice, LocalConversation, LocalConversationBranch, LocalConversationMember, LocalConversationSummary, LocalConversationTimelinePage, LocalMessagePage, LocalOutlineMessage } from '../../shared/conversation/conversationApi'
import type { ConversationArchivePage, ConversationArchivePolicy, ConversationArchiveQuery } from '../../shared/conversation/conversationArchiveApi'
import type { ConversationHistoryQuery, LocalConversationHistoryItem, LocalConversationHistoryPage } from '../../shared/conversation/conversationHistoryApi'
import type { ConversationNodeDetailRequest, LocalConversationTree } from '../../shared/conversation/conversationTree'
import type { DraftRecoveryApi } from '../../shared/conversation/draftRecovery'
import type { HistorySearchInput, HistorySearchPage } from '../../shared/conversation/historySearchApi'
import type { LocalTaskMark, LocalTaskMarkState, TaskMarkClearInput, TaskMarkInput, TaskMarkReadInput, TaskResultReadInput } from '../../shared/conversation/taskMarkApi'
import type { LocalWorkspaceSetting, LocalWorkspaceStateValue } from '../../shared/conversation/workspaceApi'
import type { DeliveryApi } from '../../shared/delivery/deliveryApi'
import type { LocalExecutionInputsPage } from '../../shared/executions/executionInputReceipt'
import type { ExecutionActivityRequest, ExecutionAnswer, ExecutionEventsRequest, ExecutionInputsRequest, ExecutionListRequest, ExecutionsChanged, ExecutionScope, ExecutionSend, ExecutionSendDraft, ExecutionTarget, LocalExecution, LocalExecutionActivity, LocalExecutionDetail, LocalExecutionEventsPage } from '../../shared/executions/executionPresentationApi'
import type { DirectoryPage, FilePreview } from '../../shared/files/filePreview'
import type { TaskFile, TaskFileLink, TaskFileTarget } from '../../shared/files/taskFileApi'
import type { MessageChannelApi } from '../../shared/messageChannels/messageChannelApi'
import type { WebSettings, WebSettingsSnapshot } from '../../shared/network/webProtocol'
import type { NotificationsChanged } from '../../shared/notifications/notificationApi'
import type { LocalApproval } from '../../shared/permissions/approvalApi'
import type { ApprovalGrantScope } from '../../shared/permissions/approvalReviewPayload'
import type { BuddyPermissionSettings } from '../../shared/permissions/permissionMode'
import type { PrivateNetworkManagementApi } from '../../shared/privateNetwork/management'
import type { BuiltinPromptCatalog } from '../../shared/prompts/promptApi'
import type { LocalBuiltinProviderPreset, LocalCustomProvider, LocalCustomProviderModel, LocalDefaultModel, LocalModelSnapshot, LocalProvider, LocalProviderAuthChallenge, LocalRuntimeModelOption, ProviderChanged } from '../../shared/providers/providerApi'
import type { ModelCapabilityOverrides } from '../../shared/providers/providerCapabilities'
import type { ModelCatalogReference } from '../../shared/providers/providerCatalog'
import type { ProviderRequestHeader } from '../../shared/providers/providerHeaders'
import type { ProviderModelType } from '../../shared/providers/providerModelType'
import type { UserQuestionRequest, UserQuestionsChanged, UserQuestionSubmit, UserQuestionTarget } from '../../shared/questions/userQuestionApi'
import type { ReadRunEventPage } from '../../shared/runs/readRunEventWindow'
import type { LocalRun, LocalRunEvent } from '../../shared/runs/runApi'
import type { LocalTaskMetrics, TaskMetricsChanged } from '../../shared/runs/taskMetricsApi'
import type { ProductRecoveryItem } from '../../shared/runtime/productRecovery'
import type { LocalBuddyServiceSupervisorState } from '../../shared/runtime/serviceState'
import type { LocalSkillCatalog, SkillChangeNotice, SkillDetail, SkillDirectoryRequest, SkillFileTarget, SkillInstallPreview, SkillPreviewInput } from '../../shared/skills/skillApi'

import type { LocalSpace, LocalSpaceCreateInput, LocalSpaceFile, LocalSpaceUpdateInput, SpaceChangeNotice } from '../../shared/spaces/spaceApi'
import type { FileSearch, FileSearchResult, LocalSpaceDirectoryPage, LocalSpaceFilePreview, SpaceDirectoryRequest, SpaceDirectoryValidation, SpaceFileTarget } from '../../shared/spaces/spaceFileApi'

import type { LocalUsageAnalytics, LocalUsageTopTasks, LocalUsageTrend, UsagePeriod, UsageTopTasksRequest, UsageTrendRequest } from '../../shared/usage/usageAnalyticsApi'
import type { LocalUsageSnapshot } from '../../shared/usage/usageApi'

import type { DeviceNotificationList } from './desktopNotifications'

export const LOCAL_CHAT_IPC_CHANNELS = {
  draftRecoveryLoad: 'lexora:local-chat:draft-recovery:load',
  draftRecoveryWrite: 'lexora:local-chat:draft-recovery:write',
  draftRecoveryRemove: 'lexora:local-chat:draft-recovery:remove',
  questionsList: 'lexora:buddy:questions:list',
  questionsAnswer: 'lexora:buddy:questions:answer',
  questionsCancel: 'lexora:buddy:questions:cancel',
  questionsRetry: 'lexora:buddy:questions:retry',
  questionsChanged: 'lexora:buddy:questions:changed',
  executionsActivity: 'lexora:local-chat:executions:activity',
  executionsList: 'lexora:local-chat:executions:list',
  executionsDetail: 'lexora:local-chat:executions:detail',
  executionsInputs: 'lexora:local-chat:executions:inputs',
  executionsAnswer: 'lexora:local-chat:executions:answer',
  executionsCancel: 'lexora:local-chat:executions:cancel',
  executionsEvents: 'lexora:local-chat:executions:events',
  executionsSend: 'lexora:local-chat:executions:send',
  executionsSendDraft: 'lexora:local-chat:executions:send-draft',
  executionsCancelChildren: 'lexora:local-chat:executions:cancel-children',
  executionsChanged: 'lexora:local-chat:executions:changed',
  buddiesList: 'lexora:local-chat:buddies:list',
  buddiesToolOptions: 'lexora:local-chat:buddies:tool-options',
  buddiesSummary: 'lexora:local-chat:buddies:summary',
  buddiesGet: 'lexora:local-chat:buddies:get',
  buddiesCreate: 'lexora:local-chat:buddies:create',
  buddiesDuplicate: 'lexora:local-chat:buddies:duplicate',
  buddiesDelete: 'lexora:local-chat:buddies:delete',
  buddiesResetProfile: 'lexora:local-chat:buddies:resetProfile',
  buddiesSetDefault: 'lexora:local-chat:buddies:setDefault',
  buddiesUpdate: 'lexora:local-chat:buddies:update',
  buddiesChanged: 'lexora:local-chat:buddies:changed',
  promptsGet: 'lexora:buddy:prompts:get',
  taskMarksList: 'lexora:buddy:task-marks:list',
  taskMarksCreate: 'lexora:buddy:task-marks:create',
  taskMarksUpdate: 'lexora:buddy:task-marks:update',
  taskMarksDelete: 'lexora:buddy:task-marks:delete',
  taskMarksStates: 'lexora:buddy:task-marks:states',
  taskMarksAssign: 'lexora:buddy:task-marks:assign',
  taskMarksAcknowledgeRunResult: 'lexora:buddy:task-marks:acknowledge-run-result',
  taskMarksSetRead: 'lexora:buddy:task-marks:set-read',
  taskMarksClear: 'lexora:buddy:task-marks:clear',
  changesOverview: 'lexora:buddy:changes:overview',
  spaceFilesMutate: 'lexora:buddy:space-files:mutate',
  spaceFilesHistory: 'lexora:buddy:space-files:history',
  spaceFilesQuery: 'lexora:buddy:space-files:query',
  spaceFilesAcknowledge: 'lexora:buddy:space-files:acknowledge',
  spaceFilesCancel: 'lexora:buddy:space-files:cancel',
  spaceFilesChanged: 'lexora:buddy:space-files:changed',
  taskFilesResolve: 'lexora:buddy:task-files:resolve',
  taskFilesRead: 'lexora:buddy:task-files:read',
  taskFilesReveal: 'lexora:buddy:task-files:reveal',
  spaceFilesSearch: 'lexora:buddy:space-files:search',
  spaceFilesList: 'lexora:buddy:space-files:list',
  spaceFilesRevalidateDirectories: 'lexora:buddy:space-files:revalidate-directories',
  spaceFilesRead: 'lexora:buddy:space-files:read',
  spaceFilesReveal: 'lexora:buddy:space-files:reveal',
  spaceFilesCopyPath: 'lexora:buddy:space-files:copy-path',
  webSettingsRead: 'lexora:buddy:web:settings',
  webSettingsChanged: 'lexora:buddy:web:settings-changed',
  webSettingsSave: 'lexora:buddy:web:save-settings',
  webCredentialSave: 'lexora:buddy:web:save-credential',
  webCredentialReveal: 'lexora:buddy:web:reveal-credential',
  approvalsApprove: 'lexora:buddy:approvals:approve',
  approvalsDeny: 'lexora:buddy:approvals:deny',
  approvalsList: 'lexora:buddy:approvals:list',
  artifactsChanged: 'lexora:buddy:artifacts:changed',
  changesChanged: 'lexora:buddy:changes:changed',
  artifactsReadText: 'lexora:buddy:artifacts:read-text',
  artifactsRevealFile: 'lexora:buddy:artifacts:reveal-file',
  automationChanged: 'lexora:buddy:automations:changed',
  automationsCreate: 'lexora:buddy:automations:create',
  automationsDelete: 'lexora:buddy:automations:delete',
  automationsDeleteOccurrence: 'lexora:buddy:automations:delete-occurrence',
  automationsGet: 'lexora:buddy:automations:get',
  automationsList: 'lexora:buddy:automations:list',
  automationsListOccurrences: 'lexora:buddy:automations:list-occurrences',
  automationsPause: 'lexora:buddy:automations:pause',
  automationsPreview: 'lexora:buddy:automations:preview',
  automationsResume: 'lexora:buddy:automations:resume',
  automationsRunNow: 'lexora:buddy:automations:run-now',
  automationsUpdate: 'lexora:buddy:automations:update',
  composerResourcesChanged: 'lexora:buddy:composer-resources:changed',
  composerResourcesAccept: 'lexora:buddy:composer-resources:accept',
  composerResourcesComplete: 'lexora:buddy:composer-resources:complete',
  composerResourcesFail: 'lexora:buddy:composer-resources:fail',
  composerResourcesList: 'lexora:buddy:composer-resources:list',
  composerResourcesReadText: 'lexora:buddy:composer-resources:read-text',
  composerResourcesListSources: 'lexora:buddy:composer-resources:list-sources',
  composerResourcesRetry: 'lexora:buddy:composer-resources:retry',
  composerResourcesSelectFiles: 'lexora:buddy:composer-resources:select-files',
  composerResourcesSelectSource: 'lexora:buddy:composer-resources:select-source',
  composerResourcesSelectSources: 'lexora:buddy:composer-resources:select-sources',
  composerResourcesSelectSpaceFile: 'lexora:buddy:composer-resources:select-space-file',
  composerDraftsList: 'lexora:buddy:composer-drafts:list',
  composerDraftsLookupBranch: 'lexora:buddy:composer-drafts:lookup-branch',
  composerDraftsFind: 'lexora:buddy:composer-drafts:find',
  composerDraftsDiscard: 'lexora:buddy:composer-drafts:discard',
  composerDraftsGet: 'lexora:buddy:composer-drafts:get',
  composerDraftsOpen: 'lexora:buddy:composer-drafts:open',
  composerDraftsSave: 'lexora:buddy:composer-drafts:save',
  chatQueueEnqueue: 'lexora:buddy:chat:queue-enqueue',
  chatQueueList: 'lexora:buddy:chat:queue-list',
  chatQueueCancel: 'lexora:buddy:chat:queue-cancel',
  chatQueueSteer: 'lexora:buddy:chat:queue-steer',
  chatCancel: 'lexora:buddy:chat:cancel',
  chatEditUserMessage: 'lexora:buddy:chat:edit-user-message',
  chatExecuteCommand: 'lexora:buddy:chat:execute-command',
  chatRegenerateAssistant: 'lexora:buddy:chat:regenerate-assistant',
  chatStartTurn: 'lexora:buddy:chat:start-turn',
  changesGet: 'lexora:buddy:changes:get',
  contextUsageSnapshot: 'lexora:buddy:context:usage-snapshot',
  connectorsChanged: 'lexora:buddy:connectors:changed',
  connectorsClearCredential: 'lexora:buddy:connectors:clear-credential',
  connectorsSetEnabled: 'lexora:buddy:connectors:set-enabled',
  connectorsTest: 'lexora:buddy:connectors:test',
  connectorsTools: 'lexora:buddy:connectors:tools',
  connectorsLogin: 'lexora:buddy:connectors:login',
  connectorsCancelLogin: 'lexora:buddy:connectors:cancel-login',
  connectorsList: 'lexora:buddy:connectors:list',
  connectorsRemove: 'lexora:buddy:connectors:remove',
  connectorsSetCredential: 'lexora:buddy:connectors:set-credential',
  connectorsConfirmExecution: 'lexora:buddy:connectors:confirm-execution',
  connectorsUpsert: 'lexora:buddy:connectors:upsert',
  conversationsArchive: 'lexora:buddy:conversations:archive',
  conversationsRestoreArchive: 'lexora:buddy:conversations:restore-archive',
  conversationsDeleteArchived: 'lexora:buddy:conversations:delete-archived',
  conversationsListArchived: 'lexora:buddy:conversations:list-archived',
  conversationsGetArchivePolicy: 'lexora:buddy:conversations:get-archive-policy',
  conversationsSetArchivePolicy: 'lexora:buddy:conversations:set-archive-policy',
  conversationsDelete: 'lexora:buddy:conversations:delete',
  conversationsForkBranch: 'lexora:buddy:conversations:fork-branch',
  conversationsActivateBranch: 'lexora:buddy:conversations:activate-branch',
  conversationsGet: 'lexora:buddy:conversations:get',
  conversationsGetModelControls: 'lexora:buddy:conversations:get-model-controls',
  conversationsGetNodeDetail: 'lexora:buddy:conversations:get-node-detail',
  conversationsGetTree: 'lexora:buddy:conversations:get-tree',
  conversationsList: 'lexora:buddy:conversations:list',
  conversationsListHistory: 'lexora:buddy:conversations:list-history',
  conversationsSearchHistory: 'lexora:buddy:conversations:search-history',
  conversationsGetHistoryEntries: 'lexora:buddy:conversations:get-history-entries',
  conversationsListBranches: 'lexora:buddy:conversations:list-branches',
  conversationsListMessages: 'lexora:buddy:conversations:list-messages',
  conversationsRename: 'lexora:buddy:conversations:rename',
  conversationsChanged: 'lexora:buddy:conversations:changed',
  conversationsHistoryChanged: 'lexora:buddy:conversations:history-changed',
  conversationsTimelineChanged: 'lexora:buddy:conversations:timeline-changed',
  conversationsSetPermissionSettings: 'lexora:buddy:conversations:set-permission-settings',
  conversationsListMembers: 'lexora:buddy:conversations:list-members',
  conversationsAddMember: 'lexora:buddy:conversations:add-member',
  conversationsRemoveMember: 'lexora:buddy:conversations:remove-member',
  conversationsSetBuddy: 'lexora:local-chat:conversations:set-buddy',
  conversationsMoveToSpace: 'lexora:buddy:conversations:move-to-space',
  conversationsSetModelSelection: 'lexora:buddy:conversations:set-model-selection',
  conversationsReadEventPage: 'lexora:buddy:conversations:read-event-page',
  conversationsListOutline: 'lexora:buddy:conversations:list-outline',
  conversationsListTimeline: 'lexora:buddy:conversations:list-timeline',
  deliveryChanged: 'lexora:buddy:delivery:changed',
  deliveryListRules: 'lexora:buddy:delivery:list-rules',
  deliverySaveRule: 'lexora:buddy:delivery:save-rule',
  deliveryRemoveRule: 'lexora:buddy:delivery:remove-rule',
  deliveryListDeliveries: 'lexora:buddy:delivery:list-deliveries',
  deliveryRetry: 'lexora:buddy:delivery:retry',
  messageChannelsChanged: 'lexora:buddy:message-channels:changed',
  messageChannelsList: 'lexora:buddy:message-channels:list',
  messageChannelsSaveConnection: 'lexora:buddy:message-channels:save-connection',
  messageChannelsSetEnabled: 'lexora:buddy:message-channels:set-enabled',
  messageChannelsRemoveConnection: 'lexora:buddy:message-channels:remove-connection',
  messageChannelsSaveTarget: 'lexora:buddy:message-channels:save-target',
  messageChannelsRemoveTarget: 'lexora:buddy:message-channels:remove-target',
  messageChannelsTest: 'lexora:buddy:message-channels:test',
  messageChannelsBeginLogin: 'lexora:buddy:message-channels:begin-login',
  messageChannelsPollLogin: 'lexora:buddy:message-channels:poll-login',
  messageChannelsCancelLogin: 'lexora:buddy:message-channels:cancel-login',
  notificationsChanged: 'lexora:buddy:notifications:changed',
  notificationsList: 'lexora:buddy:notifications:list',
  notificationsMarkAllSeen: 'lexora:buddy:notifications:mark-all-seen',
  notificationsMarkSeen: 'lexora:buddy:notifications:mark-seen',
  spacesChanged: 'lexora:buddy:spaces:changed',
  spacesCreate: 'lexora:buddy:spaces:create',
  spaceDocumentRead: 'lexora:buddy:spaces:document:read',
  spaceDocumentSave: 'lexora:buddy:spaces:document:save',
  spacesDelete: 'lexora:buddy:spaces:delete',
  spacesList: 'lexora:buddy:spaces:list',
  spacesSearchFiles: 'lexora:buddy:spaces:search-files',
  spacesSelectDirectory: 'lexora:buddy:spaces:select-directory',
  spacesUpdate: 'lexora:buddy:spaces:update',
  providerAuthChallenge: 'lexora:buddy:providers:auth-challenge',
  providersChanged: 'lexora:buddy:providers:changed',
  providersCancelAuth: 'lexora:buddy:providers:cancel-auth',
  providersAdd: 'lexora:buddy:providers:add',
  providersClearCredential: 'lexora:buddy:providers:clear-credential',
  providersGetDefaultModel: 'lexora:buddy:providers:get-default-model',
  providersGetModelSnapshot: 'lexora:buddy:providers:get-model-snapshot',
  providersOpenModelSnapshotDirectory: 'lexora:buddy:providers:open-model-snapshot-directory',
  providersList: 'lexora:buddy:providers:list',
  providersListBuiltinPresets: 'lexora:buddy:providers:list-builtin-presets',
  providersRename: 'lexora:buddy:providers:rename',
  providersListModels: 'lexora:buddy:providers:list-models',
  providersLogin: 'lexora:buddy:providers:login',
  providersLogout: 'lexora:buddy:providers:logout',
  providersRemove: 'lexora:buddy:providers:remove',
  providersRemoveModel: 'lexora:buddy:providers:remove-model',
  providersRespondToAuth: 'lexora:buddy:providers:respond-to-auth',
  providersSetDefaultModel: 'lexora:buddy:providers:set-default-model',
  providersSetEnabled: 'lexora:buddy:providers:set-enabled',
  providersSetModelEnabled: 'lexora:buddy:providers:set-model-enabled',
  providersSetModelsEnabled: 'lexora:buddy:providers:set-models-enabled',
  providersSetModelParameters: 'lexora:buddy:providers:set-model-parameters',
  providersSetModelCatalogSource: 'lexora:buddy:providers:set-model-catalog-source',
  providersSetModelType: 'lexora:buddy:providers:set-model-type',
  providersSetModelCapabilities: 'lexora:buddy:providers:set-model-capabilities',
  providersAcknowledgeModelSource: 'lexora:buddy:providers:acknowledge-model-source',
  providersRestoreModelSource: 'lexora:buddy:providers:restore-model-source',
  providersRefreshModelSnapshot: 'lexora:buddy:providers:refresh-model-snapshot',
  providersSyncModels: 'lexora:buddy:providers:sync-models',
  providersUpsertManualModel: 'lexora:buddy:providers:upsert-manual-model',
  providersUpsertCustom: 'lexora:buddy:providers:upsert-custom',
  providersCreateCustom: 'lexora:buddy:providers:create-custom',
  runEvent: 'lexora:buddy:runs:event',
  runsGet: 'lexora:buddy:runs:get',
  runsList: 'lexora:buddy:runs:list',
  runsListEvents: 'lexora:buddy:runs:list-events',
  runsStatus: 'lexora:buddy:runs:status',
  runsMetrics: 'lexora:buddy:runs:metrics',
  runsMetricsChanged: 'lexora:buddy:runs:metrics-changed',
  runtimeRestart: 'lexora:buddy:runtime:restart',
  runtimeStateChanged: 'lexora:buddy:runtime:state-changed',
  runtimeStatus: 'lexora:buddy:runtime:status',
  runtimeRecoveryList: 'lexora:buddy:runtime:recovery:list',
  runtimeRecoveryAcknowledge: 'lexora:buddy:runtime:recovery:acknowledge',
  runtimeRecoveryRestore: 'lexora:buddy:runtime:recovery:restore',
  skillsList: 'lexora:buddy:skills:list',
  skillsGet: 'lexora:buddy:skills:get',
  skillsListFiles: 'lexora:buddy:skills:list-files',
  skillsReadFile: 'lexora:buddy:skills:read-file',
  skillsRevealFile: 'lexora:buddy:skills:reveal-file',
  skillsPreview: 'lexora:buddy:skills:preview',
  skillsPreviewLocal: 'lexora:buddy:skills:preview-local',
  skillsInstall: 'lexora:buddy:skills:install',
  skillsDiscard: 'lexora:buddy:skills:discard',
  skillsSetEnabled: 'lexora:buddy:skills:set-enabled',
  skillsRemove: 'lexora:buddy:skills:remove',
  skillsReveal: 'lexora:buddy:skills:reveal',
  skillsChanged: 'lexora:buddy:skills:changed',
  skillsReviewRequested: 'lexora:buddy:skills:review-requested',
  usageSnapshot: 'lexora:buddy:usage:snapshot',
  usageAnalytics: 'lexora:buddy:usage:analytics',
  usageTopTasks: 'lexora:buddy:usage:top-tasks',
  usageTrend: 'lexora:buddy:usage:trend',
  workspaceStateRead: 'lexora:buddy:workspace-state:read',
  workspaceStateWrite: 'lexora:buddy:workspace-state:write',
} as const

interface LocalMutationResult {
  ok: true
}

type DesktopSubmission<T> = T & { readonly recoveryId?: string }

export interface LocalChatApi {
  delivery: DeliveryApi
  messageChannels: MessageChannelApi
  draftRecovery?: DraftRecoveryApi
  questions: {
    list: (input: ExecutionScope) => Promise<UserQuestionRequest[]>
    answer: (input: UserQuestionSubmit) => Promise<UserQuestionRequest>
    retry: (input: UserQuestionTarget) => Promise<UserQuestionRequest>
    cancel: (input: UserQuestionTarget) => Promise<UserQuestionRequest>
    onChanged: (listener: (event: UserQuestionsChanged) => void) => () => void
  }
  executions: {
    activity: (input: ExecutionActivityRequest) => Promise<LocalExecutionActivity>
    list: (input: ExecutionListRequest) => Promise<readonly LocalExecution[]>
    detail: (input: ExecutionTarget) => Promise<LocalExecutionDetail>
    inputs: (input: ExecutionInputsRequest) => Promise<LocalExecutionInputsPage>
    events: (input: ExecutionEventsRequest) => Promise<LocalExecutionEventsPage>
    send: (input: ExecutionSend) => Promise<{ accepted: boolean }>
    sendDraft: (input: ExecutionSendDraft) => Promise<LocalComposerDraft | null>
    cancelChildren: (input: ExecutionTarget) => Promise<{ cancelledRunIds: string[] }>
    answer: (input: ExecutionAnswer) => Promise<{ accepted: boolean }>
    cancel: (input: ExecutionTarget) => Promise<{ cancelled: boolean }>
    onChanged: (listener: (event: ExecutionsChanged) => void) => () => void
  }
  buddies: {
    toolOptions: () => Promise<readonly BuddyToolOption[]>
    list: () => Promise<BuddyCatalog>
    summary: (buddyId: string) => Promise<BuddySummary>
    get: (buddyId: string) => Promise<LocalBuddy>
    create: (input: BuddyCreate) => Promise<LocalBuddy>
    duplicate: (input: BuddyMutation) => Promise<LocalBuddy>
    delete: (input: BuddyMutation) => Promise<LocalBuddy>
    resetProfile: (input: BuddyMutation) => Promise<LocalBuddy>
    setDefault: (input: BuddyDefaultUpdate) => Promise<BuddyCatalog>
    update: (input: BuddyUpdate) => Promise<LocalBuddy>
    onChanged: (listener: (event: { buddyId: string, catalogRevision: number }) => void) => () => void
  }
  taskMarks: {
    list: () => Promise<readonly LocalTaskMark[]>
    create: (input: TaskMarkInput) => Promise<LocalTaskMark>
    update: (input: TaskMarkInput & { id: string, expectedRevision?: number }) => Promise<LocalTaskMark>
    delete: (id: string, expectedRevision?: number) => Promise<boolean>
    states: (conversationIds: readonly string[]) => Promise<readonly LocalTaskMarkState[]>
    assign: (conversationId: string, markId: string | null, expectedAssignmentRevision?: number) => Promise<LocalTaskMarkState>
    acknowledgeRunResult: (input: TaskResultReadInput) => Promise<LocalTaskMarkState>
    setRead: (input: TaskMarkReadInput) => Promise<LocalTaskMarkState>
    clear: (input: TaskMarkClearInput) => Promise<LocalTaskMarkState>
  }
  composerDrafts: {
    lookupBranch: (input: LocalComposerDraftLookupBranch) => Promise<LocalComposerDraft | null>
    find: (draftId: string) => Promise<LocalComposerDraft | null>
    discard: (input: LocalComposerDraftDiscard) => Promise<boolean>
    list: () => Promise<LocalComposerDraft[]>
    get: (draftId: string) => Promise<LocalComposerDraft>
    open: (input: LocalComposerDraftOpen) => Promise<LocalComposerDraft>
    save: (input: LocalComposerDraftSave, recoveryScope: LocalComposerDraft['scope']) => Promise<LocalComposerDraft>
  }
  artifacts: {
    onChanged: (listener: (event: ArtifactChangeNotice) => void) => () => void
    readText: (artifactId: string) => Promise<LocalArtifactText>
    revealFile: (input: { artifactId: string }) => Promise<void>
  }
  automations: {
    create: (input: LocalAutomationCreateRequest) => Promise<LocalAutomation>
    delete: (input: LocalAutomationMutationRequest) => Promise<LocalAutomation>
    deleteOccurrence: (occurrenceId: string) => Promise<boolean>
    get: (automationId: string) => Promise<LocalAutomation>
    list: (input?: LocalAutomationListRequest) => Promise<LocalAutomationPage>
    listOccurrences: (
      input?: LocalAutomationOccurrenceListRequest,
    ) => Promise<LocalAutomationOccurrencePage>
    pause: (input: LocalAutomationMutationRequest) => Promise<LocalAutomation>
    preview: (input: LocalAutomationPreviewRequest) => Promise<LocalAutomationPreviewResult>
    resume: (input: LocalAutomationMutationRequest) => Promise<LocalAutomation>
    runNow: (input: LocalAutomationMutationRequest) => Promise<LocalAutomationRunNowResult>
    update: (input: LocalAutomationUpdateRequest) => Promise<LocalAutomation>
    onChanged: (listener: (automationId: string) => void) => () => void
  }
  prompts: {
    get: () => Promise<BuiltinPromptCatalog>
  }
  privateNetwork: PrivateNetworkManagementApi
  runtime: {
    listRecovery: (id?: string) => Promise<ProductRecoveryItem[]>
    acknowledgeRecovery: (id: string) => Promise<void>
    restoreRecovery: (id: string) => Promise<string>
    getStatus: () => Promise<LocalBuddyServiceSupervisorState>
    restart: () => Promise<LocalBuddyServiceSupervisorState>
    onStateChanged: (listener: (state: LocalBuddyServiceSupervisorState) => void) => () => void
  }
  providers: {
    onChanged: (listener: (event: ProviderChanged) => void) => () => void
    acknowledgeModelSourceUpdate: (
      providerId: string,
      modelId: string,
    ) => Promise<LocalRuntimeModelOption>
    add: (providerId: string) => Promise<LocalProvider>
    clearCredential: (providerId: string) => Promise<LocalMutationResult>
    getDefaultModel: () => Promise<LocalDefaultModel | null>
    getModelSnapshot: () => Promise<LocalModelSnapshot>
    openModelSnapshotDirectory: () => Promise<void>
    list: () => Promise<ReadonlyArray<LocalProvider>>
    listBuiltinPresets: () => Promise<ReadonlyArray<LocalBuiltinProviderPreset>>
    rename: (providerId: string, displayName: string, requestHeaders?: readonly ProviderRequestHeader[]) => Promise<LocalProvider>
    listModels: (providerId?: string | null) => Promise<ReadonlyArray<LocalRuntimeModelOption>>
    login: (providerId: string, authType: 'api_key' | 'oauth') => Promise<LocalMutationResult>
    respondToAuth: (challengeId: string, value: string) => Promise<LocalMutationResult>
    cancelAuth: (challengeId: string) => Promise<LocalMutationResult>
    logout: (providerId: string) => Promise<LocalMutationResult>
    remove: (providerId: string) => Promise<LocalMutationResult>
    removeModel: (providerId: string, modelId: string) => Promise<LocalMutationResult>
    setDefaultModel: (
      model: LocalDefaultModel | null,
    ) => Promise<LocalDefaultModel | null>
    setEnabled: (providerId: string, enabled: boolean) => Promise<LocalProvider>
    setModelEnabled: (
      providerId: string,
      modelId: string,
      enabled: boolean,
    ) => Promise<LocalRuntimeModelOption>
    setModelsEnabled: (
      providerId: string,
      modelIds: readonly string[],
      enabled: boolean,
    ) => Promise<ReadonlyArray<LocalRuntimeModelOption>>
    setModelCatalogSource: (
      providerId: string,
      modelId: string,
      source: ModelCatalogReference | null,
    ) => Promise<LocalRuntimeModelOption>
    setModelType: (providerId: string, modelId: string, type: ProviderModelType | null) => Promise<LocalRuntimeModelOption>
    setModelCapabilities: (
      providerId: string,
      modelId: string,
      capabilities: ModelCapabilityOverrides | null,
    ) => Promise<LocalRuntimeModelOption>
    setModelParameters: (
      providerId: string,
      modelId: string,
      parameters: { contextWindow: number, maxTokens: number },
    ) => Promise<LocalRuntimeModelOption>
    restoreModelSourceParameters: (
      providerId: string,
      modelId: string,
    ) => Promise<LocalRuntimeModelOption>
    refreshModelSnapshot: () => Promise<LocalModelSnapshot>
    syncModels: (providerId: string) => Promise<ReadonlyArray<LocalRuntimeModelOption>>
    upsertManualModel: (
      providerId: string,
      model: LocalCustomProviderModel,
    ) => Promise<LocalRuntimeModelOption>
    upsertCustom: (provider: LocalCustomProvider) => Promise<LocalProvider>
    createCustom: (provider: LocalCustomProvider) => Promise<LocalProvider>
    onAuthChallenge: (listener: (challenge: LocalProviderAuthChallenge) => void) => () => void
  }
  notifications: {
    onChanged: (listener: (event: NotificationsChanged & { recoveryChanged?: true }) => void) => () => void
    list: () => Promise<DeviceNotificationList>
    markAllSeen: () => Promise<DeviceNotificationList>
    markSeen: (notificationId: string, revision: string) => Promise<DeviceNotificationList>
  }
  taskFiles: {
    resolve: (link: TaskFileLink) => Promise<TaskFile>
    read: (target: TaskFileTarget) => Promise<FilePreview>
    revealFile: (target: TaskFileTarget) => Promise<void>
  }
  spaces: {
    onChanged: (listener: (event: SpaceChangeNotice) => void) => () => void
    mutateFile: (input: import('../../shared/spaces/spaceFileApi').SpaceFileMutation) => Promise<import('../../shared/spaces/spaceFileApi').SpaceFileOperation>
    fileHistory: (input: SpaceFileTarget) => Promise<import('../../shared/spaces/spaceFileApi').SpaceFileOperation[]>
    queryFileOperation: (input: SpaceFileTarget & { operationId: string }) => Promise<import('../../shared/spaces/spaceFileApi').SpaceFileOperation | null>
    acknowledgeFileOperation: (input: SpaceFileTarget & { operationId: string }) => Promise<import('../../shared/spaces/spaceFileApi').SpaceFileOperation>
    cancelFileOperation: (input: SpaceFileTarget & { operationId: string }) => Promise<null>
    onFilesChanged: (listener: (event: import('../../shared/spaces/spaceFileApi').SpaceFilesChange) => void) => () => void
    readDocument: (input: SpaceFileTarget) => Promise<import('../../shared/spaces/spaceFileApi').SpaceTextDocument>
    saveDocument: (input: import('../../shared/spaces/spaceFileApi').SpaceSaveDocument) => Promise<import('../../shared/spaces/spaceFileApi').SpaceSaveResult>
    searchDirectory: (input: FileSearch) => Promise<FileSearchResult>
    listDirectory: (input: SpaceDirectoryRequest) => Promise<LocalSpaceDirectoryPage>
    revalidateDirectories: (input: SpaceDirectoryValidation) => Promise<{ changed: string[] }>
    readFile: (input: SpaceFileTarget) => Promise<LocalSpaceFilePreview>
    revealFile: (input: SpaceFileTarget) => Promise<void>
    copyFilePath: (input: SpaceFileTarget) => Promise<void>
    create: (input: LocalSpaceCreateInput) => Promise<LocalSpace>
    delete: (spaceId: string) => Promise<LocalMutationResult>
    list: (limit?: number) => Promise<ReadonlyArray<LocalSpace>>
    searchFiles: (spaceId: string, query: string) => Promise<ReadonlyArray<LocalSpaceFile>>
    selectDirectory: () => Promise<string | null>
    update: (input: LocalSpaceUpdateInput) => Promise<LocalSpace>
  }
  skills: {
    list: (spaceId?: string | null, metadataOnly?: boolean, forceReload?: boolean) => Promise<LocalSkillCatalog>
    get: (input: { spaceId: string | null, id: string }) => Promise<SkillDetail>
    listFiles: (input: SkillDirectoryRequest) => Promise<DirectoryPage>
    readFile: (input: SkillFileTarget) => Promise<FilePreview>
    revealFile: (input: SkillFileTarget) => Promise<void>
    preview: (input: SkillPreviewInput) => Promise<SkillInstallPreview>
    previewLocal: (input: { spaceId: string | null, updateId?: string }) => Promise<SkillInstallPreview | null>
    install: (input: { previewId: string, candidateIds: readonly string[] }) => Promise<LocalSkillCatalog>
    discard: (previewId: string) => Promise<unknown>
    setEnabled: (input: { spaceId: string | null, id: string, enabled: boolean, revision: string }) => Promise<LocalSkillCatalog>
    remove: (input: { spaceId: string | null, id: string, revision: string }) => Promise<LocalSkillCatalog>
    reveal: (input: { spaceId: string | null, id: string }) => Promise<void>
    onChanged: (listener: (event: SkillChangeNotice) => void) => () => void
    onReview: (listener: (preview: SkillInstallPreview) => void) => () => void
  }
  connectors: {
    onChanged: (listener: (event: ConnectorChangeNotice) => void) => () => void
    setEnabled: (connectorId: string, enabled: boolean) => Promise<LocalMutationResult>
    test: (connectorId: string) => Promise<ConnectorRuntimeState>
    tools: (connectorId: string) => Promise<ReadonlyArray<ConnectorToolSummary>>
    login: (connectorId: string) => Promise<LocalMutationResult>
    cancelLogin: (connectorId: string) => Promise<LocalMutationResult>
    list: () => Promise<ReadonlyArray<LocalConnector>>
    upsert: (input: {
      config: LocalConnectorConfig
      credential: LocalConnectorCredentialMutation
    }) => Promise<ReadonlyArray<LocalConnector>>
    remove: (connectorId: string) => Promise<LocalMutationResult>
    confirmExecution: (connectorId: string, expectedRevision?: string) => Promise<LocalMutationResult>
    setCredential: (
      connectorId: string,
      credential: LocalConnectorCredential,
    ) => Promise<LocalMutationResult>
    clearCredential: (connectorId: string) => Promise<LocalMutationResult>
  }
  context: {
    getUsageSnapshot: (
      input: LocalContextUsageSnapshotRequest,
    ) => Promise<LocalContextUsageSnapshot>
  }
  web: {
    onChanged: (listener: () => void) => () => void
    read: () => Promise<WebSettingsSnapshot>
    save: (settings: WebSettings) => Promise<WebSettingsSnapshot>
    saveCredential: (key: string | null) => Promise<WebSettingsSnapshot>
    revealCredential: () => Promise<string | null>
  }
  workspaceState: {
    read: () => Promise<LocalWorkspaceSetting | null>
    write: (value: LocalWorkspaceStateValue) => Promise<LocalWorkspaceSetting>
  }
  conversations: {
    onChanged: (listener: (conversation: LocalConversation) => void) => () => void
    onHistoryChanged: (listener: (event: { conversationId: string }) => void) => () => void
    onTimelineChanged: (listener: (event: ConversationTimelineChangeNotice) => void) => () => void
    getNodeDetail: (input: ConversationNodeDetailRequest) => Promise<LocalConversationTimelinePage>
    getTree: (conversationId: string, branchId?: string) => Promise<LocalConversationTree>
    list: (limit?: number, filter?: ConversationListFilter) => Promise<ReadonlyArray<LocalConversationSummary>>
    listHistory: (input: ConversationHistoryQuery) => Promise<LocalConversationHistoryPage>
    searchHistory: (input: HistorySearchInput) => Promise<HistorySearchPage>
    getHistoryEntries: (ids: readonly string[]) => Promise<readonly LocalConversationHistoryItem[]>
    get: (conversationId: string) => Promise<LocalConversation>
    getModelControls: (conversationId: string, actorId?: string) => Promise<ConversationModelControls>
    archive: (conversationId: string, expectedRevision: number) => Promise<boolean>
    restoreArchive: (conversationId: string, expectedRevision: number) => Promise<boolean>
    deleteArchived: (conversationId: string, expectedRevision: number) => Promise<boolean>
    listArchived: (query: ConversationArchiveQuery) => Promise<ConversationArchivePage>
    getArchivePolicy: () => Promise<ConversationArchivePolicy>
    setArchivePolicy: (days: ConversationArchivePolicy['days']) => Promise<ConversationArchivePolicy>
    delete: (conversationId: string, expectedRevision?: number) => Promise<boolean>
    forkBranch: (input: { conversationId: string, sourceBranchId: string, requestId: string }) => Promise<LocalConversationBranch>
    activateBranch: (input: {
      expectedRevision?: number
      branchId: string
      conversationId: string
    }) => Promise<LocalConversation>
    listBranches: (conversationId: string) => Promise<ReadonlyArray<LocalConversationBranch>>
    listMessages: (input: {
      branchId?: string
      conversationId: string
      cursor?: string
      limit?: number
    }) => Promise<LocalMessagePage>
    rename: (conversationId: string, title: string, expectedTitleRevision?: number) => Promise<LocalConversation>
    setPermissionSettings: (
      conversationId: string,
      settings: BuddyPermissionSettings,
      expectedRevision?: number,
    ) => Promise<LocalConversation>
    listMembers: (conversationId: string) => Promise<readonly LocalConversationMember[]>
    addMember: (conversationId: string, buddyId: string, expectedRevision?: number) => Promise<readonly LocalConversationMember[]>
    removeMember: (conversationId: string, buddyId: string, expectedRevision?: number) => Promise<readonly LocalConversationMember[]>
    setBuddy: (conversationId: string, buddyId: string, expectedRevision?: number) => Promise<LocalConversation>
    moveToSpace: (conversationId: string, spaceId: string, expectedRevision?: number) => Promise<LocalConversation>
    setModelSelection: (
      conversationId: string,
      modelSelection: LocalConversation['modelSelection'],
      target?: ConversationModelMutationTarget,
    ) => Promise<LocalConversation>
    readEventPage: ReadRunEventPage
    listOutline: (input: { conversationId: string, branchId: string }) => Promise<readonly LocalOutlineMessage[]>
    listTimeline: (input: {
      anchorMessageId?: string
      newerCursor?: string
      eventView?: 'paged' | 'reading'
      summarizeActive?: boolean
      branchId?: string
      conversationId: string
      cursor?: string
      limit?: number
    }) => Promise<LocalConversationTimelinePage>
  }
  changes: {
    onChanged: (listener: (event: ChangeSetChangeNotice) => void) => () => void
    overview: (input: ChangeOverviewRequest) => Promise<LocalChangeOverview>
    get: (changeSetId: string) => Promise<LocalChangeSetDetail>
  }
  runs: {
    list: (input?: {
      conversationId?: string | null
      limit?: number
    }) => Promise<ReadonlyArray<LocalRun>>
    get: (runId: string) => Promise<LocalRun>
    listEvents: (input: {
      afterSequence?: number
      limit?: number
      runId: string
    } | {
      conversationId: string
      limit?: number
    }) => Promise<ReadonlyArray<LocalRunEvent>>
    status: (input: { conversationId: string, branchId?: string }) => Promise<LocalConversationStatus>
    metrics: (input: { conversationId: string, branchId: string }) => Promise<LocalTaskMetrics>
    onMetricsChanged: (listener: (event: TaskMetricsChanged) => void) => () => void
  }
  approvals: {
    list: (input?: {
      conversationId?: string
      branchId?: string
      limit?: number
      runId?: string | null
      status?: 'pending' | 'approved' | 'denied' | 'cancelled' | null
    }) => Promise<ReadonlyArray<LocalApproval>>
    approve: (approvalId: string, scope: ApprovalGrantScope, conditions?: { runId: string, reviewVersion: string }) => Promise<LocalApproval>
    deny: (approvalId: string, conditions?: { runId: string, reviewVersion: string }) => Promise<LocalApproval>
  }
  composerResources: {
    readText: (input: BuddyComposerResourceTarget) => Promise<string>
    onChanged: (listener: (change: ComposerResourcesChanged) => void) => () => void
    accept: (input: BuddyComposerResourceAccept) => Promise<readonly BuddyComposerResource[]>
    complete: (input: BuddyComposerResourceComplete) => Promise<BuddyComposerResource>
    fail: (input: BuddyComposerResourceTarget) => Promise<BuddyComposerResource>
    list: (draftId: string) => Promise<readonly BuddyComposerResource[]>
    listSources: (input: BuddyComposerSourceList) => Promise<BuddyComposerSourceListResponse>
    retry: (input: BuddyComposerResourceTarget) => Promise<BuddyComposerResource>
    selectFiles: (draftId: string, referencedResourceIds?: readonly string[]) => Promise<readonly BuddyComposerResource[]>
    selectSource: (input: BuddyComposerSourceSelect, referencedResourceIds?: readonly string[]) => Promise<BuddyComposerResource>
    selectSources: (input: BuddyComposerSourcesSelect, referencedResourceIds: readonly string[]) => Promise<readonly BuddyComposerResource[]>
    selectSpaceFile: (input: BuddyComposerSpaceFileSelect, referencedResourceIds?: readonly string[]) => Promise<BuddyComposerResource>
  }
  usage: {
    getSnapshot: () => Promise<LocalUsageSnapshot>
    analytics: (input: UsagePeriod) => Promise<LocalUsageAnalytics>
    trend: (input: UsageTrendRequest) => Promise<LocalUsageTrend>
    topTasks: (input: UsageTopTasksRequest) => Promise<LocalUsageTopTasks>
  }
  chat: {
    enqueue: (input: LocalStartTurnRequest) => Promise<DesktopSubmission<LocalChatQueueReceipt>>
    listQueue: (input: LocalChatQueueScope) => Promise<readonly LocalChatQueueItem[]>
    cancelQueued: (input: LocalChatQueueTarget) => Promise<boolean>
    steerQueued: (input: LocalChatQueueSteerTarget) => Promise<LocalChatQueueSteerResult>
    editUserMessage: (input: {
      conversationId: string
      draftId: string
      expectedRevision: number
      requestId: string
      userMessageId: string
    }) => Promise<DesktopSubmission<LocalTurnStart>>
    executeCommand: (request: LocalChatCommandRequest) => Promise<DesktopSubmission<LocalTurnStart>>
    startTurn: (request: LocalStartTurnRequest) => Promise<DesktopSubmission<LocalTurnStart>>
    regenerateAssistant: (input: {
      conversationId: string
      requestId: string
      sourceRunId: string
    }) => Promise<LocalTurnStart>
    cancel: (runId: string, expectedRunGeneration?: number) => Promise<LocalRun>
    onRunEvent: (listener: (event: LocalRunEvent) => void) => () => void
  }
}
