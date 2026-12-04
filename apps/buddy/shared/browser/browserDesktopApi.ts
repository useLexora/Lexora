import type { TaskFileTarget } from '../files/taskFileApi'
import type { BrowserClearDataInput, BrowserClearDataResult, BrowserDataSummary } from './browserData'
import type { BrowserLocateElementInput, BrowserPickResult } from './browserSelection'
import type { BrowserFailureReason } from './primitives'
import type { BrowserPageOwner } from './session'

export type BrowserScreenshotResult = 'saved' | 'copied' | 'canceled'

export const DESKTOP_BROWSER_ERROR_CODES = [
  'BROWSER_CERTIFICATE_ERROR',
  'BROWSER_NAVIGATION_BLOCKED',
  'BROWSER_PAGE_CRASHED',
  'BROWSER_PAGE_FAILED',
  'BROWSER_PAGE_UNRESPONSIVE',
  'BROWSER_PERMISSION_DENIED',
  'BROWSER_SESSION_EVICTED',
  'BROWSER_SESSION_LIMIT_REACHED',
  'BROWSER_SESSION_NOT_FOUND',
] as const

export const DESKTOP_BROWSER_SECURITY_KINDS = [
  'blank',
  'certificate-error',
  'insecure',
  'local',
  'secure',
] as const

export const DESKTOP_BROWSER_PROFILE_MODES = ['default', 'incognito'] as const

export type DesktopBrowserErrorCode = typeof DESKTOP_BROWSER_ERROR_CODES[number]
export type DesktopBrowserProfileMode = typeof DESKTOP_BROWSER_PROFILE_MODES[number]
export type DesktopBrowserSecurityKind = typeof DESKTOP_BROWSER_SECURITY_KINDS[number]
export type DesktopBrowserStatus = 'error' | 'idle' | 'loading' | 'ready'

export interface DesktopBrowserError {
  code: DesktopBrowserErrorCode
  message: string
  reason?: BrowserFailureReason
}

export type DesktopBrowserSecurityState = {
  kind: 'blank'
  origin: null
} | {
  kind: Exclude<DesktopBrowserSecurityKind, 'blank'>
  origin: string
}

export interface DesktopBrowserState {
  owner?: BrowserPageOwner
  documentVersion?: number
  zoomFactor: number
  canGoBack: boolean
  canGoForward: boolean
  controller: 'agent' | 'human'
  controlEpoch: number
  conversationId: string | null
  error: DesktopBrowserError | null
  pageId: string
  profileMode: DesktopBrowserProfileMode
  security: DesktopBrowserSecurityState
  sessionId: string
  status: DesktopBrowserStatus
  title: string
  url: string
  visible: boolean
}

export interface DesktopBrowserGuestDescriptor {
  pageId?: string
  owner?: BrowserPageOwner
  conversationId?: string
  partition: string
  sessionId: string
}

export interface DesktopBrowserPresentationInput {
  presentationId: string
  sessionId: string
  pageId: string
  visible: boolean
  /** Read a frame for an overlapping workbench menu without changing the native view. */
  previewOnly?: boolean
  /** Park the native view behind an overlapping workbench surface while keeping the session foregrounded. */
  occluded?: boolean
  bounds: { x: number, y: number, width: number, height: number }
  clip: { x: number, y: number, width: number, height: number }
}

export interface DesktopBrowserAttachGuestInput {
  sessionId: string
  webContentsId: number
}

export interface DesktopBrowserEnsureSessionInput {
  conversationId: string | null
  tabId?: string
}

export interface DesktopBrowserNavigateInput {
  sessionId: string
  url: string
}

export interface DesktopBrowserOpenArtifactInput {
  artifactId: string
  sessionId: string
}

export interface DesktopBrowserSessionInput {
  sessionId: string
}

export interface DesktopBrowserSetProfileModeInput {
  profileMode: DesktopBrowserProfileMode
  sessionId: string
}

export interface DesktopBrowserSetSurfaceInput {
  sessionId: string
  visible: boolean
}

export interface DesktopBrowserApi {
  acquirePresentation: () => Promise<string>
  present: (input: DesktopBrowserPresentationInput) => Promise<string | null>
  pickElement: (sessionId: string, requestId: string) => Promise<BrowserPickResult>
  cancelElementPick: (sessionId: string, requestId: string) => Promise<void>
  locateElement: (input: BrowserLocateElementInput) => Promise<boolean>
  attachGuest: (sessionId: string, webContentsId: number) => Promise<void>
  captureScreenshot: (sessionId: string) => Promise<BrowserScreenshotResult>
  clearData: (input: BrowserClearDataInput) => Promise<BrowserClearDataResult>
  getDataSummary: () => Promise<BrowserDataSummary>
  setZoomFactor: (sessionId: string, zoomFactor: number | null) => Promise<DesktopBrowserState>
  close: (sessionId: string) => Promise<void>
  ensureSession: (conversationId: string | null, tabId?: string) => Promise<DesktopBrowserState>
  goBack: (sessionId: string) => Promise<void>
  goForward: (sessionId: string) => Promise<void>
  listGuests: () => Promise<DesktopBrowserGuestDescriptor[]>
  navigate: (sessionId: string, url: string) => Promise<DesktopBrowserState>
  onGuestsChanged: (listener: () => void) => () => void
  onStateChanged: (listener: (state: DesktopBrowserState) => void) => () => void
  openArtifact: (sessionId: string, artifactId: string) => Promise<DesktopBrowserState>
  openFile: (sessionId: string, target: TaskFileTarget) => Promise<DesktopBrowserState>
  openExternal: (sessionId: string) => Promise<boolean>
  reload: (sessionId: string) => Promise<void>
  setProfileMode: (
    sessionId: string,
    profileMode: DesktopBrowserProfileMode,
  ) => Promise<DesktopBrowserState>
  setSurface: (input: DesktopBrowserSetSurfaceInput) => Promise<void>
  showFileInFolder: (sessionId: string) => Promise<boolean>
  stop: (sessionId: string) => Promise<void>
  takeControl: (sessionId: string) => Promise<DesktopBrowserState>
}
