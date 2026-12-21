import type { ToolCallEvent } from '@earendil-works/pi-coding-agent'
import type { BuddySettings } from '../../../../shared/buddies/buddySettings'
import type { BuddyServiceTier } from '../../../../shared/conversation/modelSelection'
import type { ApplicationDiagnosticReporter } from '../../../../shared/diagnostics/applicationDiagnostic'
import type { ImagePreferences } from '../../../../shared/images/imagePreferences'
import type { BuddyApprovalPolicy } from '../../../../shared/permissions/approvalPolicy'
import type { BuddyExecutionProfile } from '../../../../shared/permissions/executionProfile'
import type { BuddyPermissionSettings } from '../../../../shared/permissions/permissionMode'
import type { BuddySessionMode } from '../../../../shared/permissions/sessionMode'
import type { CodemodeClassifierModel, CodemodeMode, CodemodeTextModel } from '../../../../shared/runtime/runtimePreferences'
import type { ApprovalService } from '../../approvals/ApprovalService'
import type { BuddyToolClassificationResult } from '../../approvals/toolClassification'
import type { AttachmentService } from '../../attachments/AttachmentService'
import type { ImageBlobStore } from '../../attachments/ImageBlobStore'
import type { ChangeCaptureService } from '../../changes/ChangeCaptureService'
import type { MutationCoordinator } from '../../changes/MutationCoordinator'
import type { McpToolScope } from '../../connectors/mcp/McpConnectorService'
import type { ReferenceSnapshotAccessOptions } from '../../conversations/ReferenceSnapshotAccess'
import type { DirectoryGrantService } from '../../directories/DirectoryGrantService'
import type { DirectoryGrant } from '../../directories/resolveGrantedPath'
import type { FileResourceCoordinator } from '../../files/FileResourceCoordinator'
import type { ImageGenerationMaterialWriter } from '../../images/ImageGenerationMaterialStore'
import type { ImageReadingMaterialWriter } from '../../images/ImageReadingMaterialStore'
import type { ImageReadingService } from '../../images/ImageReadingService'
import type { NetworkPermissionsStore } from '../../permissions/NetworkPermissionsClient'
import type { ExecutionPermissionSettings } from '../../permissions/permissionContract'
import type { ProviderExecutionModelResolver } from '../../providers/ProviderExecutionModelResolver'
import type { UserQuestionService } from '../../questions/UserQuestionService'
import type { ShellSandboxClient } from '../../sandbox/ShellSandboxClient'
import type { ExtensionShellRegistry } from '../../sandbox/ShellSelection'
import type { DesktopSkillReference } from '../../skills/desktopSkill'
import type { LinuxSessionWorkspace } from '../../spaces/LinuxSessionWorkspace'
import type { ExtensionReferenceRepository } from '../../storage/extensionReferenceRepository'
import type { UsageService } from '../../usage/UsageService'
import type { BuddyInputReferenceStore } from '../context/BuddyInputReference'
import type { CodemodeWorkerPool } from '../execution/CodemodeWorkerPool'
import type { ExecutionDelegationService } from '../execution/ExecutionDelegationService'
import type { BuddyCapability, BuddyCapabilityFactory, BuddyCapabilityResourceRevision } from './BuddyCapability'
import type { BuddyExtensionRunContext, BuddyExtensionRunContextStore } from './BuddyExtensionRunContext'
import type { BuddyInProcessExtension } from './BuddyInProcessExtension'
import type { BuddyToolExposureResolver } from './discovery/toolDiscoveryContract'
import { copyEventSnapshot } from '../../../../shared/events/eventSnapshot'
import { DEFAULT_CODEMODE_MODEL_CONCURRENCY } from '../../../../shared/runtime/runtimePreferences'
import { linuxWorkspaceKey } from '../../../../shared/spaces/linuxWorkspace'
import { createCapturedFileWriter } from '../../changes/CapturedFileWriter'
import { ReferenceSnapshotAccess } from '../../conversations/ReferenceSnapshotAccess'
import { SessionDirectoryGrants } from '../../directories/SessionDirectoryGrants'
import { classifyPath } from '../../permissions/classifyPath'
import { observeSessionPermissions } from '../../permissions/observeSessionPermissions'
import { PermissionEngine } from '../../permissions/PermissionEngine'
import { ToolAuthorizationService } from '../../permissions/ToolAuthorizationService'
import { ToolExecutionPermissions } from '../../permissions/ToolExecutionPermissions'
import { createWorkspacePreviewCapability } from '../../preview/workspacePreviewCapability'
import { createDesktopCapability } from '../../sandbox/desktopCapability'
import { createLinuxShellCapability } from '../../sandbox/linuxShellCapability'
import { SandboxDirectoryPermissions } from '../../sandbox/SandboxDirectoryPermissions'
import { createShellCapability } from '../../sandbox/shellCapability'
import { resolveShellExecution } from '../../sandbox/shellExecution'
import { createDesktopSkillCapability } from '../../skills/desktopSkillCapability'
import { SessionToolResults, toolResultNotice } from '../../toolResults/SessionToolResults'
import { createAskUserCapability } from './askUserCapability'
import { createMutationToolWrapper } from './changeCaptureExtension'
import { createChatQueueExtension } from './chatQueueExtension'
import { createCodemodeClassifierCapability } from './codemodeClassifierCapability'
import { createCodemodeCapability } from './codemodeExtension'
import { createCodemodeModelLimiter } from './codemodeModelLimiter'
import { createCodemodeTextCapability } from './codemodeTextCapability'
import { createCompactionTimingExtension } from './compactionTimingExtension'
import { createDelegationCapability } from './delegationCapability'
import { observeSessionTools } from './discovery/observeSessionTools'
import { SessionToolCapabilities } from './discovery/SessionToolCapabilities'
import { SessionToolScope } from './discovery/SessionToolScope'
import { createToolDiscoveryCapability } from './discovery/toolDiscoveryExtension'
import { createFileMutationExtension } from './fileMutationExtension'
import { createInputReferenceExtension } from './inputReferenceExtension'
import { createLinuxFileExtension, LINUX_FILE_TOOLS } from './linuxFileExtension'
import { createModelSwitchExtension } from './modelSwitchExtension'
import { createToolPolicyExtension } from './toolPolicyExtension'

const unavailableClassifiers: Pick<ProviderExecutionModelResolver, 'isClassifierModelAvailable' | 'resolveClassifierSession'> = {
  isClassifierModelAvailable: () => false,
  resolveClassifierSession: async () => {
    throw new Error('CLASSIFIER_UNAVAILABLE')
  },
}

const unavailableTextModels: Pick<ProviderExecutionModelResolver, 'isChatModelAvailable' | 'resolveSession'> = {
  isChatModelAvailable: () => false,
  resolveSession: async () => {
    throw new Error('TEXT_MODEL_UNAVAILABLE')
  },
}

export interface BuddySessionExtensionServices {
  codemodeWorkers: CodemodeWorkerPool
  classifiers?: Pick<ProviderExecutionModelResolver, 'isClassifierModelAvailable' | 'resolveClassifierSession'>
  textModels?: Pick<ProviderExecutionModelResolver, 'isChatModelAvailable' | 'resolveSession'>
  usage?: Pick<UsageService, 'record'>
  resolveInputAttachment?: (conversationId: string, runId: string, attachmentId: string, sourceMessageId: string, signal: AbortSignal) => { sourceMessageId: string, referenceId: string } | undefined
  desktopReferences?: Pick<ReferenceSnapshotAccessOptions, 'references' | 'executions' | 'attachments'>
  getInputProjection?: ExtensionReferenceRepository['inputProjection']
  networkPermissions?: NetworkPermissionsStore
  imageReading?: Pick<ImageReadingService, 'read' | 'allowsNativeInput'>
  getImagePreferences?: (signal: AbortSignal) => Promise<ImagePreferences>
  questions?: Pick<UserQuestionService, 'ask' | 'wait'>
  delegation?: Pick<ExecutionDelegationService, 'execute' | 'pending' | 'assertShellExecutionAllowed'>
  followUp?: (runId: string, signal: AbortSignal) => Promise<void>
  prepareForRun?: (signal: AbortSignal, scope: McpToolScope) => Promise<void>
  approvalService: Pick<ApprovalService, 'request'> & Partial<Pick<ApprovalService, 'clearRunAuthorizations'>>
  attachmentService: Pick<AttachmentService, 'prepareInputImages' | 'materializeDocumentInputs' | 'materializeInputResources' | 'getInputMetadata'>
  changeCaptureService: Pick<ChangeCaptureService, 'beginInvocation' | 'finishInvocation' | 'markPartial'>
  fileResources: FileResourceCoordinator
  mutations: MutationCoordinator
  receiptDirectory?: string
  createCapabilities: BuddyCapabilityFactory
  directoryGrants: Pick<DirectoryGrantService, 'grant' | 'assertCurrent'>
  recordPermissions?: ApplicationDiagnosticReporter
  resolveToolExposure?: BuddyToolExposureResolver
  shellSandbox?: Pick<ShellSandboxClient, 'exec'>
  shells?: Pick<ExtensionShellRegistry, 'snapshot'>
}

export interface CreateBuddySessionExtensionsOptions {
  linuxWorkspace?: LinuxSessionWorkspace
  imageStore?: ImageBlobStore
  writeImageMaterial?: ImageReadingMaterialWriter
  writeGeneratedImageMaterial?: ImageGenerationMaterialWriter
  actorKind?: 'actor' | 'npc'
  approvalPolicy: BuddyApprovalPolicy
  canonicalRoot: string
  conversationId: string
  executionProfile: BuddyExecutionProfile
  toolScope?: BuddySettings['tools']
  fileAccessLimit?: BuddySettings['limits']['fileAccess']
  grants: readonly DirectoryGrant[]
  skillReadRoots?: readonly string[]
  desktopSkills?: readonly DesktopSkillReference[]
  sessionMode: BuddySessionMode
  signal: AbortSignal
  spaceId: string | null
  services: BuddySessionExtensionServices
}

export interface BuddySessionExtensions {
  getPermissionSettings: () => ExecutionPermissionSettings
  updatePermissionSettings: (settings: BuddyPermissionSettings) => void
  setCodemodeMode: (mode: CodemodeMode) => void
  setCodemodeClassifierModel: (model: CodemodeClassifierModel | null) => void
  setCodemodeTextModel: (model: CodemodeTextModel | null) => void
  setCodemodeModelConcurrency: (limit: number) => void
  assertCodemodeReady: () => void
  toolCapabilities: Pick<SessionToolCapabilities, 'onDidChange' | 'snapshot' | 'canUse'>
  dispose: () => Promise<void>
  resourceRevisions: readonly BuddyCapabilityResourceRevision[]
  getServiceTier: () => BuddyServiceTier | null
  inputReferences: BuddyInputReferenceStore
  inProcessExtensions: readonly BuddyInProcessExtension[]
  runContext: BuddyExtensionRunContextStore
}

export async function createBuddySessionExtensions(
  options: CreateBuddySessionExtensionsOptions,
): Promise<BuddySessionExtensions> {
  const { services } = options
  const creationSignal = options.signal
  const lifetime = new AbortController()
  const cancelCreation = () => lifetime.abort(creationSignal.reason)
  const linux = options.linuxWorkspace
  const grants = new SessionDirectoryGrants(linux ? [] : options.grants)
  const sandboxDirectories = new SandboxDirectoryPermissions()
  const runContext: BuddyExtensionRunContextStore = { current: null }
  const toolResults = new SessionToolResults({
    signal: lifetime.signal,
    getOwner: () => {
      const run = runContext.current
      return run && { runId: run.runId, actorId: run.actorIdentity?.id, branchId: run.branchId, signal: run.signal }
    },
  })
  let permissionSettings: BuddyPermissionSettings = { approvalPolicy: options.approvalPolicy, executionProfile: options.executionProfile }
  let toolScope: SessionToolScope | undefined
  let codemodeMode: CodemodeMode = 'off'
  let codemodeClassifierModel: CodemodeClassifierModel = null
  let codemodeTextModel: CodemodeTextModel = null
  let codemodeModelConcurrency = DEFAULT_CODEMODE_MODEL_CONCURRENCY
  const codemodeModelLimiter = createCodemodeModelLimiter(() => codemodeModelConcurrency)
  const codemode = createCodemodeCapability(() => codemodeMode, {
    beginManagedOutput: linux
      ? () => {
          const writer = toolScope?.denial('lexora_result_read') === null ? toolResults.writer() : null
          return (text) => {
            const result = writer?.saveText(text)
            return result ? toolResultNotice([result]) : 'The complete script output is unavailable. Do not replay side effects to recover it.'
          }
        }
      : undefined,
    async acquireWorker(toolCallId, signal) {
      const run = runContext.current
      if (!run)
        throw new Error('RUN_CONTEXT_UNAVAILABLE')
      const release = await services.codemodeWorkers.acquire(signal, () => {
        run.onToolExecutionPhase?.({ toolCallId, toolName: 'codemode', phase: 'queued' })
      })
      try {
        run.onToolExecutionPhase?.({ toolCallId, toolName: 'codemode', phase: 'executing', executionBasis: 'tool' })
        return release
      }
      catch (error) {
        release()
        throw error
      }
    },
  })
  const executionPermissions = new ToolExecutionPermissions()
  // Never resolve a Linux workspace path against the desktop host.
  const mediaAccess = linux ? undefined : {
    cwd: options.canonicalRoot,
    getGrants: (toolCallId: string) => [...grants.snapshot, ...executionPermissions.get(runContext.current, toolCallId)],
  }
  const codemodeClassifier = createCodemodeClassifierCapability({
    mediaAccess,
    getCodemodeMode: () => codemodeMode,
    getConfiguredModel: () => codemodeClassifierModel,
    classifiers: services.classifiers ?? unavailableClassifiers,
    usage: services.usage,
    runContext,
    limiter: codemodeModelLimiter,
  })
  const codemodeText = createCodemodeTextCapability({
    mediaAccess,
    getCodemodeMode: () => codemodeMode,
    getConfiguredModel: () => codemodeTextModel,
    textModels: services.textModels ?? unavailableTextModels,
    usage: services.usage,
    runContext,
    limiter: codemodeModelLimiter,
  })
  const fileAccessLimit = options.fileAccessLimit ?? 'inherit'
  const getFileExecutionProfile = () => fileAccessLimit === 'read_only' ? 'read_only' : permissionSettings.executionProfile
  const inputReferences: BuddyInputReferenceStore = { pending: null }
  const diagnostics = observeSessionPermissions({ grants: grants.onDidChange, sandbox: sandboxDirectories.onDidChange, tools: executionPermissions.onDidChange }, options.conversationId, services.recordPermissions)
  let toolCapabilities: SessionToolCapabilities | undefined
  let stopToolDiagnostics: { dispose: () => void } | undefined
  const capabilities: BuddyCapability[] = []
  let disposing: Promise<void> | undefined
  const dispose = (): Promise<void> => {
    if (disposing)
      return disposing
    const completion = Promise.withResolvers<void>()
    disposing = completion.promise
    creationSignal.removeEventListener('abort', cancelCreation)
    lifetime.abort()
    toolCapabilities?.dispose()
    void Promise.allSettled(capabilities.map(async capability => capability.dispose?.())).then((results) => {
      stopToolDiagnostics?.dispose()
      grants.dispose()
      sandboxDirectories.dispose()
      executionPermissions.dispose()
      diagnostics.dispose()
      const failures = results.filter(result => result.status === 'rejected')
      if (failures.length)
        throw new AggregateError(failures.map(result => result.reason), 'SESSION_CAPABILITY_CLEANUP_FAILED')
    }).then(completion.resolve, completion.reject)
    return disposing
  }
  try {
    creationSignal.addEventListener('abort', cancelCreation, { once: true })
    creationSignal.throwIfAborted()
    const authorization = new ToolAuthorizationService({
      linuxTarget: linux ? { key: linuxWorkspaceKey(linux.environment), binding: linux.binding } : undefined,
      engine: linux
        ? new PermissionEngine({
            platform: 'linux',
            classifyPath: input => input.fileSystem === 'desktop'
              ? classifyPath({ ...input, cwd: options.canonicalRoot, grants: options.grants })
              : linux.classify(input.path, input.mode),
          })
        : undefined,
      networkPermissions: services.networkPermissions,
      applySandboxDirectory: linux ? undefined : (run, grant) => sandboxDirectories.grant(run, grant),
      getSandboxDirectories: run => sandboxDirectories.get(run),
      applyGrant: linux
        ? undefined
        : async (proposal) => {
          const mutation = await services.directoryGrants.grant(proposal)
          services.directoryGrants.assertCurrent(proposal.owner, mutation.grant.id)
          grants.apply(mutation)
        },
      approvalAvailable: options.sessionMode === 'interactive',
      approvalPolicy: options.approvalPolicy,
      approvalService: services.approvalService,
      cwd: linux?.cwd ?? options.canonicalRoot,
      executionPermissions,
      get executionProfile() { return permissionSettings.executionProfile },
      fileAccessLimit,
      getToolScopeDenial: toolName => toolScope ? toolScope.denial(toolName) : 'TOOL_SCOPE_UNAVAILABLE',
      getGrants: () => grants.snapshot,
      owner: options.spaceId
        ? { id: options.spaceId, kind: 'space' }
        : { id: options.conversationId, kind: 'conversation' },
    })
    const assertExecutionPermit = (toolCallId: string, toolName: string, input: unknown) => {
      const run = runContext.current
      if (!run)
        throw new Error('RUN_CONTEXT_UNAVAILABLE')
      const permit = authorization.getExecutionPermit({ toolCallId, toolName, input }, run)
      if (!permit || !authorization.isPermitCurrent(permit, run))
        throw new Error('TOOL_AUTHORIZATION_EXPIRED')
      return permit
    }
    capabilities.push(codemode, codemodeClassifier, codemodeText, ...await services.createCapabilities({
      toolResults: linux ? toolResults : undefined,
      canUseImageReader: () => toolScope?.denial('lexora_image_read') === null,
      assertExecutionPermit,
      assertShellExecutionAllowed() {
        const run = runContext.current
        if (!run)
          throw new Error('RUN_CONTEXT_UNAVAILABLE')
        services.delegation?.assertShellExecutionAllowed(run.runId, linux ? 'workspace' : 'desktop')
      },
      linuxWorkspace: linux?.environment,
      linuxSessionWorkspace: linux,
      getExecutionInputFiles: (id, name, input) => assertExecutionPermit(id, name, input).inputFiles ?? [],
      writeImageMaterial: linux ? undefined : options.writeImageMaterial,
      imageReading: services.imageReading && options.imageStore
        ? {
            store: options.imageStore,
            readImage: input => services.imageReading!.read({ ...input, runId: runContext.current?.runId, preferences: runContext.current?.imagePreferences }),
          }
        : undefined,
      writeGeneratedImageMaterial: linux ? undefined : options.writeGeneratedImageMaterial,
      createFileWriter: linux
        ? undefined
        : (event) => {
            const run = runContext.current
            if (!run)
              throw new Error('RUN_CONTEXT_UNAVAILABLE')
            return createCapturedFileWriter({ conversationId: options.conversationId, cwd: options.canonicalRoot, run, event, authorization, mutations: services.mutations, files: services.fileResources, changes: services.changeCaptureService, getGrants: () => [...grants.snapshot, ...executionPermissions.get(run, event.toolCallId)] })
          },
      authorizeNetwork: async (input) => {
        const run = runContext.current
        if (!run)
          throw Object.assign(new Error('RUN_CONTEXT_UNAVAILABLE'), { toolCallBlockReason: 'RUN_CONTEXT_UNAVAILABLE' })
        const url = new URL(input.url)
        if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol))
          throw Object.assign(new Error('NETWORK_TARGET_INVALID'), { toolCallBlockReason: 'NETWORK_TARGET_INVALID' })
        const event = { toolCallId: input.toolCallId, toolName: input.toolName, input: { url: input.url } }
        try {
          const denial = await authorization.authorize(event, run, { access: 'network', paths: [] }, {
            network: { host: url.hostname, port: Number(url.port || (url.protocol === 'https:' || url.protocol === 'wss:' ? 443 : 80)) },
            networkOperation: input.operation,
            signal: input.signal,
          })
          if (denial)
            throw Object.assign(new Error(denial), { toolCallBlockReason: denial })
        }
        finally {
          if (input.transient)
            authorization.releaseExecutionPermit(event, run)
        }
      },
      isCodemodeEnabled: () => codemodeMode !== 'off',
      conversationId: options.conversationId,
      get executionProfile() { return getFileExecutionProfile() },
      cwd: linux?.cwd ?? options.canonicalRoot,
      getRunId: () => runContext.current?.runId,
      getActorId: () => runContext.current?.actorIdentity?.id,
      getTurn: () => {
        const run = runContext.current
        if (!run?.branchId || run.generation === undefined || !run.onRelease)
          throw new Error('RUN_CONTEXT_UNAVAILABLE')
        const allowUserTabs = options.sessionMode === 'interactive' && run.actorIdentity?.kind === 'actor'
        const branchId = allowUserTabs ? run.branchId : run.runId
        return { allowUserTabs, branchId, generation: run.generation, signal: run.signal, onRelease: run.onRelease }
      },
      getImagePreferences: () => runContext.current?.imagePreferences,
      getExecutionGrants: linux ? undefined : toolCallId => [...grants.snapshot, ...executionPermissions.get(runContext.current, toolCallId)],
      get grants() { return grants.snapshot },
      sessionMode: options.sessionMode,
      signal: lifetime.signal,
    }))
    let refreshShell: (() => void) | undefined
    let preview: ReturnType<typeof createWorkspacePreviewCapability> | undefined
    if (linux) {
      const assertExecutionAllowed = (run: BuddyExtensionRunContext, toolCallId: string, toolName: string) => {
        const target = authorization.assertShellDispatch(run, toolCallId, toolName)
        services.delegation?.assertShellExecutionAllowed(run.runId, target)
      }
      capabilities.push({
        extension: createLinuxFileExtension(linux),
        classify: () => null,
        mutationEffect: event => event.toolName === 'edit' || event.toolName === 'write'
          ? { kind: 'linux-file' }
          : LINUX_FILE_TOOLS.includes(event.toolName) ? { kind: 'none' } : null,
        disclosure: [{
          source: { kind: 'builtin', id: 'core', title: 'Linux workspace files' },
          exposure: 'direct',
          keywords: 'Linux 文件 读取 搜索 修改',
          tools: LINUX_FILE_TOOLS.map(name => ({ name })),
          available: (_, name) => getFileExecutionProfile() !== 'read_only' || (name !== 'edit' && name !== 'write'),
        }],
      }, createLinuxShellCapability({
        workspace: linux,
        toolResults,
        getRunContext: () => runContext.current,
        getProfile: getFileExecutionProfile,
        mutations: services.mutations,
        assertExecutionAllowed,
      }))
      if (options.sessionMode === 'interactive') {
        preview = createWorkspacePreviewCapability({
          workspace: linux,
          getRunContext: () => runContext.current ?? undefined,
          getProfile: getFileExecutionProfile,
          signal: lifetime.signal,
        })
        const references = services.desktopReferences && new ReferenceSnapshotAccess({
          ...services.desktopReferences,
          conversationId: options.conversationId,
          getRunId: () => runContext.current?.runId,
          signal: lifetime.signal,
          linuxWorkspace: linux.environment,
          linuxSessionWorkspace: linux,
        })
        capabilities.push(preview, createDesktopCapability({
          cwd: options.canonicalRoot,
          bindDesktop: references && ((input, signal) => {
            if (toolScope?.denial('lexora_reference_read') !== null)
              throw new Error('REFERENCE_NOT_AUTHORIZED')
            return references.bindDesktop(input, signal)
          }),
          getRunContext: () => runContext.current,
          getProfile: getFileExecutionProfile,
          toolResults,
          mutations: services.mutations,
          receiptDirectory: services.receiptDirectory,
          assertExecutionAllowed,
          assertPermit: assertExecutionPermit,
        }))
        if (options.desktopSkills?.length)
          capabilities.push(createDesktopSkillCapability({ desktopSkills: options.desktopSkills, getRunContext: () => runContext.current }))
      }
    }
    else {
      const shell = createShellCapability({
        shells: await services.shells?.snapshot(lifetime.signal),
        cwd: options.canonicalRoot,
        execution: resolveShellExecution(getFileExecutionProfile()),
        getExecution: () => resolveShellExecution(getFileExecutionProfile()),
        getGrants: () => grants.snapshot,
        resourceReadRoots: options.skillReadRoots ?? [],
        getRunContext: () => runContext.current,
        authorization,
        sandbox: services.shellSandbox,
        directoryPermissions: sandboxDirectories,
        mutations: services.mutations,
        receiptDirectory: services.receiptDirectory,
        assertExecutionAllowed: ({ run }) => services.delegation?.assertShellExecutionAllowed(run.runId),
      })
      refreshShell = shell.refreshExecution
      capabilities.push(shell)
    }
    if (services.questions && options.sessionMode === 'interactive')
      capabilities.push(createAskUserCapability({ service: services.questions, runContext }))
    if (services.delegation) {
      capabilities.push(createDelegationCapability({
        getLinuxToolOptions: linux ? context => toolScope!.registeredOptions(context) : undefined,
        service: services.delegation,
        runContext,
        actorKind: options.actorKind ?? 'actor',
        getPermissions: () => ({ ...permissionSettings }),
      }))
    }
    creationSignal.throwIfAborted()
    const resourceRevisions = copyEventSnapshot(capabilities.flatMap(capability => capability.resourceRevisions ?? []))
    const disclosurePolicies = capabilities.flatMap(capability => capability.disclosure ?? [])
    toolScope = new SessionToolScope(disclosurePolicies, options.toolScope, fileAccessLimit, linux ? 'workspace' : 'local')
    const scope = toolScope
    toolCapabilities = new SessionToolCapabilities(resourceRevisions, services.resolveToolExposure, scope)
    stopToolDiagnostics = observeSessionTools(toolCapabilities, options.conversationId, () => runContext.current?.runId, services.recordPermissions)
    const discovery = createToolDiscoveryCapability(disclosurePolicies, toolCapabilities, () => codemodeMode)
    const sessionCapabilities = [...capabilities, discovery]
    const classifyTool = async (event: ToolCallEvent, run: BuddyExtensionRunContext): Promise<BuddyToolClassificationResult> => {
      for (const capability of sessionCapabilities) {
        const classification = await capability.classify(event, run.signal)
        if (classification)
          return classification
      }
      return {}
    }
    const wrapTool = createMutationToolWrapper({
      conversationId: options.conversationId,
      cwd: linux?.cwd ?? options.canonicalRoot,
      linuxWorkspace: linux,
      authorization,
      changes: services.changeCaptureService,
      mutations: services.mutations,
      getRunContext: () => runContext.current,
      getGrants: (run, toolCallId) => [...grants.snapshot, ...executionPermissions.get(run, toolCallId)],
      getWorkspaceGrants: run => [...grants.snapshot, ...sandboxDirectories.getWriteGrants(run)],
      classify: classifyTool,
      mutationEffect: (event, classification) => {
        for (const capability of sessionCapabilities) {
          const effect = capability.mutationEffect?.(event, classification)
          if (effect)
            return effect
        }
        return linux ? { kind: 'none' } : null
      },
      workspaceMutationTools: capabilities.flatMap(capability => capability.workspaceMutationTools ?? []),
    })
    const inProcessExtensions: BuddyInProcessExtension[] = [
      createCompactionTimingExtension(),
      createModelSwitchExtension(runContext),
      createInputReferenceExtension(inputReferences),
      ...options.sessionMode === 'interactive' && services.followUp
        ? [createChatQueueExtension({ getRunContext: () => runContext.current, followUp: services.followUp })]
        : [],
      ...linux ? [] : [scope.wrap(createFileMutationExtension(options.canonicalRoot, services.fileResources, services.mutations), wrapTool)],
      ...capabilities.map(capability => scope.wrap(capability.extension, wrapTool)),
      { ...discovery.extension, factory: (pi) => {
        scope.assertRegistered()
        return discovery.extension.factory(pi)
      } },
      createToolPolicyExtension({
        authorization,
        classifyTool,
        getRunContext: () => runContext.current,
      }),
    ]

    return {
      getPermissionSettings: () => ({ ...permissionSettings, fileAccessLimit }),
      updatePermissionSettings: (settings) => {
        if (settings.approvalPolicy === permissionSettings.approvalPolicy && settings.executionProfile === permissionSettings.executionProfile)
          return
        permissionSettings = { ...settings }
        if (runContext.current) {
          services.approvalService.clearRunAuthorizations?.(runContext.current.runId, 'permissions_changed')
          sandboxDirectories.clear(runContext.current)
        }
        preview?.revoke()
        authorization.updatePermissionSettings(settings)
        refreshShell?.()
      },
      setCodemodeMode: mode => codemodeMode = mode,
      setCodemodeClassifierModel: (model) => {
        codemodeClassifierModel = model
      },
      setCodemodeTextModel: (model) => {
        codemodeTextModel = model
      },
      setCodemodeModelConcurrency: (limit) => {
        codemodeModelConcurrency = Math.max(1, Math.floor(limit))
        codemodeModelLimiter.drain()
      },
      assertCodemodeReady: codemode.assertReady,
      dispose,
      resourceRevisions,
      toolCapabilities,
      getServiceTier: () => runContext.current?.serviceTier ?? null,
      inputReferences,
      inProcessExtensions,
      runContext,
    }
  }
  catch (error) {
    try {
      await dispose()
    }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'SESSION_EXTENSION_INITIALIZATION_FAILED') }
    throw error
  }
  finally {
    creationSignal.removeEventListener('abort', cancelCreation)
  }
}
