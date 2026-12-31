import type { TaskFileTarget } from '../files/taskFileApi'
import type { BrowserClearDataInput, BrowserClearDataResult, BrowserClearSiteDataInput, BrowserDataSummary, BrowserSiteData, BrowserSiteDataQuery } from './browserData'
import type { BrowserDownload, BrowserDownloadAction, BrowserDownloadAttachment, BrowserDownloadDirectoryAction } from './browserDownloads'
import type { BrowserCertificateInteraction, BrowserPasswordOptions } from './browserInteraction'
import type { BrowserPasswordsApi } from './browserPasswords'
import type { ScreenshotDestination } from './browserPreferences'
import type { BrowserLocateElementInput, BrowserPickResult } from './browserSelection'
import type { BROWSER_NOTICE_KINDS, BrowserFailureReason } from './primitives'
import type { BrowserDescriptor, BrowserPageOwner, BrowserSource } from './session'

export const INCOGNITO_TAB_PREFIX = 'incognito:'

export type BrowserScreenshotResult = 'saved' | 'copied' | 'canceled'

export interface BrowserScreenshotImage {
  name: string
  mimeType: 'image/png'
  bytes: Uint8Array
}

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
  blockedHost?: string
}

export type DesktopBrowserSecurityState = {
  kind: 'blank'
  origin: null
} | {
  kind: Exclude<DesktopBrowserSecurityKind, 'blank'>
  origin: string
}

export type BrowserNoticeKind = typeof BROWSER_NOTICE_KINDS[number]

export type DesktopBrowserCertificate = {
  info: BrowserCertificateInteraction
} & ({ status: 'pending' | 'trusted', id: string } | { status: 'blocked' | 'expired' })

export interface DesktopBrowserState {
  certificate?: DesktopBrowserCertificate
  passwordRequest?: { id: string, origin: string } & BrowserPasswordOptions
  favicon?: string
  notice?: { id: string, kind: BrowserNoticeKind }
  owner?: BrowserPageOwner
  background?: boolean
  documentVersion?: number
  devToolsOpen?: boolean
  pendingUrl?: string
  zoomFactor: number
  canGoBack: boolean
  canGoForward: boolean
  workState?: 'working' | 'user_controlled'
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

export function canKeepBrowserPageDetached(state: DesktopBrowserState): boolean {
  return state.controller === 'human' && !state.workState && state.profileMode === 'default'
    && !state.error && state.status !== 'error' && state.security.kind !== 'certificate-error'
    && (state.url.startsWith('https://') || state.url.startsWith('http://'))
}

export function canDetachBrowserPage(state: DesktopBrowserState): boolean {
  return state.status === 'ready' && canKeepBrowserPageDetached(state)
}

export interface DesktopBrowserGuestDescriptor {
  pageId?: string
  owner?: BrowserPageOwner
  conversationId?: string
  partition: string
  sessionId: string
}

export interface DesktopBrowserPageIdentity {
  sessionId: string
  pageId: string
}

export interface DesktopBrowserCertificateResponse extends DesktopBrowserPageIdentity {
  action: 'trust' | 'reject' | 'revoke'
  id: string
}

export interface DesktopBrowserChildTab {
  source: DesktopBrowserPageIdentity
  state: DesktopBrowserState
  browserKey: string
  background: boolean
}

export interface DesktopBrowserMovePresentationInput extends DesktopBrowserPageIdentity {
  destination: 'window' | 'main' | 'focus'
}

export interface DesktopBrowserPresentationInput {
  presentationId: string
  nativeName?: string
  revision?: number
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
  manualTaskId?: string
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

export interface DesktopBrowserPageReference {
  browser: BrowserDescriptor
  referenceId: string
  tabId: string
  title: string
  origin?: string
}

export type BrowserDiscoveryIssue = 'denied' | 'ambiguous' | 'busy'

export interface DesktopBrowserApi {
  discoverForUser: (source: BrowserSource, conversationId: string) => Promise<DesktopBrowserPageReference[] | BrowserDiscoveryIssue>
  areReferencesCurrent: (conversationId: string, referenceIds: readonly string[]) => Promise<boolean>
  discardReferences: (conversationId: string, referenceIds: readonly string[]) => Promise<void>
  revokeSource: (source: BrowserSource) => Promise<void>
  passwords: BrowserPasswordsApi
  onChildTabOpened: (listener: (child: DesktopBrowserChildTab) => void) => () => void
  listDownloads: (sessionId?: string) => Promise<BrowserDownload[]>
  onDownloadsChanged: (listener: (completedFilename?: string) => void) => () => void
  downloadAction: (sessionId: string | undefined, id: string, action: BrowserDownloadAction) => Promise<boolean>
  readDownloadAttachment: (id: string) => Promise<BrowserDownloadAttachment>
  clearDownloads: (sessionId?: string) => Promise<void>
  downloadDirectory: (action: BrowserDownloadDirectoryAction) => Promise<string | null>
  acquirePresentation: () => Promise<string>
  movePresentation: (input: DesktopBrowserMovePresentationInput) => Promise<void>
  listDetachedSessions: () => Promise<string[]>
  onDetachedPageClosed: (listener: (page: DesktopBrowserPageIdentity) => void) => () => void
  onPresentationLocationsChanged: (listener: () => void) => () => void
  present: (input: DesktopBrowserPresentationInput) => Promise<string | null>
  pickElement: (sessionId: string, requestId: string) => Promise<BrowserPickResult>
  cancelElementPick: (sessionId: string, requestId: string) => Promise<void>
  locateElement: (input: BrowserLocateElementInput) => Promise<boolean>
  attachGuest: (sessionId: string, webContentsId: number) => Promise<void>
  captureScreenshot: (sessionId: string, destination: ScreenshotDestination) => Promise<BrowserScreenshotResult>
  captureScreenshotImage: (sessionId: string) => Promise<BrowserScreenshotImage>
  clearData: (input: BrowserClearDataInput) => Promise<BrowserClearDataResult>
  getDataSummary: () => Promise<BrowserDataSummary>
  listSiteData: (input: BrowserSiteDataQuery) => Promise<BrowserSiteData[]>
  clearSiteData: (input: BrowserClearSiteDataInput) => Promise<BrowserClearDataResult>
  respondToCertificate: (input: DesktopBrowserCertificateResponse) => Promise<boolean>
  setDevToolsOpen: (page: DesktopBrowserPageIdentity, open: boolean) => Promise<void>
  findInPage: (input: import('./browserPageTools').BrowserFindInput) => Promise<import('./browserPageTools').BrowserFindResult | null>
  onPageShortcut: (listener: (input: import('./browserPageTools').BrowserPageShortcut) => void) => () => void
  setZoomFactor: (sessionId: string, zoomFactor: number | null) => Promise<DesktopBrowserState>
  close: (sessionId: string) => Promise<void>
  ensureSession: (conversationId: string | null, tabId?: string, manualTaskId?: string) => Promise<DesktopBrowserState>
  goBack: (sessionId: string) => Promise<void>
  goForward: (sessionId: string) => Promise<void>
  listGuests: () => Promise<DesktopBrowserGuestDescriptor[]>
  revealAgentPage: (input: DesktopBrowserPageIdentity) => Promise<DesktopBrowserState>
  navigate: (sessionId: string, url: string) => Promise<DesktopBrowserState>
  onGuestsChanged: (listener: () => void) => () => void
  onStateChanged: (listener: (state: DesktopBrowserState) => void) => () => void
  openArtifact: (sessionId: string, artifactId: string) => Promise<DesktopBrowserState>
  chooseHtml: (sessionId: string, path: string) => Promise<DesktopBrowserState | null>
  openFile: (sessionId: string, target: TaskFileTarget) => Promise<DesktopBrowserState>
  openExternal: (sessionId: string) => Promise<boolean>
  reload: (sessionId: string) => Promise<void>
  setProfileMode: (
    sessionId: string,
    profileMode: DesktopBrowserProfileMode,
  ) => Promise<DesktopBrowserState>
  setManualTabTask: (sessionId: string, conversationId: string) => Promise<void>
  setSurface: (input: DesktopBrowserSetSurfaceInput) => Promise<void>
  showFileInFolder: (sessionId: string) => Promise<boolean>
  stop: (sessionId: string) => Promise<void>
  respondToPassword: (sessionId: string, requestId: string, password: string | null) => Promise<boolean>
  returnToAgent: (sessionId: string, controlEpoch: number) => Promise<DesktopBrowserState>
  takeControl: (sessionId: string) => Promise<DesktopBrowserState>
}
