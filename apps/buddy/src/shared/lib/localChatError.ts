import type { BuddyLocale } from '@/i18n/buddyI18n'
import { parseLocalChatPublicError } from '@buddy-shared/runtime/localChatError'

import { translateBuddy } from '@/i18n/buddyI18n'

export const chatInputErrorMessageKeys = {
  APPROVAL_REQUIRED: 'desktop.error.approvalRequired',
  ATTACHMENT_LIMIT_EXCEEDED: 'desktop.chat.attachmentLimit',
  ATTACHMENT_NOT_FOUND: 'desktop.chat.resourceUnavailable',
  ATTACHMENT_UNSUPPORTED: 'desktop.chat.attachmentUnsupported',
  ATTACHMENT_TOO_LARGE: 'desktop.chat.attachmentTooLarge',
  ATTACHMENT_INVALID: 'desktop.chat.attachmentInvalid',
  ATTACHMENT_IMPORT_FAILED: 'desktop.chat.attachmentImportFailed',
  BUDDY_DELETED: 'desktop.error.buddyDeleted',
  BUDDY_DISABLED: 'desktop.error.buddyDisabled',
  BUDDY_NOT_ACTOR: 'desktop.error.buddyNotActor',
  BUDDY_NOT_FOUND: 'desktop.error.buddyNotFound',
  BUDDY_NOT_MEMBER: 'desktop.error.buddyNotMember',
  BUDDY_CONFLICT: 'desktop.error.buddyConflict',
  CREDENTIAL_STORE_FAILURE: 'desktop.error.credentialStoreFailure',
  CREDENTIAL_STORE_UNAVAILABLE: 'desktop.error.credentialStore',
  DIRECTORY_NOT_AUTHORIZED: 'desktop.error.directoryNotAuthorized',
  SPACE_UNAVAILABLE: 'desktop.error.spaceUnavailable',
  WORKSPACE_DIRECTORY_UNAVAILABLE: 'desktop.error.workspaceDirectoryUnavailable',
  PATH_NOT_FOUND: 'desktop.chat.resourceUnavailable',
  PATH_OUTSIDE_GRANTED_DIRECTORY: 'desktop.error.pathOutsideDirectory',
  RESOURCE_UNAVAILABLE: 'desktop.chat.resourceUnavailable',
  SKILL_NOT_FOUND: 'desktop.skills.error.SKILL_NOT_FOUND',
  SKILL_CHANGED: 'desktop.skills.error.SKILL_CHANGED',
  SKILL_INVALID: 'desktop.skills.error.SKILL_INVALID',
  SKILL_TOO_LARGE: 'desktop.skills.error.SKILL_TOO_LARGE',
} as const

export function readChatCommandFailure(error: unknown) {
  return error instanceof Error ? parseLocalChatPublicError(error.message) : null
}

export function isProviderLoginCancelled(error: unknown): boolean {
  return readChatCommandFailure(error)?.code === 'PROVIDER_LOGIN_CANCELLED'
}

export function resolveLocalChatErrorMessage(error: unknown, language: BuddyLocale): string {
  const parsed = readChatCommandFailure(error)
  if (!parsed)
    return translateBuddy(language, 'desktop.chat.unknownError')

  const keys = {
    ...chatInputErrorMessageKeys,
    AUTOMATION_CONFLICT: 'desktop.error.automationConflict',
    AUTOMATION_INVALID_SCHEDULE: 'desktop.error.automationInvalidSchedule',
    AUTOMATION_NOT_FOUND: 'desktop.error.automationNotFound',
    AUTHENTICATION_REQUIRED: 'desktop.error.authenticationRequired',
    MCP_NAMESPACE_CONFLICT: 'desktop.mcp.error.MCP_NAMESPACE_CONFLICT',
    MCP_NAMESPACE_IMMUTABLE: 'desktop.mcp.error.MCP_NAMESPACE_IMMUTABLE',
    CONNECTOR_UNAVAILABLE: 'desktop.error.connectorUnavailable',
    WORKSPACE_CONNECTION_FAILED: 'desktop.error.workspaceConnectionFailed',
    WORKSPACE_HOST_DISABLED: 'desktop.error.workspaceHostDisabled',
    WORKSPACE_IDENTITY_CHANGED: 'desktop.error.workspaceIdentityChanged',
    WORKSPACE_RUNTIME_UNAVAILABLE: 'desktop.error.workspaceRuntimeUnavailable',
    BUDDY_LEADER_PROTECTED: 'desktop.error.buddyLeaderProtected',
    BUDDY_GALLERY_FULL: 'onboarding.galleryFull',
    BUDDY_INVALID_NPC_BINDING: 'desktop.error.buddyInvalidNpcBinding',
    BUDDY_CAPABILITY_UNAVAILABLE: 'desktop.error.buddyCapabilityUnavailable',
    MCP_MANAGED_READ_ONLY: 'desktop.error.mcpManagedReadOnly',
    MCP_AUTHENTICATION_REQUIRED: 'desktop.mcp.error.MCP_AUTHENTICATION_REQUIRED',
    MCP_CONNECTOR_DISABLED: 'desktop.mcp.error.MCP_CONNECTOR_DISABLED',
    MCP_CONNECTOR_CHANGED: 'desktop.mcp.error.MCP_CONNECTOR_CHANGED',
    MCP_EXECUTION_CONFIRMATION_REQUIRED: 'desktop.mcp.error.MCP_EXECUTION_CONFIRMATION_REQUIRED',
    BUDDY_MANAGED_PROTECTED: 'desktop.error.buddyManagedProtected',
    BUDDY_BUILTIN_PROTECTED: 'desktop.error.buddyBuiltinProtected',
    BUDDY_DEFAULT_PROTECTED: 'desktop.error.buddyDefaultProtected',
    BUDDY_RESET_UNAVAILABLE: 'desktop.error.buddyResetUnavailable',
    COMMAND_NOT_ACCEPTED: 'desktop.chat.commandNotAccepted',
    COMMAND_RESULT_UNKNOWN: 'desktop.chat.commandResultUnknown',
    SOURCE_CHANGED: 'desktop.chat.objectChanged',
    QUEUE_CHANGED: 'desktop.chat.objectChanged',
    REVIEW_CHANGED: 'desktop.chat.objectChanged',
    APPROVAL_ALREADY_RESOLVED: 'desktop.chat.approvalAlreadyResolved',
    OBJECT_DELETED: 'desktop.chat.objectDeleted',
    DRAFT_CONFLICT: 'desktop.chat.draftChanged',
    INPUT_DELIVERY_TARGET_UNAVAILABLE: 'desktop.chat.inputDeliveryTargetUnavailable',
    INPUT_DELIVERY_INCOMPATIBLE: 'desktop.chat.inputDeliveryIncompatible',
    CONVERSATION_BUSY: 'desktop.error.conversationBusy',
    CONVERSATION_QUEUE_NOT_EMPTY: 'desktop.error.conversationQueueNotEmpty',
    CONVERSATION_SPACE_CONFLICT: 'desktop.error.conversationSpaceConflict',
    EVENT_LOG_CORRUPTED: 'desktop.error.taskRecoveryRequired',
    MUTATION_RESOURCE_UNSAFE: 'desktop.error.taskMoveSessionNotClosed',
    FILE_CONFLICT: 'desktop.chat.unknownError',
    FILE_RECOVERY_REQUIRED: 'desktop.error.fileRecoveryRequired',
    FILE_OPERATION_CANCELLED: 'desktop.chat.unknownError',
    FILE_PERMISSION_REVOKED: 'desktop.error.directoryNotAuthorized',
    FILE_NOT_FOUND: 'desktop.error.fileNotFound',
    FILE_ACCESS_DENIED: 'desktop.context.previewAccessDenied',
    FILE_TOO_LARGE: 'desktop.context.previewTooLarge',
    FILE_CHANGED: 'desktop.context.previewFileChanged',
    FILE_READ_FAILED: 'desktop.context.previewLoadFailed',
    FILE_UNSUPPORTED: 'desktop.chat.unknownError',
    FILE_ENGINE_INTERRUPTED: 'desktop.chat.unknownError',
    LOCAL_CHAT_OPERATION_FAILED: 'desktop.chat.unknownError',
    MODEL_SYNC_FAILED: 'desktop.error.modelSyncFailed',
    MODEL_SYNC_UNSUPPORTED: 'desktop.error.modelSyncUnsupported',
    MODEL_INPUT_UNSUPPORTED: 'desktop.chat.modelInputUnsupported',
    MODEL_INPUT_TOO_LARGE: 'desktop.chat.modelInputTooLarge',
    SKILL_BUSY: 'desktop.skills.error.SKILL_BUSY',
    SKILL_READ_ONLY: 'desktop.skills.error.SKILL_READ_ONLY',
    SKILL_INSTALL_FAILED: 'desktop.skills.error.SKILL_INSTALL_FAILED',
    SKILL_SOURCE_UNAVAILABLE: 'desktop.skills.error.SKILL_SOURCE_UNAVAILABLE',
    SKILL_PREVIEW_EXPIRED: 'desktop.skills.error.SKILL_PREVIEW_EXPIRED',
    SKILL_NAME_COLLISION: 'desktop.skills.error.SKILL_NAME_COLLISION',
    SPACE_HAS_ACTIVE_RUNS: 'desktop.error.spaceHasActiveRuns',
    PROVIDER_HAS_ACTIVE_RUNS: 'desktop.error.providerHasActiveRuns',
    PROVIDER_ID_CONFLICT: 'desktop.providers.identifierConflict',
    PROVIDER_LOGIN_CANCELLED: 'desktop.error.providerLoginCancelled',
    PROVIDER_UNAVAILABLE: 'desktop.error.providerUnavailable',
    RPC_PAYLOAD_TOO_LARGE: 'desktop.error.rpcPayloadTooLarge',
    RUNTIME_PROTOCOL_ERROR: 'desktop.error.runtimeProtocol',
    RUNTIME_RECONNECTING: 'desktop.error.runtimeReconnecting',
    RUNTIME_UNAVAILABLE: 'desktop.error.runtimeUnavailable',
    CURSOR_EXPIRED: 'desktop.search.unavailable',
    VALIDATION_FAILED: 'desktop.error.validation',
  } as const
  return translateBuddy(language, keys[parsed.code])
}
