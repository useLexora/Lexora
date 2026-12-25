// Buddy service contracts adapted from Pi 1.10.0 (MIT). See LICENSE.pi.
export type TranscriptMessages = readonly { role: string }[]

export type KnownApi
  = | 'openai-completions'
    | 'mistral-conversations'
    | 'openai-responses'
    | 'azure-openai-responses'
    | 'openai-codex-responses'
    | 'anthropic-messages'
    | 'bedrock-converse-stream'
    | 'google-generative-ai'
    | 'google-vertex'
    | 'google-interactions'
    | 'pi-messages'

export type Api = KnownApi | (string & Record<never, never>)

export type ProviderId = string

export type ModelInputModality = 'image' | 'text'

export interface ModelInputLimits {
  maxRequestBytes?: number
  images?: {
    resize?: {
      maxWidth?: number
      maxHeight?: number
      maxBytes?: number
      jpegQuality?: number
    }
    maxPerMessage?: number
    maxPerRequest?: number
  }
}

export interface ModelCost {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  imageOutput?: number
  tiers?: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    inputTokensAbove: number
  }[]
}

export interface BaseModel<TApi extends string> {
  id: string
  name: string
  api: TApi
  provider: ProviderId
  baseUrl: string
  input: ModelInputModality[]
  inputLimits?: ModelInputLimits
  cost: ModelCost
  headers?: Record<string, string>
  rank?: number
  label?: string
}

export type ModelThinkingLevel = 'high' | 'low' | 'max' | 'medium' | 'minimal' | 'xhigh' | 'off'

export type ThinkingLevelMap = Partial<Record<ModelThinkingLevel, string | null>>

export interface ModelPromptCache {
  short?: number
  long?: number
}

export type SamplingParams = Record<string, unknown>

export type SamplingParamsByThinkingLevel = Partial<Record<ModelThinkingLevel, SamplingParams>>

export interface OpenAICompletionsCompat {
  supportsStore?: boolean
  supportsDeveloperRole?: boolean
  supportsReasoningEffort?: boolean
  supportsUsageInStreaming?: boolean
  supportsFinishReason?: boolean
  maxTokensField?: 'max_completion_tokens' | 'max_tokens'
  requiresToolResultName?: boolean
  requiresAssistantAfterToolResult?: boolean
  requiresNonNullAssistantContent?: boolean
  requiresToolsWithToolHistory?: boolean
  requiresThinkingAsText?: boolean
  requiresReasoningContentOnAssistantMessages?: boolean
  thinkingFormat?:
    | 'ant-ling'
    | 'baseten'
    | 'chat-template'
    | 'deepseek'
    | 'openai'
    | 'openrouter'
    | 'qwen'
    | 'qwen-chat-template'
    | 'string-thinking'
    | 'together'
    | 'zai'
  chatTemplateKwargs?: Record<
    string,
    | string
    | number
    | boolean
    | {
      $var: 'thinking.budget' | 'thinking.effort' | 'thinking.enabled'
      omitWhenOff?: boolean
    }
    | null
  >
  chatTemplateArgs?: Record<
    string,
    | string
    | number
    | boolean
    | {
      $var: 'thinking.budget' | 'thinking.effort' | 'thinking.enabled'
      omitWhenOff?: boolean
    }
    | null
  >
  openRouterRouting?: {
    allow_fallbacks?: boolean
    require_parameters?: boolean
    data_collection?: 'allow' | 'deny'
    zdr?: boolean
    enforce_distillable_text?: boolean
    order?: string[]
    only?: string[]
    ignore?: string[]
    quantizations?: string[]
    sort?:
      | string
      | {
        by?: string
        partition?: string | null
      }
    max_price?: {
      prompt?: string | number
      completion?: string | number
      image?: string | number
      audio?: string | number
      request?: string | number
    }
    preferred_min_throughput?:
      | number
      | {
        p50?: number
        p75?: number
        p90?: number
        p99?: number
      }
    preferred_max_latency?:
      | number
      | {
        p50?: number
        p75?: number
        p90?: number
        p99?: number
      }
  }
  vercelGatewayRouting?: {
    only?: string[]
    order?: string[]
  }
  zaiToolStream?: boolean
  thinkingTokenBudgetField?: 'thinking_budget' | 'thinking_budget_tokens' | 'thinking_token_budget'
  supportsThinkingTokenBudget?: boolean
  supportsOpenAIGrammarTools?: boolean
  supportsMidConvoSystemMessages?: boolean
  supportsMidConvoToolAdditions?: boolean
  supportsStrictMode?: boolean
  cacheControlFormat?: 'anthropic'
  sendSessionAffinityHeaders?: boolean
  sessionAffinityFormat?: 'openai' | 'openrouter' | 'openai-nosession'
  promptCacheKeyMode?: 'auto' | 'disabled' | 'enabled'
  supportsLongCacheRetention?: boolean
  vllmPriority?: number
}

export interface OpenAIResponsesCompat {
  supportsDeveloperRole?: boolean
  supportsMidConvoSystemMessages?: boolean
  sessionAffinityFormat?: 'openai' | 'openrouter' | 'openai-nosession'
  promptCacheKeyMode?: 'auto' | 'disabled' | 'enabled'
  supportsLongCacheRetention?: boolean
  supportsStrictMode?: boolean
  supportsOpenAIGrammarTools?: boolean
  supportsAdditionalTools?: boolean
  supportsToolSearch?: boolean
  supportsExplicitPromptCacheMode?: boolean
  supportsMidConvoEffort?: boolean
  supportsMaxOutputTokens?: boolean
}

export interface AnthropicMessagesCompat {
  supportsEagerToolInputStreaming?: boolean
  supportsLongCacheRetention?: boolean
  sendSessionAffinityHeaders?: boolean
  sessionAffinityFormat?: 'openrouter'
  supportsCacheControlOnTools?: boolean
  supportsTemperature?: boolean
  forceAdaptiveThinking?: boolean
  allowEmptySignature?: boolean
  supportsStrictTools?: boolean
  supportsMidConvoEffort?: boolean
  supportsMidConvoSystemMessages?: boolean
  supportsMidConvoToolChanges?: boolean
  supportsMessageThreads?: boolean
  allowedFallbackModels?: {
    provider: string
    model: string
    cost: {
      input: number
      output: number
      cacheRead: number
      cacheWrite: number
      imageOutput?: number
      tiers?: {
        input: number
        output: number
        cacheRead: number
        cacheWrite: number
        inputTokensAbove: number
      }[]
    }
  }[]
}

export interface BedrockCompat {
  supportsStrictMode?: boolean
  supportsReasoningReplay?: boolean
}

export interface MistralConversationsCompat {
  supportsMidConvoSystemMessages?: boolean
  supportsStrictMode?: boolean
}

export interface GoogleCompat {
  supportsStrictMode?: boolean
}

export interface Model<TApi extends Api> extends BaseModel<TApi> {
  type?: 'chat'
  reasoning: boolean
  thinkingLevelMap?: ThinkingLevelMap
  promptCache?: ModelPromptCache
  contextWindow: number
  maxTokens: number
  samplingParams?: SamplingParams
  samplingParamsByThinkingLevel?: SamplingParamsByThinkingLevel
  compat?: TApi extends 'openai-completions'
    ? OpenAICompletionsCompat
    : TApi extends 'openai-responses' | 'azure-openai-responses' | 'openai-codex-responses'
      ? OpenAIResponsesCompat
      : TApi extends 'anthropic-messages'
        ? AnthropicMessagesCompat
        : TApi extends 'bedrock-converse-stream'
          ? BedrockCompat
          : TApi extends 'mistral-conversations'
            ? MistralConversationsCompat
            : TApi extends 'google-generative-ai' | 'google-vertex'
              ? GoogleCompat
              : never
}

export type KnownImageApi = 'openrouter-chat-images' | 'openrouter-images' | 'pi-image'

export type ImageApi = KnownImageApi | (string & Record<never, never>)

export interface ImageModel<TApi extends ImageApi> extends BaseModel<TApi> {
  type: 'image'
  output: ('text' | 'image')[]
}

export type KnownClassifierApi
  = | 'typesafe-system-one'
    | 'cloudflare-workers-ai-system-one'
    | 'llama-cpp-classify'
    | 'openai-decisions'
    | 'pi-decision'

export type ClassifierApi = KnownClassifierApi | (string & Record<never, never>)

export interface SystemOneCompat {
  imageInput?: 'assets' | 'images' | 'state-image-urls'
  sendImageOptInHeader?: boolean
}

export interface ClassifierModel<TApi extends ClassifierApi> extends BaseModel<TApi> {
  type: 'classifier'
  contextWindow: number
  compat?: TApi extends 'typesafe-system-one' | 'cloudflare-workers-ai-system-one' ? SystemOneCompat : never
}

export interface ModelTypeMap {
  chat: Model<Api>
  image: ImageModel<ImageApi>
  classifier: ClassifierModel<ClassifierApi>
}

export type ModelType = keyof ModelTypeMap

export type AnyModel = ModelTypeMap[ModelType]

export interface TextContent {
  type: 'text'
  text: string
  textSignature?: string
}

export type GrammarFormat = 'openai_lark' | 'openai_regex'

export type GrammarVariants = Partial<Record<GrammarFormat, string>>

export type ConstrainedSamplingConfig
  = | {
    type: 'json_schema'
    strict: 'prefer' | 'require'
  }
  | {
    type: 'grammar'
    variants: GrammarVariants
  }

export interface Tool<TParameters extends object = object> {
  name: string
  description: string
  parameters: TParameters
  constrainedSampling?: false | ConstrainedSamplingConfig
}

export interface ToolReference {
  name: string
}

export interface SystemMessage {
  role: 'system'
  content: string | TextContent[]
  sections?: Record<string, string | null>
  toolsAdded?: Tool[]
  toolsRemoved?: ToolReference[]
  timestamp: number
}

export interface ImageContent {
  type: 'image'
  data: string
  mimeType: string
}

export interface UserMessage {
  role: 'user'
  content: string | (TextContent | ImageContent)[]
  timestamp: number
}

export interface ThinkingContent {
  type: 'thinking'
  thinking: string
  thinkingSignature?: string
  redacted?: boolean
}

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | JsonObject

export interface JsonObject {
  [key: string]: JsonValue
}

export interface ToolCall {
  type: 'toolCall'
  id: string
  name: string
  arguments: JsonObject
  thoughtSignature?: string
  namespace?: string
  argumentsError?: string
}

export interface DiagnosticErrorInfo {
  name?: string
  message: string
  stack?: string
  code?: string | number
}

export interface AssistantMessageDiagnostic {
  type: string
  timestamp: number
  error?: DiagnosticErrorInfo
  details?: JsonObject
}

export interface Usage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  cacheWrite1h?: number
  reasoning?: number
  imageOutput?: number
  totalTokens: number
  cost: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    total: number
    totalFromProvider?: boolean
  }
}

export type StopReason = 'pending' | 'stop' | 'length' | 'toolUse' | 'error' | 'aborted' | 'deferred'

export interface DeferredHandle {
  provider: string
  modelId: string
  api: string
  id: string
  expiresAt?: number
  pollAfterMs?: number
  data?: JsonValue
}

export interface AssistantMessage {
  role: 'assistant'
  content: (TextContent | ThinkingContent | ToolCall)[]
  api: Api
  provider: ProviderId
  model: string
  responseModel?: string
  responseId?: string
  providerThinkingLevel?: string
  thinkingLevel?: ModelThinkingLevel
  diagnostics?: AssistantMessageDiagnostic[]
  usage: Usage
  stopReason: StopReason
  deferred?: DeferredHandle
  errorMessage?: string
  rawStopReason?: string
  endTurn?: boolean
  timestamp: number
  durationMs?: number
}

export type IsAny<T> = 0 extends 1 & T ? true : false

export type IsExactlyJsonValue<T> = [T] extends [JsonValue] ? ([JsonValue] extends [T] ? true : false) : false

export type IsJsonProperty<T>
  = IsAny<T> extends true
    ? false
    : unknown extends T
      ? false
      : [Exclude<T, undefined>] extends [never]
          ? true
          : IsJsonCompatible<Exclude<T, undefined>>

export type InvalidJsonKeys<T extends object> = {
  [TKey in keyof T]-?: TKey extends string | number ? (IsJsonProperty<T[TKey]> extends true ? never : TKey) : TKey
}[keyof T]

export type IsJsonCompatible<T>
  = IsAny<T> extends true
    ? false
    : unknown extends T
      ? false
      : IsExactlyJsonValue<T> extends true
        ? true
        : T extends null | boolean | number | string
          ? true
          : T extends undefined
            ? false
            : T extends readonly (infer TItem)[]
              ? IsJsonCompatible<TItem>
              : T extends (...args: never[]) => unknown
                ? false
                : T extends object
                  ? [InvalidJsonKeys<T>] extends [never]
                      ? true
                      : false
                  : false

export type JsonRepresentation<T>
  = IsAny<T> extends true
    ? JsonValue
    : unknown extends T
      ? JsonValue
      : [T] extends [JsonValue]
          ? T
          : T extends readonly unknown[]
            ? {
                [TKey in keyof T]: JsonRepresentation<Exclude<T[TKey], undefined>>
              }
            : T extends object
              ? {
                  [TKey in keyof T]: JsonRepresentation<Exclude<T[TKey], undefined>>
                }
              : never

export interface NestedToolCallRecord {
  id: string
  name: string
  arguments?: JsonObject
  argumentsBytes?: number
  status: 'ok' | 'error' | 'unfinished'
  durationMs?: number
  error?: string
}

export interface NestedToolCalls {
  calls: NestedToolCallRecord[]
  complete: boolean
}

export type ToolResultMessage<TDetails = JsonValue>
  = IsJsonCompatible<TDetails> extends true
    ? {
        role: 'toolResult'
        toolCallId: string
        toolName: string
        content: (TextContent | ImageContent)[]
        details?: JsonRepresentation<TDetails>
        usage?: Usage
        nestedCalls?: NestedToolCalls
        isError: boolean
        timestamp: number
        durationMs?: number
      }
    : never

export type Message = SystemMessage | UserMessage | AssistantMessage | ToolResultMessage

export interface Context {
  systemPrompt?: string
  messages: Message[]
  tools?: Tool[]
}

export type AssistantMessageEvent
  = | {
    type: 'start'
    partial: AssistantMessage
  }
  | {
    type: 'text_start'
    contentIndex: number
    partial: AssistantMessage
  }
  | {
    type: 'text_delta'
    contentIndex: number
    delta: string
    partial: AssistantMessage
  }
  | {
    type: 'text_end'
    contentIndex: number
    content: string
    partial: AssistantMessage
  }
  | {
    type: 'thinking_start'
    contentIndex: number
    partial: AssistantMessage
  }
  | {
    type: 'thinking_delta'
    contentIndex: number
    delta: string
    partial: AssistantMessage
  }
  | {
    type: 'thinking_end'
    contentIndex: number
    content: string
    partial: AssistantMessage
  }
  | {
    type: 'toolcall_start'
    contentIndex: number
    partial: AssistantMessage
  }
  | {
    type: 'toolcall_delta'
    contentIndex: number
    delta: string
    partial: AssistantMessage
  }
  | {
    type: 'toolcall_end'
    contentIndex: number
    toolCall: ToolCall
    partial: AssistantMessage
  }
  | {
    type: 'done'
    reason: Extract<StopReason, 'stop' | 'length' | 'toolUse' | 'deferred'>
    message: AssistantMessage
  }
  | {
    type: 'error'
    reason: Extract<StopReason, 'aborted' | 'error'>
    error: AssistantMessage
  }

export interface LazyStreamObserver {
  onEvent?: (event: AssistantMessageEvent) => void
  onResult?: (result: AssistantMessage | undefined) => void
}

// The native channel and test providers implement this public surface.
// No private fields from a specific stream implementation are required.
export interface AssistantMessageEventStream extends AsyncIterable<AssistantMessageEvent> {
  push: (event: AssistantMessageEvent) => void
  end: (result?: AssistantMessage) => void
  result: () => Promise<AssistantMessage>
}

export type ProviderHeaders = Record<string, string | null>

export interface ModelAuth {
  apiKey?: string
  headers?: ProviderHeaders
  baseUrl?: string
}

export type ProviderEnv = Record<string, string>

export interface AuthResult {
  auth: ModelAuth
  env?: ProviderEnv
  source?: string
}

export type AuthType = 'api_key' | 'oauth'

export interface AuthInfoLink {
  url: string
  label?: string
}

export type AuthEvent
  = | {
    type: 'info'
    message: string
    links?: readonly AuthInfoLink[]
  }
  | {
    type: 'auth_url'
    url: string
    instructions?: string
  }
  | {
    type: 'device_code'
    userCode: string
    verificationUri: string
    openBrowserOnConfirm?: boolean
    copyCodeOnConfirm?: boolean
    intervalSeconds?: number
    expiresInSeconds?: number
  }
  | {
    type: 'progress'
    message: string
  }

export type AuthPrompt = {
  signal?: AbortSignal
} & (
  | {
    type: 'text'
    message: string
    placeholder?: string
  }
  | {
    type: 'secret'
    message: string
    placeholder?: string
  }
  | {
    type: 'select'
    message: string
    options: readonly {
      id: string
      label: string
      description?: string
    }[]
  }
  | {
    type: 'manual_code'
    message: string
    placeholder?: string
  }
)

export interface AuthInteraction {
  signal?: AbortSignal
  prompt: (prompt: AuthPrompt) => Promise<string>
  notify: (event: AuthEvent) => void
}

export interface AuthOperationOptions {
  signal?: AbortSignal
}

export interface ApiKeyCredential {
  type: 'api_key'
  key?: string
  env?: ProviderEnv
}

export interface OAuthCredentials {
  refresh: string
  access: string
  expires: number
  [key: string]: unknown
}

export interface OAuthCredential extends OAuthCredentials {
  type: 'oauth'
}

export type Credential = ApiKeyCredential | OAuthCredential

export interface CredentialInfo {
  providerId: string
  type: Credential['type']
}

export interface CredentialStore {
  read: (providerId: string, options?: AuthOperationOptions) => Promise<Credential | undefined>
  list: (options?: AuthOperationOptions) => Promise<readonly CredentialInfo[]>
  modify: (
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ) => Promise<Credential | undefined>
  delete: (providerId: string, options?: AuthOperationOptions) => Promise<void>
}

export type ProviderAuthInteraction = AuthInteraction & {
  signal: AbortSignal
}

export interface AuthContext {
  env: (name: string) => Promise<string | undefined>
  fileExists: (path: string) => Promise<boolean>
}

export interface AuthCheck {
  source?: string
  type: 'api_key' | 'oauth'
}

export interface ApiKeyAuth {
  name: string
  login?: (interaction: ProviderAuthInteraction) => Promise<ApiKeyCredential>
  check?: (input: {
    ctx: AuthContext
    credential?: ApiKeyCredential
    signal: AbortSignal
  }) => Promise<AuthCheck | undefined>
  resolve: (input: {
    ctx: AuthContext
    credential?: ApiKeyCredential
    signal: AbortSignal
  }) => Promise<AuthResult | undefined>
}

export interface LoginOptions {
  getDeviceId?: () => string
  agentName?: string
}

export interface OAuthAuth {
  name: string
  isSubscription?: boolean
  loginLabel?: string
  signedInLabel?: string
  login: (interaction: ProviderAuthInteraction, options?: LoginOptions) => Promise<OAuthCredential>
  refresh: (credential: OAuthCredential, signal: AbortSignal) => Promise<OAuthCredential>
  toAuth: (credential: OAuthCredential) => Promise<ModelAuth>
}

export interface ProviderAuth {
  apiKey?: ApiKeyAuth
  oauth?: OAuthAuth
}

export type ProviderModel<TApi extends Api> = Model<TApi> | ImageModel<ImageApi> | ClassifierModel<ClassifierApi>

export interface ModelsStoreEntry {
  models: readonly AnyModel[]
  lastModified?: number
  checkedAt?: number
  etag?: string
}

export interface ModelsPublication {
  persist?: ModelsStoreEntry | null
  update?: () => void
}

export interface RefreshModelsContext {
  credential?: Credential
  stored?: Readonly<ModelsStoreEntry>
  publish: (publication: ModelsPublication) => Promise<boolean>
  allowNetwork: boolean
  force?: boolean
  signal: AbortSignal
  baseUrl?: string
}

// Provider input after normalization. Prompt and tool changes are system
// messages by this point and cannot also be supplied as top-level fields.
export interface TranscriptContext {
  messages: Message[]
  systemPrompt?: never
  tools?: never
}

export type FetchFunction = typeof globalThis.fetch

export interface ProviderResponse {
  status: number
  headers: Record<string, string>
}

export type UserAgentMode
  = | 'short'
    | 'detailed'
    | {
      custom: string
    }

export interface ClientAttribution {
  name: string
  url: string
  categories?: string[]
}

export interface ClientIdentity {
  userAgent?: UserAgentMode
  attribution?: ClientAttribution | null
  version?: string
}

export interface ProviderRequestOptions<TModel = Model<Api>> {
  signal?: AbortSignal
  apiKey?: string
  fetch?: FetchFunction
  env?: ProviderEnv
  onPayload?: (payload: unknown, model: TModel) => unknown | undefined | Promise<unknown | undefined>
  onResponse?: (response: ProviderResponse, model: TModel) => void | Promise<void>
  headers?: ProviderHeaders
  identity?: ClientIdentity
  timeoutMs?: number
  maxRetries?: number
  maxRetryDelayMs?: number
}

export type Transport = 'sse' | 'websocket' | 'websocket-cached' | 'auto'

export type CacheRetention = 'long' | 'none' | 'short'

export interface StreamOptions extends ProviderRequestOptions<Model<Api>> {
  onResponse?: (response: ProviderResponse, model: Model<Api>) => void | Promise<void>
  onProviderStreamEvent?: (data: unknown, model: Model<Api>) => void | Promise<void>
  temperature?: number
  samplingParams?: SamplingParams
  maxTokens?: number
  transport?: Transport
  cacheRetention?: CacheRetention
  sessionId?: string
  disableContinuation?: boolean
  websocketConnectTimeoutMs?: number
  metadata?: Record<string, unknown>
}

export type ToolChoice = 'auto' | 'none'

export type ThinkingLevel = 'high' | 'low' | 'max' | 'medium' | 'minimal' | 'xhigh'

export interface ThinkingBudgets {
  minimal?: number
  low?: number
  medium?: number
  high?: number
}

export interface SimpleStreamOptions extends StreamOptions {
  toolChoice?: ToolChoice
  reasoning?: ThinkingLevel
  deferred?:
    | boolean
    | {
      window?: '15m' | '1h' | '24h'
    }
  thinkingBudgets?: ThinkingBudgets
}

export interface DeferredFetchOptions extends ProviderRequestOptions<Model<Api>> {
  wait?: number
}

export type DeferredCancelOptions = ProviderRequestOptions<Model<Api>>

export type ImagesInputContent = TextContent | ImageContent

export interface ImagesContext {
  input: ImagesInputContent[]
}

export interface ImagesOptions extends ProviderRequestOptions<ImageModel<ImageApi>> {
  aspectRatio?: string
  size?: string
  sessionId?: string
  metadata?: Record<string, unknown>
}

export type ImagesOutputContent = TextContent | ImageContent

export type ImagesStopReason = 'stop' | 'error' | 'aborted'

export interface AssistantImages {
  api: ImageApi
  provider: ProviderId
  model: string
  output: ImagesOutputContent[]
  responseId?: string
  usage?: Usage
  stopReason: ImagesStopReason
  errorMessage?: string
  timestamp: number
}

export interface ClassifierChoiceQuestion {
  type: 'choice'
  instructions: string
  criteria: Record<string, string>
}

export interface ClassifierScoreQuestion {
  type: 'score'
  instructions: string
  criteria: string[]
}

export interface ClassifierBoolQuestion {
  type: 'bool'
  instructions: string
  criteria: {
    true: string
    false: string
  }
}

export type ClassifierQuestion = ClassifierChoiceQuestion | ClassifierScoreQuestion | ClassifierBoolQuestion

export interface ClassifierContext {
  state: JsonObject
  images?: ImageContent[]
  questions: Record<string, ClassifierQuestion>
}

export interface ClassifierOptions extends ProviderRequestOptions<ClassifierModel<ClassifierApi>> {
  temperature?: number
  sessionId?: string
}

export interface ClassifierChoiceAnswer {
  type: 'choice'
  choice: string
  probabilities: Record<string, number>
  confidence: number
}

export interface ClassifierScoreAnswer {
  type: 'score'
  score: number
  confidence: number
}

export interface ClassifierBoolAnswer {
  type: 'bool'
  probability: number
}

export type ClassifierAnswer = ClassifierChoiceAnswer | ClassifierScoreAnswer | ClassifierBoolAnswer

export type ClassifierStopReason = 'stop' | 'error' | 'aborted'

export interface ClassifierResult {
  api: ClassifierApi
  provider: ProviderId
  model: string
  answers: Record<string, ClassifierAnswer>
  usage?: Usage
  responseId?: string
  stopReason: ClassifierStopReason
  errorMessage?: string
  timestamp: number
}

/* eslint-disable ts/method-signature-style -- Method parameter variance is part of the host contract. */
export interface Provider<TApi extends Api = Api> {
  readonly id: string
  readonly name: string
  readonly baseUrl?: string
  readonly headers?: ProviderHeaders
  readonly auth: ProviderAuth
  getModels(): readonly Model<TApi>[]
  getAllModels?(): readonly ProviderModel<TApi>[]
  refreshModels?(context: RefreshModelsContext): Promise<void>
  readonly refreshModelsAuth?: 'credential' | 'configured'
  filterModels?(models: readonly Model<TApi>[], credential: Credential | undefined): readonly Model<TApi>[]
  filterAllModels?(
    models: readonly ProviderModel<TApi>[],
    credential: Credential | undefined,
  ): readonly ProviderModel<TApi>[]
  stream(model: Model<TApi>, context: TranscriptContext, options?: StreamOptions): AssistantMessageEventStream
  streamSimple(
    model: Model<TApi>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream
  fetchDeferred?(
    model: Model<TApi>,
    handle: DeferredHandle,
    options?: DeferredFetchOptions,
  ): AssistantMessageEventStream
  cancelDeferred?(model: Model<TApi>, handle: DeferredHandle, options?: DeferredCancelOptions): Promise<void>
  generateImages?(
    model: ImageModel<ImageApi>,
    context: ImagesContext,
    options?: ImagesOptions,
  ): Promise<AssistantImages>
  classify?(
    model: ClassifierModel<ClassifierApi>,
    context: ClassifierContext,
    options?: ClassifierOptions,
  ): Promise<ClassifierResult>
}
/* eslint-enable ts/method-signature-style */

export interface ModelsRequestTransforms {
  transformHeaders?: (headers: ProviderHeaders) => ProviderHeaders | Promise<ProviderHeaders>
}

export type ModelsSimpleStreamOptions = SimpleStreamOptions & ModelsRequestTransforms

export interface Models {
  streamSimple: (model: Model<Api>, context: Context, options?: ModelsSimpleStreamOptions) => AssistantMessageEventStream
  completeSimple: (model: Model<Api>, context: Context, options?: ModelsSimpleStreamOptions) => Promise<AssistantMessage>
}

/* eslint-disable ts/method-signature-style -- Method parameter variance is part of the host contract. */
export interface ProviderStreams {
  stream(model: Model<Api>, context: TranscriptContext, options?: StreamOptions): AssistantMessageEventStream
  streamSimple(
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream
  fetchDeferred?(
    model: Model<Api>,
    handle: DeferredHandle,
    options?: DeferredFetchOptions,
  ): AssistantMessageEventStream
  cancelDeferred?(model: Model<Api>, handle: DeferredHandle, options?: DeferredCancelOptions): Promise<void>
}
/* eslint-enable ts/method-signature-style */

export interface ModelsRefreshOptions {
  allowNetwork?: boolean
  providers?: readonly string[]
  force?: boolean
  signal?: AbortSignal
}

export interface ModelsRefreshResult {
  aborted: boolean
  errors: ReadonlyMap<string, Error>
}

export type CacheWarmingPhase = 'streaming' | 'idle'

export type CacheWarmingAction = 'warm' | 'stop'

export interface CacheWarmingDecision {
  phase: CacheWarmingPhase
  warmCost: number
  missCost: number
  continuationProbability: number
  expectedSavings: number
  economicsAvailable: boolean
  action: CacheWarmingAction
}

export interface ModelImageResizeOptions {
  maxWidth?: number
  maxHeight?: number
  maxBytes?: number
  jpegQuality?: number
}
