import type { ToolCallEvent } from '@earendil-works/pi-coding-agent'
import type { Static } from 'typebox'
import type { BuddyCapabilityContext } from '../agent/extensions/BuddyCapability'
import type { BuddyToolClassification } from '../approvals/toolClassification'
import type { ReferenceSnapshotAccess } from './ReferenceSnapshotAccess'
import { defineTool } from '@earendil-works/pi-coding-agent'
import { Check } from 'typebox/value'
import { linuxWorkspaceKey } from '../../../shared/spaces/linuxWorkspace'
import { createToolClassificationFailure } from '../approvals/toolClassification'
import { toolResultError, workspaceCopyFailure, workspaceCopyReceipt } from '../toolResults/toolResultContract'
import { REFERENCE_TOOLS, referenceMaterializeParameters } from './referenceSnapshotToolContract'

export type ReferenceMaterializationOptions = Partial<Pick<BuddyCapabilityContext, 'executionProfile' | 'linuxSessionWorkspace' | 'assertExecutionPermit'>>
type MaterializeInput = Static<typeof referenceMaterializeParameters>

export function createReferenceMaterialization(access: ReferenceSnapshotAccess, options: ReferenceMaterializationOptions) {
  const { linuxWorkspace, conversationId, attachments, signal: lifetime } = access.options
  const { linuxSessionWorkspace: workspace, assertExecutionPermit } = options
  const prepareDelivery = attachments?.prepareSnapshotDelivery?.bind(attachments)
  if (!linuxWorkspace || !workspace?.writeBytes || !workspace.classify || !assertExecutionPermit || !prepareDelivery)
    return null

  const tool = REFERENCE_TOOLS.materialize
  const writable = () => options.executionProfile === 'workspace_write' || options.executionProfile === 'full_access'
  const prepare = async (input: MaterializeInput, signal: AbortSignal) => {
    if (!writable())
      throw new Error('READ_ONLY_PROFILE')
    const attachment = access.bindAttachment(input, signal)
    const path = input.path
    if (path.endsWith('/') || path.endsWith('/.') || path === '.')
      throw new Error('INVALID_PATH')
    const destination = async (signal: AbortSignal) => {
      const target = await workspace.classify(path, 'create')
      attachment.assertCurrent(signal)
      if (!writable())
        throw new Error('READ_ONLY_PROFILE')
      if (!target.grantId || (target.zone !== 'workspace' && target.zone !== 'granted'))
        throw new Error('DIRECTORY_NOT_AUTHORIZED')
      if (target.isDirectory || target.isFile)
        throw new Error('EEXIST')
      return target
    }
    const initial = await destination(signal)
    const delivery = await prepareDelivery(attachment.attachmentId, conversationId, signal)
    attachment.assertCurrent(signal)
    return {
      delivery,
      attachment,
      path,
      target: initial,
      async validate(signal: AbortSignal) {
        const current = await destination(signal)
        if (current.canonicalPath !== initial.canonicalPath || current.grantId !== initial.grantId)
          throw new Error('DIRECTORY_GRANT_CHANGED')
      },
    }
  }
  const pending = new Map<string, Awaited<ReturnType<typeof prepare>>>()
  return {
    available: () => writable() && access.available('attachment'),
    release: (id: string) => pending.delete(id),
    clear: () => pending.clear(),
    async classify(event: ToolCallEvent, signal: AbortSignal): Promise<BuddyToolClassification> {
      pending.delete(event.toolCallId)
      if (!Check(referenceMaterializeParameters, event.input))
        throw new Error('VALIDATION_FAILED')
      const prepared = await prepare(event.input, signal)
      pending.set(event.toolCallId, prepared)
      const { attachment, target } = prepared
      return {
        access: 'write',
        paths: [{ mode: 'create', path: prepared.path }],
        forceAsk: true,
        approval: {
          summary: `Copy saved attachment ${attachment.name} (${attachment.sizeBytes} bytes) to the Linux workspace`,
          reuse: { operation: [tool.name, linuxWorkspaceKey(linuxWorkspace), target.grantId, target.canonicalPath, conversationId, attachment.sourceMessageId, attachment.referenceId, attachment.attachmentId, prepared.delivery.sha256] },
        },
        async validateBeforeExecution() {
          try {
            await prepared.validate(signal)
            return null
          }
          catch (error) {
            signal.throwIfAborted()
            return createToolClassificationFailure(materializationError(error))
          }
        },
      }
    },
    tool: defineTool({
      ...tool,
      label: 'Copy saved attachment to Linux workspace',
      description: 'Only on an explicit user request, copy one saved attachment (including file_only binary data) from this task branch to a new file in the authorized Linux workspace. Requires write access. No overwrite or live file access.',
      promptGuidelines: ['Never transfer an attachment automatically or merely to inspect it. Use sourceMessageId and referenceId from snapshotReference, snapshotRead or an attachment entry in lexora_reference_list. Do not use an attachmentId, desktop path or a referenced task as the source. The copy is independent of the saved original.'],
      parameters: referenceMaterializeParameters,
      outputSchema: workspaceCopyReceipt,
      async execute(toolCallId, input, signal) {
        const prepared = pending.get(toolCallId)
        pending.delete(toolCallId)
        const active = signal ? AbortSignal.any([signal, lifetime]) : lifetime
        try {
          active.throwIfAborted()
          if (!Check(referenceMaterializeParameters, input) || !prepared || input.path !== prepared.path || input.referenceId !== prepared.attachment.referenceId || input.sourceMessageId !== prepared.attachment.sourceMessageId)
            throw new Error('TOOL_AUTHORIZATION_UNAVAILABLE')
          if (!writable())
            throw new Error('READ_ONLY_PROFILE')
          assertExecutionPermit(toolCallId, tool.name, input)
          prepared.attachment.assertCurrent(active)
          const bytes = await prepared.delivery.read(active)
          if (bytes.byteLength !== prepared.attachment.sizeBytes)
            throw new Error('ATTACHMENT_INVALID')
          await prepared.validate(active)
          prepared.attachment.assertCurrent(active)
          assertExecutionPermit(toolCallId, tool.name, input)
          const path = prepared.target.canonicalPath
          await workspace.writeBytes(path, bytes, active)
          const receipt = { path, sizeBytes: bytes.byteLength }
          return { content: [{ type: 'text', text: JSON.stringify(receipt) }], structuredContent: receipt, details: {} }
        }
        catch (error) {
          throw workspaceCopyFailure(error, active, 'REFERENCE_MATERIALIZATION_FAILED')
        }
      },
    }),
  }
}

export function materializationError(error: unknown) {
  return toolResultError(error, 'REFERENCE_MATERIALIZATION_FAILED')
}
