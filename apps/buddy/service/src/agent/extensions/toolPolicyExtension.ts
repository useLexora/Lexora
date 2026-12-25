import type { BuddyToolClassificationResult } from '../../approvals/toolClassification'
import type { ToolAuthorizationService } from '../../permissions/ToolAuthorizationService'
import type { ToolBatchFailure, ToolCallEvent, ToolCallEventResult } from '../contracts/session'
import type { BuddyExtensionRunContext } from './BuddyExtensionRunContext'
import type { BuddyInProcessExtension } from './BuddyInProcessExtension'
import { isToolClassificationFailure } from '../../approvals/toolClassification'
import { readToolCallBlockReason } from '../../permissions/permissionContract'

export interface CreateToolPolicyExtensionOptions {
  authorization: ToolAuthorizationService
  classifyTool?: (
    event: ToolCallEvent,
    run: BuddyExtensionRunContext,
  ) => BuddyToolClassificationResult | null | undefined | Promise<BuddyToolClassificationResult | null | undefined>
  getRunContext: () => BuddyExtensionRunContext | null
}

export function createToolPolicyExtension(options: CreateToolPolicyExtensionOptions): BuddyInProcessExtension {
  return {
    name: 'lexora-tool-policy',
    factory(pi) {
      pi.on('tool_call', async (event) => {
        let run: BuddyExtensionRunContext | null = null
        let reason: string | null
        try {
          run = options.getRunContext()
          if (!run)
            return stopBatch('RUN_CONTEXT_UNAVAILABLE')
          const signal = event.signal ? AbortSignal.any([run.signal, event.signal]) : run.signal
          signal.throwIfAborted()
          reason = options.authorization.getToolScopeDenial(event.toolName)
          if (!reason) {
            const classification = await options.classifyTool?.(event, event.signal ? { ...run, signal } : run)
            signal.throwIfAborted()
            reason = classification && isToolClassificationFailure(classification)
              ? classification.reason
              : await options.authorization.authorize(event, run, classification ?? {}, { signal })
            signal.throwIfAborted()
          }
        }
        catch (error) {
          const denial = readToolCallBlockReason(error)
          if (run?.signal.aborted || event.signal?.aborted)
            return block(denial ?? 'Operation aborted')
          return denial ? block(denial) : stopBatch('TOOL_POLICY_FAILED')
        }
        // A failed record is never an ordinary refusal, even if its exception
        // also carries a toolCallBlockReason.
        try {
          if (reason) {
            await run.onToolExecutionDenied?.({ denialCode: reason, toolCallId: event.toolCallId, toolName: event.toolName })
            return block(reason)
          }
          await run.onToolExecutionAuthorized({
            arguments: event.input,
            toolCallId: event.toolCallId,
            toolName: event.toolName,
          })
        }
        catch {
          options.authorization.releaseExecutionPermit(event, run)
          return stopBatch('TOOL_AUTHORIZATION_RECORD_FAILED')
        }
      })
    },
  }
}

function block(reason: string): ToolCallEventResult {
  return { block: true, reason, terminate: false }
}

function stopBatch(reason: ToolBatchFailure): ToolCallEventResult {
  return { block: true, reason, terminate: false, batchFailure: reason }
}
