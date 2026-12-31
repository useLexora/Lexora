import type { ToolCall } from '@earendil-works/pi-ai'
import type { ExtensionAPI, ToolCallEvent, ToolCallEventResult } from '@earendil-works/pi-coding-agent'
import type { BuddyToolClassificationResult } from '../../approvals/toolClassification'
import type { ToolAuthorizationService } from '../../permissions/ToolAuthorizationService'
import type { BuddyExtensionRunContext } from './BuddyExtensionRunContext'
import type { BuddyInProcessExtension } from './BuddyInProcessExtension'
import { isDeepStrictEqual } from 'node:util'
import { isToolClassificationFailure } from '../../approvals/toolClassification'
import { browserPolicyBlock } from '../../browser/browserToolFailure'
import { readToolCallBlockReason } from '../../permissions/permissionContract'
import { webPolicyBlock } from '../../web/webGuidance'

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
      installRepeatedFailureHint(pi, options.getRunContext)
      pi.on('tool_call', async (event) => {
        try {
          const run = options.getRunContext()
          if (!run)
            return block('RUN_CONTEXT_UNAVAILABLE')
          const signal = event.signal ? AbortSignal.any([run.signal, event.signal]) : run.signal
          signal.throwIfAborted()
          const scopeDenial = options.authorization.getToolScopeDenial(event.toolName)
          if (scopeDenial) {
            await run.onToolExecutionDenied?.({ denialCode: scopeDenial, toolCallId: event.toolCallId, toolName: event.toolName })
            return block(scopeDenial)
          }
          const classification = await options.classifyTool?.(event, event.signal ? { ...run, signal } : run)
          signal.throwIfAborted()
          const reason = classification && isToolClassificationFailure(classification)
            ? classification.reason
            : await options.authorization.authorize(event, run, classification ?? {}, { signal })
          if (reason) {
            await run.onToolExecutionDenied?.({ denialCode: reason, toolCallId: event.toolCallId, toolName: event.toolName })
            return block(browserPolicyBlock(event.toolName, reason) ?? webPolicyBlock(event.toolName, reason) ?? reason)
          }
          signal.throwIfAborted()
          await run.onToolExecutionAuthorized({
            arguments: event.input,
            toolCallId: event.toolCallId,
            toolName: event.toolName,
          })
        }
        catch (error) {
          return block(readToolCallBlockReason(error) ?? 'TOOL_POLICY_FAILED')
        }
      })
    },
  }
}

function installRepeatedFailureHint(pi: ExtensionAPI, getRunContext: CreateToolPolicyExtensionOptions['getRunContext']) {
  const threshold = 3
  let pending: ToolCall | undefined
  let streak: { run: BuddyExtensionRunContext, failure: unknown, count: number, notified: boolean } | undefined
  function reset() {
    pending = undefined
    streak = undefined
  }

  pi.on('agent_end', reset)
  pi.on('session_shutdown', reset)
  // Final messages include validation failures and denials, unlike tool_result. A batch has no feedback between calls.
  pi.on('message_end', ({ message }) => {
    if (message.role === 'system')
      return
    if (message.role === 'assistant') {
      const calls = message.content.filter(block => block.type === 'toolCall')
      if (calls.length !== 1 || calls[0]?.argumentsError)
        return reset()
      pending = calls[0]
      return
    }
    const call = pending
    pending = undefined
    if (message.role !== 'toolResult' || !message.isError || !call || call.id !== message.toolCallId || call.name !== message.toolName)
      return reset()
    const run = getRunContext()
    if (!run || run.signal.aborted)
      return reset()
    const failure = { name: call.name, namespace: call.namespace, input: call.arguments, content: message.content }
    if (streak?.run !== run || !isDeepStrictEqual(streak.failure, failure))
      streak = { run, failure, count: 1, notified: false }
    else if (streak.count < threshold)
      streak.count++
  })
  pi.on('context_with_system', ({ messages }) => {
    if (streak?.count !== threshold || streak.notified)
      return
    if (streak.run !== getRunContext() || streak.run.signal.aborted)
      return reset()
    streak.notified = true
    // Pi supplies a request-only clone here. Keep both the tool result and the journal untouched.
    messages.push({
      role: 'system',
      content: 'The same tool and input failed identically three times. Reuse known results, check current state or change approach. Do not retry blindly or bypass a denial. Continue independent work.',
      timestamp: messages.at(-1)?.timestamp ?? 0,
    })
    return { messages }
  })
}

function block(reason: string): ToolCallEventResult {
  return { block: true, reason, terminate: false }
}
