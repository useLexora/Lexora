import type { NestedToolCallRecord, ToolCall } from '../contracts/ai'
import type {
  AgentSession,
  ExtensionContext,
  ExtensionToolContext,
  LoadExtensionsResult,
  ToolBatchFailure,
  ToolCallEvent,
  ToolCallEventResult,
  ToolDefinition,
  ToolInfo,
} from '../contracts/session'
import { Buffer } from 'node:buffer'
import { createBuiltinTools } from '../extensions/builtinTools'
import { ToolBatchError } from '../extensions/toolBatchError'
import { loadBinding } from './binding'
import { observesInputOnly } from './contextHandlers'

type Executable = AgentSession['agent']['state']['tools'][number]
type Message = AgentSession['messages'][number]
type ToolResult = Awaited<ReturnType<Executable['execute']>>
type HostEvent = { type: string } & Record<string, unknown>
type Handler = (event: HostEvent, context: ExtensionContext) => Promise<Record<string, unknown> | undefined>
type Registry = LoadExtensionsResult['extensions'][number]['tools']
// Keep the journal bounded independently of the worker queue, which
// limits concurrent calls but permits long sequential scripts.
class NestedCalls {
  readonly records: NestedToolCallRecord[] = []
  failure?: ToolBatchFailure
  count = 0
  bytes = 0

  begin(name: string, parent: string, input: unknown) {
    const id = `${parent}/${++this.count}`
    const record: NestedToolCallRecord = { id, name, status: 'unfinished' }
    if (this.records.length < 256) {
      const json = JSON.stringify(input ?? {})
      const size = Buffer.byteLength(json)
      if (size > 8192 || this.bytes + size > 32768) {
        record.argumentsBytes = size
      }
      else {
        this.bytes += size
        record.arguments = JSON.parse(json)
      }
      this.records.push(record)
    }
    return record
  }

  snapshot() {
    // A late worker cleanup may still mutate the live records. Never mutate
    // the session message or an already committed journal entry.
    const calls = this.records.map(record => ({ ...record }))
    const complete = this.count === calls.length
      && calls.every(call => call.status !== 'unfinished' && call.argumentsBytes === undefined)
    return { calls, complete }
  }
}

export class ExtensionHost {
  readonly #entries: Registry = new Map()
  readonly #validators = new WeakMap<object, { validate: (name: string, args: string) => string }>()
  readonly #pending = new Map<string, NestedCalls>()
  readonly #handlers = new Map<string, Handler[]>()
  readonly #context: () => ExtensionContext
  readonly #session: AgentSession
  readonly #notify: (event: object) => Promise<void>
  #serial = Promise.resolve()
  #hidden = new Set<string>()

  constructor(
    session: AgentSession,
    extensions: LoadExtensionsResult,
    context: () => ExtensionContext,
    linux: boolean,
    notify: (event: object) => Promise<void>,
  ) {
    this.#context = context
    this.#notify = notify
    this.#session = session
    const { runtime } = extensions
    if (!linux) {
      const sourceInfo = { source: 'builtin', path: 'builtin', scope: 'temporary', origin: 'top-level' } as const
      for (const definition of createBuiltinTools(session.sessionManager.getCwd()))
        this.#entries.set(definition.name, { definition, sourceInfo })
    }
    for (const extension of extensions.extensions) {
      for (const [type, handlers] of extension.handlers) {
        const list = this.#handlers.get(type) ?? []
        list.push(...handlers as unknown as Handler[])
        this.#handlers.set(type, list)
      }
    }
    const refresh = () => {
      for (const extension of extensions.extensions) {
        for (const [name, entry] of extension.tools)
          this.#entries.set(name, entry)
      }
    }
    refresh()
    // Lexora overrides the first built-in, read, with its attachment-aware tool.
    const reader = this.#entries.get('read')
    if (!linux && reader)
      this.#entries = new Map([['read', reader], ...this.#entries])
    runtime.getAllTools = () => this.all()
    runtime.getActiveTools = () => session.getActiveToolNames()
    runtime.getSettings = () => session.settingsManager.getSettings()
    runtime.setActiveTools = names => this.activate(names)
    runtime.appendEntry = (type, data) => {
      const id = session.sessionManager.appendCustomEntry(type, data)
      return id
    }
    runtime.refreshTools = () => {
      refresh()
      this.activate(session.getActiveToolNames())
    }
    const initial = linux ? [] : ['read', 'bash', 'edit', 'write']
    this.activate([...initial, ...extensions.extensions.flatMap(ext => [...ext.tools.keys()])])
  }

  get(name: string) {
    return this.#entries.get(name)?.definition
  }

  get hidden() {
    return this.#hidden
  }

  hasHandlers(type: string) {
    return !!this.#handlers.get(type)?.length
  }

  canBatchInput() {
    return !this.hasHandlers('message_start')
      && (this.#handlers.get('message_end') ?? []).every(observesInputOnly)
  }

  createCommandContext() {
    return this.#context()
  }

  all(): ToolInfo[] {
    return Array.from(this.#entries.values(), ({ definition, sourceInfo }) => {
      const {
        name,
        description,
        parameters,
        outputSchema,
        promptGuidelines,
        exposure,
        namespace,
        annotations,
        reachesTools,
      } = definition
      return {
        name,
        description,
        parameters,
        outputSchema,
        promptGuidelines,
        exposure: exposure ?? 'direct',
        namespace,
        annotations,
        reachesTools,
        sourceInfo,
      }
    })
  }

  callable(active = new Set(this.#session.getActiveToolNames())) {
    return [...this.#entries.keys()].filter((name) => {
      const exposure = this.get(name)?.exposure ?? 'direct'
      return exposure === 'deferred' || exposure === 'codemode' || (exposure === 'direct' && active.has(name))
    })
  }

  activate(names: string[]) {
    const requested = new Set(names)
    const ordered = new Set([...this.#session.getActiveToolNames().filter(n => requested.has(n)), ...names])
    const tools = [...ordered].flatMap((name) => {
      const def = this.get(name)
      return !def || def.exposure === 'hidden' ? [] : [this.#executable(def)]
    })
    const hidden = new Set<string>()
    for (const tool of tools) {
      const prepare = this.get(tool.name)?.prepareLoadout
      if (!prepare)
        continue
      const changes = prepare({
        declared: tools,
        callable: this.callable(new Set(tools.map(t => t.name))).map(n => this.#executable(this.get(n)!)),
        registered: [...this.#entries.values()].map(e => this.#executable(e.definition)),
        getExposure: name => this.get(name)?.exposure ?? 'direct',
        getNamespace: name => this.get(name)?.namespace,
        getPromptGuidelines: name => this.get(name)?.promptGuidelines ?? [],
      })
      for (const name of changes?.hiddenDeclarations ?? [])
        hidden.add(name)
      for (const item of tools) {
        const description = changes?.descriptions?.[item.name]
        if (description !== undefined)
          item.description = description
      }
    }
    this.#hidden = hidden
    this.#session.agent.state.tools = tools
  }

  // Only registered inline handlers may mutate request-scoped data. Never
  // swallow failures from the policy, persistence or materialization hooks.
  async emit(event: HostEvent) {
    let result: Record<string, unknown> | undefined
    const handlers = this.#handlers.get(event.type)
    if (!handlers?.length)
      return
    const context = this.#context()
    for (const fn of handlers) {
      const next = await fn(event, context)
      if (!next)
        continue
      if (event.type === 'before_provider_request') {
        event.payload = next
        result = { payload: next }
        continue
      }
      if (event.type === 'turn_end' || event.type === 'agent_before_settle') {
        if (Array.isArray(next.entries))
          event.entries = [...event.entries as unknown[], ...next.entries]
        event.continue ||= !!next.continue
        result = { entries: event.entries, continue: event.continue }
        continue
      }
      result = { ...result, ...next }
      if (next.block || next.cancel || next.action === 'handled')
        break
      if (event.type === 'message_end' && next.message)
        Object.assign(event.message as object, next.message)
      if (event.type === 'tool_result' || event.type === 'input')
        Object.assign(event, next)
      if (next.messages)
        event.messages = next.messages
    }
    return result
  }

  async transform(messages: Message[]) {
    const readers = this.#handlers.get('context') ?? []
    const writers = this.#handlers.get('context_with_system') ?? []
    if (!readers.length && !writers.length)
      return messages
    const manager = this.#session.sessionManager
    const share = 'canShareContext' in manager
      && typeof manager.canShareContext === 'function'
      && manager.canShareContext(messages, [...readers, ...writers])
    let current = share ? messages.slice() : structuredClone(messages)
    for (const handler of readers) {
      const visible = current.filter(message => message.role !== 'system')
      const previous = visible.slice()
      const result = await handler({ type: 'context', messages: visible }, this.#context())
      const updated = (result?.messages as Message[] | undefined) ?? visible
      if (previous.length === updated.length && updated.every((m, i) => m === previous[i]))
        continue
      const positions = new Map(previous.map((message, i) => [message, i]))
      const restored: Message[] = []
      let cursor = 0
      let count = 0
      for (const message of updated) {
        if (message.role === 'system')
          continue
        const target = positions.get(message) ?? count
        while (cursor < current.length && count <= target) {
          const item = current[cursor++]!
          if (item.role === 'system')
            restored.push(item)
          else
            count++
        }
        restored.push(message)
      }
      current = [...restored, ...current.slice(cursor).filter(m => m.role === 'system')]
    }
    const event = { type: 'context_with_system', messages: current }
    await this.emit(event)
    return event.messages
  }

  async emitToolCall(event: ToolCallEvent): Promise<ToolCallEventResult | undefined> {
    return this.emit({ ...event })
  }

  async before(toolCall: ToolCall, args: unknown, signal?: AbortSignal, parentToolCallId?: string) {
    return this.emitToolCall({
      type: 'tool_call',
      toolName: toolCall.name,
      toolCallId: toolCall.id,
      input: args,
      signal,
      parentToolCallId,
    } as ToolCallEvent)
  }

  async after(toolCall: ToolCall, args: unknown, result: ToolResult, isError: boolean, parentToolCallId?: string) {
    const change = await this.emit({
      type: 'tool_result',
      toolName: toolCall.name,
      toolCallId: toolCall.id,
      input: args,
      ...result,
      isError,
      parentToolCallId,
    })
    return change as (Partial<ToolResult> & { isError?: boolean }) | undefined
  }

  attachNested(message: Message) {
    if (message.role !== 'toolResult')
      return
    const calls = this.#pending.get(message.toolCallId)
    if (calls) {
      this.#pending.delete(message.toolCallId)
      Object.assign(message, { nestedCalls: calls.snapshot() })
    }
  }

  #executable(definition: ToolDefinition): Executable {
    return {
      ...definition,
      execute: async (id, args, signal, onUpdate) => {
        const ctx = this.#context()
        const executeTool: ExtensionToolContext['executeTool'] = (name, input, options) =>
          this.#nested(id, name, input, signal, options)
        // Only orchestration tools inspect the catalog. Keep ordinary
        // execution independent of the number of tools in the session.
        const catalog = () => this.callable().map(n => this.#executable(this.get(n)!))
        let tools: Executable[] | undefined
        try {
          const result = await definition.execute(id, args, signal, onUpdate, {
            ...ctx,
            executeTool,
            get tools() {
              return tools ??= catalog()
            },
          })
          const failure = this.#pending.get(id)?.failure
          return failure ? { ...result, isError: true, batchFailure: failure } : result
        }
        catch (error) {
          const failure = this.#pending.get(id)?.failure ?? (error instanceof ToolBatchError ? error.code : undefined)
          if (!failure)
            throw error
          return { content: [{ type: 'text', text: failure }], details: {}, isError: true, batchFailure: failure }
        }
      },
    }
  }

  async #nested(
    parentToolCallId: string,
    name: string,
    input: unknown,
    parentSignal: AbortSignal | undefined,
    options: Parameters<ExtensionToolContext['executeTool']>[2] = {},
  ) {
    const calls = this.#pending.get(parentToolCallId) ?? new NestedCalls()
    this.#pending.set(parentToolCallId, calls)
    const record = calls.begin(name, parentToolCallId, input)
    const { id } = record
    const began = performance.now()
    const signal = parentSignal && options.signal
      ? AbortSignal.any([parentSignal, options.signal])
      : options.signal ?? parentSignal
    const toolCall: ToolCall = { type: 'toolCall', id, name, arguments: (input ?? {}) as ToolCall['arguments'] }
    const base = { parentToolCallId, toolCallId: id, toolName: name, args: toolCall.arguments }
    const notify = (event: object) => this.#notify({ ...event, ...base })
    await notify({ type: 'tool_execution_start' })
    const run = async () => {
      signal?.throwIfAborted()
      if (calls.failure)
        throw new ToolBatchError(calls.failure)
      const tool = this.get(name)
      if (!tool || !this.callable().includes(name) || tool.reachesTools)
        throw new Error(`Tool not available: ${name}`)
      const prepared = tool.prepareArguments ? tool.prepareArguments(toolCall.arguments) : toolCall.arguments
      let validator = this.#validators.get(tool.parameters)
      if (!validator) {
        validator = new (loadBinding().NativeArguments)(JSON.stringify(tool.parameters))
        this.#validators.set(tool.parameters, validator)
      }
      const args = JSON.parse(validator.validate(name, JSON.stringify(prepared))) as ToolCall['arguments']
      base.args = args
      const decision = await this.before(toolCall, args, signal, parentToolCallId)
      calls.failure ??= decision?.batchFailure
      if (calls.failure)
        throw new ToolBatchError(calls.failure)
      if (decision?.block)
        throw new Error(decision.reason ?? 'Tool execution blocked')
      signal?.throwIfAborted()
      const start = performance.now()
      const result = await this.#executable(tool).execute(id, args, signal, (partialResult) => {
        void notify({ type: 'tool_execution_update', partialResult })
      })
      calls.failure ??= result.batchFailure
      const change = await this.after(toolCall, args, result, !!result.isError, parentToolCallId)
      return {
        toolCall,
        result: { ...result, ...change },
        isError: change?.isError ?? !!result.isError,
        durationMs: Math.round(performance.now() - start),
      }
    }
    const exclusive = this.get(name)?.executionMode === 'sequential'
      || this.#session.agent.toolExecution === 'sequential'
    const task = exclusive ? this.#serial.then(run) : run()
    if (exclusive)
      this.#serial = task.then(() => {}, () => {})
    const outcome = await task.catch((e: unknown) => ({
      toolCall,
      isError: true,
      result: {
        content: [{ type: 'text' as const, text: e instanceof Error ? e.message : String(e) }],
        details: {},
      },
    }))
    record.durationMs = Math.round(performance.now() - began)
    record.status = signal?.aborted || outcome.isError ? 'error' : 'ok'
    if (outcome.isError)
      record.error = outcome.result.content.find(item => item.type === 'text')?.text.slice(0, 500)
    await notify({ type: 'tool_execution_end', ...outcome })
    return outcome
  }
}
