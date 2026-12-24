import type { LexoraDesktopApi } from '../shared/desktopApi'
import { createAppApi } from './desktop/app'
import { createNotificationsApi, createNotificationSoundsApi, createSettingsApi } from './desktop/settings'
import { createStorageApi, createSyncApi } from './desktop/storage'
import { createClipboardApi, createCommandsApi, createContentWindowsApi, createContextPanelApi, createImagePreviewApi, createWindowApi, createWorkbenchStateApi } from './desktop/workbench'

// eslint-disable-next-line node/prefer-global/process -- sandboxed preloads expose process but cannot require node:process
const platform = process.platform

export function createDesktopApi(): Pick<LexoraDesktopApi, 'app' | 'imagePreview' | 'clipboard' | 'commands' | 'contentWindows' | 'contextPanel' | 'notifications' | 'notificationSounds' | 'settings' | 'storage' | 'sync' | 'window' | 'workbench'> {
  return {
    contentWindows: createContentWindowsApi(),
    notifications: createNotificationsApi(),
    notificationSounds: createNotificationSoundsApi(),
    sync: createSyncApi(),
    storage: createStorageApi(),
    workbench: createWorkbenchStateApi(),
    contextPanel: createContextPanelApi(),
    app: createAppApi(platform),
    imagePreview: createImagePreviewApi(),
    clipboard: createClipboardApi(),
    commands: createCommandsApi(),
    settings: createSettingsApi(),
    window: createWindowApi(platform),
  }
}
