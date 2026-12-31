import type { z } from 'zod'
import type { RuntimeRequestContract } from '../../../shared/runtime/apiContract'
import type { RuntimeRequestHandler } from '../../../shared/runtime/rpcPeer'

export interface RuntimeRequestRegistrar {
  onRequest: (method: string, handler: RuntimeRequestHandler) => () => void
}

export interface RuntimeRpcRegistrar extends RuntimeRequestRegistrar {
  onNotification: (listener: (method: string, params: unknown) => void) => () => void
}

export function registerRuntimeRequest<Contract extends RuntimeRequestContract, Result>(
  rpc: RuntimeRequestRegistrar,
  contract: Contract,
  handler: (input: z.output<Contract['input']>, signal?: AbortSignal) => Result,
): () => void {
  return rpc.onRequest(contract.method, (params, signal) => handler(parse(contract.input, params) as z.output<Contract['input']>, signal))
}

export type BuddyServiceErrorCode
  = | 'RUNTIME_UNAVAILABLE'
    | 'BUDDY_NOT_FOUND'
    | 'BUDDY_CONFLICT'
    | 'BUDDY_DELETED'
    | 'BUDDY_DISABLED'
    | 'BUDDY_NOT_ACTOR'
    | 'BUDDY_NOT_MEMBER'
    | 'BUDDY_LEADER_PROTECTED'
    | 'BUDDY_GALLERY_FULL'
    | 'BUDDY_INVALID_NPC_BINDING'
    | 'BUDDY_CAPABILITY_UNAVAILABLE'
    | 'BUDDY_MANAGED_PROTECTED'
    | 'BUDDY_BUILTIN_PROTECTED'
    | 'BUDDY_DEFAULT_PROTECTED'
    | 'BUDDY_RESET_UNAVAILABLE'
    | 'DRAFT_CONFLICT'
    | 'INPUT_DELIVERY_TARGET_UNAVAILABLE'
    | 'INPUT_DELIVERY_INCOMPATIBLE'
    | 'CONVERSATION_BUSY'
    | 'CONVERSATION_QUEUE_NOT_EMPTY'
    | 'CONVERSATION_SPACE_CONFLICT'
    | 'MUTATION_RESOURCE_UNSAFE'
    | 'DIRECTORY_NOT_AUTHORIZED'
    | 'WSL_WORKSPACE_USER_CHANGED'
    | 'WSL_RUNTIME_UNAVAILABLE'
    | 'SSH_HOST_DISABLED'
    | 'SSH_IDENTITY_CHANGED'
    | 'SSH_RUNTIME_UNAVAILABLE'
    | 'MODEL_INPUT_UNSUPPORTED'
    | 'MODEL_INPUT_TOO_LARGE'
    | 'FILE_NOT_FOUND'
    | 'RESOURCE_UNAVAILABLE'
    | 'SPACE_UNAVAILABLE'
    | 'VALIDATION_FAILED'

export class BuddyServiceError extends Error {
  readonly code: BuddyServiceErrorCode

  constructor(code: BuddyServiceErrorCode) {
    super('Lexora Buddy runtime request failed')
    this.name = 'BuddyServiceError'
    this.code = code
  }
}

export function ok() {
  return { ok: true as const }
}

export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success)
    throw new BuddyServiceError('VALIDATION_FAILED')
  return result.data
}
