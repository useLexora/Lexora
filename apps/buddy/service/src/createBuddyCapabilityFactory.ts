import type { BrowserPresentationSource } from '../../shared/context-panel/contextPanel'
import type { ApplicationDiagnosticReporter } from '../../shared/diagnostics/applicationDiagnostic'
import type { BuddyFeatureId, BuddyPlatform } from '../../shared/platform'
import type { TerminalAgentHost } from '../../shared/terminal/terminalAgent'
import type { BuddyCapability, BuddyCapabilityContext, BuddyCapabilityFactory } from './agent/extensions/BuddyCapability'
import type { ArtifactService } from './artifacts/ArtifactService'
import type { AttachmentService } from './attachments/AttachmentService'
import type { CreateAutomationToolOptions } from './automations/createAutomationTool'
import type { BrowserCapabilityHost } from './browser/BrowserCapabilityService'
import type { BrowserInteractionService } from './browser/BrowserInteractionService'
import type { BuddiesService } from './buddies/BuddiesService'
import type { McpConnectorService } from './connectors/mcp/McpConnectorService'
import type { ReferenceSnapshotAccessOptions } from './conversations/ReferenceSnapshotAccess'
import type { SessionReferenceServices } from './conversations/SessionReferenceService'
import type { ImageGenerationGateway } from './images/ImageGenerationGateway'
import type { ImageGenerationServiceOptions } from './images/ImageGenerationService'
import type { ImageReferenceAccessOptions } from './images/ImageReferenceAccess'
import type { ImageRequestStore } from './images/ImageRequestStore'
import type { ImageTransformService } from './images/ImageTransformService'
import type { PluginAuthoringService } from './plugins/PluginAuthoringService'
import type { PluginAuthoringHost } from './plugins/PluginHost'
import type { SkillAuthoringServices } from './skills/skillAuthoringCapability'
import type { ExtensionReferenceRepository } from './storage/extensionReferenceRepository'
import type { SessionReferenceRepository } from './storage/sessionReferenceRepository'
import type { WebCapabilityService } from './web/WebCapabilityService'
import { createOutputPresentationCapability } from './artifacts/outputPresentationExtension'
import { createAutomationCapability } from './automations/automationExtension'
import { createBrowserCapability } from './browser/browserExtension'
import { createBuddiesCapability } from './buddies/buddiesExtension'
import { createMcpCapability } from './connectors/mcp/mcpExtension'
import { createMcpResultWriter } from './connectors/mcp/McpResultStore'
import { mcpToolOwner } from './connectors/mcp/mcpToolOwner'
import { sessionMcpScope } from './connectors/mcp/mcpToolScope'
import { createReferenceSnapshotCapability } from './conversations/referenceSnapshotExtension'
import { createSessionReferenceCapability } from './conversations/sessionReferenceExtension'
import { createImageGenerationCapability } from './images/imageGenerationExtension'
import { ImageGenerationService } from './images/ImageGenerationService'
import { observeImageDiagnostics } from './images/ImageOperationLifecycle'
import { createImageReadingCapability } from './images/imageReadingExtension'
import { ImageReferenceAccess } from './images/ImageReferenceAccess'
import { createImageReferenceCapability } from './images/imageReferenceExtension'
import { readDesktopImageSnapshot } from './images/imageSources'
import { createImageTransformCapability } from './images/imageTransformExtension'
import { createLinuxImageCapabilities } from './images/linuxImageCapabilities'
import { createPluginAuthoringCapability } from './plugins/pluginAuthoringCapability'
import { createSkillAuthoringCapability } from './skills/skillAuthoringCapability'
import { createSystemHost } from './system/createSystemHost'
import { createSystemCapability } from './system/systemExtension'
import { createTerminalCapability } from './terminal/terminalCapability'
import { createToolResultCapability } from './toolResults/toolResultExtension'
import { createWebCapability } from './web/webExtension'

export interface BuddyCapabilityServices {
  buddies: BuddiesService
  getRunBuddyId: (runId: string) => string | null
  record?: ApplicationDiagnosticReporter
  pluginCapabilities?: (context: BuddyCapabilityContext) => Promise<BuddyCapability[]>
  pluginAuthoring: PluginAuthoringHost
  pluginBuilder: PluginAuthoringService
  skillAuthoring: Omit<SkillAuthoringServices, 'conversations'>
  artifactService: ImageGenerationServiceOptions['artifactService'] & Pick<ArtifactService, 'presentOutputs' | 'presentLinuxOutputs' | 'materializeConversationArtifact'> & ImageReferenceAccessOptions['artifacts'] & SessionReferenceServices['artifacts']
  attachmentService: ImageGenerationServiceOptions['attachmentService'] & SessionReferenceServices['attachments'] & Pick<AttachmentService, 'getInputMetadata' | 'readText' | 'readSnapshotBytes' | 'prepareSnapshotDelivery'>
  automationService: CreateAutomationToolOptions['service']
  browserHost: BrowserCapabilityHost
  browserInteractions?: BrowserInteractionService
  terminalAgent?: TerminalAgentHost
  presentBrowser: (source: BrowserPresentationSource) => Promise<void>
  connectorService: Pick<McpConnectorService, 'getTools'>
  imageRequests?: ImageRequestStore
  imageGenerationGateway: ImageGenerationGateway
  imageTransformService: Pick<ImageTransformService, 'removeChroma'>
  webService: Pick<WebCapabilityService, 'search' | 'fetch'>
  conversations: SessionReferenceServices['conversations']
  publications: SessionReferenceServices['publications'] & ImageReferenceAccessOptions['publications']
  executions: ImageReferenceAccessOptions['executions'] & NonNullable<ReferenceSnapshotAccessOptions['executions']>
  runInputs: ImageReferenceAccessOptions['inputs']
  runEvents: ImageReferenceAccessOptions['events']
  references: SessionReferenceRepository
  referenceSnapshots: ExtensionReferenceRepository
}

export function createBuddyCapabilityFactory(
  platform: BuddyPlatform,
  services: BuddyCapabilityServices,
): BuddyCapabilityFactory {
  const platformFactories: Record<BuddyFeatureId, () => (context: BuddyCapabilityContext) => BuddyCapability> = {
    systemActions() {
      const host = createSystemHost(platform.id)
      return () => createSystemCapability(host, services.record)
    },
  }
  let supported: ((context: BuddyCapabilityContext) => BuddyCapability)[] | undefined
  return async (context) => {
    context.signal.throwIfAborted()
    const { conversationId, getRunId, authorizeNetwork, signal } = context
    const linux = !!context.linuxWorkspace
    const getBrowserOwner = () => {
      const runId = context.getRunId()
      const buddyId = context.getActorId?.()
      if (!runId || !buddyId)
        throw new Error('RUN_CONTEXT_UNAVAILABLE')
      return { runId, buddyId }
    }
    const capabilities: BuddyCapability[] = [
      createMcpCapability(getSessionMcpTools(context, services), context.isCodemodeEnabled ?? (() => false)),
      ...context.toolResults ? [createToolResultCapability(context, context.toolResults)] : [],
      createBrowserCapability({
        hostPlatform: platform.id,
        assertExecutionPermit: context.assertExecutionPermit,
        linuxWorkspace: context.linuxWorkspace,
        getExecutionProfile: () => context.executionProfile,
        authorizeNetwork,
        interactionForTool: context.sessionMode === 'interactive'
          ? (toolCallId, toolName) => {
              const turn = context.getTurn?.()
              if (!turn || !services.browserInteractions)
                return
              return services.browserInteractions.forTool(getBrowserOwner().runId, toolCallId, toolName, turn.signal)
            }
          : undefined,
        report: services.record,
        conversationId,
        getGrants: () => context.grants,
        getExecutionGrants: context.getExecutionGrants,
        getExecutionInputFiles: context.getExecutionInputFiles,
        host: services.browserHost,
        getOwner: getBrowserOwner,
        getTurn: context.getTurn,
        onOpening: context.sessionMode === 'interactive'
          ? (owner, lookupOnly) => services.presentBrowser({ conversationId, ...owner, lookupOnly })
          : undefined,
      }),
      createWebCapability({
        authorizeNetwork,
        service: services.webService,
        conversationId,
        getRunId,
        canUseTools: context.canUseTools,
        exposeCachePaths: !linux,
        toolResults: context.webResults ?? context.toolResults,
      }),
      createOutputPresentationCapability({ ...context, artifactService: services.artifactService }),
      createSessionReferenceCapability({
        conversationId,
        getRunId,
        snapshotsOnly: linux,
        conversations: services.conversations,
        attachments: services.attachmentService,
        artifacts: services.artifactService,
        publications: services.publications,
        references: services.references,
        referenceSnapshots: services.referenceSnapshots,
      }),
      createReferenceSnapshotCapability({
        conversationId,
        getRunId,
        signal,
        references: services.referenceSnapshots,
        executions: services.executions,
        attachments: services.attachmentService,
        linuxWorkspace: context.linuxWorkspace,
        linuxSessionWorkspace: context.sessionMode === 'interactive' ? context.linuxSessionWorkspace : undefined,
        get executionProfile() { return context.executionProfile },
        assertExecutionPermit: context.assertExecutionPermit,
      }),
    ]
    try {
      signal.throwIfAborted()
      if (linux) {
        capabilities.push(...createLinuxImageCapabilities(context, services))
      }
      else {
        const imageReferences = new ImageReferenceAccess({
          ...context,
          conversations: services.conversations,
          publications: services.publications,
          executions: services.executions,
          inputs: services.runInputs,
          events: services.runEvents,
          attachments: services.attachmentService,
          artifacts: services.artifactService,
        })
        supported ??= platform.features.map(id => platformFactories[id]())
        if (context.imageReading && context.writeImageMaterial) {
          capabilities.push(createImageReadingCapability({
            ...context.imageReading,
            getExecutionInputFiles: context.getExecutionInputFiles,
            cwd: context.cwd,
            writeMaterial: context.writeImageMaterial,
            getGrants: context.getExecutionGrants ?? (() => context.grants),
            readSnapshot: (reference, limit, signal) => readDesktopImageSnapshot(imageReferences, services.attachmentService, context.grants, reference, limit, signal),
          }))
        }
        capabilities.push(createImageCapability(context, services, imageReferences))
        capabilities.push(createImageReferenceCapability(imageReferences))
        capabilities.push(createImageTransformCapability({ ...context, service: services.imageTransformService }))
        capabilities.push(...supported.map(create => create(context)))
      }
      if (context.sessionMode === 'interactive') {
        if (services.terminalAgent)
          capabilities.push(createTerminalCapability(context, services.terminalAgent))
        capabilities.push(createBuddiesCapability(context, services.buddies, () => {
          const runId = context.getRunId()
          return runId ? services.getRunBuddyId(runId) : null
        }))
        capabilities.push(...await services.pluginCapabilities?.(context) ?? [])
        capabilities.push(createPluginAuthoringCapability(context, services.pluginAuthoring, services.pluginBuilder))
        if (!linux)
          capabilities.push(createSkillAuthoringCapability(context, { ...services.skillAuthoring, conversations: services.conversations }))
        capabilities.push(createAutomationCapability({ service: services.automationService, linuxWorkspace: context.linuxWorkspace }))
      }
      context.signal.throwIfAborted()
      return capabilities
    }
    catch (error) {
      const results = await Promise.allSettled(capabilities.map(async capability => capability.dispose?.()))
      const failures = results.filter(result => result.status === 'rejected')
      if (failures.length)
        throw new AggregateError([error, ...failures.map(result => result.reason)], 'CAPABILITY_INITIALIZATION_FAILED')
      throw error
    }
  }
}

function getSessionMcpTools(context: BuddyCapabilityContext, services: BuddyCapabilityServices) {
  const scope = sessionMcpScope(!!context.linuxWorkspace, context.sessionMode)
  const getOwner = (connectorId: string) => mcpToolOwner(connectorId, context, services.executions)
  if (scope !== 'all')
    return services.connectorService.getTools(context.signal, undefined, scope, context.toolResults, getOwner)
  const writeResult = createMcpResultWriter({
    ...context,
    get grants() { return context.grants },
    artifactService: services.artifactService,
  })
  return services.connectorService.getTools(context.signal, (bytes, mimeType, signal) => context.executionProfile === 'read_only'
    ? Promise.reject(new Error('EXECUTION_PROFILE_READ_ONLY'))
    : writeResult(bytes, mimeType, signal), scope, undefined, getOwner)
}

function createImageCapability(context: BuddyCapabilityContext, services: BuddyCapabilityServices, referenceAccess: ImageReferenceAccess): BuddyCapability {
  const service = new ImageGenerationService({
    writeGeneratedImageMaterial: context.writeGeneratedImageMaterial,
    artifactService: services.artifactService,
    attachmentService: services.attachmentService,
    referenceAccess,
    conversationId: context.conversationId,
    cwd: context.cwd,
    get grants() { return context.grants },
    requests: services.imageRequests,
    imageGenerationGateway: services.imageGenerationGateway,
    getExecutionInputFiles: context.getExecutionInputFiles,
    getImagePreferences: context.getImagePreferences,
  })
  const diagnostics = services.record ? observeImageDiagnostics(service, services.record) : null
  return {
    ...createImageGenerationCapability({ createFileWriter: context.createFileWriter, getRunId: context.getRunId, getExecutionGrants: context.getExecutionGrants, service }),
    async dispose() {
      await service.dispose()
      diagnostics?.dispose()
    },
  }
}
