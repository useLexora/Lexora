import type { ToolCallEvent, ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { Static } from 'typebox'
import type { BuddyCapabilityContext } from '../agent/extensions/BuddyCapability'
import type { BuddyToolClassification } from '../approvals/toolClassification'
import type { ReferenceSnapshotAccess } from './ReferenceSnapshotAccess'
import { Check } from 'typebox/value'
import { linuxWorkspaceKey } from '../../../shared/spaces/linuxWorkspace'
import { createToolClassificationFailure } from '../approvals/toolClassification'
import { prepareDesktopDelivery } from '../attachments/desktopReference'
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
    if (attachment.desktop && !workspace.writeStream)
      throw new Error('BUDDY_CAPABILITY_UNAVAILABLE')
    const delivery = attachment.desktop
      ? await prepareDesktopDelivery(attachment.desktop, signal, () => attachment.assertCurrent(signal))
      : await prepareDelivery(attachment.attachmentId!, conversationId, signal)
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
          summary: `Copy ${attachment.desktop ? 'desktop file' : 'saved attachment'} ${attachment.name} (${attachment.sizeBytes} bytes) to the Linux workspace`,
          reuse: { operation: [tool.name, linuxWorkspaceKey(linuxWorkspace), target.grantId, target.canonicalPath, conversationId, attachment.sourceMessageId, attachment.referenceId, attachment.attachmentId ?? attachment.desktop!.desktopVersion, prepared.delivery.sha256] },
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
    tool: {
      ...tool,
      label: 'Copy attached file to Linux workspace',
      description: 'On explicit user request, copy a saved attachment or version-bound desktop file from this branch to a new Linux workspace file. Pass sourceMessageId and referenceId from the input or lexora_reference_list. No overwrite.',
      parameters: referenceMaterializeParameters,
      outputSchema: workspaceCopyReceipt,
      async execute(toolCallId, input, signal, onUpdate) {
        const prepared = pending.get(toolCallId)
        pending.delete(toolCallId)
        const active = signal ? AbortSignal.any([signal, lifetime]) : lifetime
        try {
          active.throwIfAborted()
          if (!Check(referenceMaterializeParameters, input) || !prepared || input.path !== prepared.path || input.referenceId !== prepared.attachment.referenceId || input.sourceMessageId !== prepared.attachment.sourceMessageId)
            throw new Error('TOOL_AUTHORIZATION_UNAVAILABLE')
          const assertCurrent = () => {
            if (!writable())
              throw new Error('READ_ONLY_PROFILE')
            assertExecutionPermit(toolCallId, tool.name, input)
            prepared.attachment.assertCurrent(active)
          }
          assertCurrent()
          const path = prepared.target.canonicalPath
          const sizeBytes = prepared.attachment.sizeBytes
          const { delivery } = prepared
          if ('chunks' in delivery) {
            await prepared.validate(active)
            assertCurrent()
            let last = -1
            await workspace.writeStream!(path, {
              size: sizeBytes,
              sha256: delivery.sha256,
              chunks: delivery.chunks(active, assertCurrent),
              assertCurrent,
              onProgress(sent) {
                const progress = Math.min(99, Math.floor(100 * sent / Math.max(1, sizeBytes)))
                if (progress === last)
                  return
                last = progress
                onUpdate?.({ content: [{ type: 'text', text: `${progress}% (${sent} / ${sizeBytes} bytes)` }], details: { progress: sent, total: sizeBytes } })
              },
            }, active)
          }
          else {
            const bytes = await delivery.read(active)
            if (bytes.byteLength !== sizeBytes)
              throw new Error('ATTACHMENT_INVALID')
            await prepared.validate(active)
            assertCurrent()
            await workspace.writeBytes(path, bytes, active)
          }
          const receipt = { path, sizeBytes }
          return { content: [{ type: 'text', text: JSON.stringify(receipt) }], structuredContent: receipt, details: {} }
        }
        catch (error) {
          throw workspaceCopyFailure(error, active, 'REFERENCE_MATERIALIZATION_FAILED')
        }
      },
    } satisfies ToolDefinition<typeof referenceMaterializeParameters>,
  }
}

export function materializationError(error: unknown) {
  return toolResultError(error, 'REFERENCE_MATERIALIZATION_FAILED')
}
