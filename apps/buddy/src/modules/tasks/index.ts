export type { LegacySubmission, TaskCapability, TaskChatWorkspace, TaskDraftRestoration } from './contracts'
export { documentPaths } from './model/context-panel/fileDocuments'
export type { TaskContextTab } from './model/context-panel/taskContextPanel'
export { createChatAgentActivityProjector } from './model/transcript/chatAgentActivities'
export { createChatAgentTurnReducer } from './model/transcript/chatAgentTurn'
export { projectDesktopTerminalTranscript } from './model/transcript/terminalTranscript'
export { createFileLinkMenu } from './state/artifacts/createFileLinkMenu'
export { createWebLinkMenu } from './state/context-panel/createWebLinkMenu'
export { useTaskResourcePanel } from './state/context-panel/useTaskResourcePanel'
export { remoteProgramTarget } from './state/context-panel/useWorkspaceRuntimeGate'
export { matchesDraftRecovery } from './state/drafts/matchedDraftRecovery'
export { acceptedDraftSubmission, settleStoredSubmission } from './state/drafts/submissionRecovery'

export { provideExecutionEnvironment } from './state/runs/chatExecutionContext'
export { createUserQuestionInteractionState } from './state/runs/useUserQuestions'

export { useTaskIndex } from './state/task-index/useTaskIndex'
export type { TaskIndexController } from './state/task-index/useTaskIndex'

export type { UseTaskCapabilityOptions } from './state/useTaskCapability'

export { useTaskCapability } from './state/useTaskCapability'
export type { TaskContext } from './taskContext'

export { useProvideTaskContext, useProvideTaskEnvironment, useTaskContext, useTaskEnvironment } from './taskContext'

export type { TaskWindowSource } from './taskWindowActions'
export { taskWindowActionsKey, useTaskWindowActions } from './taskWindowActions'

export { useProvideArtifactActions } from './widgets/artifacts/artifactActionsContext'
export { sessionReferenceNavigationKey } from './widgets/references/sessionReferenceNavigation'
export { useProvideChatContent } from './widgets/transcript/chatContentContext'
export { provideChatTranscriptPresentation, provideChatTranscriptRowState, useChatTranscriptValue } from './widgets/transcript/chatTranscriptPresentation'
