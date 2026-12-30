import type { DesktopNotificationTestResult } from '../../shared/notifications/desktopNotification'
import type { RuntimeRequestInput } from '../../shared/runtime/apiContract'
import type { DesktopOpenTarget, LexoraConfig } from '../shared/desktopApi'
import type { DesktopNotificationSettings } from './desktopNotificationPolicy'
import { desktopNotificationContextRpc, desktopNotificationEventType } from '../../shared/notifications/notificationApi'
import { runNotifications } from '../../shared/runs/runApi'
import { shouldShowDesktopNotification } from './desktopNotificationPolicy'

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
  close: () => void
}

export type DesktopNotificationTarget = Extract<DesktopOpenTarget, { conversationId: string }> & { runId: string }

type NotificationSource = 'task' | 'extension' | 'test'
type DisplayResult = 'shown' | 'failed' | 'unknown' | 'cancelled'

export interface DesktopNotificationServiceOptions {
  createNotification: (input: DesktopNotificationInput) => DesktopSystemNotification
  getLanguage: () => LexoraConfig['desktop']['language']
  getSettings: () => DesktopNotificationSettings
  getSoundSelection: () => string
  playSound: (isEligible: () => boolean, source: NotificationSource) => void
  isSupported: () => boolean
  isWindowFocused: () => boolean
  openApp: () => void
  openTarget: (target: DesktopNotificationTarget) => Promise<void> | void
  request: (method: typeof desktopNotificationContextRpc.method, input: RuntimeRequestInput<typeof desktopNotificationContextRpc>, options: { signal: AbortSignal, timeoutMs: number }) => Promise<unknown>
}

const BODY_LABELS = {
  'zh-CN': {
    task: {
      'approval.requested': '等待你的确认',
      'run.completed': '任务已完成',
      'run.failed': '任务失败',
    },
    subtask: {
      'approval.requested': '子任务等待你的确认',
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
      'run.completed': 'Task completed',
      'run.failed': 'Task failed',
    },
    subtask: {
      'approval.requested': 'Subtask waiting for your approval',
      'run.completed': 'Subtask completed',
      'run.failed': 'Subtask failed',
    },
    subtaskName: 'Subtask',
    untitled: 'Untitled conversation',
    testTitle: 'Lexora · Test notification',
    testBody: 'This is a test notification to check the banner and sound.',
  },
} as const

const DISPLAY_TIMEOUT_MS = 5000
const MAX_EVENT_AGE_MS = 60_000
const MAX_RECENT_EVENTS = 1024

interface PendingEvent {
  controller: AbortController
  runId: string
  approvalId?: string
}

export class DesktopNotificationService {
  readonly #options: DesktopNotificationServiceOptions
  readonly #recentEvents = new Set<string>()
  readonly #pendingEvents = new Map<string, PendingEvent>()
  readonly #lifetime = new AbortController()
  #testing: Promise<DesktopNotificationTestResult> | null = null

  constructor(options: DesktopNotificationServiceOptions) {
    this.#options = options
  }

  disconnect(): void {
    for (const event of this.#pendingEvents.values())
      event.controller.abort()
    this.#pendingEvents.clear()
  }

  dispose(): void {
    this.#lifetime.abort()
    this.disconnect()
    this.#recentEvents.clear()
  }

  async test(): Promise<DesktopNotificationTestResult> {
    if (this.#lifetime.signal.aborted || !this.#options.isSupported())
      return 'unavailable'
    if (this.#testing)
      return this.#testing
    const labels = BODY_LABELS[this.#options.getLanguage()]
    this.#testing = new Promise<DesktopNotificationTestResult>((resolve) => {
      this.#present({ title: labels.testTitle, body: labels.testBody }, {
        source: 'test',
        signal: this.#lifetime.signal,
        isEligible: () => true,
        onClick: this.#options.openApp,
        finish: result => resolve(result === 'shown' ? 'shown' : 'failed'),
      })
    })
    try {
      return await this.#testing
    }
    finally {
      this.#testing = null
    }
  }

  async showExtension(input: { title: string, body: string }, signal: AbortSignal, isCurrent: () => boolean): Promise<boolean> {
    const isEligible = () => isCurrent() && this.#canShow()
    if (signal.aborted || !isEligible())
      return false
    return new Promise<boolean>((resolve) => {
      this.#present(input, {
        source: 'extension',
        signal: AbortSignal.any([this.#lifetime.signal, signal]),
        isEligible,
        finish: result => resolve(result === 'shown' && isCurrent()),
      })
    })
  }

  async handle(notification: { method: string, params: unknown }): Promise<void> {
    if (this.#lifetime.signal.aborted || notification.method !== runNotifications.event.method)
      return
    const event = runNotifications.event.params.safeParse(notification.params)
    if (!event.success)
      return
    const { runId, sequence, createdAt, payload } = event.data
    const eventType = event.data.type
    const approvalId = typeof payload === 'object' && payload && 'id' in payload && typeof payload.id === 'string' ? payload.id : undefined
    if (eventType === 'approval.resolved' || eventType === 'run.completed' || eventType === 'run.failed' || eventType === 'run.cancelled') {
      for (const pending of this.#pendingEvents.values()) {
        if (pending.runId === runId && pending.approvalId && (eventType !== 'approval.resolved' || pending.approvalId === approvalId))
          pending.controller.abort()
      }
    }
    const type = desktopNotificationEventType.options.find(value => value === eventType)
    if (!type || !this.#canShow())
      return
    const key = `${runId}:${sequence}:${type}`
    const timestamp = Date.parse(createdAt)
    const isFresh = () => Math.abs(Date.now() - timestamp) < MAX_EVENT_AGE_MS
    if (!isFresh() || this.#recentEvents.has(key) || this.#pendingEvents.has(key))
      return

    const controller = new AbortController()
    const { signal } = controller
    this.#pendingEvents.set(key, { runId, controller, approvalId: type === 'approval.requested' ? approvalId : undefined })
    const finish = (result: DisplayResult) => {
      if (this.#pendingEvents.get(key)?.controller !== controller)
        return
      this.#pendingEvents.delete(key)
      // A timeout is not proof of display, but replaying it may send a duplicate banner.
      if (result === 'shown' || result === 'unknown') {
        this.#recentEvents.add(key)
        if (this.#recentEvents.size > MAX_RECENT_EVENTS)
          this.#recentEvents.delete(this.#recentEvents.values().next().value!)
      }
    }
    try {
      const raw = await this.#options.request(desktopNotificationContextRpc.method, {
        runId,
        sequence,
        type,
        createdAt,
        includeSubtasks: this.#options.getSettings().subtaskNotificationsEnabled,
      }, { signal, timeoutMs: DISPLAY_TIMEOUT_MS })
      if (signal.aborted)
        return finish('cancelled')
      const context = desktopNotificationContextRpc.response.parse(raw)
      if (!context || context.runId !== runId)
        return finish('cancelled')
      const isSubtask = context.kind === 'npc_child' || context.kind === 'actor_child'
      const isEligible = () => isFresh() && this.#canShow(isSubtask)
      if (!isEligible())
        return finish('cancelled')
      const labels = BODY_LABELS[this.#options.getLanguage()]
      const title = context.title?.trim() || labels.untitled
      const target: DesktopNotificationTarget = {
        conversationId: context.conversationId,
        runId,
        ...('revealResult' in context && context.revealResult ? { reveal: 'result' } : {}),
      }
      this.#present({
        title: isSubtask ? `${labels.subtaskName} #${context.ordinal} · ${title}` : title,
        body: isSubtask
          ? [`${context.buddyName} · ${labels.subtask[type]}`, context.task.replace(/\s+/g, ' ').trim()].filter(Boolean).join('\n')
          : labels.task[type],
      }, { source: 'task', signal, isEligible, onClick: () => void this.#options.openTarget(target), finish })
    }
    catch (error) {
      finish('failed')
      if (!signal.aborted)
        throw error
    }
  }

  #canShow(isSubtask = false): boolean {
    return !this.#lifetime.signal.aborted && shouldShowDesktopNotification({
      isSubtask,
      isWindowFocused: this.#options.isWindowFocused(),
      settings: this.#options.getSettings(),
    }) && this.#options.isSupported()
  }

  #present(input: DesktopNotificationInput, options: {
    source: NotificationSource
    signal: AbortSignal
    isEligible: () => boolean
    onClick?: () => void
    finish: (result: DisplayResult) => void
  }): void {
    const { source, signal, isEligible, onClick } = options
    let result: DisplayResult | undefined
    let native: DesktopSystemNotification | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    function cancel() {
      finish('cancelled')
    }
    function finish(outcome: DisplayResult) {
      if (result)
        return
      result = outcome
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      options.finish(outcome)
      if (outcome === 'unknown' || outcome === 'cancelled') {
        try {
          native?.close()
        }
        catch { /* The platform may have already dismissed the banner. */ }
      }
    }
    try {
      const selection = this.#options.getSoundSelection()
      native = this.#options.createNotification({ ...input, ...(selection !== 'system' ? { silent: true } : {}) })
      if (onClick) {
        native.onClick(() => {
          if ((!result || result === 'shown') && !this.#lifetime.signal.aborted)
            onClick()
        })
      }
      native.onFailed(() => finish('failed'))
      native.onShow(() => {
        if (result)
          return
        finish('shown')
        if (selection !== 'system')
          this.#options.playSound(() => !this.#lifetime.signal.aborted && this.#options.getSoundSelection() === selection && isEligible(), source)
      })
      signal.addEventListener('abort', cancel, { once: true })
      timer = setTimeout(finish, DISPLAY_TIMEOUT_MS, 'unknown')
      native.show()
    }
    catch {
      finish('failed')
    }
  }
}
