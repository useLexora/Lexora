import type { BuddyModelRuntime } from '../../providers/nativeModelRuntime'
import type { Api, AssistantMessage, ImageContent, Message, Model } from '../contracts/ai'
import type {
  AgentSession,
  AgentSessionEvent,
  BeforeAgentStartEvent,
  CreateAgentSessionOptions,
  ExtensionContext,
  ResourceLoader,
  SessionManager,
  SettingsManager,
} from '../contracts/session'
import type { NativeJournal } from './binding'
import type { NativeEntryDraft } from './manager'
import { setTimeout as sleep } from 'node:timers/promises'
import { BuddyInputReferenceError } from '../context/BuddyInputReference'
import { loadBinding } from './binding'
import { NativeCompaction } from './compaction'
import { observesInputOnly } from './contextHandlers'
import { ExtensionHost } from './extensionHost'
import { ensureNativeManager, NativeSessionManager } from './manager'
import { clampThinkingLevel, convertToLlm, getSystemMessageText } from './messages'
import { createPromptOptions, renderSections, updatePrompt } from './prompt'
import { NativeCacheWarmer } from './warming'

interface HostOptions {
  nativeSession: NativeJournal['driver']
  cwd: string
  model?: Model<Api>
  modelRuntime: BuddyModelRuntime
  resourceLoader: ResourceLoader
  sessionManager: SessionManager
  settingsManager: SettingsManager
  sessionStartEvent: NonNullable<CreateAgentSessionOptions['sessionStartEvent']>
  thinkingLevel?: CreateAgentSessionOptions['thinkingLevel']
  linux: boolean
}

type Agent = AgentSession['agent']
type Runner = Parameters<Agent['setLoopRunner']>[0]
type Loop = Parameters<Runner['runAgentLoopContinue']>
type Entry = AgentSession['messages'][number]
type Custom = Extract<Entry, { role: 'custom' }>
interface OpeningInput {
  system?: Extract<Entry, { role: 'system' }>
  consumed: boolean
}
type Prompt = BeforeAgentStartEvent['systemPromptOptions']
type Listener = Parameters<AgentSession['subscribe']>[0]

function requestMessages(messages: Entry[], block: boolean) {
  const input = convertToLlm(messages)
  if (!block)
    return input
  return input.map((message) => {
    if ((message.role !== 'user' && message.role !== 'toolResult') || typeof message.content === 'string')
      return message
    const content = message.content.map(item => item.type === 'image'
      ? { type: 'text' as const, text: '[Image omitted]' }
      : item)
    return { ...message, content }
  }) as Message[]
}

// Rust owns the lifecycle, retry count, journal and active model turn. Only
// JS extension objects, async hooks and public listeners live in this adapter.
class BuddyHost {
  readonly _driver: NativeJournal['driver']
  readonly agent: Agent
  readonly sessionManager
  readonly settingsManager
  readonly modelRuntime
  readonly cwd
  readonly extensionRunner: ExtensionHost
  readonly #loader
  readonly #warmer
  readonly #compaction
  readonly #listeners = new Set<Listener>()
  readonly #ids = new WeakMap<Entry, string>()
  readonly #steering: Entry[] = []
  readonly #followUp: Entry[] = []
  readonly #deferred: Entry[] = []
  readonly #start
  #retry?: AbortController
  #controller?: AbortController
  #idle?: PromiseWithResolvers<void>
  #runner!: Runner
  #options: Prompt
  #last?: AssistantMessage
  #streaming = false
  #turn = 0
  #continue = false
  #outcome = 'completed'
  #disposed = false

  constructor(options: HostOptions) {
    const { nativeSession, cwd, settingsManager, resourceLoader, modelRuntime } = options
    this._driver = nativeSession
    this.cwd = cwd
    this.#start = options.sessionStartEvent
    this.#loader = resourceLoader
    this.sessionManager = ensureNativeManager(options.sessionManager)
    this.modelRuntime = modelRuntime
    this.settingsManager = settingsManager
    const initial = this.sessionManager.buildSessionContext()
    const previous = initial.messages.length ? initial.model : undefined
    const model = options.model ?? (previous && modelRuntime.hasConfiguredAuth(previous.provider)
      ? modelRuntime.getModel(previous.provider, previous.modelId)
      : undefined) ?? modelRuntime.getAvailableSnapshot()[0]
    if (!model)
      throw new Error('No chat model selected')
    const level = clampThinkingLevel(
      model,
      options.thinkingLevel
      ?? (initial.messages.length ? initial.thinkingLevel as AgentSession['thinkingLevel'] : undefined)
      ?? 'medium',
    )
    if (!initial.messages.length) {
      this.sessionManager.appendBatch([
        { type: 'model_change', provider: model.provider, modelId: model.id },
        { type: 'thinking_level_change', thinkingLevel: level },
      ])
    }
    else if (!this.sessionManager.getBranch().some(entry => entry.type === 'thinking_level_change')) {
      this.sessionManager.appendThinkingLevelChange(level)
    }
    this.#warmer = new NativeCacheWarmer(
      modelRuntime,
      this.sessionManager,
      () => settingsManager.getCacheWarmingMode(),
      entry => this.#publish({ type: 'entry_appended', entry }),
    )
    const signal = () => this.#controller?.signal
    const streaming = () => this.#streaming
    const state = {
      messages: initial.messages,
      tools: [],
      model,
      thinkingLevel: level,
      get isStreaming() {
        return streaming()
      },
      pendingToolCalls: new Set<string>(),
      systemPrompt: '',
    }
    const facade = this as unknown as AgentSession
    const agent = {
      state,
      sessionId: this.sessionId,
      toolExecution: 'parallel',
      get signal() {
        return signal()
      },
      prompt: (input: Entry | Entry[] | string, images?: ImageContent[]) => {
        const messages: Entry[] = typeof input === 'string'
          ? [{
              role: 'user',
              content: [{ type: 'text', text: input }, ...images ?? []],
              timestamp: Date.now(),
            }]
          : Array.isArray(input) ? input : [input]
        return this.#execute(messages)
      },
      continue: () => this.#execute(),
      setLoopRunner: runner => this.#runner = runner,
      convertToLlm: messages => requestMessages(messages, settingsManager.getBlockImages()),
      transformContext: messages => this.extensionRunner.transform(messages),
      streamFunction: (model, context, options) => this.#stream(model, context, options),
      beforeToolCall: ({ toolCall, args }, signal) => this.extensionRunner.before(toolCall, args, signal),
      afterToolCall: ({ toolCall, args, result, isError }) =>
        this.extensionRunner.after(toolCall, args, result, isError),
      onPayload: async (payload) => {
        if (!this.extensionRunner.hasHandlers('before_provider_request'))
          return payload
        return (await this.extensionRunner.emit({ type: 'before_provider_request', payload }))?.payload ?? payload
      },
      onResponse: async (response) => {
        await this.extensionRunner.emit({ ...response, type: 'after_provider_response' })
      },
      onProviderStreamEvent: async (data, model) => {
        await this.extensionRunner.emit({
          type: 'provider_stream_event',
          model: model.id,
          provider: model.provider,
          api: model.api,
          data,
        })
      },
      steer: (message) => {
        this.#steering.push(message)
      },
      followUp: (message) => {
        this.#followUp.push(message)
      },
      hasQueuedMessages: () => !!(this.#steering.length || this.#followUp.length),
      clearSteeringQueue: () => {
        this.#steering.length = 0
      },
      clearFollowUpQueue: () => {
        this.#followUp.length = 0
      },
      abort: () => this.#controller?.abort(),
      waitForIdle: () => this.waitForIdle(),
      finishTurn: async () => undefined,
      prepareNextTurnWithContext: async () => {
        const prepared = await this.#prepare()
        const patch = updatePrompt(this.#options, this.model, prepared.context.messages)
        return { ...prepared, messages: patch ? [patch] : [] }
      },
      prepareRequest: () => this.#prepare(),
    } satisfies Agent
    this.agent = agent
    this.extensionRunner = new ExtensionHost(
      facade,
      resourceLoader.getExtensions(),
      () => this.#context(),
      options.linux,
      event => this.#emit(event as Parameters<Loop[2]>[0]),
    )
    this.#options = this.#base()
    this.#compaction = new NativeCompaction(facade, event => this.#publish(event))
  }

  get sessionId() {
    return this.sessionManager.getSessionId()
  }

  get model() {
    return this.agent.state.model
  }

  get thinkingLevel() {
    return this.agent.state.thinkingLevel
  }

  get messages() {
    return this.agent.state.messages
  }

  get isIdle() {
    return !this.#idle
  }

  get isStreaming() {
    return this.agent.state.isStreaming || this._driver.active
  }

  get isCompacting() {
    return this.#compaction.active
  }

  get isRetrying() {
    return !!this.#retry
  }

  get retryAttempt() {
    return this._driver.attempt
  }

  get cacheWarmingStatus() {
    return this.#warmer.status
  }

  get systemPrompt() {
    return getSystemMessageText({
      role: 'system',
      content: '',
      sections: renderSections(this.#options, this.model),
      timestamp: 0,
    })
  }

  getToolDefinition(name: string) {
    return this.extensionRunner.get(name)
  }

  getActiveToolNames() {
    return this.agent.state.tools.map(tool => tool.name)
  }

  getCallableToolNames() {
    return this.extensionRunner.callable()
  }

  getAllTools() {
    return this.extensionRunner.all()
  }

  setActiveToolsByName(names: string[]) {
    this.extensionRunner.activate(names)
  }

  setCacheWarmingMode(mode: Parameters<SettingsManager['setCacheWarmingMode']>[0]) {
    this.settingsManager.setCacheWarmingMode(mode)
    this.#warmer.onModeChanged()
  }

  #context(): ExtensionContext {
    return {
      mode: 'rpc',
      hasUI: false,
      sessionManager: this.sessionManager,
      model: this.model,
      modelRegistry: this.modelRuntime,
      cwd: this.cwd,
      signal: this.#controller?.signal,
      isIdle: () => this.isIdle,
      abort: () => {
        void this.abort()
      },
      hasPendingMessages: () => this.agent.hasQueuedMessages(),
      getSystemPrompt: () => this.systemPrompt,
      getSystemPromptOptions: () => this.#options,
      getThinkingLevel: () => this.thinkingLevel,
    } as unknown as ExtensionContext
  }

  #base() {
    return createPromptOptions(this.#loader, this.cwd, this.model, this.getActiveToolNames())
  }

  async bindExtensions() {
    await this.extensionRunner.emit({ ...this.#start })
  }

  subscribe(listener: Listener) {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  #publish(event: AgentSessionEvent) {
    for (const listener of this.#listeners)
      listener(event)
  }

  #persist(message: Entry) {
    const id = message.role === 'custom'
      ? this.sessionManager.appendCustomMessageEntry(
          message.customType,
          message.content,
          message.display,
          message.details,
        )
      : this.sessionManager.appendMessage(message as Message)
    this.#ids.set(message, id)
    return id
  }

  #canRetry(message?: AssistantMessage) {
    return !!message && message.stopReason === 'error' && !!message.errorMessage
      && this.settingsManager.getRetryEnabled() && loadBinding().retryableError(message.errorMessage)
  }

  async #emit(event: Parameters<Loop[2]>[0], opening?: OpeningInput) {
    if (event.type === 'agent_start')
      this.#streaming = true
    if (event.type === 'agent_start' && this._driver.aborted)
      this.#controller?.abort()
    if (event.type === 'message_start')
      this.extensionRunner.attachNested(event.message)
    if (this.extensionRunner.hasHandlers(event.type)) {
      if (event.type === 'turn_end')
        this.#continue = await this.#commitBoundary({ ...event, turnIndex: this.#turn })
      else
        await this.extensionRunner.emit({ ...event })
    }
    if (event.type === 'agent_end') {
      // Follow-ups from agent_end hooks belong to this run. Keep the agent
      // queue open through those hooks, then publish the ended state.
      this.#streaming = false
      this.#publish({
        ...event,
        willRetry: this.#canRetry(this.#last) && this.retryAttempt < this.settingsManager.getRetrySettings().maxRetries,
      })
    }
    else {
      this.#publish(event)
    }
    if (event.type === 'message_end') {
      const message = event.message
      // Persist the prompt patch and its input atomically, after the input
      // reference hook and before request preparation. A custom observer may
      // rely on the first row in its next callback, so keep individual commits.
      if (opening && !opening.consumed) {
        opening.consumed = true
        if (message.role === 'system' && this.extensionRunner.canBatchInput()
          && Array.from(this.#listeners).every(observesInputOnly)) {
          opening.system = message
          return
        }
      }
      if (opening?.system && message.role === 'user') {
        const system = opening.system
        opening.system = undefined
        const entries = this.sessionManager.appendBatch([
          { type: 'message', message: system },
          { type: 'message', message },
        ])
        this.#ids.set(system, entries[0]!.id)
        this.#ids.set(message, entries[1]!.id)
        this.messages.push(system)
      }
      else {
        this.#persist(message)
      }
      this.messages.push(message)
      if (message.role === 'assistant') {
        this.#last = message
        this.#outcome = message.stopReason === 'aborted'
          ? 'aborted'
          : message.stopReason === 'error' ? 'error' : 'completed'
        if (message.stopReason !== 'error' && this.retryAttempt)
          this.#endRetry(true)
      }
    }
    if (event.type === 'turn_end')
      this.#turn++
  }

  async #commitBoundary(event: { type: string } & Record<string, unknown>) {
    if (!this.extensionRunner.hasHandlers(event.type))
      return false
    const { sessionManager, messages } = this
    const context = {
      get contextMessages() {
        return messages.slice()
      },
      get contextEntries() {
        return sessionManager.buildSessionProjection().entries
      },
      get llmMessages() {
        return convertToLlm(messages)
      },
      pendingMessages: [...this.#steering, ...this.#followUp],
      canContinue: !this._driver.aborted,
    }
    const result = await this.extensionRunner.emit({
      ...event,
      entries: [],
      continue: false,
      context,
      outcome: this.#outcome,
    })
    const drafts = result?.entries as NativeEntryDraft[] | undefined
    if (drafts?.length) {
      const entries = this.sessionManager.appendBatch(drafts)
      this.refreshContext()
      for (const entry of entries)
        this.#publish({ type: 'entry_appended', entry })
    }
    return context.canContinue && !!result?.continue
  }

  #stream(...[model, context, options]: Parameters<Agent['streamFunction']>) {
    const settings = this.settingsManager
    const provider = settings.getProviderRetrySettings()
    const request = {
      ...options,
      maxRetries: options?.maxRetries ?? provider.maxRetries,
      maxRetryDelayMs: options?.maxRetryDelayMs ?? provider.maxRetryDelayMs,
      timeoutMs: options?.timeoutMs ?? provider.timeoutMs ?? settings.getHttpIdleTimeoutMs(),
    }
    if (options?.sessionId === this.sessionId && settings.getCacheWarmingMode() !== 'off') {
      const prefix = this.messages.slice()
      this.#warmer.start({ model, context, options: request }, () =>
        this.model.id === model.id
        && this.model.provider === model.provider
        && prefix.every((m, i) => this.messages[i] === m))
    }
    return this.modelRuntime.streamSimple(model, context, request)
  }

  #modelTools() {
    // Rust uses this same snapshot to declare tools and dispatch model calls.
    // Keep the full active set for discovery and authorized nested calls.
    const tools = this.agent.state.tools
    const hidden = this.extensionRunner.hidden
    return hidden.size ? tools.filter(tool => !hidden.has(tool.name)) : tools.slice()
  }

  async #prepare() {
    await this.#compaction.beforeRequest()
    // A request must observe committed entries, including edits made at the
    // last turn boundary. The array is private to this turn. Its immutable
    // entries can share the native projection and transcript indices.
    const { messages } = this.sessionManager.buildSessionContext()
    return {
      context: { messages, tools: this.#modelTools() },
      model: this.model,
      thinkingLevel: this.thinkingLevel,
    }
  }

  async #execute(prompts?: Entry[]) {
    const agent = this.agent
    const signal = this.#controller!.signal
    const steering = () => this.#steering.splice(
      0,
      this.settingsManager.getSteeringMode() === 'all' ? this.#steering.length : 1,
    )
    const followUp = () => this.#followUp.splice(
      0,
      this.settingsManager.getFollowUpMode() === 'all' ? this.#followUp.length : 1,
    )
    // A completed assistant message needs fresh input before Rust can resume.
    // Draining steering here counts as the first poll for one-at-a-time mode.
    let skipSteering = false
    if (!prompts && this.messages.at(-1)?.role === 'assistant' && agent.hasQueuedMessages()) {
      skipSteering = this.#steering.length > 0
      prompts = skipSteering ? steering() : followUp()
    }
    const config: Loop[1] = {
      model: this.model,
      reasoning: this.thinkingLevel === 'off' ? undefined : this.thinkingLevel,
      sessionId: this.sessionId,
      toolExecution: agent.toolExecution,
      convertToLlm: agent.convertToLlm,
      transformContext: agent.transformContext,
      finishTurn: agent.finishTurn,
      prepareRequest: agent.prepareRequest,
      prepareNextTurn: async turn => agent.prepareNextTurnWithContext?.(turn, signal),
      getSteeringMessages: async () => {
        if (!skipSteering)
          return steering()
        skipSteering = false
        return []
      },
      getFollowUpMessages: async () => followUp(),
      beforeToolCall: agent.beforeToolCall,
      afterToolCall: agent.afterToolCall,
      onPayload: agent.onPayload,
      onResponse: agent.onResponse,
      onProviderStreamEvent: agent.onProviderStreamEvent,
    }
    const opening: OpeningInput | undefined = prompts?.[0]?.role === 'system'
      && prompts[1]?.role === 'user' && NativeSessionManager.owner(this.sessionManager)
      ? { consumed: false }
      : undefined
    const params: Loop = [
      { messages: [...this.messages], tools: this.#modelTools() },
      config,
      e => this.#emit(e, opening),
      signal,
      agent.streamFunction,
    ]
    this.#last = undefined
    try {
      if (prompts)
        await this.#runner.runAgentLoop(prompts, ...params)
      else
        await this.#runner.runAgentLoopContinue(...params)
    }
    catch (error) {
      if (!(error instanceof BuddyInputReferenceError)
        && !(error instanceof Error && error.message === 'RESOURCE_MATERIALIZATION_FAILED')) {
        throw error
      }
      const model = this.model
      const message: AssistantMessage = {
        api: model.api,
        provider: model.provider,
        model: model.id,
        role: 'assistant',
        content: [],
        stopReason: 'error',
        errorMessage: 'RESOURCE_MATERIALIZATION_FAILED',
        timestamp: Date.now(),
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      }
      await this.#emit({ type: 'message_start', message })
      await this.#emit({ type: 'message_end', message })
      await this.#emit({ type: 'turn_end', message, toolResults: [] })
      await this.#emit({ type: 'agent_end', messages: [message] })
    }
  }

  #endRetry(success: boolean, finalError?: string) {
    const attempt = this.retryAttempt
    this._driver.resetRetries()
    this.#publish({ type: 'auto_retry_end', success, attempt, finalError })
  }

  async #waitRetry() {
    const message = this.#last!
    const settings = this.settingsManager.getRetrySettings()
    const delayMs = Math.min(settings.baseDelayMs * 2 ** (this.retryAttempt - 1), settings.maxAgentDelayMs)
    const controller = new AbortController()
    this.#retry = controller
    try {
      this.#publish({
        type: 'auto_retry_start',
        attempt: this.retryAttempt,
        maxAttempts: settings.maxRetries,
        delayMs,
        errorMessage: message.errorMessage!,
      })
      const source = this.#ids.get(message)
      if (!source)
        throw new Error('Missing source for recovery')
      const id = this.sessionManager.appendContextEdit(source, null)
      this.#publish({ type: 'entry_appended', entry: this.sessionManager.getEntry(id)! })
      this.refreshContext()
      await sleep(delayMs, undefined, { signal: controller.signal })
      return true
    }
    catch (error) {
      if (!controller.signal.aborted)
        throw error
      this.#endRetry(false, 'Retry cancelled')
      return false
    }
    finally {
      this.#retry = undefined
    }
  }

  async #dispatch(prompts: Entry[]) {
    const driver = this._driver
    let action = driver.step('prepared')
    while (action !== 'finish') {
      switch (action) {
        case 'prompt':
        case 'continue': {
          this.#continue = false
          if (action === 'prompt')
            await this.agent.prompt(prompts)
          else
            await this.agent.continue()
          const limit = this.#canRetry(this.#last) ? this.settingsManager.getRetrySettings().maxRetries : 0
          action = driver.step('response', Math.min(limit, 0xFFFF_FFFF))
          break
        }
        case 'retry':
          action = driver.step('retry', Number(await this.#waitRetry()))
          break
        case 'check': {
          if (this.retryAttempt)
            this.#endRetry(false, this.#last?.errorMessage)
          const replay = this.#last && await this.#compaction.afterResponse(this.#last)
          action = driver.step('checked', Number(!!replay || this.#continue || this.agent.hasQueuedMessages()))
          break
        }
        case 'boundary': {
          const resume = await this.#commitBoundary({ type: 'agent_before_settle' })
          action = driver.step('boundary', Number(resume || this.agent.hasQueuedMessages()))
          break
        }
        default:
          throw new Error('Invalid native session transition')
      }
    }
  }

  async #run(trigger: {
    messageType: 'user'
    prompt: string
    images?: ImageContent[]
  } | {
    messageType: 'custom'
    message: Custom
  }) {
    if (this.#disposed || this.#idle)
      throw new Error('Session is closed or already processing a request')
    this._driver.overflow = false
    const idle = this.#idle = Promise.withResolvers<void>()
    const driver = this._driver
    this.#controller = new AbortController()
    this.#turn = 0
    this.#outcome = 'completed'
    let began = false
    try {
      driver.step('begin')
      began = true
      await this.#compaction.beforeRequest()
      this.#options = this.#base()
      const start = await this.extensionRunner.emit({
        ...trigger,
        type: 'before_agent_start',
        systemPromptOptions: this.#options,
      })
      const first: Entry = trigger.messageType === 'custom'
        ? trigger.message
        : {
            role: 'user',
            timestamp: Date.now(),
            content: [{ type: 'text', text: trigger.prompt }, ...trigger.images ?? []],
          }
      const patch = updatePrompt(this.#options, this.model, this.messages)
      const messages: Entry[] = patch ? [patch, first] : [first]
      messages.push(...this.#deferred.splice(0))
      if (start?.message)
        messages.push({ ...start.message as Custom, role: 'custom', timestamp: Date.now() })
      await this.#dispatch(messages)
    }
    finally {
      try {
        this.#warmer.cancel()
        if (began) {
          driver.step('finish')
          try {
            if (this.retryAttempt)
              this.#endRetry(false, 'Retry cancelled')
            const event = {
              type: 'agent_settled' as const,
              aborted: this.#controller?.signal.aborted ?? false,
            }
            await this.extensionRunner.emit(event)
            this.#publish(event)
          }
          finally {
            driver.step('settled')
          }
        }
      }
      finally {
        this.#streaming = false
        this.#controller = undefined
        this.#idle = undefined
        idle.resolve()
      }
    }
  }

  async prompt(
    text: string,
    options: { images?: ImageContent[], source?: string, streamingBehavior?: 'steer' | 'followUp' } = {},
  ) {
    const input = {
      type: 'input',
      text,
      images: options.images,
      source: options.source ?? 'interactive',
    }
    if ((await this.extensionRunner.emit(input))?.action === 'handled')
      return
    if (!this.isIdle && options.streamingBehavior) {
      this.agent[options.streamingBehavior]({ role: 'user', content: input.text, timestamp: Date.now() })
      return
    }
    await this.#run({ messageType: 'user', prompt: input.text, images: input.images })
  }

  async sendCustomMessage(
    input: Omit<Custom, 'role' | 'timestamp'>,
    options: { triggerTurn?: boolean, deliverAs?: 'steer' | 'followUp' | 'nextTurn' } = {},
  ) {
    const message: Custom = { ...input, role: 'custom', timestamp: Date.now() }
    if (options.deliverAs === 'nextTurn') {
      this.#deferred.push(message)
    }
    else if (!this.isIdle) {
      this.agent[options.deliverAs ?? 'steer'](message)
    }
    else if (options.triggerTurn) {
      await this.#run({ messageType: 'custom', message })
    }
    else {
      await this.#emit({ type: 'message_start', message })
      await this.#emit({ type: 'message_end', message })
    }
  }

  async setModel(model: Model<Api>) {
    const previousModel = this.model
    this.#warmer.cancel()
    this.agent.state.model = model
    this.sessionManager.appendModelChange(model.provider, model.id)
    this.setThinkingLevel(this.thinkingLevel)
    await this.extensionRunner.emit({ type: 'model_select', model, previousModel, source: 'set' })
  }

  setThinkingLevel(requested: AgentSession['thinkingLevel']) {
    const level = clampThinkingLevel(this.model, requested)
    if (this.thinkingLevel !== level) {
      this.agent.state.thinkingLevel = level
      this.sessionManager.appendThinkingLevelChange(level)
    }
  }

  refreshContext() {
    this.agent.state.messages = this.sessionManager.buildSessionProjection().messages
  }

  navigateTree(...args: Parameters<NativeCompaction['navigateTree']>) {
    return this.#compaction.navigateTree(...args)
  }

  compact(instructions?: string) {
    return this.#compaction.compact(instructions)
  }

  abortCompaction() {
    this.#compaction.abort()
  }

  abortRetry() {
    this.#retry?.abort()
  }

  waitForIdle() {
    return this.#idle?.promise ?? Promise.resolve()
  }

  abort() {
    this._driver.abort()
    this.#controller?.abort()
    this.#retry?.abort()
    this.#compaction.abort()
    this.#warmer.cancel()
    return this.waitForIdle()
  }

  dispose() {
    this.#disposed = true
    this.#warmer.cancel()
    this.#listeners.clear()
    this.#loader.getExtensions().runtime.invalidate()
  }
}

export function createNativeSession(options: HostOptions) {
  const session = new BuddyHost(options)
  return {
    session: session as unknown as AgentSession,
    extensionsResult: options.resourceLoader.getExtensions(),
  }
}
