import type { BuddyServiceTier } from '../../../../shared/conversation/modelSelection'
import type { BuddyApprovalPolicy } from '../../../../shared/permissions/approvalPolicy'
import type { BuddyExecutionProfile } from '../../../../shared/permissions/executionProfile'
import type { ImageReadingMaterialWriter } from '../../images/ImageReadingMaterialStore'
import type { ImageReader } from '../../images/ImageReadingService'
import type { ExecutionPermissionSettings } from '../../permissions/permissionContract'
import type { BuddyModelRuntime } from '../../providers/nativeModelRuntime'
import type { BuddyInputReferenceV1 } from '../context/BuddyInputReference'
import type { Api, Model } from '../contracts/ai'
import type {
  AgentSession,
  CreateAgentSessionOptions,
  LoadExtensionsResult,
  SessionManager,
} from '../contracts/session'
import type { BuddyInProcessExtension } from '../extensions/BuddyInProcessExtension'
import type { BuddySessionResources } from '../resources/BuddySessionResources'
import type { BoundedContextDiagnostic } from '../resources/loadBoundedContextFiles'
import type { BuddySessionShutdownReason } from './ReusableBuddySession'
import { realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import process from 'node:process'
import { containsCanonicalPath } from '../../../../platform/filesystem/filePaths'
import { conversationImageDirectory, ImageBlobStore } from '../../attachments/ImageBlobStore'
import { markStandardPayload } from '../../providers/nativePayload'
import { buildBuddyRequestContext } from '../context/buildBuddyRequestContext'
import { createEstimatedContextUsage } from '../context/contextUsageBreakdown'
import { prepareBuddyInputHistory } from '../context/prepareBuddyInputHistory'
import { withRequestSystemSection } from '../context/withRequestSystemSection'
import { readToolDiscoveryState, TOOL_DISCOVERY_STATE } from '../extensions/discovery/toolDiscoveryState'
import {
  getActivePiBuiltinToolNames,
  isPiShellToolName,
} from '../extensions/piBuiltinTools'
import { createToolMediaExtension, materializeToolMedia } from '../extensions/toolMediaExtension'
import { createNativeSession } from '../native/host'
import { preloadJournal } from '../native/journal'
import { ensureNativeManager, getNativeJournal, NativeSessionManager, projectNativeSession } from '../native/manager'
import { convertMessages, installNativeSession, projectBranch, releaseNativeSession, restoreNativeSession } from '../native/session'
import {
  createBuddyResourceLoader,
  createBuddySettingsManager,
  createPermissionPrompt,
} from '../resources/createBuddyResourceLoader'
import {
  BuddySessionCreationError,
} from './BuddySessionErrors'
import { installBuddySystemSections } from './installBuddySystemSections'
import { withTextConverter } from './PiRequestMaterializer'

const sessionIdentityPattern = /^[A-Z0-9][\w-]{0,127}$/i

export interface CreateBuddySessionOptions {
  readImage?: ImageReader
  writeImageMaterial?: ImageReadingMaterialWriter
  getPermissionSettings?: () => ExecutionPermissionSettings
  getInputMessages?: () => AgentSession['messages']
  getPendingInput?: () => BuddyInputReferenceV1 | null
  sessionManager: SessionManager
  agentDir: string
  approvalPolicy: BuddyApprovalPolicy
  branchId: string
  canonicalRoot: string
  conversationsDirectory: string
  conversationId: string
  threadId?: string
  cwd: string
  executionProfile: BuddyExecutionProfile
  getServiceTier?: () => BuddyServiceTier | null
  model?: Model<Api>
  modelRuntime: BuddyModelRuntime
  platform?: NodeJS.Platform
  inProcessExtensions: readonly BuddyInProcessExtension[]
  resources: BuddySessionResources
  thinkingLevel?: CreateAgentSessionOptions['thinkingLevel']
}

export { NativeSessionManager as BuddySessionManager }

export interface CreatedBuddySession {
  extensionsResult: LoadExtensionsResult
  piSessionFile: string
  resourceDiagnostics: readonly BoundedContextDiagnostic[]
  session: AgentSession
  shutdown: (reason: BuddySessionShutdownReason) => Promise<void>
}

export type BuddyContextSnapshot = ReturnType<typeof createEstimatedContextUsage> | null

function resolveSessionPaths({ canonicalRoot, cwd }: CreateBuddySessionOptions) {
  // Share a lookup only for identical inputs within this operation. Resolving
  // or normalizing either path first could erase a symlink traversal.
  const root = realpath(canonicalRoot)
  return Promise.all([root, cwd === canonicalRoot ? root : realpath(cwd)])
}

export async function createBuddySession(
  options: CreateBuddySessionOptions,
): Promise<CreatedBuddySession> {
  validateSessionIdentity(options.conversationId)
  validateSessionIdentity(options.branchId)

  const [canonicalRoot, cwd] = await resolveSessionPaths(options)
  if (!containsCanonicalPath(canonicalRoot, cwd))
    throw new BuddySessionCreationError()

  const agentDir = resolve(options.agentDir)
  const piSessionFile = options.sessionManager.getSessionFile()
  if (!piSessionFile)
    throw new BuddySessionCreationError()
  const owner = NativeSessionManager.owner(options.sessionManager)
  let canonicalSessionDir = ''
  if (owner) {
    if (owner.conversationId !== options.conversationId || owner.threadId !== options.threadId)
      throw new BuddySessionCreationError()
  }
  else {
    canonicalSessionDir = await realpath(join(resolve(options.conversationsDirectory), options.conversationId, 'session'))
    if (!containsCanonicalPath(canonicalSessionDir, resolve(piSessionFile)))
      throw new BuddySessionCreationError()
  }
  const sessionManager = ensureNativeManager(options.sessionManager)
  const resumed = NativeSessionManager.hasMessages(sessionManager)

  const preload = resumed ? preloadJournal(sessionManager, canonicalSessionDir) : undefined
  const result = await createConfiguredBuddySession(options, {
    agentDir,
    cwd,
    sessionManager,
    preload,
    sessionStartEvent: {
      type: 'session_start',
      reason: resumed ? 'resume' : 'startup',
      previousSessionFile: resumed ? piSessionFile : undefined,
    },
  }).finally(() => preload?.close())
  const shutdown = createSessionShutdown(result.session)

  return {
    extensionsResult: result.extensionsResult,
    piSessionFile,
    resourceDiagnostics: options.resources.context.diagnostics,
    session: result.session,
    shutdown,
  }
}

export async function createBuddyContextSnapshot(
  options: CreateBuddySessionOptions,
): Promise<BuddyContextSnapshot> {
  validateSessionIdentity(options.conversationId)
  validateSessionIdentity(options.branchId)

  const [canonicalRoot, cwd] = await resolveSessionPaths(options)
  if (!containsCanonicalPath(canonicalRoot, cwd))
    throw new BuddySessionCreationError()

  const agentDir = resolve(options.agentDir)
  const persistedSession = options.sessionManager
  const native = projectNativeSession(persistedSession)
  const branch = native?.branch ?? persistedSession.getBranch()
  const persisted = native ?? await projectBranch(branch)
  if (persisted.unknownUsage)
    return null
  const recoveryMessages = await convertMessages(prepareBuddyInputHistory(persisted.messages))
  const sessionManager = NativeSessionManager.inMemory(cwd)
  const discovery = readToolDiscoveryState(branch)
  if (discovery)
    sessionManager.appendCustomEntry(TOOL_DISCOVERY_STATE, discovery)
  for (const message of recoveryMessages)
    sessionManager.appendMessage(message)

  const result = await createConfiguredBuddySession(options, {
    agentDir,
    cwd,
    sessionManager,
    sessionStartEvent: {
      type: 'session_start',
      reason: NativeSessionManager.hasMessages(persistedSession) ? 'resume' : 'startup',
      previousSessionFile: persistedSession.getSessionFile(),
    },
  })
  try {
    const tools = result.session.agent.state.tools.map(tool => ({
      constrainedSampling: tool.constrainedSampling,
      description: tool.description,
      name: tool.name,
      parameters: tool.parameters,
    }))
    if (options.resources.linux) {
      const prompt = result.session.extensionRunner.createCommandContext().getSystemPromptOptions()
      prompt.cwd = options.resources.linux.cwd
    }
    let requestContext = buildBuddyRequestContext({
      messages: (await convertMessages(prepareBuddyInputHistory(result.session.messages))).filter(message => message.role !== 'system'),
      systemPrompt: result.session.systemPrompt,
      tools,
    }, result.session.getAllTools(), !!options.resources.linux)
    requestContext = withRequestSystemSection(requestContext, 'buddy_actor', options.resources.actorPrompt ?? '')
    requestContext = withRequestSystemSection(requestContext, 'buddy_permissions', createPermissionPrompt(options.getPermissionSettings?.() ?? options, options.platform, tools.map(tool => tool.name), options.resources.linux))
    requestContext = {
      ...requestContext,
      messages: await convertMessages(await result.session.agent.transformContext?.(requestContext.messages, new AbortController().signal) ?? requestContext.messages),
    }
    return createEstimatedContextUsage(requestContext)
  }
  finally {
    await createSessionShutdown(result.session)('quit')
  }
}

function createSessionShutdown(
  session: AgentSession,
): (reason: BuddySessionShutdownReason) => Promise<void> {
  let shutdown: Promise<void> | null = null
  return (reason) => {
    shutdown ??= (async () => {
      try {
        if (!session.isIdle || session.isCompacting)
          await session.abort()
        await session.extensionRunner.emit({
          reason: reason === 'resource-change' || reason === 'invalidate' ? 'reload' : 'quit',
          type: 'session_shutdown',
        })
      }
      finally {
        releaseNativeSession(session)
        session.dispose()
      }
    })()
    return shutdown
  }
}

interface ConfiguredBuddySessionRuntime {
  preload?: ReturnType<typeof preloadJournal>
  agentDir: string
  cwd: string
  sessionManager: SessionManager
  sessionStartEvent: NonNullable<CreateAgentSessionOptions['sessionStartEvent']>
}

async function createConfiguredBuddySession(
  options: CreateBuddySessionOptions,
  runtime: ConfiguredBuddySessionRuntime,
) {
  const context = options.resources.context
  const imageStore = new ImageBlobStore(conversationImageDirectory(join(resolve(options.conversationsDirectory), options.conversationId)))
  const settingsManager = createBuddySettingsManager()
  const resourceLoader = await createBuddyResourceLoader({
    readImage: options.readImage,
    writeImageMaterial: options.writeImageMaterial,
    linux: options.resources.linux,
    actorPrompt: options.resources.actorPrompt,
    getPendingInput: options.getPendingInput,
    approvedSkills: [...options.resources.approvedSkills],
    agentDir: runtime.agentDir,
    approvalPolicy: options.approvalPolicy,
    getPermissionSettings: options.getPermissionSettings,
    boundedContextFiles: context.agentsFiles,
    cwd: runtime.cwd,
    directoryContext: options.resources.directoryContext,
    inProcessExtensions: [...options.inProcessExtensions, createToolMediaExtension(imageStore)],
    executionProfile: options.executionProfile,
    platform: options.platform,
    settingsManager,
  })
  const linux = options.resources.linux
  const journal = getNativeJournal(runtime.sessionManager)
  if (!journal)
    throw new BuddySessionCreationError()
  const result = createNativeSession({
    nativeSession: journal.driver,
    linux: !!linux,
    cwd: runtime.cwd,
    model: options.model,
    modelRuntime: options.modelRuntime,
    resourceLoader,
    sessionManager: runtime.sessionManager,
    sessionStartEvent: runtime.sessionStartEvent,
    settingsManager,
    thinkingLevel: options.thinkingLevel,
  })
  const hostPayload = result.session.agent.onPayload
  const platform = options.platform ?? process.platform
  const filterImages = result.session.agent.convertToLlm
  const applyImagePolicy = (messages: Awaited<ReturnType<typeof filterImages>>) =>
    settingsManager.getBlockImages() ? filterImages(messages) : messages
  result.session.agent.convertToLlm = withTextConverter(
    async messages => applyImagePolicy(await convertMessages(await materializeToolMedia(messages, imageStore))),
    applyImagePolicy,
  )
  if (!linux) {
    result.session.setActiveToolsByName([...new Set([
      ...result.session.getActiveToolNames().filter(toolName => !isPiShellToolName(toolName)),
      ...getActivePiBuiltinToolNames(platform),
    ])])
  }
  try {
    if (runtime.sessionStartEvent.reason === 'resume')
      await restoreNativeSession(result.session, runtime.preload)
    await result.session.bindExtensions({ mode: 'rpc' })
    installNativeSession(result.session)
  }
  catch (error) {
    await createSessionShutdown(result.session)('quit')
    throw error
  }
  const previousPayloadTransform = result.session.agent.onPayload
  installBuddySystemSections(result.session, options.getInputMessages, toolNames => createPermissionPrompt(options.getPermissionSettings?.() ?? options, options.platform, toolNames, linux), () => options.resources.actorPrompt ?? '', !!linux)
  result.session.agent.onPayload = async (payload, model) => {
    const previousPayload = await previousPayloadTransform?.(payload, model)
    return applyBuddyOpenAiRequestOptions(
      previousPayload ?? payload,
      model,
      options.getServiceTier?.() ?? null,
    ) ?? previousPayload
  }
  markStandardPayload(result.session.agent.onPayload, model =>
    previousPayloadTransform === hostPayload
    && !result.session.extensionRunner.hasHandlers('before_provider_request')
    && model.api !== 'openai-codex-responses'
    && (model.api !== 'openai-responses' || !options.getServiceTier?.()))
  return result
}

function validateSessionIdentity(value: string): void {
  if (!sessionIdentityPattern.test(value))
    throw new BuddySessionCreationError()
}

function applyBuddyOpenAiRequestOptions(
  payload: unknown,
  model: Model<Api>,
  serviceTier: BuddyServiceTier | null,
): unknown | undefined {
  if (!isRecord(payload))
    return undefined

  const supportsServiceTier = model.api === 'openai-responses'
    || model.api === 'openai-codex-responses'
  const requestsDetailedSummary = model.api === 'openai-codex-responses'
    && isRecord(payload.reasoning)
  if (!requestsDetailedSummary && (!serviceTier || !supportsServiceTier))
    return undefined

  const nextPayload = { ...payload }
  if (requestsDetailedSummary) {
    nextPayload.reasoning = {
      ...(payload.reasoning as Record<string, unknown>),
      summary: 'detailed',
    }
  }
  if (serviceTier && supportsServiceTier)
    nextPayload.service_tier = serviceTier
  return nextPayload
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
