import type { BrowserWindow } from 'electron'
import type { ApplicationEvents } from '../../../shared/observability/ApplicationEvents'
import type { LexoraConfig } from '../../shared/desktopApi'
import type { DesktopDiagnosticLogger } from '../desktopDiagnostics'
import type { BuddyRuntimePaths } from '../paths'
import type { PlatformHostConnection } from '../runtime/platformHostBootstrap'
import type { DesktopLaunchIntent } from '../startupIntent'
import type { DesktopStorage } from '../storage/storageBootstrap'
import type { DesktopStartup } from './DesktopStartup'

export interface DesktopEnvironment {
  platformHost?: PlatformHostConnection
  events: ApplicationEvents
  startup: DesktopStartup
  diagnostics: DesktopDiagnosticLogger
  desktopIconPath: string
  initialLaunchIntent: DesktopLaunchIntent
  isSmokeTest: boolean
  paths: BuddyRuntimePaths
  storage: DesktopStorage
  windowStateAvailable: boolean
  setAutostart: (enabled: boolean) => Promise<void>
  trayIconPath: string
  trayAttentionIconPath: string
  trayMentionIconPath: string
  trayBlankIconPath: string
}

export interface DesktopQuitOptions {
  reason?: 'installation' | 'session_end' | 'service_stop'
  discardDraftsOnFailure?: boolean
  restart?: boolean
}

export interface DesktopQuitHost {
  isBusy?: () => Promise<boolean>
  getWindow: () => BrowserWindow | null
  getLanguage: () => LexoraConfig['desktop']['language']
}
