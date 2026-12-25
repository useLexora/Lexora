// Buddy service contracts adapted from Pi 1.10.0 (MIT). See LICENSE.pi.

import type { Buffer } from 'node:buffer'
import type { Static, TSchema } from 'typebox'
import type { ProviderRegistration } from '../../providers/ProviderModelCatalog'
import type {
  AnyModel,
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  AuthCheck,
  AuthInteraction,
  AuthOperationOptions,
  AuthResult,
  AuthType,
  CacheWarmingDecision,
  ConstrainedSamplingConfig,
  Context,
  Credential,
  ImageContent,
  JsonValue,
  LoginOptions,
  Message,
  Model,
  ModelImageResizeOptions,
  ModelsRefreshOptions,
  ModelsRefreshResult,
  ModelsSimpleStreamOptions,
  ModelThinkingLevel,
  Provider,
  ProviderId,
  SimpleStreamOptions,
  SystemMessage,
  TextContent,
  ThinkingBudgets,
  Tool,
  ToolResultMessage,
  TranscriptContext,
  Transport,
  Usage,
  UserMessage,
} from './ai'

export interface CompactionSettings {
  enabled: boolean
  reserveTokens: number
  keepRecentTokens: number
}

export interface BashExecutionMessage {
  role: 'bashExecution'
  command: string
  output: string
  exitCode: number | undefined
  cancelled: boolean
  truncated: boolean
  fullOutputPath?: string
  fullOutputError?: string
  timestamp: number
  excludeFromContext?: boolean
}

export interface BranchSummaryMessage {
  role: 'branchSummary'
  summary: string
  fromId: string | null
  timestamp: number
}

export interface CompactionSummaryMessage {
  role: 'compactionSummary'
  summary: string
  tokensBefore: number
  timestamp: number
}

export interface CustomMessage<T = unknown> {
  role: 'custom'
  customType: string
  content: string | (TextContent | ImageContent)[]
  display: boolean
  details?: T
  timestamp: number
}

export type AgentMessage
  = | Message
    | BashExecutionMessage
    | BranchSummaryMessage
    | CompactionSummaryMessage
    | CustomMessage

export interface FileOperations {
  read: Set<string>
  written: Set<string>
  edited: Set<string>
}

export interface CompactionPreparation {
  firstKeptEntryId: string
  messagesToSummarize: AgentMessage[]
  turnPrefixMessages: AgentMessage[]
  isSplitTurn: boolean
  tokensBefore: number
  previousSummary?: string
  fileOps: FileOperations
  settings: CompactionSettings
}

export interface SessionEntryBase {
  type: string
  id: string
  parentId: string | null
  timestamp: string
}

export interface SessionMessageEntry extends SessionEntryBase {
  type: 'message'
  message: AgentMessage
}

export interface ThinkingLevelChangeEntry extends SessionEntryBase {
  type: 'thinking_level_change'
  thinkingLevel: string
}

export interface ModelChangeEntry extends SessionEntryBase {
  type: 'model_change'
  provider: string
  modelId: string
}

export interface UsageEntry extends SessionEntryBase {
  type: 'usage'
  kind: string
  provider: string
  model: string
  usage: Usage
  note?: string
}

export interface CompactionEntry<T = unknown> extends SessionEntryBase {
  type: 'compaction'
  summary: string
  firstKeptEntryId: string
  tokensBefore: number
  details?: T
  usage?: Usage
  fromHook?: boolean
  systemMessage?: SystemMessage
}

export interface BranchSummaryEntry<T = unknown> extends SessionEntryBase {
  type: 'branch_summary'
  fromId: string
  summary: string
  details?: T
  usage?: Usage
  fromHook?: boolean
}

export interface CustomEntry<T = unknown> extends SessionEntryBase {
  type: 'custom'
  customType: string
  data?: T
}

export interface CustomMessageEntry<T = unknown> extends SessionEntryBase {
  type: 'custom_message'
  customType: string
  content: string | (TextContent | ImageContent)[]
  details?: T
  display: boolean
}

export type ContextEditableContent
  = | UserMessage['content']
    | AssistantMessage['content']
    | ToolResultMessage['content']
    | CustomMessage['content']

export interface ContextEditEntry extends SessionEntryBase {
  type: 'context_edit'
  targetId: string
  replacement: {
    content: ContextEditableContent
  } | null
}

export interface LabelEntry extends SessionEntryBase {
  type: 'label'
  targetId: string
  label: string | undefined
}

export interface SessionInfoEntry extends SessionEntryBase {
  type: 'session_info'
  name?: string
}

export type SessionEntry
  = | SessionMessageEntry
    | ThinkingLevelChangeEntry
    | ModelChangeEntry
    | UsageEntry
    | CompactionEntry
    | BranchSummaryEntry
    | CustomEntry
    | CustomMessageEntry
    | ContextEditEntry
    | LabelEntry
    | SessionInfoEntry

export interface ToolCallEventBase {
  type: 'tool_call'
  signal?: AbortSignal
  toolCallId: string
  parentToolCallId?: string
}

export interface ToolCallEvent extends ToolCallEventBase {
  toolName: string
  input: Record<string, unknown>
}

export type ToolExposure = 'direct' | 'model-only' | 'codemode' | 'deferred' | 'hidden'

export interface ToolNamespace {
  name: string
  aliases?: readonly string[]
  description?: string
  instructions?: string
}

export interface ToolAnnotations {
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export type AgentToolParams<TParameters> = TParameters extends TSchema ? Static<TParameters> : unknown

/** A failed authorization boundary or an unresolved side effect stops the batch. */
export type ToolBatchFailure
  = 'RUN_CONTEXT_UNAVAILABLE'
    | 'TOOL_POLICY_FAILED'
    | 'TOOL_AUTHORIZATION_UNAVAILABLE'
    | 'TOOL_AUTHORIZATION_RECORD_FAILED'
    | 'OWNED_PROCESS_CLEANUP_UNCONFIRMED'
    | 'TOOL_MUTATION_SETTLEMENT_FAILED'

export interface AgentToolResult<T = JsonValue | undefined> {
  content: (TextContent | ImageContent)[]
  details: T
  structuredContent?: JsonValue
  usage?: Usage
  isError?: boolean
  terminate?: boolean
  batchFailure?: ToolBatchFailure
}

export type AgentToolUpdateCallback<T = unknown> = (partialResult: AgentToolResult<T>) => void

export type ToolExecutionMode = 'sequential' | 'parallel'

export interface AgentTool<TParameters extends object = object, TDetails = unknown> extends Tool<TParameters> {
  label: string
  prepareArguments?: (args: unknown) => AgentToolParams<TParameters>
  outputSchema?: object
  execute: (
    toolCallId: string,
    params: AgentToolParams<TParameters>,
    signal?: AbortSignal,
    onUpdate?: AgentToolUpdateCallback<TDetails>,
  ) => Promise<AgentToolResult<TDetails>>
  replay?: 'never' | 'safe'
  executionMode?: ToolExecutionMode
}

export interface ToolLoadout {
  readonly declared: readonly AgentTool[]
  readonly callable: readonly AgentTool[]
  readonly registered: readonly AgentTool[]
  getExposure: (name: string) => ToolExposure
  getNamespace: (name: string) => ToolNamespace | undefined
  getPromptGuidelines: (name: string) => readonly string[]
}

export interface ToolLoadoutChanges {
  descriptions?: Readonly<Record<string, string>>
  hiddenDeclarations?: readonly string[]
}

export type ExtensionMode = 'tui' | 'rpc' | 'json' | 'print'

export interface NewSessionOptions {
  id?: string
  parentSession?: string
}

export interface ProjectedSessionEntry {
  sourceEntry: SessionEntry
  messages: AgentMessage[]
}

export interface SessionProjection {
  entries: ProjectedSessionEntry[]
  messages: AgentMessage[]
  thinkingLevel: string
  model: {
    provider: string
    modelId: string
  } | null
}

export interface SessionContext {
  messages: AgentMessage[]
  thinkingLevel: string
  model: {
    provider: string
    modelId: string
  } | null
}

export interface SessionHeader {
  type: 'session'
  version?: number
  id: string
  timestamp: string
  cwd: string
  parentSession?: string
}

export interface SessionTreeNode {
  entry: SessionEntry
  children: SessionTreeNode[]
  label?: string
  labelTimestamp?: string
}

// Persistent journals and in-memory sessions share this synchronous view.
export interface SessionManager {
  setSessionFile: (sessionFile: string) => void
  newSession: (options?: NewSessionOptions) => string | undefined
  isPersisted: () => boolean
  getCwd: () => string
  getSessionDir: () => string
  getCustomSessionDir: () => string | undefined
  usesDefaultSessionDir: () => boolean
  getSessionId: () => string
  getSessionFile: () => string | undefined
  appendMessage: (message: Message | CustomMessage | BashExecutionMessage) => string
  appendThinkingLevelChange: (thinkingLevel: string) => string
  appendModelChange: (provider: string, modelId: string) => string
  appendUsage: (kind: string, provider: string, model: string, usage: Usage, note?: string) => UsageEntry
  appendCompaction: <T = unknown>(
    summary: string,
    firstKeptEntryId: string | null,
    tokensBefore: number,
    details?: T,
    fromHook?: boolean,
    usage?: Usage,
  ) => string
  appendCustomEntry: (customType: string, data?: unknown) => string
  appendSessionInfo: (name: string) => string
  getSessionName: () => string | undefined
  appendCustomMessageEntry: <T = unknown>(
    customType: string,
    content: string | (TextContent | ImageContent)[],
    display: boolean,
    details?: T,
  ) => string
  appendContextEdit: (targetId: string, replacement: ContextEditEntry['replacement']) => string
  getLeafId: () => string | null
  getLeafEntry: () => SessionEntry | undefined
  getEntry: (id: string) => SessionEntry | undefined
  getChildren: (parentId: string) => SessionEntry[]
  getLabel: (id: string) => string | undefined
  appendLabelChange: (targetId: string, label: string | undefined) => string
  getBranch: (fromId?: string) => SessionEntry[]
  buildContextEntries: () => SessionEntry[]
  buildSessionProjection: () => SessionProjection
  buildSessionContext: () => SessionContext
  getHeader: () => SessionHeader | null
  getEntryCount: () => number
  getEntries: () => SessionEntry[]
  getTree: () => SessionTreeNode[]
  branch: (branchFromId: string) => void
  resetLeaf: () => void
  branchWithSummary: (
    branchFromId: string | null,
    summary: string,
    details?: unknown,
    fromHook?: boolean,
    usage?: Usage,
  ) => string
}

export type ReadonlySessionManager = Pick<
  SessionManager,
  | 'getCwd'
  | 'getSessionDir'
  | 'getSessionId'
  | 'getSessionFile'
  | 'getLeafId'
  | 'getLeafEntry'
  | 'getEntry'
  | 'getLabel'
  | 'getBranch'
  | 'buildContextEntries'
  | 'buildSessionProjection'
  | 'getHeader'
  | 'getEntries'
  | 'getTree'
  | 'getSessionName'
>

export interface ExtensionContext {
  mode: ExtensionMode
  hasUI: boolean
  cwd: string
  sessionManager: ReadonlySessionManager
  model: Model<Api> | undefined
  isIdle: () => boolean
  signal: AbortSignal | undefined
  abort: () => void
  hasPendingMessages: () => boolean
  getSystemPrompt: () => string
}

export interface ExecuteToolOptions {
  signal?: AbortSignal
  onUpdate?: AgentToolUpdateCallback
}

export type AgentToolCall = Extract<
  AssistantMessage['content'][number],
  {
    type: 'toolCall'
  }
>

export interface AgentToolCallOutcome {
  toolCall: AgentToolCall
  result: AgentToolResult<unknown>
  isError: boolean
  durationMs?: number
}

export interface ExtensionToolContext extends ExtensionContext {
  readonly tools: readonly AgentTool[]
  executeTool: (name: string, args: unknown, options?: ExecuteToolOptions) => Promise<AgentToolCallOutcome>
}

/* eslint-disable ts/method-signature-style -- Method parameter variance is part of the host contract. */
export interface ToolDefinition<TParams extends TSchema = TSchema, TDetails = unknown> {
  name: string
  label: string
  description: string
  promptSnippet?: string
  promptGuidelines?: string[]
  parameters: TParams
  constrainedSampling?: false | ConstrainedSamplingConfig
  renderShell?: 'default' | 'self'
  prepareArguments?: (args: unknown) => Static<TParams>
  outputSchema?: TSchema
  exposure?: ToolExposure
  namespace?: ToolNamespace
  reachesTools?: (input: Record<string, unknown>) => 'all' | readonly string[]
  annotations?: ToolAnnotations
  defaultActive?: boolean
  prepareLoadout?: (loadout: ToolLoadout) => ToolLoadoutChanges | undefined
  executionMode?: ToolExecutionMode
  execute(
    toolCallId: string,
    params: Static<TParams>,
    signal: AbortSignal | undefined,
    onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
    ctx: ExtensionToolContext,
  ): Promise<AgentToolResult<TDetails>>
}
/* eslint-enable ts/method-signature-style */

export interface AgentContext {
  messages: AgentMessage[]
  tools?: AgentTool[]
}

export interface AgentTurnContext {
  message: AssistantMessage
  toolResults: ToolResultMessage[]
  context: AgentContext
  newMessages: AgentMessage[]
}

export type AgentTurnDecision
  = | {
    action: 'continue'
  }
  | {
    action: 'end'
  }

export type FinishTurn = (
  turn: AgentTurnContext,
  signal?: AbortSignal,
) => AgentTurnDecision | void | Promise<AgentTurnDecision | undefined> | Promise<void>

export interface PrepareRequestContext {
  context: AgentContext
  model: Model<Api>
  thinkingLevel: ModelThinkingLevel
}

export interface AgentLoopTurnUpdate {
  context?: AgentContext
  messages?: AgentMessage[]
  model?: Model<Api>
  thinkingLevel?: ModelThinkingLevel
}

export type AgentRequestUpdate = Omit<AgentLoopTurnUpdate, 'messages'>

export type PrepareRequest = (
  request: PrepareRequestContext,
  signal?: AbortSignal,
) => AgentRequestUpdate | void | Promise<AgentRequestUpdate | undefined> | Promise<void>

export type PrepareNextTurnContext = AgentTurnContext

export interface BeforeToolCallContext {
  assistantMessage: AssistantMessage
  toolCall: AgentToolCall
  args: unknown
  context: AgentContext
}

export interface BeforeToolCallResult {
  block?: boolean
  reason?: string
  terminate?: boolean
  batchFailure?: ToolBatchFailure
}

export interface AfterToolCallContext {
  assistantMessage: AssistantMessage
  toolCall: AgentToolCall
  args: unknown
  result: AgentToolResult<unknown>
  isError: boolean
  context: AgentContext
}

export interface AfterToolCallResult {
  content?: (TextContent | ImageContent)[]
  details?: unknown
  structuredContent?: JsonValue
  isError?: boolean
  usage?: Usage
  terminate?: boolean
}

export interface AgentLoopConfig extends SimpleStreamOptions {
  model: Model<Api>
  convertToLlm: (messages: AgentMessage[]) => Message[] | Promise<Message[]>
  transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>
  getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined
  finishTurn?: FinishTurn
  prepareRequest?: PrepareRequest
  prepareNextTurn?: (
    context: PrepareNextTurnContext,
  ) => AgentLoopTurnUpdate | undefined | Promise<AgentLoopTurnUpdate | undefined>
  getSteeringMessages?: () => Promise<AgentMessage[]>
  getFollowUpMessages?: () => Promise<AgentMessage[]>
  toolExecution?: ToolExecutionMode
  beforeToolCall?: (context: BeforeToolCallContext, signal?: AbortSignal) => Promise<BeforeToolCallResult | undefined>
  afterToolCall?: (context: AfterToolCallContext, signal?: AbortSignal) => Promise<AfterToolCallResult | undefined>
}

export type AgentEvent
  = | {
    type: 'agent_start'
  }
  | {
    type: 'agent_end'
    messages: AgentMessage[]
  }
  | {
    type: 'turn_start'
  }
  | {
    type: 'turn_end'
    message: AgentMessage
    toolResults: ToolResultMessage[]
  }
  | {
    type: 'message_start'
    message: AgentMessage
  }
  | {
    type: 'message_update'
    message: AgentMessage
    assistantMessageEvent: AssistantMessageEvent
  }
  | {
    type: 'message_end'
    message: AgentMessage
  }
  | {
    type: 'tool_execution_start'
    toolCallId: string
    toolName: string
    args: unknown
  }
  | {
    type: 'tool_execution_update'
    toolCallId: string
    toolName: string
    args: unknown
    partialResult: unknown
  }
  | {
    type: 'tool_execution_end'
    toolCallId: string
    toolName: string
    result: unknown
    isError: boolean
    durationMs?: number
  }

export type AgentEventSink = (event: AgentEvent) => Promise<void> | void

export type StreamFn = (
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>

// The native bridge owns the loop. The host supplies message conversion,
// extension hooks, queue polling and the event sink for a single run.
export interface LoopRunner {
  runAgentLoop: (
    prompts: AgentMessage[],
    ...args: Parameters<LoopRunner['runAgentLoopContinue']>
  ) => Promise<AgentMessage[]>
  runAgentLoopContinue: (
    context: AgentContext,
    config: AgentLoopConfig,
    emit: AgentEventSink,
    signal: AbortSignal | undefined,
    streamFn: StreamFn,
  ) => Promise<AgentMessage[]>
}

export interface AgentState {
  readonly systemPrompt: string
  model: Model<Api>
  thinkingLevel: ModelThinkingLevel
  tools: AgentTool[]
  messages: AgentMessage[]
  readonly isStreaming: boolean
  readonly streamingMessage?: AgentMessage
  readonly pendingToolCalls: ReadonlySet<string>
  readonly errorMessage?: string
}

export interface Agent {
  setLoopRunner: (runner: LoopRunner) => void
  convertToLlm: (messages: AgentMessage[]) => Message[] | Promise<Message[]>
  transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>
  streamFunction: StreamFn
  onPayload?: SimpleStreamOptions['onPayload']
  onResponse?: SimpleStreamOptions['onResponse']
  onProviderStreamEvent?: SimpleStreamOptions['onProviderStreamEvent']
  beforeToolCall?: (context: BeforeToolCallContext, signal?: AbortSignal) => Promise<BeforeToolCallResult | undefined>
  afterToolCall?: (context: AfterToolCallContext, signal?: AbortSignal) => Promise<AfterToolCallResult | undefined>
  finishTurn?: FinishTurn
  prepareRequest?: PrepareRequest
  prepareNextTurnWithContext?: (
    context: PrepareNextTurnContext,
    signal?: AbortSignal,
  ) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined
  sessionId?: string
  toolExecution: ToolExecutionMode
  get state(): AgentState
  steer: (message: AgentMessage) => void
  followUp: (message: AgentMessage) => void
  clearSteeringQueue: () => void
  clearFollowUpQueue: () => void
  hasQueuedMessages: () => boolean
  get signal(): AbortSignal | undefined
  abort: () => void
  waitForIdle: () => Promise<void>
  prompt: ((message: AgentMessage | AgentMessage[]) => Promise<void>) & ((input: string, images?: ImageContent[]) => Promise<void>)
  continue: () => Promise<void>
}

export type CacheWarmingMode = 'off' | 'streaming' | 'idle'

export interface RetrySettings {
  enabled?: boolean
  maxRetries?: number
  baseDelayMs?: number
  maxAgentDelayMs?: number
  provider?: {
    maxRetries?: number
    timeoutMs?: number
    maxRetryDelayMs?: number
  }
}

export interface BranchSummarySettings {
  reserveTokens?: number
  skipPrompt?: boolean
}

export interface CodemodeSettings {
  mode?: 'on' | 'only'
  inlineBudget?: number
}

export interface ImageSettings {
  autoResize?: boolean
  blockImages?: boolean
}

export type QueueMode = 'all' | 'one-at-a-time'

// Service-owned settings and in-memory overrides, independent of CLI files.
export interface Settings {
  cacheWarming?: CacheWarmingMode
  retry?: RetrySettings
  compaction?: Partial<CompactionSettings> & {
    modelOverrides?: Record<string, Partial<Pick<CompactionSettings, 'reserveTokens' | 'keepRecentTokens'>>>
  }
  branchSummary?: BranchSummarySettings
  codemode?: CodemodeSettings
  enableAnalytics?: boolean
  extensions?: string[]
  packages?: string[]
  prompts?: string[]
  skills?: string[]
  themes?: string[]
  images?: ImageSettings
  defaultProvider?: string
  defaultModel?: string
  defaultThinkingLevel?: ModelThinkingLevel
  modelThinkingLevels?: Record<string, ModelThinkingLevel>
  enabledModels?: string[]
  transport?: Transport
  steeringMode?: QueueMode
  followUpMode?: QueueMode
  thinkingBudgets?: ThinkingBudgets
}

export type TransportSetting = 'auto' | 'sse' | 'websocket' | 'websocket-cached'

export interface ThinkingBudgetsSettings {
  high?: number
  low?: number
  medium?: number
  minimal?: number
}

export interface SettingsManager {
  getSettings: () => Settings
  isProjectTrusted: () => boolean
  setProjectTrusted: (trusted: boolean) => void
  applyOverrides: (overrides: Partial<Settings>) => void
  getDefaultProvider: () => string | undefined
  getDefaultModel: () => string | undefined
  setDefaultModelAndProvider: (provider: string, modelId: string) => void
  getSteeringMode: () => 'all' | 'one-at-a-time'
  setSteeringMode: (mode: 'all' | 'one-at-a-time') => void
  getFollowUpMode: () => 'all' | 'one-at-a-time'
  setFollowUpMode: (mode: 'all' | 'one-at-a-time') => void
  getTheme: () => string | undefined
  getDefaultThinkingLevel: () => ModelThinkingLevel | undefined
  setDefaultThinkingLevel: (level: ModelThinkingLevel) => void
  getModelThinkingLevel: (provider: string, modelId: string) => ModelThinkingLevel | undefined
  getAllModelThinkingLevels: () => Record<string, ModelThinkingLevel>
  getTransport: () => TransportSetting
  getCompactionEnabled: () => boolean
  setCompactionEnabled: (enabled: boolean) => void
  getCompactionSettings: (model?: Pick<Model<string>, 'provider' | 'id'>) => {
    enabled: boolean
    reserveTokens: number
    keepRecentTokens: number
  }
  getBranchSummarySettings: () => {
    reserveTokens: number
    skipPrompt: boolean
  }
  getRetryEnabled: () => boolean
  setRetryEnabled: (enabled: boolean) => void
  getRetrySettings: () => {
    enabled: boolean
    maxRetries: number
    baseDelayMs: number
    maxAgentDelayMs: number
  }
  getHttpIdleTimeoutMs: () => number
  getCacheWarmingMode: () => CacheWarmingMode
  setCacheWarmingMode: (mode: CacheWarmingMode) => void
  getProviderRetrySettings: () => {
    timeoutMs?: number
    maxRetries?: number
    maxRetryDelayMs: number
  }
  getWebSocketConnectTimeoutMs: () => number | undefined
  getShellPath: () => string | undefined
  getShellCommandPrefix: () => string | undefined
  getThinkingBudgets: () => ThinkingBudgetsSettings | undefined
  getImageAutoResize: () => boolean
  getBlockImages: () => boolean
  getEnabledModels: () => string[] | undefined
  getDefaultTools: () => string[] | undefined
  setEnabledModels: (patterns: string[] | undefined) => void
}

export interface ModelRuntimeAuthOverrides extends AuthOperationOptions {
  apiKey?: string
  env?: Record<string, string>
  minOAuthValidityMs?: number
}

/* eslint-disable ts/method-signature-style -- Method parameter variance is part of the host contract. */
export interface ModelRuntime {
  registerProvider(id: string, config: ProviderRegistration): void
  getProviders(): readonly Provider[]
  getProvider(providerId: string): Provider | undefined
  getModels(providerId?: string): readonly Model<Api>[]
  getModel(providerId: string, modelId: string): Model<Api> | undefined
  checkAuth(providerId: string, options?: AuthOperationOptions): Promise<AuthCheck | undefined>
  getAvailable(providerId?: string, options?: AuthOperationOptions): Promise<readonly Model<Api>[]>
  getAvailableSnapshot(): readonly Model<Api>[]
  isUsingOAuth(providerId: string): boolean
  hasConfiguredAuth(providerId: string): boolean
  getAuth(providerId: string, overrides?: ModelRuntimeAuthOverrides): Promise<AuthResult | undefined>
  getAuth(model: AnyModel, overrides?: ModelRuntimeAuthOverrides): Promise<AuthResult | undefined>
  setRuntimeApiKey(providerId: string, apiKey: string, options?: AuthOperationOptions): Promise<void>
  settleCredentialWrites(): Promise<void>
  streamSimple(model: Model<Api>, context: Context, options?: ModelsSimpleStreamOptions): AssistantMessageEventStream
  completeSimple(model: Model<Api>, context: Context, options?: ModelsSimpleStreamOptions): Promise<AssistantMessage>
  login(providerId: string, type: AuthType, interaction: AuthInteraction, options?: LoginOptions): Promise<Credential>
  logout(providerId: string, options?: AuthOperationOptions): Promise<void>
  refresh(options?: ModelsRefreshOptions): Promise<ModelsRefreshResult>
  registerNativeProvider(provider: Provider): void
  unregisterProvider(providerId: string): void
}
/* eslint-enable ts/method-signature-style */

interface ToolExecutionEvent { type: 'tool_execution_start' | 'tool_execution_update' | 'tool_execution_end' }
export type WithParentToolCallId<E> = E extends ToolExecutionEvent ? E & { parentToolCallId?: string } : E

export interface CompactionResult<T = unknown> {
  summary: string
  firstKeptEntryId: string
  tokensBefore: number
  estimatedTokensAfter?: number
  usage?: Usage
  details?: T
}

export type AgentSessionEvent
  = | WithParentToolCallId<
    Exclude<
      AgentEvent,
      {
        type: 'agent_end'
      }
    >
  >
  | {
    type: 'agent_end'
    messages: AgentMessage[]
    willRetry: boolean
  }
  | {
    type: 'agent_settled'
    aborted: boolean
  }
  | {
    type: 'queue_update'
    steering: readonly string[]
    followUp: readonly string[]
  }
  | {
    type: 'compaction_start'
    reason: 'manual' | 'threshold' | 'overflow'
  }
  | {
    type: 'entry_appended'
    entry: SessionEntry
  }
  | {
    type: 'session_info_changed'
    name: string | undefined
  }
  | {
    type: 'thinking_level_changed'
    level: ModelThinkingLevel
  }
  | {
    type: 'compaction_end'
    reason: 'manual' | 'threshold' | 'overflow'
    result: CompactionResult | undefined
    aborted: boolean
    willRetry: boolean
    errorMessage?: string
  }
  | {
    type: 'auto_retry_start'
    attempt: number
    maxAttempts: number
    delayMs: number
    errorMessage: string
  }
  | {
    type: 'auto_retry_end'
    success: boolean
    attempt: number
    finalError?: string
  }
  | {
    type: 'summarization_retry_scheduled'
    attempt: number
    maxAttempts: number
    delayMs: number
    errorMessage: string
  }
  | {
    type: 'summarization_retry_attempt_start'
    source: 'branchSummary'
  }
  | {
    type: 'summarization_retry_attempt_start'
    source: 'compaction'
    reason: 'manual' | 'threshold' | 'overflow'
  }
  | {
    type: 'summarization_retry_finished'
  }
  | {
    type: 'bash_execution_update'
    id?: string
    delta: string
  }

export type AgentSessionEventListener = (event: AgentSessionEvent) => void

export interface CacheWarmingStatus {
  state: 'inactive' | 'scheduled' | 'refreshing'
  reason?: string
  nextWarmAt?: number
  decision?: CacheWarmingDecision
  extensionOverride?: boolean
}

export type SourceScope = 'user' | 'project' | 'temporary'

export type SourceOrigin = 'package' | 'top-level'

export interface SourceInfo {
  path: string
  source: string
  scope: SourceScope
  origin: SourceOrigin
  baseDir?: string
  changelogPath?: string
}

export type ToolInfo = Pick<
  ToolDefinition,
  'name' | 'description' | 'parameters' | 'outputSchema' | 'promptGuidelines' | 'reachesTools'
> & {
  exposure: ToolExposure
  namespace?: ToolNamespace
  annotations?: ToolAnnotations
  sourceInfo: SourceInfo
}

export type InputSource = 'interactive' | 'rpc' | 'extension'

export type QueuedInputDisposition = 'handled' | 'queued'

export type PromptDisposition = QueuedInputDisposition | 'started'

export interface PromptOptions {
  expandPromptTemplates?: boolean
  images?: ImageContent[]
  streamingBehavior?: 'steer' | 'followUp'
  source?: InputSource
  preflightResult?: (disposition: PromptDisposition) => void
}

export interface ModelMutationOptions {
  persist?: boolean
}

export interface ExtensionError {
  extensionPath: string
  event: string
  error: string
  stack?: string
}

export type ExtensionErrorListener = (error: ExtensionError) => void

export interface ExtensionBindings {
  mode?: ExtensionMode
  abortHandler?: () => void
  onError?: ExtensionErrorListener
}

export interface SessionBeforeCompactEvent {
  type: 'session_before_compact'
  preparation: CompactionPreparation
  branchEntries: SessionEntry[]
  customInstructions?: string
  reason: 'manual' | 'threshold' | 'overflow'
  willRetry: boolean
  signal: AbortSignal
}

export interface SessionBeforeCompactResult {
  cancel?: boolean
  compaction?: CompactionResult
}

export interface SessionCompactEvent {
  type: 'session_compact'
  compactionEntry: CompactionEntry
  fromExtension: boolean
  reason: 'manual' | 'threshold' | 'overflow'
  willRetry: boolean
}

export interface SessionTreeEvent {
  type: 'session_tree'
  newLeafId: string | null
  oldLeafId: string | null
  summaryEntry?: BranchSummaryEntry
  fromExtension?: boolean
}

export interface SessionShutdownEvent {
  type: 'session_shutdown'
  reason: 'quit' | 'reload' | 'new' | 'resume' | 'fork'
  targetSessionFile?: string
}

export interface SystemPromptModel {
  id: string
  name: string
  provider: string
}

export interface Skill {
  name: string
  description: string
  filePath: string
  baseDir: string
  sourceInfo: SourceInfo
  disableModelInvocation: boolean
}

export interface BuildSystemPromptOptions {
  customPrompt?: string
  forceSystemPrompt?: string
  selectedTools?: string[]
  hiddenTools?: string[]
  toolSnippets?: Record<string, string>
  toolGuidelines?: Record<string, string[]>
  promptGuidelines?: string[]
  appendSystemPrompt?: string
  sections?: Record<string, string>
  model?: SystemPromptModel
  cwd: string
  contextFiles?: Array<{
    path: string
    content: string
  }>
  skills?: Skill[]
}

export type NormalizedBuildSystemPromptOptions = BuildSystemPromptOptions & {
  selectedTools: string[]
  hiddenTools: string[]
  toolSnippets: Record<string, string>
  toolGuidelines: Record<string, string[]>
  promptGuidelines: string[]
  appendSystemPrompt: string
  sections: Record<string, string>
  contextFiles: Array<{
    path: string
    content: string
  }>
  skills: Skill[]
}

export interface BeforeAgentStartEventBase {
  type: 'before_agent_start'
  readonly systemPrompt: string
  systemPromptOptions: NormalizedBuildSystemPromptOptions
}

export interface BeforeAgentStartUserEvent extends BeforeAgentStartEventBase {
  messageType: 'user'
  prompt: string
  images?: ImageContent[]
}

export interface BeforeAgentStartCustomEvent extends BeforeAgentStartEventBase {
  messageType: 'custom'
  message: CustomMessage
}

export type BeforeAgentStartEvent = BeforeAgentStartUserEvent | BeforeAgentStartCustomEvent

export type ToolCallEventResult = BeforeToolCallResult

export interface ExtensionRunner {
  emit: ((event: SessionBeforeCompactEvent) => Promise<SessionBeforeCompactResult | undefined>) & ((event: SessionCompactEvent | SessionTreeEvent | SessionShutdownEvent) => Promise<void>)
  hasHandlers: (type: string) => boolean
  createCommandContext: () => ExtensionContext & {
    getSystemPromptOptions: () => BeforeAgentStartEvent['systemPromptOptions']
  }
  emitToolCall: (event: ToolCallEvent) => Promise<ToolCallEventResult | undefined>
}

export interface AgentSession {
  readonly agent: Agent
  readonly sessionManager: SessionManager
  readonly settingsManager: SettingsManager
  subscribe: (listener: AgentSessionEventListener) => () => void
  dispose: () => void
  refreshContext: () => void
  get cacheWarmingStatus(): CacheWarmingStatus | undefined
  setCacheWarmingMode: (mode: CacheWarmingMode) => void
  get model(): Model<Api> | undefined
  get thinkingLevel(): ModelThinkingLevel
  get isStreaming(): boolean
  get isIdle(): boolean
  get systemPrompt(): string
  get retryAttempt(): number
  getActiveToolNames: () => string[]
  getCallableToolNames: () => string[]
  getAllTools: () => ToolInfo[]
  getToolDefinition: (name: string) => ToolDefinition | undefined
  setActiveToolsByName: (toolNames: string[]) => void
  get isCompacting(): boolean
  get messages(): AgentMessage[]
  get sessionId(): string
  prompt: (text: string, options?: PromptOptions) => Promise<void>
  sendCustomMessage: <T = unknown>(
    message: Pick<CustomMessage<T>, 'customType' | 'content' | 'display' | 'details'>,
    options?: {
      triggerTurn?: boolean
      deliverAs?: 'steer' | 'followUp' | 'nextTurn'
    },
  ) => Promise<void>
  abort: () => Promise<void>
  waitForIdle: () => Promise<void>
  setModel: (model: Model<Api>, options?: ModelMutationOptions) => Promise<void>
  setThinkingLevel: (level: ModelThinkingLevel, options?: ModelMutationOptions) => void
  compact: (customInstructions?: string) => Promise<CompactionResult>
  abortCompaction: () => void
  bindExtensions: (bindings: ExtensionBindings) => Promise<void>
  abortRetry: () => void
  get isRetrying(): boolean
  navigateTree: (
    targetId: string,
    options?: {
      summarize?: boolean
      customInstructions?: string
      replaceInstructions?: boolean
      label?: string
    },
  ) => Promise<{
    editorText?: string
    cancelled: boolean
    aborted?: boolean
    summaryEntry?: BranchSummaryEntry
  }>
  get extensionRunner(): ExtensionRunner
}

export interface BashOperations {
  exec: (
    command: string,
    cwd: string,
    options: {
      onData: (data: Buffer) => void
      signal?: AbortSignal
      timeout?: number
      env?: NodeJS.ProcessEnv
    },
  ) => Promise<{
    exitCode: number | null
  }>
}

export interface TruncationResult {
  content: string
  truncated: boolean
  truncatedBy: 'lines' | 'bytes' | null
  totalLines: number
  totalBytes: number
  outputLines: number
  outputBytes: number
  lastLinePartial: boolean
  firstLineExceedsLimit: boolean
  maxLines: number
  maxBytes: number
}

export interface BashToolDetails {
  truncation?: TruncationResult
  fullOutputPath?: string
  fullOutputError?: string
}

export interface BashToolInput {
  timeout?: number
  command: string
}

export type ExtensionHandler<E, R = undefined> = (event: E, ctx: ExtensionContext) => Promise<R | void> | R | void

export interface SessionStartEvent {
  type: 'session_start'
  reason: 'startup' | 'reload' | 'new' | 'resume' | 'fork'
  previousSessionFile?: string
}

export interface TreePreparation {
  targetId: string
  oldLeafId: string | null
  commonAncestorId: string | null
  entriesToSummarize: SessionEntry[]
  userWantsSummary: boolean
  customInstructions?: string
  replaceInstructions?: boolean
  label?: string
}

export interface SessionBeforeTreeEvent {
  type: 'session_before_tree'
  preparation: TreePreparation
  signal: AbortSignal
}

export interface SessionBeforeTreeResult {
  cancel?: boolean
  summary?: {
    summary: string
    details?: unknown
    usage?: Usage
  }
  customInstructions?: string
  replaceInstructions?: boolean
  label?: string
}

export interface ContextEvent {
  type: 'context'
  messages: AgentMessage[]
}

export interface ContextEventResult {
  messages?: AgentMessage[]
}

export interface ContextWithSystemEvent {
  type: 'context_with_system'
  messages: AgentMessage[]
}

export interface BeforeProviderRequestEvent {
  type: 'before_provider_request'
  payload: unknown
}

export type BeforeProviderRequestEventResult = unknown

export interface AfterProviderResponseEvent {
  type: 'after_provider_response'
  status: number
  headers: Record<string, string>
}

export interface ProviderStreamEvent {
  type: 'provider_stream_event'
  provider: ProviderId
  api: Api
  model: string
  data: unknown
}

export interface BeforeAgentStartEventResult {
  message?: Pick<CustomMessage, 'customType' | 'content' | 'display' | 'details'>
  systemPrompt?: string
}

export interface AgentStartEvent {
  type: 'agent_start'
}

export interface AgentEndEvent {
  type: 'agent_end'
  messages: AgentMessage[]
}

export interface CustomEntryDraft {
  type: 'custom'
  customType: string
  data?: unknown
}

export interface CustomMessageEntryDraft {
  type: 'custom_message'
  customType: string
  content: string | (TextContent | ImageContent)[]
  display: boolean
  details?: unknown
}

export interface ContextEditEntryDraft {
  type: 'context_edit'
  targetId: string
  replacement: ContextEditEntry['replacement']
}

export interface CompactionEntryDraft {
  type: 'compaction'
  summary: string
  firstKeptEntryId: string | null
  details?: unknown
  usage?: Usage
}

export type SessionBoundaryDraft
  = | CustomEntryDraft
    | CustomMessageEntryDraft
    | ContextEditEntryDraft
    | CompactionEntryDraft

export interface BoundaryContextPreview {
  contextEntries: ProjectedSessionEntry[]
  contextMessages: AgentMessage[]
  llmMessages: Message[]
  pendingMessages: AgentMessage[]
  canContinue: boolean
}

export type AgentActivityOutcome = 'completed' | 'aborted' | 'error'

export interface BoundaryState {
  entries: SessionBoundaryDraft[]
  continue: boolean
  context: BoundaryContextPreview
  outcome: AgentActivityOutcome
}

export interface AgentBeforeSettleEvent extends BoundaryState {
  type: 'agent_before_settle'
}

export interface BoundaryResult {
  entries?: SessionBoundaryDraft[]
  continue?: boolean
}

export type AgentBeforeSettleEventResult = BoundaryResult

export interface AgentSettledEvent {
  type: 'agent_settled'
  aborted: boolean
}

export interface TurnStartEvent {
  type: 'turn_start'
  turnIndex: number
  timestamp: number
}

export interface TurnEndEvent extends BoundaryState {
  type: 'turn_end'
  turnIndex: number
  message: AgentMessage
  toolResults: ToolResultMessage[]
  messageEntryId: string
  toolResultEntryIds: string[]
}

export type TurnEndEventResult = BoundaryResult

export interface MessageStartEvent {
  type: 'message_start'
  message: AgentMessage
}

export interface MessageUpdateEvent {
  type: 'message_update'
  message: AgentMessage
  assistantMessageEvent: AssistantMessageEvent
}

export interface MessageEndEvent {
  type: 'message_end'
  message: AgentMessage
}

export interface MessageEndEventResult {
  message?: AgentMessage
}

export type ModelSelectSource = 'set' | 'cycle' | 'restore'

export interface ModelSelectEvent {
  type: 'model_select'
  model: Model<Api>
  previousModel: Model<Api> | undefined
  source: ModelSelectSource
}

export interface ToolResultEventBase {
  type: 'tool_result'
  toolCallId: string
  parentToolCallId?: string
  input: Record<string, unknown>
  content: (TextContent | ImageContent)[]
  structuredContent?: JsonValue
  isError: boolean
  usage?: Usage
}

export interface ToolResultEvent extends ToolResultEventBase {
  toolName: string
  details: unknown
}

export interface ToolResultEventResult {
  content?: (TextContent | ImageContent)[]
  details?: unknown
  structuredContent?: JsonValue
  isError?: boolean
  usage?: Usage
}

export interface InputEvent {
  type: 'input'
  text: string
  images?: ImageContent[]
  source: InputSource
  streamingBehavior?: 'steer' | 'followUp'
}

export type InputEventResult
  = | {
    action: 'continue'
  }
  | {
    action: 'transform'
    text: string
    images?: ImageContent[]
  }
  | {
    action: 'handled'
  }

export interface PendingNamespace {
  namespace: ToolNamespace
  ready: Promise<void>
}

export interface EventBus {
  emit: (channel: string, data: unknown) => void
  on: (channel: string, handler: (data: unknown) => void) => () => void
}

// Only APIs bound by the in-process Buddy extension loader are exposed.
/* eslint-disable ts/method-signature-style -- Method parameter variance is part of the host contract. */
export interface ExtensionAPI {
  on(event: 'session_start', handler: ExtensionHandler<SessionStartEvent>): () => void
  on(
    event: 'session_before_compact',
    handler: ExtensionHandler<SessionBeforeCompactEvent, SessionBeforeCompactResult>,
  ): () => void
  on(event: 'session_compact', handler: ExtensionHandler<SessionCompactEvent>): () => void
  on(event: 'session_shutdown', handler: ExtensionHandler<SessionShutdownEvent>): () => void
  on(
    event: 'session_before_tree',
    handler: ExtensionHandler<SessionBeforeTreeEvent, SessionBeforeTreeResult>,
  ): () => void
  on(event: 'session_tree', handler: ExtensionHandler<SessionTreeEvent>): () => void
  on(event: 'context', handler: ExtensionHandler<ContextEvent, ContextEventResult>): () => void
  on(event: 'context_with_system', handler: ExtensionHandler<ContextWithSystemEvent, ContextEventResult>): () => void
  on(
    event: 'before_provider_request',
    handler: ExtensionHandler<BeforeProviderRequestEvent, BeforeProviderRequestEventResult>,
  ): () => void
  on(event: 'after_provider_response', handler: ExtensionHandler<AfterProviderResponseEvent>): () => void
  on(event: 'provider_stream_event', handler: ExtensionHandler<ProviderStreamEvent>): () => void
  on(
    event: 'before_agent_start',
    handler: ExtensionHandler<BeforeAgentStartEvent, BeforeAgentStartEventResult>,
  ): () => void
  on(event: 'agent_start', handler: ExtensionHandler<AgentStartEvent>): () => void
  on(event: 'agent_end', handler: ExtensionHandler<AgentEndEvent>): () => void
  on(
    event: 'agent_before_settle',
    handler: ExtensionHandler<AgentBeforeSettleEvent, AgentBeforeSettleEventResult>,
  ): () => void
  on(event: 'agent_settled', handler: ExtensionHandler<AgentSettledEvent>): () => void
  on(event: 'turn_start', handler: ExtensionHandler<TurnStartEvent>): () => void
  on(event: 'turn_end', handler: ExtensionHandler<TurnEndEvent, TurnEndEventResult>): () => void
  on(event: 'message_start', handler: ExtensionHandler<MessageStartEvent>): () => void
  on(event: 'message_update', handler: ExtensionHandler<MessageUpdateEvent>): () => void
  on(event: 'message_end', handler: ExtensionHandler<MessageEndEvent, MessageEndEventResult>): () => void
  on(event: 'model_select', handler: ExtensionHandler<ModelSelectEvent>): () => void
  on(event: 'tool_call', handler: ExtensionHandler<ToolCallEvent, ToolCallEventResult>): () => void
  on(event: 'tool_result', handler: ExtensionHandler<ToolResultEvent, ToolResultEventResult>): () => void
  on(event: 'input', handler: ExtensionHandler<InputEvent, InputEventResult>): () => void
  registerTool<TParams extends TSchema = TSchema, TDetails = unknown>(tool: ToolDefinition<TParams, TDetails>): void
  registerFlag(
    name: string,
    options:
      | {
        description?: string
        type: 'boolean'
        default?: boolean
      }
      | {
        description?: string
        type: 'string'
        default?: string
      },
  ): void
  getFlag(name: string): boolean | string | undefined
  appendEntry<T = unknown>(customType: string, data?: T): void
  getActiveTools(): string[]
  getAllTools(): ToolInfo[]
  getPendingNamespaces(): PendingNamespace[]
  getSettings(): Settings
  setActiveTools(toolNames: string[]): void
  events: EventBus
}
/* eslint-enable ts/method-signature-style */

export type ExtensionFactory = (pi: ExtensionAPI) => void | Promise<void>

export type InlineExtension
  = | ExtensionFactory
    | {
      name: string
      factory: ExtensionFactory
      hidden?: boolean
      replaceable?: boolean
      builtin?: boolean
    }

export interface EditToolDetails {
  diff: string
  patch: string
  firstChangedLine?: number
}

export interface EditToolInput {
  path: string
  edits: {
    oldText: string
    newText: string
  }[]
}

export interface ReadToolDetails {
  truncation?: TruncationResult
  imageUnsupportedByModel?: string
}

export interface ReadOperations {
  readFile: (absolutePath: string) => Promise<Buffer>
  access: (absolutePath: string) => Promise<void>
  detectImageMimeType?: (absolutePath: string) => Promise<string | null | undefined>
  createReadStream?: (
    absolutePath: string,
    options: {
      signal?: AbortSignal
    },
  ) => AsyncIterable<Uint8Array>
}

export interface ReadToolOptions {
  autoResizeImages?: boolean
  resizeOptions?: ModelImageResizeOptions
  operations?: ReadOperations
}

export type HandlerFn = (...args: unknown[]) => Promise<unknown>

export interface RegisteredTool {
  definition: ToolDefinition
  sourceInfo: SourceInfo
}

export interface ExtensionFlag {
  name: string
  description?: string
  type: 'boolean' | 'string'
  default?: boolean | string
  extensionPath: string
}

export interface Extension {
  path: string
  resolvedPath: string
  hidden?: boolean
  replaceable?: boolean
  sourceInfo: SourceInfo
  messageRenderers: Map<string, unknown>
  commands: Map<string, unknown>
  shortcuts: Map<string, unknown>
  handlers: Map<string, HandlerFn[]>
  tools: Map<string, RegisteredTool>
  flags: Map<string, ExtensionFlag>
}

export interface ExtensionRuntime extends Pick<
  ExtensionAPI,
  'getSettings' | 'getAllTools' | 'getActiveTools' | 'setActiveTools' | 'appendEntry'
> {
  flagValues: Map<string, boolean | string>
  pendingNamespaces: Map<string, PendingNamespace>
  assertActive: () => void
  invalidate: (message?: string) => void
  reportError: (error: ExtensionError) => void
  refreshTools: () => void
}

export interface LoadExtensionsResult {
  extensions: Extension[]
  errors: Array<{
    path: string
    error: string
  }>
  warnings?: Array<{
    path: string
    warning: string
  }>
  runtime: ExtensionRuntime
}

export interface ResourceCollision {
  resourceType: 'extension' | 'skill' | 'prompt' | 'theme'
  name: string
  winnerPath: string
  loserPath: string
  winnerSource?: string
  loserSource?: string
}

export interface ResourceDiagnostic {
  type: 'warning' | 'error' | 'collision'
  message: string
  path?: string
  collision?: ResourceCollision
}

export interface PromptTemplate {
  name: string
  description: string
  argumentHint?: string
  content: string
  sourceInfo: SourceInfo
  filePath: string
}

export interface PathMetadata {
  source: string
  scope: SourceScope
  origin: 'package' | 'top-level'
  baseDir?: string
  changelogPath?: string
  packageRoot?: string
}

export interface ResourceExtensionPaths {
  skillPaths?: Array<{
    path: string
    metadata: PathMetadata
  }>
  promptPaths?: Array<{
    path: string
    metadata: PathMetadata
  }>
  themePaths?: Array<{
    path: string
    metadata: PathMetadata
  }>
}

export interface ResourceLoaderReloadOptions {
  resolveProjectTrust?: (input: { extensionsResult: LoadExtensionsResult }) => Promise<boolean>
}

export interface ResourceLoader {
  getExtensions: () => LoadExtensionsResult
  getSkills: () => {
    skills: Skill[]
    diagnostics: ResourceDiagnostic[]
  }
  getPrompts: () => {
    prompts: PromptTemplate[]
    diagnostics: ResourceDiagnostic[]
  }
  getThemes: () => {
    themes: unknown[]
    diagnostics: ResourceDiagnostic[]
  }
  getAgentsFiles: () => {
    agentsFiles: Array<{
      path: string
      content: string
    }>
  }
  getSystemPrompt: () => string | undefined
  getSystemPromptSource: () => | {
    path: string
  }
  | undefined
  getAppendSystemPrompt: () => string[]
  getAppendSystemPromptSources: () => Array<{
    path: string
  }>
  extendResources: (paths: ResourceExtensionPaths) => void
  reload: (options?: ResourceLoaderReloadOptions) => Promise<void>
}

export interface CreateAgentSessionOptions {
  cwd?: string
  agentDir?: string
  model?: Model<Api>
  thinkingLevel?: ModelThinkingLevel
  resourceLoader?: ResourceLoader
  sessionManager?: SessionManager
  settingsManager?: SettingsManager
  sessionStartEvent?: SessionStartEvent
}

export type FileEntry = SessionHeader | SessionEntry
