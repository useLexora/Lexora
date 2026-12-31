import type { BrowserClearDataInput, BrowserClearSiteDataInput, BrowserSiteDataQuery } from '../../shared/browser/browserData'
import type { BrowserScreenshotResult, DesktopBrowserChildTab, DesktopBrowserMovePresentationInput, DesktopBrowserPageIdentity, DesktopBrowserPresentationInput } from '../../shared/browser/browserDesktopApi'
import type { BrowserDownloadAction, BrowserDownloadDirectoryAction } from '../../shared/browser/browserDownloads'
import type { BrowserPasswordsApi, PasswordCommand } from '../../shared/browser/browserPasswords'
import type { ScreenshotDestination } from '../../shared/browser/browserPreferences'
import type { BrowserLocateElementInput } from '../../shared/browser/browserSelection'
import type { BrowserSource } from '../../shared/browser/session'
import type { TaskFileTarget } from '../../shared/files/taskFileApi'
import type { DesktopBrowserGuestDescriptor, DesktopBrowserProfileMode, DesktopBrowserSetSurfaceInput, DesktopBrowserState, LexoraDesktopApi } from '../shared/desktopApi'
import { ipcRenderer } from 'electron'
import { DESKTOP_IPC_CHANNELS } from '../shared/desktopApi'
import { subscribe } from './subscribe'

function createPasswordsApi(): BrowserPasswordsApi {
  const passwords = (command: PasswordCommand) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.browserPasswords, command)
  return {
    list: origin => passwords({ action: 'list', origin }),
    settings: () => passwords({ action: 'settings' }),
    onAutofillChanged: listener => subscribe<void>(DESKTOP_IPC_CHANNELS.browserAutofillChanged, listener),
    change: passwords,
    reveal: id => passwords({ action: 'reveal', id }),
    respond: reply => passwords({ action: 'respond', reply }),
  }
}

export function createBrowserApi(): Pick<LexoraDesktopApi, 'browser'> {
  return {
    browser: Object.freeze({
      discoverForUser: (source: BrowserSource, conversationId: string) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.browserDiscoverForUser, { source, conversationId }),
      areReferencesCurrent: (conversationId: string, referenceIds: readonly string[]) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.browserCheckReferences, { conversationId, referenceIds }),
      discardReferences: (conversationId: string, referenceIds: readonly string[]) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.browserDiscardReferences, { conversationId, referenceIds }),
      revokeSource: (source: BrowserSource) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.browserRevokeSource, source),
      passwords: createPasswordsApi(),
      onChildTabOpened: (listener: (child: DesktopBrowserChildTab) => void) => subscribe(DESKTOP_IPC_CHANNELS.browserChildTabOpened, listener),
      listDownloads: (sessionId?: string) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.browserListDownloads, sessionId ? { sessionId } : {}),
      onDownloadsChanged: (listener: (completedFilename?: string) => void) => subscribe(DESKTOP_IPC_CHANNELS.browserDownloadsChanged, listener),
      downloadAction: (sessionId: string | undefined, id: string, action: BrowserDownloadAction) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.browserDownloadAction, { ...(sessionId ? { sessionId } : {}), id, action }),
      readDownloadAttachment: (id: string) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.browserReadDownloadAttachment, { id }),
      clearDownloads: (sessionId?: string) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.browserClearDownloads, sessionId ? { sessionId } : {}),
      downloadDirectory: (action: BrowserDownloadDirectoryAction) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.browserDownloadDirectory, action),
      acquirePresentation: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.browserAcquirePresentation),
      movePresentation: (input: DesktopBrowserMovePresentationInput) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.browserMovePresentation, input),
      listDetachedSessions: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.browserListDetachedSessions),
      onDetachedPageClosed: (listener: (page: DesktopBrowserPageIdentity) => void) => subscribe(DESKTOP_IPC_CHANNELS.browserDetachedPageClosed, listener),
      onPresentationLocationsChanged: (listener: () => void) => subscribe<void>(DESKTOP_IPC_CHANNELS.browserPresentationLocationsChanged, listener),
      present: (input: DesktopBrowserPresentationInput) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.browserPresent, input),
      pickElement: (sessionId: string, requestId: string) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.browserPickElement, { sessionId, requestId }),
      cancelElementPick: (sessionId: string, requestId: string) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.browserCancelElementPick, { sessionId, requestId }),
      locateElement: (input: BrowserLocateElementInput) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.browserLocateElement, input),
      attachGuest: (sessionId: string, webContentsId: number) => ipcRenderer.invoke(
        DESKTOP_IPC_CHANNELS.browserAttachGuest,
        { sessionId, webContentsId },
      ),
      captureScreenshot: (sessionId: string, destination: ScreenshotDestination): Promise<BrowserScreenshotResult> => ipcRenderer.invoke(
        DESKTOP_IPC_CHANNELS.browserCaptureScreenshot,
        { sessionId, destination },
      ),
      captureScreenshotImage: (sessionId: string) => ipcRenderer.invoke(
        DESKTOP_IPC_CHANNELS.browserCaptureScreenshotImage,
        { sessionId },
      ),
      clearData: (input: BrowserClearDataInput) => ipcRenderer.invoke(
        DESKTOP_IPC_CHANNELS.browserClearData,
        { cache: input.cache, siteData: input.siteData },
      ),
      getDataSummary: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.browserGetDataSummary),
      listSiteData: (input: BrowserSiteDataQuery) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.browserListSiteData, input),
      clearSiteData: (input: BrowserClearSiteDataInput) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.browserClearSiteData, input),
      findInPage: (input: Parameters<LexoraDesktopApi['browser']['findInPage']>[0]) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.browserFindInPage, input),
      onPageShortcut: (listener: Parameters<LexoraDesktopApi['browser']['onPageShortcut']>[0]) => subscribe(DESKTOP_IPC_CHANNELS.browserPageShortcut, listener),
      respondToCertificate: (input: Parameters<LexoraDesktopApi['browser']['respondToCertificate']>[0]) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.browserRespondToCertificate, input),
      setDevToolsOpen: ({ sessionId, pageId }: DesktopBrowserPageIdentity, open: boolean) => ipcRenderer.invoke(
        DESKTOP_IPC_CHANNELS.browserSetDevToolsOpen,
        { sessionId, pageId, open },
      ),
      setZoomFactor: (sessionId: string, zoomFactor: number | null) => ipcRenderer.invoke(
        DESKTOP_IPC_CHANNELS.browserSetZoomFactor,
        { sessionId, zoomFactor },
      ),
      close: (sessionId: string) => ipcRenderer.invoke(
        DESKTOP_IPC_CHANNELS.browserClose,
        { sessionId },
      ),
      ensureSession: (conversationId: string | null, tabId?: string, manualTaskId?: string): Promise<DesktopBrowserState> => ipcRenderer.invoke(
        DESKTOP_IPC_CHANNELS.browserEnsureSession,
        { conversationId, ...(tabId ? { tabId } : {}), ...(manualTaskId && { manualTaskId }) },
      ),
      goBack: (sessionId: string) => ipcRenderer.invoke(
        DESKTOP_IPC_CHANNELS.browserGoBack,
        { sessionId },
      ),
      goForward: (sessionId: string) => ipcRenderer.invoke(
        DESKTOP_IPC_CHANNELS.browserGoForward,
        { sessionId },
      ),
      listGuests: (): Promise<DesktopBrowserGuestDescriptor[]> => ipcRenderer.invoke(
        DESKTOP_IPC_CHANNELS.browserListGuests,
      ),
      revealAgentPage: ({ sessionId, pageId }: DesktopBrowserPageIdentity): Promise<DesktopBrowserState> => ipcRenderer.invoke(
        DESKTOP_IPC_CHANNELS.browserRevealAgentPage,
        { sessionId, pageId },
      ),
      navigate: (sessionId: string, url: string): Promise<DesktopBrowserState> => ipcRenderer.invoke(
        DESKTOP_IPC_CHANNELS.browserNavigate,
        { sessionId, url },
      ),
      onStateChanged: (listener: (state: DesktopBrowserState) => void) =>
        subscribe(DESKTOP_IPC_CHANNELS.browserStateChanged, listener),
      onGuestsChanged: (listener: () => void) => subscribe<void>(
        DESKTOP_IPC_CHANNELS.browserGuestsChanged,
        listener,
      ),
      openArtifact: (
        sessionId: string,
        artifactId: string,
      ): Promise<DesktopBrowserState> => ipcRenderer.invoke(
        DESKTOP_IPC_CHANNELS.browserOpenArtifact,
        { artifactId, sessionId },
      ),
      openExternal: (sessionId: string): Promise<boolean> => ipcRenderer.invoke(
        DESKTOP_IPC_CHANNELS.browserOpenExternal,
        { sessionId },
      ),
      chooseHtml: (sessionId: string, path: string) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.browserChooseHtml, { sessionId, path }),
      openFile: (sessionId: string, target: TaskFileTarget): Promise<DesktopBrowserState> => ipcRenderer.invoke(
        DESKTOP_IPC_CHANNELS.browserOpenFile,
        { sessionId, target: { conversationId: target.conversationId, path: target.path } },
      ),
      reload: (sessionId: string) => ipcRenderer.invoke(
        DESKTOP_IPC_CHANNELS.browserReload,
        { sessionId },
      ),
      setProfileMode: (
        sessionId: string,
        profileMode: DesktopBrowserProfileMode,
      ): Promise<DesktopBrowserState> => ipcRenderer.invoke(
        DESKTOP_IPC_CHANNELS.browserSetProfileMode,
        { profileMode, sessionId },
      ),
      setManualTabTask: (sessionId: string, conversationId: string) => ipcRenderer.invoke(
        DESKTOP_IPC_CHANNELS.browserSetManualTabTask,
        { sessionId, conversationId },
      ),
      setSurface: (input: DesktopBrowserSetSurfaceInput) => ipcRenderer.invoke(
        DESKTOP_IPC_CHANNELS.browserSetSurface,
        { sessionId: input.sessionId, visible: input.visible },
      ),
      stop: (sessionId: string) => ipcRenderer.invoke(
        DESKTOP_IPC_CHANNELS.browserStop,
        { sessionId },
      ),
      showFileInFolder: (sessionId: string): Promise<boolean> => ipcRenderer.invoke(
        DESKTOP_IPC_CHANNELS.browserShowFileInFolder,
        { sessionId },
      ),
      respondToPassword: (sessionId: string, requestId: string, password: string | null) => ipcRenderer.invoke(
        DESKTOP_IPC_CHANNELS.browserRespondToPassword,
        { sessionId, requestId, password },
      ),
      returnToAgent: (sessionId: string, controlEpoch: number): Promise<DesktopBrowserState> => ipcRenderer.invoke(
        DESKTOP_IPC_CHANNELS.browserReturnControl,
        { sessionId, controlEpoch },
      ),
      takeControl: (sessionId: string): Promise<DesktopBrowserState> => ipcRenderer.invoke(
        DESKTOP_IPC_CHANNELS.browserTakeControl,
        { sessionId },
      ),
    }),
  }
}
