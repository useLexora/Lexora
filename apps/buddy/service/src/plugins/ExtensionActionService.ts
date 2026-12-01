import type { ConversationTimelineChangeNotice } from '../../../shared/conversation/conversationApi'
import type { TaskActionEvent } from '../../../shared/conversation/taskEvents'
import type { ListenerErrorHandler } from '../../../shared/events/Emitter'
import type { ExtensionActionCause, ExtensionAgentDescriptor } from '../../../shared/extensions/extensionAgent'
import type { ExtensionInvocationRepository } from '../storage/extensionInvocationRepository'
import type { ExtensionAgentRuntime } from './ExtensionAgentRuntime'
import { randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { Emitter } from '../../../shared/events/Emitter'
import { extensionActionResultSchema } from '../../../shared/extensions/extensionAgent'

interface Options {
  runtime: Pick<ExtensionAgentRuntime, 'descriptors' | 'invoke'>
  repository: ExtensionInvocationRepository
  capture: (conversationId: string, cause: ExtensionActionCause) => { branchId: string, sourceMessageId: string | null } | null
  onObserverError?: ListenerErrorHandler
}

type ActionScope = Pick<TaskActionEvent['data'], 'conversationId' | 'branchId'>

export class ExtensionActionService {
  readonly #options: Options
  readonly #stop = new AbortController()
  readonly #pending = new Map<Promise<unknown>, { scope: ActionScope, controller: AbortController }>()
  readonly #inputs = new Map<string, { event: Extract<TaskActionEvent, { type: 'task:input:committed' }>, plugins: Promise<ExtensionAgentDescriptor[]>, replied: boolean }>()
  readonly #actions = new Map<string, { controller: AbortController, settled: Promise<void> }>()
  readonly #failed: Emitter<Readonly<{ conversationId: string, errorCode: string }>>
  readonly #changed: Emitter<ConversationTimelineChangeNotice>
  readonly #sourceId = randomUUID()
  #revision = 0
  readonly onDidFail
  readonly onDidChange

  constructor(options: Options) {
    this.#options = options
    this.#failed = new Emitter(options.onObserverError ?? (() => {}))
    this.onDidFail = this.#failed.event
    this.#changed = new Emitter(options.onObserverError ?? (() => {}))
    this.onDidChange = this.#changed.event
    options.repository.recover()
  }

  async list(signal = this.#stop.signal) {
    return (await this.#options.runtime.descriptors(signal)).flatMap(plugin => plugin.agent.actions
      .filter(action => action.triggers.includes('user'))
      .map(action => ({ extensionId: plugin.id, actionId: action.id, title: action.title })))
  }

  dispatch(event: TaskActionEvent, taskCreated = false): void {
    const conversationId = event.data.conversationId
    if (event.type === 'task:input:committed') {
      this.#cancel(scope => scope.conversationId === conversationId && scope.branchId === event.data.branchId)
      const plugins = this.#options.runtime.descriptors(this.#stop.signal)
      void plugins.catch(() => {})
      this.#inputs.set(event.data.runId, { event, plugins, replied: false })
    }
    const plugins = this.#inputs.get(event.data.runId)?.plugins
    const events: TaskActionEvent[] = taskCreated && event.type === 'task:input:committed'
      ? [{ type: 'task:created', data: event.data }, event]
      : [event]
    void this.#track(event.data, signal => this.#dispatch(events, signal, plugins)).catch((error) => {
      if (error instanceof Error && error.name === 'AbortError')
        return
      this.#failed.fire({ conversationId, errorCode: error instanceof Error ? error.message.match(/EXTENSION_[A-Z_]+/)?.[0] ?? 'EXTENSION_ACTION_FAILED' : 'EXTENSION_ACTION_FAILED' })
    })
  }

  replyStarted(runId: string): void {
    const input = this.#inputs.get(runId)
    if (!input || input.replied)
      return
    input.replied = true
    const { conversationId, branchId, messageId } = input.event.data
    this.dispatch({ type: 'task:reply:started', data: { conversationId, branchId, runId, messageId } })
  }

  forgetRun(runId: string): void {
    this.#inputs.delete(runId)
  }

  beforeRun(event: Extract<TaskActionEvent, { type: 'task:run:before' }>, signal: AbortSignal): Promise<void> {
    const plugins = this.#inputs.get(event.data.runId)?.plugins
    this.dispatch(event)
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(new DOMException('Pre-run hooks timed out', 'TimeoutError')), 10000)
    return this.#track(event.data, signal => waitWithSignal(async () => {
      const descriptors = await (plugins ?? this.#options.runtime.descriptors(signal))
      for (const plugin of [...descriptors].sort((a, b) => a.id.localeCompare(b.id))) {
        for (const action of [...plugin.agent.actions].sort((a, b) => a.id.localeCompare(b.id))) {
          signal.throwIfAborted()
          if (action.execution === 'blocking' && action.triggers.includes(event.type))
            await this.#invoke(plugin, action.id, event.data, event, signal)
        }
      }
    }, signal), AbortSignal.any([signal, deadline.signal])).finally(() => clearTimeout(timer))
  }

  async #dispatch(events: TaskActionEvent[], signal: AbortSignal, selected?: Promise<ExtensionAgentDescriptor[]>): Promise<void> {
    const plugins = await (selected ?? this.#options.runtime.descriptors(signal))
    signal.throwIfAborted()
    const results = await Promise.allSettled(plugins.flatMap(plugin => plugin.agent.actions
      .filter(action => action.execution !== 'blocking' && events.some(event => action.triggers.includes(event.type)))
      .map(async (action) => {
        for (const event of events) {
          signal.throwIfAborted()
          if (action.triggers.includes(event.type))
            await this.#invoke(plugin, action.id, event.data, event, signal)
        }
      })))
    signal.throwIfAborted()
    const failed = results.find(result => result.status === 'rejected')
    if (failed?.status === 'rejected')
      throw failed.reason
  }

  async invoke(input: { conversationId: string, extensionId: string, actionId: string }, signal?: AbortSignal) {
    const cause = { type: 'user' } as const
    const context = this.#options.capture(input.conversationId, cause)
    if (!context)
      return { status: 'skipped' as const }
    const scope = { conversationId: input.conversationId, branchId: context.branchId }
    return this.#track(scope, async (signal) => {
      const plugin = (await this.#options.runtime.descriptors(signal)).find(plugin => plugin.id === input.extensionId && plugin.agent.actions.some(action => action.id === input.actionId && action.triggers.includes('user')))
      if (!plugin)
        throw new Error('EXTENSION_ACTION_UNAVAILABLE')
      return this.#invoke(plugin, input.actionId, scope, cause, signal)
    }, signal)
  }

  cancel(conversationId?: string): void {
    this.#cancel(scope => conversationId === undefined || scope.conversationId === conversationId)
  }

  #cancel(matches: (scope: ActionScope) => boolean): void {
    for (const [runId, input] of this.#inputs) {
      if (matches(input.event.data))
        this.#inputs.delete(runId)
    }
    for (const pending of this.#pending.values()) {
      if (matches(pending.scope))
        pending.controller.abort()
    }
  }

  async cancelAndWait(conversationId: string): Promise<void> {
    this.cancel(conversationId)
    await Promise.allSettled([...this.#pending].filter(([, pending]) => pending.scope.conversationId === conversationId).map(([promise]) => promise))
  }

  async dispose(): Promise<void> {
    this.#stop.abort()
    this.#inputs.clear()
    await Promise.allSettled([...this.#pending.keys()])
    this.#failed.dispose()
    this.#changed.dispose()
  }

  #track<T>(scope: ActionScope, execute: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.#pending.size >= 64)
      return Promise.reject(new Error('EXTENSION_REQUEST_LIMIT'))
    const controller = new AbortController()
    const abort = AbortSignal.any([this.#stop.signal, controller.signal, ...signal ? [signal] : []])
    const pending = Promise.resolve().then(() => {
      abort.throwIfAborted()
      return execute(abort)
    }).finally(() => this.#pending.delete(pending))
    this.#pending.set(pending, { scope, controller })
    return pending
  }

  async #invoke(plugin: ExtensionAgentDescriptor, actionId: string, { conversationId, branchId }: ActionScope, cause: ExtensionActionCause, signal: AbortSignal) {
    signal.throwIfAborted()
    const key = JSON.stringify([conversationId, branchId, plugin.id, actionId])
    while (this.#actions.has(key)) {
      const previous = this.#actions.get(key)!
      if (cause.type === 'user')
        previous.controller.abort()
      await previous.settled
      signal.throwIfAborted()
    }
    const context = this.#options.capture(conversationId, cause)
    if (!context || context.branchId !== branchId)
      return { status: 'skipped' as const }
    const controller = new AbortController()
    const abort = AbortSignal.any([controller.signal, signal])
    let settle!: () => void
    const state = { controller, settled: new Promise<void>(resolve => settle = resolve) }
    this.#actions.set(key, state)
    const invocationId = randomUUID()
    let status: 'completed' | 'skipped' | 'failed' | 'cancelled' = 'failed'
    let message: string | null = null
    const changed = () => this.#changed.fire({ sourceId: this.#sourceId, revision: ++this.#revision, conversationId, branchId: context.branchId })
    try {
      this.#options.repository.start({ id: invocationId, extensionId: plugin.id, extensionName: plugin.name, title: plugin.agent.actions.find(action => action.id === actionId)!.title, actionId, conversationId, ...context, trigger: cause.type, startedAt: new Date().toISOString() })
      changed()
      const result = extensionActionResultSchema.parse(await this.#options.runtime.invoke(plugin, { action: actionId, cause }, { conversationId, runId: null, action: { id: actionId, cause } }, abort, invocationId))
      status = result.status
      message = result.message ?? null
      return result
    }
    catch (error) {
      if (error instanceof Error && error.name === 'AbortError')
        status = 'cancelled'
      throw error
    }
    finally {
      if (abort.aborted)
        status = 'cancelled'
      try {
        this.#options.repository.finish(invocationId, status, message)
        changed()
      }
      finally {
        this.#actions.delete(key)
        settle()
      }
    }
  }
}

async function waitWithSignal<T>(execute: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let subscription: ReturnType<typeof addAbortListener> | undefined
  try {
    return await Promise.race([execute(), new Promise<never>((_resolve, reject) => {
      subscription = addAbortListener(signal, () => reject(signal.reason))
    })])
  }
  finally {
    subscription?.[Symbol.dispose]()
  }
}
