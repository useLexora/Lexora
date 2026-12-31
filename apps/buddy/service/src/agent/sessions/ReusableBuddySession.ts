import type { AgentSession, AgentSessionEvent, CompactionResult } from '@earendil-works/pi-coding-agent'
import type { BuddyServiceTier, BuddyThinkingLevel } from '../../../../shared/conversation/modelSelection'
import type { ExecutionMailboxMessage, ExecutionMailboxReceipt } from '../../../../shared/executions/executionApi'
import type { BuddyPermissionSettings } from '../../../../shared/permissions/permissionMode'
import type { LocalCacheWarmingStatus } from '../../../../shared/runs/conversationStatusApi'
import type { ToolExecutionPhaseChange } from '../../../../shared/runs/toolExecutionPhase'
import type { SkillReference } from '../../../../shared/skills/skillApi'
import type { BuddyExecutionIdentity } from '../../buddies/BuddyExecutionDefinition'
import type { BuddyInputReferenceV1 } from '../context/BuddyInputReference'
import type { BuddyContextUsageBreakdown, BuddyEstimatedContextUsage } from '../context/contextUsageBreakdown'

export interface BuddySessionModelSelection {
  provider: string
  model: string
  contextWindow: number | null
  maxTokens: number | null
  thinkingLevel?: BuddyThinkingLevel
  serviceTier?: BuddyServiceTier | null
}

export type BuddySessionShutdownReason = 'evict' | 'invalidate' | 'quit' | 'resource-change'

export interface BuddySessionEventSource {
  getToolLabel?: (name: string) => string | undefined
  getContextUsageEstimate?: () => BuddyEstimatedContextUsage | null
  getContextUsageBreakdown?: (
    totalTokens: number,
  ) => BuddyContextUsageBreakdown | null | Promise<BuddyContextUsageBreakdown | null>
  subscribe: (listener: (event: AgentSessionEvent) => void) => () => void
}

export interface ReusableBuddySession extends BuddySessionEventSource {
  refreshModelSelection?: () => void
  updatePermissionSettings?: (settings: BuddyPermissionSettings) => void
  getModelUsage?: () => { providerId: string, modelId: string } | null
  getCacheWarmingStatus?: () => LocalCacheWarmingStatus
  getInputContext?: (target?: { conversationId: string, branchId: string }) => { messages: AgentSession['messages'], requiredInputIds?: ReadonlySet<string> }
  steer?: (prepare: () => BuddyInputReferenceV1, skills?: readonly SkillReference[]) => boolean
  followUp?: (prepare: () => BuddyInputReferenceV1, skills?: readonly SkillReference[]) => boolean
  hasPendingInput: () => boolean
  hasPendingSteering: () => boolean
  resumeInput: () => Promise<void>
  abort: () => Promise<void>
  abortCompaction: () => void
  reclaim?: () => void
  activateTurn: (input: BuddySessionTurnContext) => Promise<() => void | Promise<void | 'degraded'>>
  readInternalMessageReceipts: (messages: readonly ExecutionMailboxMessage[]) => Promise<readonly ExecutionMailboxReceipt[]>
  appendInternalMessages: (messages: readonly ExecutionMailboxMessage[]) => Promise<readonly ExecutionMailboxReceipt[]>
  resumeInternal: (receipts: readonly ExecutionMailboxReceipt[]) => Promise<void>
  finishTurn: () => Promise<void>
  canCompact: () => boolean
  compact: (customInstructions?: string) => Promise<CompactionResult>
  prompt: (text: string, options?: {
    expandPromptTemplates?: boolean
    inputReference?: BuddyInputReferenceV1
    source?: 'rpc'
  }) => Promise<void>
  shutdown: (reason: BuddySessionShutdownReason) => Promise<void>
  waitForIdle: () => Promise<void>
}

export interface BuddySessionTurnContext extends BuddySessionModelSelection {
  actorIdentity?: BuddyExecutionIdentity
  branchId?: string
  generation: number
  deferQueuedInputs?: boolean
  flushProjectedEvents: () => Promise<void>
  onToolExecutionPhase?: (event: ToolExecutionPhaseChange) => void
  onToolExecutionAuthorized: (event: {
    arguments: unknown
    toolCallId: string
    toolName: string
  }) => Promise<void>
  onToolExecutionDenied: (event: {
    denialCode: string
    toolCallId: string
    toolName: string
  }) => Promise<void>
  runId: string
  signal: AbortSignal
}
