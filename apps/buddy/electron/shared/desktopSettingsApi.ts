import type { DesktopNavigationLayout } from '../../shared/desktopNavigationLayout'
import type { NotificationSoundPreferences } from '../../shared/notifications/notificationSound'
import type { ThemePreference } from '../../shared/theme/themePreferences'
import type { AppIconChange, AppIconSnapshot } from './desktopAppIcon'
import type { DesktopChatWelcomeItem, DesktopChatWelcomePreference } from './desktopChatWelcome'
import { BUDDY_DEFAULT_PERMISSION_MODE } from '../../shared/permissions/permissionMode'
import { DEFAULT_DESKTOP_CHAT_WELCOME_ITEMS } from './desktopChatWelcome'

export const DESKTOP_PROFILE_AVATAR_MAX_BYTES = 2 * 1024 * 1024
export const DESKTOP_PROFILE_AVATAR_MAX_DATA_URL_LENGTH = 3_000_000

export interface DesktopUserProfileConfig {
  userName: string
  deviceName: string
  avatar: string
}

export interface DesktopTaskPinnedItem {
  id: string
  kind: 'conversation' | 'space'
}

export const DESKTOP_TASK_SIDEBAR_SECTIONS = ['pinned', 'spaces', 'tasks'] as const

export type DesktopTaskSidebarSection = typeof DESKTOP_TASK_SIDEBAR_SECTIONS[number]

/** 任务 Workspace sidebar 的布局偏好，随页面卸载重建后从配置恢复。 */
export interface DesktopTaskSidebarPreferences {
  collapsed: boolean
  collapsedSections: DesktopTaskSidebarSection[]
  collapsedSpaces: string[]
  width: number | null
}

export type DesktopContextPanelMode = 'task' | 'space' | 'independent'

export const DESKTOP_CHAT_OUTLINE_POSITIONS = [
  'top-left',
  'center-left',
  'bottom-left',
  'top-right',
  'center-right',
  'bottom-right',
] as const

export type DesktopChatOutlinePosition = typeof DESKTOP_CHAT_OUTLINE_POSITIONS[number]

export const DESKTOP_CHAT_READING_WIDTHS = ['narrow', 'standard', 'wide'] as const
export type DesktopChatReadingWidth = typeof DESKTOP_CHAT_READING_WIDTHS[number]

export interface DesktopChatPreferences {
  followUpBehavior: 'queue' | 'steer'
  outlinePosition: DesktopChatOutlinePosition
  readingWidth: DesktopChatReadingWidth
  pasteTextAsAttachment: boolean
  chineseInputTriggers: boolean
  composerReferenceReedit: boolean
  deepSearch: boolean
  permissionMode: import('../../shared/permissions/permissionMode').BuddyPermissionMode
  welcome: DesktopChatWelcomePreference
  welcomeEnabled: boolean
  welcomeItems: ReadonlyArray<DesktopChatWelcomeItem>
  welcomeGreetingEnabled: boolean
  welcomeCompanionEnabled: boolean
  welcomeCompanionImage: string
  welcomeCompanionImages: readonly string[]
}

export const DEFAULT_DESKTOP_CHAT_PREFERENCES: Readonly<DesktopChatPreferences> = {
  followUpBehavior: 'steer',
  outlinePosition: 'top-right',
  readingWidth: 'standard',
  pasteTextAsAttachment: true,
  chineseInputTriggers: false,
  composerReferenceReedit: false,
  deepSearch: false,
  permissionMode: BUDDY_DEFAULT_PERMISSION_MODE,
  welcome: 'random',
  welcomeEnabled: true,
  welcomeItems: [...DEFAULT_DESKTOP_CHAT_WELCOME_ITEMS],
  welcomeGreetingEnabled: true,
  welcomeCompanionEnabled: true,
  welcomeCompanionImage: 'lexora',
  welcomeCompanionImages: [],
}

export interface LexoraConfig {
  runtime: import('../../shared/runtime/runtimePreferences').RuntimePreferences
  browser: import('../../shared/browser/browserPreferences').BrowserPreferences
  proxy: import('../../shared/network/proxySettings').ProxySettings
  downloads: import('../../shared/network/downloadSettings').DownloadSettings
  desktop: {
    featureDiscovery: import('../../shared/onboarding/featureDiscovery').FeatureDiscoveryState
    featureAnnouncementsEnabled: boolean
    onboardingCompleted: boolean
    appIconGuideSeen: boolean
    backgroundCloseNoticeShown: boolean
    chat: DesktopChatPreferences
    contextPanelMode: DesktopContextPanelMode
    contextPanelGlobal: boolean
    contextPanelAutoCollapse: boolean
    keybindings: Record<string, string>
    taskSidebarPinnedItems: DesktopTaskPinnedItem[]
    taskSidebar: DesktopTaskSidebarPreferences
    developerToolsEnabled: boolean
    language: 'zh-CN' | 'en-US'
    exitBehavior: import('../../shared/lifecycle/exitBehavior').DesktopExitBehavior
    launchAtLogin: boolean
    notificationsEnabled: boolean
    notificationSound: NotificationSoundPreferences
    subtaskNotificationsEnabled: boolean
    updateNotificationsEnabled: boolean
    autoDownloadUpdates: boolean
    incrementalUpdates: boolean
    updateChannel: import('./desktopUpdates').DesktopUpdateChannel
    localBackupLimit: number
    notifyWhenFocused: boolean
    profile: DesktopUserProfileConfig
    images?: import('../../shared/images/imagePreferences').ImagePreferences
    speech?: import('../../shared/speech/speechApi').SpeechPreferences
    gitExecutable?: string
    pluginAuthor: string
    sidebarCollapsed: boolean
    navigationLayout: DesktopNavigationLayout
    fileIconTheme: { id: string }
    theme: ThemePreference
    typography: import('../../shared/typography/typographyPreferences').TypographyPreferences
  }
}

export interface LexoraConfigPatch {
  runtime?: Partial<LexoraConfig['runtime']>
  browser?: Partial<LexoraConfig['browser']>
  proxy?: LexoraConfig['proxy']
  downloads?: Partial<LexoraConfig['downloads']>
  desktop?: Partial<Omit<LexoraConfig['desktop'], 'gitExecutable' | 'chat' | 'taskSidebar' | 'profile' | 'typography' | 'notificationSound'>> & {
    notificationSound?: Partial<Pick<NotificationSoundPreferences, 'selected' | 'volume'>>
    typography?: Partial<LexoraConfig['desktop']['typography']>
    chat?: Partial<DesktopChatPreferences>
    taskSidebar?: Partial<DesktopTaskSidebarPreferences>
    profile?: Partial<DesktopUserProfileConfig>
  }
}

export interface DesktopSettingsApi {
  getAppIcon: () => Promise<AppIconSnapshot>
  setAppIcon: (change: AppIconChange) => Promise<AppIconSnapshot>
  onChanged: (listener: (config: LexoraConfig) => void) => () => void
  get: () => Promise<LexoraConfig>
  update: (patch: LexoraConfigPatch) => Promise<LexoraConfig>
}
