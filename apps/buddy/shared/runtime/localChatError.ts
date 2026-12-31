import { z } from 'zod'

const errorCode = z.enum([
  'APPROVAL_REQUIRED',
  'ATTACHMENT_LIMIT_EXCEEDED',
  'ATTACHMENT_NOT_FOUND',
  'ATTACHMENT_UNSUPPORTED',
  'ATTACHMENT_TOO_LARGE',
  'ATTACHMENT_INVALID',
  'ATTACHMENT_IMPORT_FAILED',
  'AUTOMATION_CONFLICT',
  'AUTOMATION_INVALID_SCHEDULE',
  'AUTOMATION_NOT_FOUND',
  'AUTHENTICATION_REQUIRED',
  'CONNECTOR_UNAVAILABLE',
  'MCP_NAMESPACE_CONFLICT',
  'MCP_NAMESPACE_IMMUTABLE',
  'CREDENTIAL_STORE_FAILURE',
  'CREDENTIAL_STORE_UNAVAILABLE',
  'DIRECTORY_NOT_AUTHORIZED',
  'WORKSPACE_CONNECTION_FAILED',
  'WORKSPACE_HOST_DISABLED',
  'WORKSPACE_IDENTITY_CHANGED',
  'WORKSPACE_DIRECTORY_UNAVAILABLE',
  'WORKSPACE_RUNTIME_UNAVAILABLE',
  'BUDDY_NOT_FOUND',
  'BUDDY_CONFLICT',
  'BUDDY_DELETED',
  'BUDDY_DISABLED',
  'BUDDY_NOT_ACTOR',
  'BUDDY_NOT_MEMBER',
  'BUDDY_LEADER_PROTECTED',
  'BUDDY_GALLERY_FULL',
  'BUDDY_INVALID_NPC_BINDING',
  'BUDDY_CAPABILITY_UNAVAILABLE',
  'MCP_MANAGED_READ_ONLY',
  'MCP_AUTHENTICATION_REQUIRED',
  'MCP_CONNECTOR_DISABLED',
  'MCP_CONNECTOR_CHANGED',
  'MCP_EXECUTION_CONFIRMATION_REQUIRED',
  'BUDDY_MANAGED_PROTECTED',
  'BUDDY_BUILTIN_PROTECTED',
  'BUDDY_DEFAULT_PROTECTED',
  'BUDDY_RESET_UNAVAILABLE',
  'COMMAND_NOT_ACCEPTED',
  'COMMAND_RESULT_UNKNOWN',
  'SOURCE_CHANGED',
  'QUEUE_CHANGED',
  'REVIEW_CHANGED',
  'APPROVAL_ALREADY_RESOLVED',
  'OBJECT_DELETED',
  'DRAFT_CONFLICT',
  'INPUT_DELIVERY_TARGET_UNAVAILABLE',
  'INPUT_DELIVERY_INCOMPATIBLE',
  'CONVERSATION_BUSY',
  'CONVERSATION_QUEUE_NOT_EMPTY',
  'CONVERSATION_SPACE_CONFLICT',
  'EVENT_LOG_CORRUPTED',
  'MUTATION_RESOURCE_UNSAFE',
  'FILE_CONFLICT',
  'FILE_RECOVERY_REQUIRED',
  'FILE_OPERATION_CANCELLED',
  'FILE_PERMISSION_REVOKED',
  'FILE_NOT_FOUND',
  'FILE_ACCESS_DENIED',
  'FILE_TOO_LARGE',
  'FILE_CHANGED',
  'FILE_READ_FAILED',
  'FILE_UNSUPPORTED',
  'FILE_ENGINE_INTERRUPTED',
  'LOCAL_CHAT_OPERATION_FAILED',
  'MODEL_SYNC_FAILED',
  'MODEL_SYNC_UNSUPPORTED',
  'MODEL_INPUT_UNSUPPORTED',
  'MODEL_INPUT_TOO_LARGE',
  'PATH_NOT_FOUND',
  'PATH_OUTSIDE_GRANTED_DIRECTORY',
  'RESOURCE_UNAVAILABLE',
  'SKILL_NOT_FOUND',
  'SKILL_CHANGED',
  'SKILL_INVALID',
  'SKILL_TOO_LARGE',
  'SKILL_BUSY',
  'SKILL_READ_ONLY',
  'SKILL_INSTALL_FAILED',
  'SKILL_SOURCE_UNAVAILABLE',
  'SKILL_PREVIEW_EXPIRED',
  'SKILL_NAME_COLLISION',
  'SPACE_HAS_ACTIVE_RUNS',
  'SPACE_UNAVAILABLE',
  'PROVIDER_HAS_ACTIVE_RUNS',
  'PROVIDER_ID_CONFLICT',
  'PROVIDER_LOGIN_CANCELLED',
  'PROVIDER_UNAVAILABLE',
  'RPC_PAYLOAD_TOO_LARGE',
  'RUNTIME_PROTOCOL_ERROR',
  'RUNTIME_RECONNECTING',
  'RUNTIME_UNAVAILABLE',
  'CURSOR_EXPIRED',
  'VALIDATION_FAILED',
])
export type LocalChatErrorCode = z.infer<typeof errorCode>

const commandDisposition = z.enum(['not_applied', 'indeterminate'])
const recoveryIdSchema = z.string().regex(/^[a-f0-9]{64}$/)
const publicErrorSchema = z.object({
  code: errorCode,
  retryable: z.boolean(),
  disposition: commandDisposition.optional(),
  recoveryId: recoveryIdSchema.optional(),
})
export type LocalChatPublicError = z.infer<typeof publicErrorSchema>

export class LocalChatCommandError extends Error {
  readonly code: LocalChatErrorCode
  readonly disposition: z.infer<typeof commandDisposition>
  readonly recoveryId?: string

  constructor(code: string | undefined, disposition: z.infer<typeof commandDisposition>, recoveryId?: string) {
    const publicCode = isLocalChatErrorCode(code) ? code : 'LOCAL_CHAT_OPERATION_FAILED'
    super(publicCode)
    this.code = publicCode
    this.disposition = disposition
    this.recoveryId = recoveryId
  }
}

const marker = 'LEXORA_LOCAL_CHAT_ERROR:'

export function formatLocalChatPublicError({ code, retryable, disposition, recoveryId }: LocalChatPublicError): string {
  if (!disposition && !recoveryId)
    return `${marker}${code}:${retryable ? '1' : '0'}`
  return marker + JSON.stringify({ code, retryable, disposition, recoveryId: recoveryIdSchema.safeParse(recoveryId).data })
}

export function parseLocalChatPublicError(message: string): LocalChatPublicError | null {
  const index = message.indexOf(marker)
  if (index < 0)
    return null
  const payload = message.slice(index + marker.length)
  if (payload.startsWith('{')) {
    try {
      return publicErrorSchema.safeParse(JSON.parse(payload)).data ?? null
    }
    catch {
      return null
    }
  }
  const match = /^([A-Z0-9_]+):(0|1)/.exec(payload)
  return match && isLocalChatErrorCode(match[1]) ? { code: match[1], retryable: match[2] === '1' } : null
}

export function isLocalChatErrorCode(value: string | undefined): value is LocalChatErrorCode {
  return value !== undefined && Object.hasOwn(errorCode.enum, value)
}

export function readLocalChatErrorCode(error: unknown): LocalChatErrorCode | null {
  const seen = new Set<object>()
  while (isRecord(error) && !seen.has(error)) {
    seen.add(error)
    if (typeof error.code === 'string' && isLocalChatErrorCode(error.code))
      return error.code
    const data = isRecord(error.data) ? error.data : null
    if (typeof data?.code === 'string' && isLocalChatErrorCode(data.code))
      return data.code
    error = error.cause
  }
  return null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
