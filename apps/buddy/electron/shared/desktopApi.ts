import type { DesktopBrowserApi } from '../../shared/browser/browserDesktopApi'
import type { ContextPanelApi } from '../../shared/context-panel/contextPanel'
import type { ExtensionApi } from '../../shared/extensions/extensionApi'
import type { FileIconThemeApi } from '../../shared/icons/fileIconThemeApi'
import type { ImageApi } from '../../shared/images/imagePreferences'
import type { DesktopNotificationsApi } from '../../shared/notifications/desktopNotification'
import type { NotificationSoundsApi } from '../../shared/notifications/notificationSound'
import type { SpeechApi } from '../../shared/speech/speechApi'
import type { StorageApi } from '../../shared/storage/storageApi'
import type { SyncApi } from '../../shared/sync/syncApi'
import type { DesktopTerminalApi } from '../../shared/terminal/desktopTerminal'
import type { ThemeApi } from '../../shared/theme/themeApi'
import type { WorkbenchStateApi } from '../../shared/workbench/workbenchState'
import type { DesktopAppApi } from './desktopAppApi'
import type { DesktopSettingsApi } from './desktopSettingsApi'
import type { ContentWindowsApi, DesktopClipboardApi, DesktopCommandsApi, DesktopWindowApi } from './desktopWorkbenchApi'
import type { ImagePreviewApi } from './imagePreview'
import type { LocalChatApi } from './localChatApi'

export { DESKTOP_BROWSER_ERROR_CODES, DESKTOP_BROWSER_PROFILE_MODES, DESKTOP_BROWSER_SECURITY_KINDS } from '../../shared/browser/browserDesktopApi'
export type { DesktopBrowserApi, DesktopBrowserAttachGuestInput, DesktopBrowserEnsureSessionInput, DesktopBrowserError, DesktopBrowserErrorCode, DesktopBrowserGuestDescriptor, DesktopBrowserNavigateInput, DesktopBrowserOpenArtifactInput, DesktopBrowserProfileMode, DesktopBrowserSecurityKind, DesktopBrowserSecurityState, DesktopBrowserSessionInput, DesktopBrowserSetProfileModeInput, DesktopBrowserSetSurfaceInput, DesktopBrowserState, DesktopBrowserStatus } from '../../shared/browser/browserDesktopApi'
export { DESKTOP_NAVIGATION_LAYOUTS } from '../../shared/desktopNavigationLayout'
export type { DesktopNavigationLayout } from '../../shared/desktopNavigationLayout'
export type { ContentOverlayRegion, ContentWindowDragGeometry, ContentWindowDragHost, ContentWindowDragMode, ContentWindowDragPoint, ContentWindowDragSession, ContentWindowOpenOptions, ContentWindowPlacement } from './contentWindowPlacement'
export type { DesktopAppInfo, DesktopOpenTarget, SystemUserProfile } from './desktopAppApi'
export { DEFAULT_DESKTOP_CHAT_WELCOME_ITEMS, DESKTOP_CHAT_WELCOME_VARIANT_IDS } from './desktopChatWelcome'
export type { DesktopChatWelcomeItem, DesktopChatWelcomePreference, DesktopChatWelcomeVariantId } from './desktopChatWelcome'
export type { DesktopCommandId, DesktopPlatform } from './desktopCommands'
export { DESKTOP_IPC_CHANNELS, WORKBENCH_DOCUMENT_ARGUMENT } from './desktopIpc'
export { DEFAULT_DESKTOP_CHAT_PREFERENCES, DESKTOP_CHAT_OUTLINE_POSITIONS, DESKTOP_CHAT_READING_WIDTHS, DESKTOP_PROFILE_AVATAR_MAX_BYTES, DESKTOP_PROFILE_AVATAR_MAX_DATA_URL_LENGTH, DESKTOP_TASK_SIDEBAR_SECTIONS } from './desktopSettingsApi'
export type { DesktopChatOutlinePosition, DesktopChatPreferences, DesktopChatReadingWidth, DesktopContextPanelMode, DesktopTaskPinnedItem, DesktopTaskSidebarPreferences, DesktopTaskSidebarSection, DesktopUserProfileConfig, LexoraConfig, LexoraConfigPatch } from './desktopSettingsApi'
export type { DesktopUpdateCheckResult } from './desktopUpdates'
export type { ContentWindowKind, ContentWindowPlacementChange, DesktopWindowState } from './desktopWorkbenchApi'

export interface LexoraDesktopApi {
  contentWindows: ContentWindowsApi
  notifications: DesktopNotificationsApi
  notificationSounds: NotificationSoundsApi
  images: ImageApi
  speech: SpeechApi
  sync: SyncApi
  storage: StorageApi
  fileIcons: FileIconThemeApi
  themes: ThemeApi
  extensions: ExtensionApi
  workbench: WorkbenchStateApi
  contextPanel: ContextPanelApi
  terminal: DesktopTerminalApi
  app: DesktopAppApi
  browser: DesktopBrowserApi
  imagePreview: ImagePreviewApi
  clipboard: DesktopClipboardApi
  commands: DesktopCommandsApi
  settings: DesktopSettingsApi
  window: DesktopWindowApi
  localChat: LocalChatApi
}
