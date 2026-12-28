import type { LocalExecution } from '../../shared/executions/executionPresentationApi'
import type { DesktopNotificationTestResult } from '../../shared/notifications/desktopNotification'
import type { DesktopOpenTarget, LexoraConfig } from '../shared/desktopApi'
import type { DesktopNotificationSettings } from './desktopNotificationPolicy'
import type { DesktopRuntimeGateway } from './localChatIpc'
import { conversationResponseSchemas } from '../../shared/conversation/conversationApi'
import { executionPresentationRpc } from '../../shared/executions/executionPresentationApi'
import { userQuestionsChanged } from '../../shared/questions/userQuestionApi'
import { runsRequestSchemas, runsResponseSchemas } from '../../shared/runs/runApi'

import { AwaitingAnswerDedupe, isSubtaskExecution, resolveAwaitingAnswer } from './awaitingAnswerAttention'
import { AWAITING_ANSWER_EVENT_TYPE, shouldShowDesktopNotification } from './desktopNotificationPolicy'

export interface DesktopNotificationInput {
  body: string
  title: string
  silent?: boolean
}

export interface DesktopSystemNotification {
  onClick: (listener: () => void) => void
  onShow: (listener: () => void) => void
  onFailed: (listener: () => void) => void
  show: () => void
}

export type DesktopNotificationTarget = Extract<DesktopOpenTarget, { conversationId: string }> & { runId: string }

export interface DesktopNotificationServiceOptions {
  createNotification: (input: DesktopNotificationInput) => DesktopSystemNotification
  getLanguage: () => LexoraConfig['desktop']['language']
  getSettings: () => DesktopNotificationSettings
  getSoundSelection: () => string
  playSound: (isEligible: () => boolean, source: 'task' | 'test') => void
  isSupported: () => boolean
  isWindowFocused: () => boolean
  openApp: () => void
  openTarget: (target: DesktopNotificationTarget) => Promise<void> | void
  request: DesktopRuntimeGateway['request']
}

const BODY_LABELS = {
  'zh-CN': {
    task: {
      'approval.requested': '等待你的确认',
      'question.awaiting_answer': '等待你的回答',
      'run.completed': '任务已完成',
      'run.failed': '任务失败',
    },
    subtask: {
      'approval.requested': '子任务等待你的确认',
      'question.awaiting_answer': '子任务等待你的回答',
      'run.completed': '子任务已完成',
      'run.failed': '子任务失败',
    },
    subtaskName: '子任务',
    untitled: '未命名对话',
    testTitle: 'Lexora · 测试通知',
    testBody: '这是一条测试通知，用于确认通知横幅与提示音。',
  },
  'en-US': {
    task: {
      'approval.requested': 'Waiting for your approval',
      'question.awaiting_answer': 'Waiting for your answer',
      'run.completed': 'Task completed',
      'run.failed': 'Task failed',
    },
    subtask: {
      'approval.requested': 'Subtask waiting for your approval',
      'question.awaiting_answer': 'Subtask waiting for your answer',
      'run.completed': 'Subtask completed',
      'run.failed': 'Subtask failed',
    },
    subtaskName: 'Subtask',
    untitled: 'Untitled conversation',
    testTitle: 'Lexora · Test notification',
    testBody: 'This is a test notification to check the banner and sound.',
  },
} as const

type TaskNotificationEventType = keyof typeof BODY_LABELS['zh-CN']['task']

export class DesktopNotificationService {
  readonly #options: DesktopNotificationServiceOptions
  readonly #shownEvents = new Set<string>()
  readonly #pendingEvents = new Set<string>()
  readonly #questions = new AwaitingAnswerDedupe()
  #testing: Promise<DesktopNotificationTestResult> | null = null

  constructor(options: DesktopNotificationServiceOptions) {
    this.#options = options
  }

  async test(): Promise<DesktopNotificationTestResult> {
    if (!this.#options.isSupported())
      return 'unavailable'
    if (this.#testing)
      return this.#testing
    const labels = BODY_LABELS[this.#options.getLanguage()]
    this.#testing = new Promise<DesktopNotificationTestResult>((resolve) => {
      let failed = false
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (result: DesktopNotificationTestResult) => {
        if (settled)
          return
        settled = true
        clearTimeout(timer)
        failed = result !== 'shown'
        resolve(result)
      }
      timer = setTimeout(finish, 5000, 'failed')
      try {
        const notification = this.#createNotification({ title: labels.testTitle, body: labels.testBody }, () => !failed, 'test')
        notification.onClick(this.#options.openApp)
        notification.onShow(() => finish('shown'))
        notification.onFailed(() => finish('failed'))
        notification.show()
      }
      catch {
        finish('failed')
      }
    })
    try {
      return await this.#testing
    }
    finally {
      this.#testing = null
    }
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
    if (this.#shownEvents.has(eventKey) || this.#pendingEvents.has(eventKey))
      return
    if (!shouldShowDesktopNotification({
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
      const [conversationResult, executionsResult] = await Promise.all([
        this.#options.request('conversations.get', { conversationId: run.conversationId }),
        this.#options.request('executions.list', { conversationId: run.conversationId, branchId: run.branchId, rootRunIds: [run.rootRunId ?? run.id] }),
      ])
      const conversation = conversationResponseSchemas.conversation.parse(conversationResult)
      const execution = executionPresentationRpc.list.response.parse(executionsResult).find(item => item.runId === run.id)
      if (!execution)
        return
      if (!shouldShowDesktopNotification({
        eventType: event.data.type,
        isSubtask: isSubtaskExecution(execution.kind),
        isWindowFocused: this.#options.isWindowFocused(),
        settings: this.#options.getSettings(),
      })) {
        return
      }
      const eventType = event.data.type as TaskNotificationEventType
      this.#showTaskNotification({
        conversationId: run.conversationId,
        conversationTitle: conversation.title,
        eventType,
        execution,
        revealResult: execution.kind === 'root' && run.purpose !== 'conversation.compaction' && (eventType === 'run.completed' || eventType === 'run.failed'),
        runId: run.id,
      })
      this.#shownEvents.add(eventKey)
    }
    finally {
      this.#pendingEvents.delete(eventKey)
    }
  }

  async #handleAwaitingAnswer(params: unknown): Promise<void> {
    const event = userQuestionsChanged.params.safeParse(params)
    if (!event.success || event.data.waiting !== true)
      return
    if (!shouldShowDesktopNotification({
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
    const conversation = conversationResponseSchemas.conversation.parse(
      await this.#options.request('conversations.get', { conversationId: resolution.conversationId }),
    )
    if (this.#questions.has(awaiting.questionId) || !shouldShowDesktopNotification({
      eventType: AWAITING_ANSWER_EVENT_TYPE,
      isSubtask: isSubtaskExecution(awaiting.execution.kind),
      isWindowFocused: this.#options.isWindowFocused(),
      settings: this.#options.getSettings(),
    })) {
      return
    }
    this.#showTaskNotification({
      conversationId: resolution.conversationId,
      conversationTitle: conversation.title,
      eventType: AWAITING_ANSWER_EVENT_TYPE,
      execution: awaiting.execution,
      revealResult: false,
      runId: awaiting.runId,
    })
    this.#questions.mark(awaiting.questionId, resolution.conversationId)
  }

  #showTaskNotification(input: { conversationId: string, conversationTitle: string | null, eventType: TaskNotificationEventType, execution: LocalExecution, revealResult: boolean, runId: string }): void {
    const labels = BODY_LABELS[this.#options.getLanguage()]
    const isSubtask = isSubtaskExecution(input.execution.kind)
    const title = input.conversationTitle?.trim() || labels.untitled
    const task = input.execution.task.replace(/\s+/g, ' ').trim()
    const systemNotification = this.#createNotification({
      body: isSubtask
        ? [`${input.execution.buddyName} · ${labels.subtask[input.eventType]}`, task].filter(Boolean).join('\n')
        : labels.task[input.eventType],
      title: isSubtask ? `${labels.subtaskName} #${input.execution.ordinal} · ${title}` : title,
    }, () => shouldShowDesktopNotification({
      eventType: input.eventType,
      isSubtask,
      isWindowFocused: this.#options.isWindowFocused(),
      settings: this.#options.getSettings(),
    }), 'task')
    systemNotification.onClick(() => {
      void this.#options.openTarget({
        conversationId: input.conversationId,
        runId: input.runId,
        ...(input.revealResult ? { reveal: 'result' } : {}),
      })
    })
    systemNotification.show()
  }

  #createNotification(input: DesktopNotificationInput, isEligible: () => boolean, source: 'task' | 'test'): DesktopSystemNotification {
    const selection = this.#options.getSoundSelection()
    const notification = this.#options.createNotification({ ...input, ...(selection !== 'system' ? { silent: true } : {}) })
    if (selection !== 'system') {
      let sounded = false
      notification.onShow(() => {
        if (sounded)
          return
        sounded = true
        this.#options.playSound(() => this.#options.getSoundSelection() === selection && isEligible(), source)
      })
    }
    return notification
  }
}
