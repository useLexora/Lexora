import type { DesktopNotificationsApi } from '../../../shared/notifications/desktopNotification'
import type { NotificationSoundsApi } from '../../../shared/notifications/notificationSound'
import type { DesktopSettingsApi } from '../../shared/desktopSettingsApi'
import { ipcRenderer } from 'electron'
import { DESKTOP_NOTIFICATION_CHANNEL } from '../../../shared/notifications/desktopNotification'
import { NOTIFICATION_SOUND_CHANNEL } from '../../../shared/notifications/notificationSound'
import { DESKTOP_IPC_CHANNELS } from '../../shared/desktopIpc'
import { subscribe } from '../subscribe'

export function createNotificationsApi(): DesktopNotificationsApi {
  return Object.freeze<DesktopNotificationsApi>({
    test: () => ipcRenderer.invoke(DESKTOP_NOTIFICATION_CHANNEL, { action: 'test' }),
  })
}

export function createNotificationSoundsApi(): NotificationSoundsApi {
  return Object.freeze<NotificationSoundsApi>({
    import: () => ipcRenderer.invoke(NOTIFICATION_SOUND_CHANNEL, { action: 'import' }),
    remove: id => ipcRenderer.invoke(NOTIFICATION_SOUND_CHANNEL, { action: 'remove', id }),
    preview: id => ipcRenderer.invoke(NOTIFICATION_SOUND_CHANNEL, { action: 'preview', id }),
    stopPreview: () => ipcRenderer.invoke(NOTIFICATION_SOUND_CHANNEL, { action: 'stopPreview' }),
  })
}

export function createSettingsApi(): DesktopSettingsApi {
  return Object.freeze<DesktopSettingsApi>({
    getAppIcon: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.appIconGet),
    setAppIcon: change => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.appIconSet, change),
    onChanged: listener => subscribe(DESKTOP_IPC_CHANNELS.settingsChanged, listener),
    get: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.settingsGet),
    update: patch => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.settingsUpdate, patch),
  })
}
