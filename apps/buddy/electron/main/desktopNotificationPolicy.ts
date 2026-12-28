export interface DesktopNotificationSettings {
  notificationsEnabled: boolean
  subtaskNotificationsEnabled: boolean
  notifyWhenFocused: boolean
  taskbarFlashEnabled: boolean
}

export interface DesktopNotificationPolicyInput {
  eventType: string
  isWindowFocused: boolean
  isSubtask?: boolean
  settings: DesktopNotificationSettings
}

/** Synthetic policy event raised by the question notification path for #4 awaiting_answer. */
export const AWAITING_ANSWER_EVENT_TYPE = 'question.awaiting_answer'

const NOTIFIABLE_EVENT_TYPES = new Set([
  'approval.requested',
  AWAITING_ANSWER_EVENT_TYPE,
  'run.completed',
  'run.failed',
])

export function shouldShowDesktopNotification(
  input: DesktopNotificationPolicyInput,
): boolean {
  return input.settings.notificationsEnabled
    && NOTIFIABLE_EVENT_TYPES.has(input.eventType)
    && (!input.isSubtask || input.settings.subtaskNotificationsEnabled)
    && (!input.isWindowFocused || input.settings.notifyWhenFocused)
}

/** Taskbar / dock attention while the main window is unfocused. */
export function shouldFlashTaskbar(
  input: DesktopNotificationPolicyInput,
): boolean {
  return input.settings.notificationsEnabled
    && input.settings.taskbarFlashEnabled
    && NOTIFIABLE_EVENT_TYPES.has(input.eventType)
    && (!input.isSubtask || input.settings.subtaskNotificationsEnabled)
    && !input.isWindowFocused
}
