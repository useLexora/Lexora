export interface DesktopNotificationSettings {
  notificationsEnabled: boolean
  subtaskNotificationsEnabled: boolean
  notifyWhenFocused: boolean
}

export interface DesktopNotificationPolicyInput {
  isWindowFocused: boolean
  isSubtask?: boolean
  settings: DesktopNotificationSettings
}

export function shouldShowDesktopNotification(
  input: DesktopNotificationPolicyInput,
): boolean {
  return input.settings.notificationsEnabled
    && (!input.isSubtask || input.settings.subtaskNotificationsEnabled)
    && (!input.isWindowFocused || input.settings.notifyWhenFocused)
}
