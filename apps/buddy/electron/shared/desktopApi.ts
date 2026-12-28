import type { DesktopBrowserApi } from '../../shared/browser/browserDesktopApi'
import type { DesktopNavigationLayout } from '../../shared/desktopNavigationLayout'
import type { ApplicationLogApi } from '../../shared/diagnostics/applicationLog'
import type { ApplicationStartupState } from '../../shared/diagnostics/applicationStartup'
import type { PerformanceDiagnosticApi } from '../../shared/diagnostics/performanceDiagnostic'
import type { RendererDiagnosticApi } from '../../shared/diagnostics/rendererDiagnostic'
import type { RendererLifecycleReport } from '../../shared/lifecycle/serviceLifecycle'
import type { DesktopNotificationsApi } from '../../shared/notifications/desktopNotification'
import type { NotificationSoundPreferences, NotificationSoundsApi } from '../../shared/notifications/notificationSound'
import type { SandboxEnvironmentStatus, SandboxSetupResult } from '../../shared/permissions/shellSandbox'
import type { BuddyCapabilities } from '../../shared/platform'
import type { WorkspaceRuntimeCache, WorkspaceRuntimeCacheAction, WorkspaceRuntimeCacheResult, WslDistribution, WslPreparationResult } from '../../shared/releases/workspaceRuntime'
import type { BuddyRuntimeProfile } from '../../shared/runtime/profile'
import type { ThemePreference } from '../../shared/theme/themePreferences'
import type { ContentOverlayRegion, ContentWindowDragGeometry, ContentWindowDragMode, ContentWindowDragPoint, ContentWindowDragSession, ContentWindowOpenOptions, ContentWindowPlacement } from './contentWindowPlacement'
import type { DesktopChatWelcomeItem, DesktopChatWelcomePreference } from './desktopChatWelcome'
import type { DesktopCommandId, DesktopPlatform } from './desktopCommands'
import type { DesktopUpdateApi, DesktopUpdateCapabilities, DesktopUpdateCheckResult } from './desktopUpdates'
import type { DesktopWindowControls } from './desktopWindowControls'
import type { ImagePreviewApi } from './imagePreview'
import type { LocalChatApi } from './localChatApi'
import { BUDDY_DEFAULT_PERMISSION_MODE } from '../../shared/permissions/permissionMode'
import { DEFAULT_DESKTOP_CHAT_WELCOME_ITEMS } from './desktopChatWelcome'

export { DESKTOP_BROWSER_ERROR_CODES, DESKTOP_BROWSER_PROFILE_MODES, DESKTOP_BROWSER_SECURITY_KINDS } from '../../shared/browser/browserDesktopApi'
export type { DesktopBrowserApi, DesktopBrowserAttachGuestInput, DesktopBrowserEnsureSessionInput, DesktopBrowserError, DesktopBrowserErrorCode, DesktopBrowserGuestDescriptor, DesktopBrowserNavigateInput, DesktopBrowserOpenArtifactInput, DesktopBrowserProfileMode, DesktopBrowserSecurityKind, DesktopBrowserSecurityState, DesktopBrowserSessionInput, DesktopBrowserSetProfileModeInput, DesktopBrowserSetSurfaceInput, DesktopBrowserState, DesktopBrowserStatus } from '../../shared/browser/browserDesktopApi'
export { DESKTOP_NAVIGATION_LAYOUTS } from '../../shared/desktopNavigationLayout'

export const WORKBENCH_DOCUMENT_ARGUMENT = '--lexora-workbench-document='
export type ContentWindowKind = 'task' | 'context'
export interface ContentWindowPlacementChange { name: string, bounds: ContentWindowPlacement }

export const DESKTOP_IPC_CHANNELS = {
  contentWindowVerifyTaskReturn: 'lexora:content-window:verify-task-return',
  contentWindowSupportsCursorPreview: 'lexora:content-window:supports-cursor-preview',
  contentWindowSupportsDragPlacement: 'lexora:content-window:supports-drag-placement',
  contentWindowBeginDragPreview: 'lexora:content-window:begin-drag-preview',
  contentWindowWaitForCursorDragPreview: 'lexora:content-window:wait-for-cursor-drag-preview',
  contentWindowAttachDragWindow: 'lexora:content-window:attach-drag-window',
  contentWindowUpdateDragPreview: 'lexora:content-window:update-drag-preview',
  contentWindowEndDragPreview: 'lexora:content-window:end-drag-preview',
  contentWindowReserve: 'lexora:content-window:reserve',
  contentOverlayReserve: 'lexora:content-overlay:reserve',
  contentOverlayLayout: 'lexora:content-overlay:layout',
  contentOverlayDismiss: 'lexora:content-overlay:dismiss',
  contentWindowFocus: 'lexora:content-window:focus',
  contentWindowPlacement: 'lexora:content-window:placement',
  contentWindowCloseRequested: 'lexora:content-window:close-requested',
  contentWindowRelease: 'lexora:content-window:release',
  contentWindowGetState: 'lexora:content-window:get-state',
  contentWindowMinimize: 'lexora:content-window:minimize',
  contentWindowToggleMaximize: 'lexora:content-window:toggle-maximize',
  contentWindowStateChanged: 'lexora:content-window:state-changed',
  workbenchRead: 'lexora:workbench:read',
  workbenchWrite: 'lexora:workbench:write',
  contextPanelGetState: 'lexora:context-panel:get-state',
  contextPanelExecute: 'lexora:context-panel:execute',
  contextPanelStateChanged: 'lexora:context-panel:state-changed',
  appPerformanceSnapshot: 'lexora:app:performance:snapshot',
  appPerformanceCapture: 'lexora:app:performance:capture',
  appLogsQuery: 'lexora:app:logs:query',
  appLogsReport: 'lexora:app:logs:report',
  appLogsExportDiagnostics: 'lexora:app:logs:export-diagnostics',
  appStartupGetState: 'lexora:app:startup:get-state',
  appStartupReport: 'lexora:app:startup:report',
  appStartupStateChanged: 'lexora:app:startup:state-changed',
  appCheckForUpdates: 'lexora:app:check-for-updates',
  appUpdatesDownload: 'lexora:app:updates:download',
  appUpdatesCancelDownload: 'lexora:app:updates:cancel-download',
  appUpdatesInstall: 'lexora:app:updates:install',
  appUpdatesOpenPackage: 'lexora:app:updates:open-package',
  appUpdatesOpenDirectory: 'lexora:app:updates:open-directory',
  appUpdatesCacheSummary: 'lexora:app:updates:cache-summary',
  appUpdatesClearCache: 'lexora:app:updates:clear-cache',
  appUpdatesState: 'lexora:app:updates:state',
  appUpdatesChanged: 'lexora:app:updates:changed',
  appUpdatesAcknowledge: 'lexora:app:updates:acknowledge',
  appUpdatesTakeReminder: 'lexora:app:updates:take-reminder',
  appGetInfo: 'lexora:app:get-info',
  appTrayAttention: 'lexora:app:tray-attention',
  appGetSandboxStatus: 'lexora:app:get-sandbox-status',
  sshListHosts: 'lexora:app:ssh:list-hosts',
  sshCandidates: 'lexora:app:ssh:candidates',
  sshImportHost: 'lexora:app:ssh:import-host',
  sshImportProgress: 'lexora:app:ssh:import-progress',
  sshImportDecision: 'lexora:app:ssh:import-decision',
  sshUpdateHost: 'lexora:app:ssh:update-host',
  sshPasswordChange: 'lexora:app:ssh:password-change',
  sshPasswordConfigured: 'lexora:app:ssh:password-configured',
  sshTest: 'lexora:app:ssh:test',
  sshBrowse: 'lexora:app:ssh:browse',
  sshCheckBinding: 'lexora:app:ssh:check-binding',
  sshConfirmFolders: 'lexora:app:ssh:confirm-folders',
  workspaceRuntimeInspect: 'lexora:app:workspace-runtime:inspect',
  workspaceRuntimeManage: 'lexora:app:workspace-runtime:manage',
  wslConfirmFolders: 'lexora:app:wsl:confirm-folders',
  wslCheckBinding: 'lexora:app:wsl:check-binding',
  wslBrowse: 'lexora:app:wsl:browse',
  wslListDistributions: 'lexora:app:wsl:list-distributions',
  wslPrepare: 'lexora:app:wsl:prepare',
  appSetupSandbox: 'lexora:app:setup-sandbox',
  appOpenFeedbackIssue: 'lexora:app:open-feedback-issue',
  appOpenReleasePage: 'lexora:app:open-release-page',
  appOpenTarget: 'lexora:app:open-target',
  appOpenTargetRequest: 'lexora:app:open-target-request',
  appOpenTargetAck: 'lexora:app:open-target-ack',
  appHidden: 'lexora:app:hidden',
  appPrepareQuit: 'lexora:app:prepare-quit',
  appPrepareQuitAck: 'lexora:app:prepare-quit-ack',
  appCancelQuitPreparation: 'lexora:app:cancel-quit-preparation',
  browserPickElement: 'lexora:browser:pick-element',
  browserCancelElementPick: 'lexora:browser:cancel-element-pick',
  browserLocateElement: 'lexora:browser:locate-element',
  browserAttachGuest: 'lexora:browser:attach-guest',
  browserCaptureScreenshot: 'lexora:browser:capture-screenshot',
  browserCaptureScreenshotImage: 'lexora:browser:capture-screenshot-image',
  browserClearData: 'lexora:browser:clear-data',
  browserGetDataSummary: 'lexora:browser:get-data-summary',
  browserListSiteData: 'lexora:browser:list-site-data',
  browserClearSiteData: 'lexora:browser:clear-site-data',
  browserRespondToCertificate: 'lexora:browser:respond-to-certificate',
  browserSetDevToolsOpen: 'lexora:browser:set-devtools-open',
  browserFindInPage: 'lexora:browser:find-in-page',
  browserPageShortcut: 'lexora:browser:page-shortcut',
  browserSetZoomFactor: 'lexora:browser:set-zoom-factor',
  browserClose: 'lexora:browser:close',
  browserChildTabOpened: 'lexora:browser:child-tab-opened',
  browserListDownloads: 'lexora:browser:list-downloads',
  browserDownloadsChanged: 'lexora:browser:downloads-changed',
  browserDownloadAction: 'lexora:browser:download-action',
  browserReadDownloadAttachment: 'lexora:browser:read-download-attachment',
  browserClearDownloads: 'lexora:browser:clear-downloads',
  browserDownloadDirectory: 'lexora:browser:download-directory',
  browserEnsureSession: 'lexora:browser:ensure-session',
  browserGoBack: 'lexora:browser:go-back',
  browserGoForward: 'lexora:browser:go-forward',
  browserGuestsChanged: 'lexora:browser:guests-changed',
  browserListGuests: 'lexora:browser:list-guests',
  browserNavigate: 'lexora:browser:navigate',
  browserOpenArtifact: 'lexora:browser:open-artifact',
  browserOpenFile: 'lexora:browser:open-file',
  browserChooseHtml: 'lexora:browser:choose-html',
  browserOpenExternal: 'lexora:browser:open-external',
  browserReload: 'lexora:browser:reload',
  browserSetProfileMode: 'lexora:browser:set-profile-mode',
  browserSetManualTabTask: 'lexora:browser:set-manual-tab-task',
  browserSetSurface: 'lexora:browser:set-surface',
  browserAcquirePresentation: 'lexora:browser:acquire-presentation',
  browserPresent: 'lexora:browser:present',
  browserMovePresentation: 'lexora:browser:move-presentation',
  browserListDetachedSessions: 'lexora:browser:list-detached-sessions',
  browserDetachedPageClosed: 'lexora:browser:detached-page-closed',
  browserPresentationLocationsChanged: 'lexora:browser:presentation-locations-changed',
  browserShowFileInFolder: 'lexora:browser:show-file-in-folder',
  browserStateChanged: 'lexora:browser:state-changed',
  browserStop: 'lexora:browser:stop',
  browserReturnControl: 'lexora:browser:return-control',
  browserRespondToPassword: 'lexora:browser:respond-to-password',
  browserPasswords: 'lexora:browser:passwords',
  browserTakeControl: 'lexora:browser:take-control',
  imagePreviewOpen: 'lexora:image-preview:open',
  imagePreviewRelease: 'lexora:image-preview:release',
  imagePreviewSave: 'lexora:image-preview:save',
  clipboardWriteText: 'lexora:clipboard:write-text',
  clipboardWriteImage: 'lexora:clipboard:write-image',
  commandExecute: 'lexora:command:execute',
  settingsGet: 'lexora:settings:get',
  settingsUpdate: 'lexora:settings:update',
  settingsChanged: 'lexora:settings:changed',
  windowCloseImagePreview: 'lexora:window:close-image-preview',
  windowGetState: 'lexora:window:get-state',
  windowMinimize: 'lexora:window:minimize',
  windowOpenImagePreview: 'lexora:window:open-image-preview',
  windowStateChanged: 'lexora:window:state-changed',
  windowToggleMaximize: 'lexora:window:toggle-maximize',
} as const

export type DesktopOpenTarget = { conversationId: string, runId?: string, reveal?: 'result' } | { kind: 'settings' | 'tasks' }

export interface DesktopWindowState {
  isMaximized: boolean
}

export interface SystemUserProfile {
  username: string
  displayName: string
  hostname: string
  avatarUrl: string | null
}

export const DESKTOP_PROFILE_AVATAR_MAX_BYTES = 2 * 1024 * 1024
export const DESKTOP_PROFILE_AVATAR_MAX_DATA_URL_LENGTH = 3_000_000

export interface DesktopUserProfileConfig {
  userName: string
  deviceName: string
  avatar: string
}

export interface DesktopAppInfo {
  updateCapabilities?: DesktopUpdateCapabilities
  runtimeProfile: BuddyRuntimeProfile
  isPackaged: boolean
  capabilities: BuddyCapabilities
  chromiumVersion: string
  configPath: string
  electronVersion: string
  nodeVersion: string
  platform: DesktopPlatform
  version: string
  systemProfile: SystemUserProfile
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

export type { DesktopNavigationLayout } from '../../shared/desktopNavigationLayout'
export type { ContentOverlayRegion, ContentWindowDragGeometry, ContentWindowDragHost, ContentWindowDragMode, ContentWindowDragPoint, ContentWindowDragSession, ContentWindowOpenOptions, ContentWindowPlacement } from './contentWindowPlacement'
export { DEFAULT_DESKTOP_CHAT_WELCOME_ITEMS, DESKTOP_CHAT_WELCOME_VARIANT_IDS } from './desktopChatWelcome'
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

export const TASK_ATTENTION_MESSAGE_TYPES = ['approval', 'answer', 'unread_completed', 'unread_failed'] as const
export type TaskAttentionMessageType = typeof TASK_ATTENTION_MESSAGE_TYPES[number]

export const TASK_ATTENTION_COLOR_TOKENS = ['success', 'warning', 'danger', 'violet', 'cyan'] as const
export type TaskAttentionColorToken = typeof TASK_ATTENTION_COLOR_TOKENS[number]

/** Pulse colour: either one of the theme palette tokens or a `#rrggbb` picked from the custom honeycomb palette. */
export type TaskAttentionColor = TaskAttentionColorToken | `#${string}`

/** Tokens removed from the palette in favour of the honeycomb; stored values migrate to the nearest kept colour. */
export const TASK_ATTENTION_LEGACY_COLOR_TOKENS = {
  accent: 'cyan',
  blue: 'cyan',
  gold: 'warning',
} as const satisfies Record<string, TaskAttentionColorToken>

export interface TaskAttentionEntryPreferences {
  enabled: boolean
  color: TaskAttentionColor
}

export interface TaskAttentionPreferences {
  approval: TaskAttentionEntryPreferences
  answer: TaskAttentionEntryPreferences
  unread_completed: TaskAttentionEntryPreferences
  unread_failed: TaskAttentionEntryPreferences
  /** Fold the pulse of tasks hidden inside a collapsed space row into that space row. */
  spaceMerge: boolean
}

export interface TaskAttentionPreferencesPatch {
  approval?: Partial<TaskAttentionEntryPreferences>
  answer?: Partial<TaskAttentionEntryPreferences>
  unread_completed?: Partial<TaskAttentionEntryPreferences>
  unread_failed?: Partial<TaskAttentionEntryPreferences>
  spaceMerge?: boolean
}

export const DEFAULT_TASK_ATTENTION_PREFERENCES: Readonly<TaskAttentionPreferences> = {
  approval: { enabled: true, color: 'warning' },
  answer: { enabled: true, color: 'warning' },
  unread_completed: { enabled: true, color: 'success' },
  unread_failed: { enabled: true, color: 'danger' },
  spaceMerge: true,
}

export interface DesktopChatPreferences {
  followUpBehavior: 'queue' | 'steer'
  outlinePosition: DesktopChatOutlinePosition
  readingWidth: DesktopChatReadingWidth
  pasteTextAsAttachment: boolean
  chineseInputTriggers: boolean
  deepSearch: boolean
  permissionMode: import('../../shared/permissions/permissionMode').BuddyPermissionMode
  welcome: DesktopChatWelcomePreference
  welcomeEnabled: boolean
  welcomeItems: ReadonlyArray<DesktopChatWelcomeItem>
  welcomeGreetingEnabled: boolean
  welcomeCompanionEnabled: boolean
  welcomeCompanionImage: string
  welcomeCompanionImages: readonly string[]
  taskAttention: TaskAttentionPreferences
}

export const DEFAULT_DESKTOP_CHAT_PREFERENCES: Readonly<DesktopChatPreferences> = {
  followUpBehavior: 'steer',
  outlinePosition: 'top-right',
  readingWidth: 'standard',
  pasteTextAsAttachment: true,
  chineseInputTriggers: false,
  deepSearch: false,
  permissionMode: BUDDY_DEFAULT_PERMISSION_MODE,
  welcome: 'random',
  welcomeEnabled: true,
  welcomeItems: [...DEFAULT_DESKTOP_CHAT_WELCOME_ITEMS],
  welcomeGreetingEnabled: true,
  welcomeCompanionEnabled: true,
  welcomeCompanionImage: 'lexora',
  welcomeCompanionImages: [],
  taskAttention: DEFAULT_TASK_ATTENTION_PREFERENCES,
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
    taskbarFlashEnabled: boolean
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
    chat?: Partial<Omit<DesktopChatPreferences, 'taskAttention'>> & { taskAttention?: TaskAttentionPreferencesPatch }
    taskSidebar?: Partial<DesktopTaskSidebarPreferences>
    profile?: Partial<DesktopUserProfileConfig>
  }
}

export interface LexoraDesktopApi {
  contentWindows: {
    reserveOverlay: (owner: string) => Promise<string>
    layoutOverlay: (ticket: string, regions: ContentOverlayRegion[]) => Promise<void>
    onOverlayDismiss: (listener: (ticket: string) => void) => () => void
    verifyTaskReturn: (source: string, release: ContentWindowDragPoint, target: string, enter: ContentWindowDragPoint) => Promise<boolean>
    supportsCursorPreview: () => Promise<boolean>
    supportsDragPlacement: () => Promise<boolean>
    beginDragPreview: (geometry: ContentWindowDragGeometry, kind: ContentWindowDragMode) => Promise<ContentWindowDragSession | null>
    waitForCursorDragPreview: (ticket: string) => Promise<boolean>
    attachDragWindow: (ticket: string, name: string, point: ContentWindowDragPoint) => Promise<boolean>
    updateDragPreview: (ticket: string, point: ContentWindowDragPoint | null, docked?: boolean, dockTargetName?: string) => Promise<void>
    endDragPreview: (ticket: string, point?: ContentWindowDragPoint, overName?: string, commit?: boolean) => Promise<ContentWindowPlacement | null>
    reserve: (kind: ContentWindowKind, placement?: ContentWindowPlacement, options?: ContentWindowOpenOptions) => Promise<string>
    focus: (name: string) => Promise<void>
    getState: (name: string) => Promise<DesktopWindowState>
    minimize: (name: string) => Promise<void>
    toggleMaximize: (name: string) => Promise<DesktopWindowState>
    onStateChanged: (listener: (change: { name: string, state: DesktopWindowState }) => void) => () => void
    onPlacement: (listener: (change: ContentWindowPlacementChange) => void) => () => void
    onCloseRequested: (listener: (name: string) => void) => () => void
    release: (name: string) => Promise<void>
  }
  notifications: DesktopNotificationsApi
  notificationSounds: NotificationSoundsApi
  images: import('../../shared/images/imagePreferences').ImageApi
  speech: import('../../shared/speech/speechApi').SpeechApi
  sync: import('../../shared/sync/syncApi').SyncApi
  storage: import('../../shared/storage/storageApi').StorageApi
  fileIcons: import('../../shared/icons/fileIconThemeApi').FileIconThemeApi
  themes: import('../../shared/theme/themeApi').ThemeApi
  extensions: import('../../shared/extensions/extensionApi').ExtensionApi
  workbench: import('../../shared/workbench/workbenchState').WorkbenchStateApi
  contextPanel: import('../../shared/context-panel/contextPanel').ContextPanelApi
  terminal: import('../../shared/terminal/desktopTerminal').DesktopTerminalApi
  app: {
    performance: PerformanceDiagnosticApi
    logs: ApplicationLogApi & RendererDiagnosticApi
    startup: {
      getState: () => Promise<ApplicationStartupState>
      onStateChanged: (listener: (state: ApplicationStartupState) => void) => () => void
      reportLifecycle: (report: RendererLifecycleReport) => Promise<void>
    }
    updates: DesktopUpdateApi
    checkForUpdates: () => Promise<DesktopUpdateCheckResult>
    getInfo: () => Promise<DesktopAppInfo>
    setTrayAttention: (count: number, mention?: boolean) => Promise<void>
    ssh: {
      listHosts: () => Promise<import('../../shared/spaces/linuxWorkspace').SshHost[]>
      candidates: () => Promise<import('../../shared/spaces/linuxWorkspace').SshHostOption[]>
      importHost: (source: import('../../shared/spaces/linuxWorkspace').SshImportSource, id: string, progress: (state: import('../../shared/spaces/linuxWorkspace').SshImportProgress) => void) => Promise<import('../../shared/spaces/linuxWorkspace').SshImportResult>
      decideImport: (id: string, decision: import('../../shared/spaces/linuxWorkspace').SshImportDecision) => Promise<void>
      passwordConfigured: () => Promise<boolean>
      passwordChange: (change: import('../../shared/spaces/sshPassword').SshPasswordChange) => Promise<import('../../shared/spaces/sshPassword').SshManagementError | import('../../shared/spaces/linuxWorkspace').SshConnectionError | null>
      updateHost: (change: import('../../shared/spaces/linuxWorkspace').SshHostChange, protection?: import('../../shared/spaces/sshPassword').SshProtection) => Promise<import('../../shared/spaces/sshPassword').SshManagementError | null>
      test: (alias: string, password?: string) => Promise<import('../../shared/spaces/linuxWorkspace').SshConnectionError | null>
      browse: (input: { alias: string, path?: string, offset?: number, expected?: import('../../shared/spaces/linuxWorkspace').SshWorkspace }) => Promise<import('../../shared/spaces/linuxWorkspace').SshBrowseResult>
      checkBinding: (input: { expected: import('../../shared/spaces/linuxWorkspace').SshWorkspace, path: string }) => Promise<import('../../shared/spaces/linuxWorkspace').SshConnectionError | null>
      confirmFolders: (input: { workspace: import('../../shared/spaces/linuxWorkspace').SshWorkspace, roots: string[] }) => Promise<boolean>
    }
    workspaceRuntime: {
      inspect: () => Promise<WorkspaceRuntimeCache>
      manage: (action: WorkspaceRuntimeCacheAction) => Promise<WorkspaceRuntimeCacheResult>
    }
    wsl: {
      supported: boolean
      confirmFolders: (input: { workspace: import('../../shared/spaces/linuxWorkspace').WslWorkspace, roots: string[] }) => Promise<boolean>
      checkBinding: (input: { expected: import('../../shared/spaces/linuxWorkspace').WslWorkspace, path: string }) => Promise<import('../../shared/spaces/linuxWorkspace').WslConnectionError | null>
      browse: (input: { distributionId: string, path?: string, offset?: number, expected?: import('../../shared/spaces/linuxWorkspace').WslWorkspace }) => Promise<import('../../shared/spaces/linuxWorkspace').WslBrowseResult>
      listDistributions: () => Promise<WslDistribution[]>
      prepare: (distributionId: string) => Promise<WslPreparationResult>
      installLocal: (distributionId: string) => Promise<WslPreparationResult | { status: 'canceled' }>
    }
    getSandboxStatus: () => Promise<SandboxEnvironmentStatus>
    setupSandbox: () => Promise<SandboxSetupResult>
    onBeforeQuit: (listener: (requestId: string) => Promise<boolean>) => () => void
    onQuitPreparationCancelled: (listener: (requestId: string) => void) => () => void
    onHidden: (listener: () => void) => () => void
    onOpenTarget: (listener: (target: DesktopOpenTarget) => Promise<boolean>) => () => void
    openFeedbackIssue: (feedback: string) => Promise<void>
    openReleasePage: (url: string) => Promise<void>
  }
  browser: DesktopBrowserApi
  imagePreview: ImagePreviewApi
  clipboard: {
    getFilePath: (file: File) => string
    writeText: (text: string, html?: string) => Promise<void>
    writeImage: (png: Uint8Array) => Promise<void>
  }
  commands: {
    execute: (commandId: DesktopCommandId) => Promise<void>
  }
  settings: {
    onChanged: (listener: (config: LexoraConfig) => void) => () => void
    get: () => Promise<LexoraConfig>
    update: (patch: LexoraConfigPatch) => Promise<LexoraConfig>
  }
  window: {
    readonly controls: DesktopWindowControls
    closeImagePreview: (sessionId: string, windowName?: string) => Promise<void>
    getState: () => Promise<DesktopWindowState>
    minimize: () => Promise<void>
    onStateChanged: (listener: (state: DesktopWindowState) => void) => () => void
    openImagePreview: (sessionId: string, windowName?: string) => Promise<void>
    toggleMaximize: () => Promise<DesktopWindowState>
  }
  localChat: LocalChatApi
}

export type { DesktopChatWelcomeItem, DesktopChatWelcomePreference, DesktopChatWelcomeVariantId } from './desktopChatWelcome'
export type { DesktopCommandId, DesktopPlatform } from './desktopCommands'
export type { DesktopUpdateCheckResult } from './desktopUpdates'
