import { WORKSPACE_FAILURES } from '../spaces/linuxWorkspaceFailure'

const INPUT_RESOURCE_ERROR_CODES = [
  'ATTACHMENT_INVALID',
  'ATTACHMENT_NOT_FOUND',
  'ATTACHMENT_TOO_LARGE',
  'ATTACHMENT_UNSUPPORTED',
  'SKILL_CHANGED',
  'SKILL_INVALID',
  'SKILL_NOT_FOUND',
  'SKILL_TOO_LARGE',
] as const

export const STABLE_RUN_ERROR_CODES = [
  ...INPUT_RESOURCE_ERROR_CODES,
  ...WORKSPACE_FAILURES,
  'AGENT_RUN_FAILED',
  'APPROVAL_REQUIRED',
  'AUTHENTICATION_REQUIRED',
  'AUTOMATION_RUN_TIMEOUT',
  'BUDDY_CONFLICT',
  'BUDDY_DELETED',
  'BUDDY_DISABLED',
  'BUDDY_EXTENSION_LOAD_FAILED',
  'BUDDY_NOT_ACTOR',
  'BUDDY_NOT_FOUND',
  'BUDDY_NOT_MEMBER',
  'COMMAND_RESULT_UNKNOWN',
  'COMPACTION_FAILED',
  'CONTEXT_COMPACTION_NOT_NEEDED',
  'CREDENTIAL_STORE_FAILURE',
  'CREDENTIAL_STORE_UNAVAILABLE',
  'DIRECTORY_NOT_AUTHORIZED',
  'MODEL_INPUT_UNSUPPORTED',
  'MODEL_INPUT_TOO_LARGE',
  'PATH_OUTSIDE_GRANTED_DIRECTORY',
  'PROVIDER_UNAVAILABLE',
  'SESSION_BINDING_INVALID',
  'SESSION_BINDING_MISMATCH',
  'SESSION_STORAGE_UNAVAILABLE',
  'SPACE_UNAVAILABLE',
  'UNTRUSTED_EXTENSION_LOADED',
] as const

export type InputResourceErrorCode = typeof INPUT_RESOURCE_ERROR_CODES[number]
export type StableRunErrorCode = typeof STABLE_RUN_ERROR_CODES[number]

export type BuddyAgentRunErrorCode
  = | StableRunErrorCode
    | 'CONVERSATION_BINDING_MISMATCH'
    | 'RUN_INPUT_NOT_FOUND'
    | 'RUN_NOT_FOUND'
    | 'RUN_STATE_MISMATCH'
    | 'VALIDATION_FAILED'

const STABLE_RUN_ERROR_CODE_SET: ReadonlySet<string> = new Set(STABLE_RUN_ERROR_CODES)

export class BuddyAgentRunError extends Error {
  readonly code: BuddyAgentRunErrorCode

  constructor(code: BuddyAgentRunErrorCode) {
    super('Lexora Buddy could not complete the requested run')
    this.name = 'BuddyAgentRunError'
    this.code = code
  }
}

export function isInputResourceErrorCode(value: string): value is InputResourceErrorCode {
  return (INPUT_RESOURCE_ERROR_CODES as readonly string[]).includes(value)
}

export function isStableRunErrorCode(value: unknown): value is StableRunErrorCode {
  return typeof value === 'string' && STABLE_RUN_ERROR_CODE_SET.has(value)
}

export function readStableRunErrorCode(error: unknown): StableRunErrorCode {
  if (!error || typeof error !== 'object' || !('code' in error))
    return 'AGENT_RUN_FAILED'
  const code = (error as { code?: unknown }).code
  return isStableRunErrorCode(code)
    ? code
    : 'AGENT_RUN_FAILED'
}
