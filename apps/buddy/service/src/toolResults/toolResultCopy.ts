import type { ToolCallEvent } from '@earendil-works/pi-coding-agent'
import type { Static } from 'typebox'
import type { BuddyCapabilityContext } from '../agent/extensions/BuddyCapability'
import type { BuddyToolClassification } from '../approvals/toolClassification'
import type { SessionToolResults } from './SessionToolResults'
import { defineTool } from '@earendil-works/pi-coding-agent'
import { Check } from 'typebox/value'
import { linuxWorkspaceKey } from '../../../shared/spaces/linuxWorkspace'
import { createToolClassificationFailure } from '../approvals/toolClassification'
import { RESULT_TOOLS, resultCopyParameters, toolResultError, workspaceCopyFailure, workspaceCopyReceipt } from './toolResultContract'

type CopyInput = Static<typeof resultCopyParameters>

export function createToolResultCopy(context: BuddyCapabilityContext, results: SessionToolResults) {
  const { linuxWorkspace, linuxSessionWorkspace: workspace, assertExecutionPermit, signal: lifetime } = context
  if (!linuxWorkspace || !workspace?.writeBytes || !workspace.classify || !assertExecutionPermit || context.sessionMode !== 'interactive')
    return null

  const tool = RESULT_TOOLS.copy
  const writable = () => context.executionProfile === 'workspace_write' || context.executionProfile === 'full_access'
  const assertCurrent = (resultId: string, signal: AbortSignal) => {
    signal.throwIfAborted()
    lifetime.throwIfAborted()
    if (!writable())
      throw new Error('READ_ONLY_PROFILE')
    return results.describe(resultId)
  }
  const prepare = async ({ resultId, path }: CopyInput, signal: AbortSignal) => {
    const reference = assertCurrent(resultId, signal)
    if (path.endsWith('/') || path.endsWith('/.') || path === '.')
      throw new Error('INVALID_PATH')
    const destination = async (signal: AbortSignal) => {
      const current = await workspace.classify(path, 'create')
      assertCurrent(resultId, signal)
      if (!current.grantId || (current.zone !== 'workspace' && current.zone !== 'granted'))
        throw new Error('DIRECTORY_NOT_AUTHORIZED')
      if (current.isDirectory || current.isFile)
        throw new Error('EEXIST')
      return current
    }
    const target = await destination(signal)
    return {
      path,
      target,
      reference,
      async validate(signal: AbortSignal) {
        const current = await destination(signal)
        if (current.canonicalPath !== target.canonicalPath || current.grantId !== target.grantId)
          throw new Error('DIRECTORY_GRANT_CHANGED')
      },
    }
  }
  const pending = new Map<string, Awaited<ReturnType<typeof prepare>>>()
  return {
    available: writable,
    release: (id: string) => pending.delete(id),
    clear: () => pending.clear(),
    async classify(event: ToolCallEvent, signal: AbortSignal): Promise<BuddyToolClassification> {
      pending.delete(event.toolCallId)
      if (!Check(resultCopyParameters, event.input))
        throw new Error('VALIDATION_FAILED')
      const prepared = await prepare(event.input, signal)
      pending.set(event.toolCallId, prepared)
      const { path, reference, target } = prepared
      return {
        access: 'write',
        paths: [{ mode: 'create', path }],
        forceAsk: true,
        approval: {
          summary: `Copy temporary ${reference.kind} tool result (${reference.sizeBytes} bytes) to the Linux workspace`,
          reuse: { operation: [tool.name, linuxWorkspaceKey(linuxWorkspace), target.grantId, target.canonicalPath, context.conversationId, reference.resultId] },
        },
        async validateBeforeExecution() {
          try {
            await prepared.validate(signal)
            return null
          }
          catch (error) {
            signal.throwIfAborted()
            return createToolClassificationFailure(toolResultError(error))
          }
        },
      }
    },
    tool: defineTool({
      ...tool,
      label: 'Copy tool result to Linux workspace',
      description: 'Only on explicit user request, copy the original bytes of one temporary tool result to a new file in the authorized Linux workspace. Requires write access. No overwrite, host file paths, or automatic transfer.',
      promptGuidelines: ['Use lexora_result_read to inspect a result; do not copy it merely to read it. The source must be a resultId returned to this role on this session branch. An unavailable or expired result is not a request to rerun its producer.'],
      parameters: resultCopyParameters,
      outputSchema: workspaceCopyReceipt,
      async execute(toolCallId, input, signal) {
        const prepared = pending.get(toolCallId)
        pending.delete(toolCallId)
        const active = signal ? AbortSignal.any([lifetime, signal]) : lifetime
        try {
          active.throwIfAborted()
          if (!Check(resultCopyParameters, input) || !prepared || prepared.path !== input.path || prepared.reference.resultId !== input.resultId)
            throw new Error('TOOL_AUTHORIZATION_UNAVAILABLE')
          assertCurrent(input.resultId, active)
          assertExecutionPermit(toolCallId, tool.name, input)
          await prepared.validate(active)
          assertCurrent(input.resultId, active)
          assertExecutionPermit(toolCallId, tool.name, input)
          const bytes = results.bytes(input.resultId)
          const path = prepared.target.canonicalPath
          await workspace.writeBytes(path, bytes, active)
          const receipt = { path, sizeBytes: bytes.byteLength }
          return { content: [{ type: 'text', text: JSON.stringify(receipt) }], structuredContent: receipt, details: {} }
        }
        catch (error) {
          throw workspaceCopyFailure(error, active)
        }
      },
    }),
  }
}
