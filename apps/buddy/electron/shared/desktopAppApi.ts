import type { ApplicationLogApi } from '../../shared/diagnostics/applicationLog'
import type { ApplicationStartupState } from '../../shared/diagnostics/applicationStartup'
import type { PerformanceDiagnosticApi } from '../../shared/diagnostics/performanceDiagnostic'
import type { RendererDiagnosticApi } from '../../shared/diagnostics/rendererDiagnostic'
import type { RendererLifecycleReport } from '../../shared/lifecycle/serviceLifecycle'
import type { SandboxEnvironmentStatus, SandboxSetupResult } from '../../shared/permissions/shellSandbox'
import type { BuddyCapabilities } from '../../shared/platform'
import type { BuddyRuntimeProfile } from '../../shared/runtime/profile'
import type { DesktopPlatform } from './desktopCommands'
import type { DesktopUpdateApi, DesktopUpdateCapabilities, DesktopUpdateCheckResult } from './desktopUpdates'
import type { DesktopSshApi, DesktopWorkspaceRuntimeApi, DesktopWslApi } from './desktopWorkspaceApi'

export type DesktopOpenTarget = { conversationId: string, runId?: string, reveal?: 'result' } | { kind: 'settings' | 'tasks' }

export interface SystemUserProfile {
  username: string
  displayName: string
  hostname: string
  avatarUrl: string | null
}

export interface DesktopAppInfo {
  appIconUrl?: string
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

export interface DesktopAppApi {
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
  ssh: DesktopSshApi
  workspaceRuntime: DesktopWorkspaceRuntimeApi
  wsl: DesktopWslApi
  getSandboxStatus: () => Promise<SandboxEnvironmentStatus>
  setupSandbox: () => Promise<SandboxSetupResult>
  onBeforeQuit: (listener: (requestId: string) => Promise<boolean>) => () => void
  onQuitPreparationCancelled: (listener: (requestId: string) => void) => () => void
  onHidden: (listener: () => void) => () => void
  onOpenTarget: (listener: (target: DesktopOpenTarget) => Promise<boolean>) => () => void
  openFeedbackIssue: (feedback: string) => Promise<void>
  openReleasePage: (url: string) => Promise<void>
}
