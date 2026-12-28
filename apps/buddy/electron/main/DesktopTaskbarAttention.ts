import type { BrowserWindow } from 'electron'
import type { DesktopNotificationSettings } from './desktopNotificationPolicy'
import type { DesktopRuntimeGateway } from './localChatIpc'
import { executionPresentationRpc } from '../../shared/executions/executionPresentationApi'
import { userQuestionsChanged } from '../../shared/questions/userQuestionApi'
import { runsRequestSchemas, runsResponseSchemas } from '../../shared/runs/runApi'
import { AwaitingAnswerDedupe, isSubtaskExecution, resolveAwaitingAnswer } from './awaitingAnswerAttention'
import { AWAITING_ANSWER_EVENT_TYPE, shouldFlashTaskbar } from './desktopNotificationPolicy'

export interface DesktopTaskbarAttentionOptions {
  getSettings: () => DesktopNotificationSettings
  getWindow: () => BrowserWindow | null
  isWindowFocused: () => boolean
  request: DesktopRuntimeGateway['request']
}

export class DesktopTaskbarAttention {
  readonly #options: DesktopTaskbarAttentionOptions
  readonly #pendingEvents = new Set<string>()
  readonly #questions = new AwaitingAnswerDedupe()
  #clearFocus: (() => void) | null = null

  constructor(options: DesktopTaskbarAttentionOptions) {
    this.#options = options
  }

  clear(): void {
    this.#detachFocus()
    const window = this.#options.getWindow()
    if (window && !window.isDestroyed())
      window.flashFrame(false)
  }

  dispose(): void {
    this.clear()
  }

  async handle(notification: { method: string, params: unknown }): Promise<void> {
    if (notification.method === userQuestionsChanged.method) {
      await this.#handleAwaitingAnswer(notification.params)
      return
    }
    if (notification.method !== 'run.event')
      return
    const event = runsRequestSchemas.runStateEvent.safeParse(notification.params)
    if (!event.success)
      return
    const eventKey = `${event.data.runId}:${event.data.sequence}:${event.data.type}`
    if (this.#pendingEvents.has(eventKey))
      return
    if (!shouldFlashTaskbar({
      eventType: event.data.type,
      isWindowFocused: this.#options.isWindowFocused(),
      settings: this.#options.getSettings(),
    })) {
      return
    }

    this.#pendingEvents.add(eventKey)
    try {
      const run = runsResponseSchemas.run.parse(
        await this.#options.request('runs.get', { runId: event.data.runId }),
      )
      const executions = executionPresentationRpc.list.response.parse(
        await this.#options.request('executions.list', {
          conversationId: run.conversationId,
          branchId: run.branchId,
          rootRunIds: [run.rootRunId ?? run.id],
        }),
      )
      const execution = executions.find(item => item.runId === run.id)
      if (!execution)
        return
      const isSubtask = execution.kind === 'npc_child' || execution.kind === 'actor_child'
      if (!shouldFlashTaskbar({
        eventType: event.data.type,
        isSubtask,
        isWindowFocused: this.#options.isWindowFocused(),
        settings: this.#options.getSettings(),
      })) {
        return
      }
      this.#flash()
    }
    finally {
      this.#pendingEvents.delete(eventKey)
    }
  }

  async #handleAwaitingAnswer(params: unknown): Promise<void> {
    const event = userQuestionsChanged.params.safeParse(params)
    if (!event.success || event.data.waiting !== true)
      return
    if (!shouldFlashTaskbar({
      eventType: AWAITING_ANSWER_EVENT_TYPE,
      isWindowFocused: this.#options.isWindowFocused(),
      settings: this.#options.getSettings(),
    })) {
      return
    }
    const resolution = await resolveAwaitingAnswer(this.#options.request, event.data)
    this.#questions.track(resolution.conversationId, resolution.pendingQuestionIds)
    const awaiting = resolution.awaiting
    if (!awaiting || this.#questions.has(awaiting.questionId))
      return
    if (!shouldFlashTaskbar({
      eventType: AWAITING_ANSWER_EVENT_TYPE,
      isSubtask: isSubtaskExecution(awaiting.execution.kind),
      isWindowFocused: this.#options.isWindowFocused(),
      settings: this.#options.getSettings(),
    })) {
      return
    }
    this.#questions.mark(awaiting.questionId, resolution.conversationId)
    this.#flash()
  }

  #flash(): void {
    const window = this.#options.getWindow()
    if (!window || window.isDestroyed() || window.isFocused())
      return
    this.#detachFocus()
    window.flashFrame(true)
    const clear = () => {
      if (!window.isDestroyed())
        window.flashFrame(false)
      this.#detachFocus()
    }
    window.once('focus', clear)
    this.#clearFocus = () => {
      if (!window.isDestroyed())
        window.removeListener('focus', clear)
      this.#clearFocus = null
    }
  }

  #detachFocus(): void {
    this.#clearFocus?.()
    this.#clearFocus = null
  }
}
