import type { BuddyCapability, BuddyCapabilityContext } from '../agent/extensions/BuddyCapability'
import type { BuddyCapabilityServices } from '../createBuddyCapabilityFactory'
import { createToolClassificationFailure, isToolClassificationFailure } from '../approvals/toolClassification'
import { createImageGenerationCapability } from './imageGenerationExtension'
import { ImageGenerationService } from './ImageGenerationService'
import { observeImageDiagnostics } from './ImageOperationLifecycle'
import { createImageReadingCapability, IMAGE_READING_TOOL_NAME } from './imageReadingExtension'
import { ImageReferenceAccess } from './ImageReferenceAccess'
import { createImageReferenceCapability } from './imageReferenceExtension'
import { createImageTransformCapability } from './imageTransformExtension'
import { LinuxImageBridge, linuxImageOutputPath } from './LinuxImageBridge'

type LinuxImageServices = Pick<BuddyCapabilityServices, 'artifactService' | 'attachmentService' | 'conversations' | 'publications' | 'executions' | 'runInputs' | 'runEvents' | 'imageRequests' | 'imageGenerationGateway' | 'imageTransformService' | 'record'>

export function createLinuxImageCapabilities(context: BuddyCapabilityContext, services: LinuxImageServices): BuddyCapability[] {
  const { conversationId, getRunId, signal, cwd, linuxSessionWorkspace: workspace, imageReading, assertExecutionPermit } = context
  if (!context.linuxWorkspace || !workspace)
    return []
  const references = new ImageReferenceAccess({
    linuxSnapshotsOnly: true,
    conversationId,
    getRunId,
    signal,
    conversations: services.conversations,
    publications: services.publications,
    executions: services.executions,
    inputs: services.runInputs,
    events: services.runEvents,
    attachments: services.attachmentService,
    artifacts: services.artifactService,
  })
  const linux = new LinuxImageBridge({ workspace, assertExecutionPermit, references, artifacts: services.artifactService, attachments: services.attachmentService })
  const capabilities = [createImageReferenceCapability(references, true)]
  if (imageReading) {
    capabilities.push(createImageReadingCapability({
      ...imageReading,
      getExecutionInputFiles: context.getExecutionInputFiles,
      cwd,
      readSnapshot: (...args) => linux.readSnapshot(...args),
      linux: {
        signal,
        assertCurrent: (id, input) => assertExecutionPermit?.(id, IMAGE_READING_TOOL_NAME, input),
        bytes: (...args) => workspace.bytes(...args),
      },
    }))
  }
  if (!assertExecutionPermit || typeof workspace.writeBytes !== 'function' || typeof workspace.classify !== 'function')
    return capabilities
  const service = new ImageGenerationService({
    linux,
    conversationId,
    cwd,
    grants: [],
    artifactService: services.artifactService,
    attachmentService: services.attachmentService,
    referenceAccess: references,
    requests: services.imageRequests,
    imageGenerationGateway: services.imageGenerationGateway,
    getExecutionInputFiles: context.getExecutionInputFiles,
    getImagePreferences: context.getImagePreferences,
  })
  const diagnostics = services.record ? observeImageDiagnostics(service, services.record) : null
  capabilities.push({
    ...withLinuxOutput(createImageGenerationCapability({ linux: true, getRunId, service })),
    async dispose() {
      await service.dispose()
      diagnostics?.dispose()
    },
  }, withLinuxOutput(createImageTransformCapability({ linux, conversationId, getRunId, cwd, grants: [], service: services.imageTransformService })))
  return capabilities
}

function withLinuxOutput(capability: BuddyCapability): BuddyCapability {
  return {
    ...capability,
    async classify(event, signal) {
      const result = await capability.classify(event, signal)
      if (!result || isToolClassificationFailure(result))
        return result
      const path = result.paths?.length === 1 ? linuxImageOutputPath(result.paths[0]!.path) : null
      return path ? { ...result, paths: [{ mode: 'create', path }] } : createToolClassificationFailure('VALIDATION_FAILED')
    },
  }
}
