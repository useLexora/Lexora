import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import type { TaskFileTarget } from '../../../shared/files/taskFileApi'
import type { BrowserDataService } from './BrowserDataService'
import type { BrowserHost } from './BrowserHost'
import type { BrowserIntegration } from './BrowserIntegration'
import type { BrowserScreenshotService } from './BrowserScreenshotService'
import { lstat, open, stat } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, clipboard, dialog, ipcMain, session, shell, webContents } from 'electron'
import { browserClearDataInputSchema, browserClearDataResultSchema, browserClearSiteDataInputSchema, browserDataSummarySchema, browserSiteDataQuerySchema, browserSiteDataSchema } from '../../../shared/browser/browserData'
import {
  browserAttachGuestInputSchema,
  browserCaptureScreenshotInputSchema,
  browserCertificateResponseSchema,
  browserChooseHtmlInputSchema,
  browserDiscoverForUserInputSchema,
  browserEnsureSessionInputSchema,
  browserFindInputSchema,
  browserManualTabTaskInputSchema,
  browserMovePresentationInputSchema,
  browserNavigateInputSchema,
  browserOpenArtifactInputSchema,
  browserOpenFileInputSchema,
  browserPageIdentitySchema,
  browserPageReferencesSchema,
  browserPasswordResponseSchema,
  browserPresentationInputSchema,
  browserReferenceIdsInputSchema,
  browserReturnControlInputSchema,
  browserSessionInputSchema,
  browserSetDevToolsOpenInputSchema,
  browserSetProfileModeInputSchema,
  browserSetSurfaceInputSchema,
  browserSetZoomFactorInputSchema,
  desktopBrowserGuestDescriptorsSchema,
  desktopBrowserStateSchema,
} from '../../../shared/browser/browserDesktopSchemas'
import { browserDownloadActionSchema, browserDownloadAttachmentInputSchema, browserDownloadDirectoryActionSchema, browserDownloadListInputSchema, browserDownloadsSchema } from '../../../shared/browser/browserDownloads'
import { passwordCommandSchema } from '../../../shared/browser/browserPasswords'
import { browserLocateElementInputSchema, browserPickInputSchema, browserPickResultSchema } from '../../../shared/browser/browserSelection'
import { browserSourceSchema } from '../../../shared/browser/session'
import { BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT } from '../../../shared/conversation/attachmentPolicy'
import { inferFileMimeType } from '../../../shared/files/fileMimeTypes'
import { DESKTOP_IPC_CHANNELS } from '../../shared/desktopApi'
import { assertTrustedSender } from '../ipc'
import { writableDownloadDirectory } from './browserDownloadDestination'
import { BrowserHostError } from './BrowserHostError'

export interface RegisterBrowserDesktopIpcOptions {
  passwords?: BrowserIntegration['passwords']
  presentation?: Pick<BrowserIntegration, 'acquirePresentation' | 'present' | 'movePresentation' | 'getDetachedSessions' | 'getContextWindow'>
  data: Pick<BrowserDataService, 'clear' | 'getSummary' | 'listSiteData' | 'clearSiteData'>
  screenshots: Pick<BrowserScreenshotService, 'capture'> & Partial<Pick<BrowserScreenshotService, 'captureImage'>>
  getHost: () => BrowserHost | null
  getWindow: () => BrowserWindow | null
  resolveArtifactEntry: (input: {
    artifactId: string
    conversationId: string
  }) => Promise<{ entryPath: string, rootPath: string }>
  resolveFileEntry: (input: TaskFileTarget) => Promise<{ entryPath: string, rootPath: string }>
}

export function registerBrowserDesktopIpc(
  options: RegisterBrowserDesktopIpcOptions,
): () => void {
  const registeredChannels: string[] = []
  const handle = (
    channel: string,
    handler: (host: BrowserHost, input: unknown, event: IpcMainInvokeEvent) => unknown,
  ) => {
    registeredChannels.push(channel)
    ipcMain.handle(channel, async (event: IpcMainInvokeEvent, input: unknown) => {
      assertTrustedSender(event, options.getWindow())
      const host = requireBrowserHost(options.getHost())
      return handler(host, input, event)
    })
  }

  function requireWorkbenchSurface(sessionId: string): void {
    if (options.presentation?.getDetachedSessions().includes(sessionId))
      throw new Error('BROWSER_PRESENTATION_DETACHED')
  }

  function takeHumanControl(host: BrowserHost, sessionId: string) {
    requireWorkbenchSurface(sessionId)
    return host.takeControl(sessionId)
  }

  handle(DESKTOP_IPC_CHANNELS.browserAcquirePresentation, (_host, _input, event) => {
    const window = options.getWindow()
    if (!window || !options.presentation || event.senderFrame !== event.sender.mainFrame)
      throw new Error('DESKTOP_REQUIRED')
    return options.presentation.acquirePresentation(window)
  })
  handle(DESKTOP_IPC_CHANNELS.browserPresent, (_host, input, event) => {
    const window = options.getWindow()
    if (!window || !options.presentation || event.senderFrame !== event.sender.mainFrame)
      throw new Error('DESKTOP_REQUIRED')
    return options.presentation.present(window, browserPresentationInputSchema.parse(input))
  })
  handle(DESKTOP_IPC_CHANNELS.browserListDetachedSessions, () => options.presentation?.getDetachedSessions() ?? [])
  handle(DESKTOP_IPC_CHANNELS.browserMovePresentation, (_host, raw) => {
    const window = options.getWindow()
    if (!window || !options.presentation)
      throw new Error('DESKTOP_REQUIRED')
    options.presentation.movePresentation(window, browserMovePresentationInputSchema.parse(raw))
  })
  handle(DESKTOP_IPC_CHANNELS.browserDiscoverForUser, async (host, input, event) => {
    const { source, conversationId } = browserDiscoverForUserInputSchema.parse(input)
    try {
      const pages = browserPageReferencesSchema.parse(await host.runtime.discoverForUser(source, conversationId))
      assertTrustedSender(event, options.getWindow())
      if (pages.some(page => page.browser.source !== source))
        throw new Error('BROWSER_SOURCE_MISMATCH')
      return pages
    }
    catch (error) {
      if (error instanceof BrowserHostError) {
        switch (error.code) {
          case 'BROWSER_TARGET_UNAUTHORIZED': return 'denied'
          case 'BROWSER_TARGET_AMBIGUOUS': return 'ambiguous'
          case 'BROWSER_IN_USE': return 'busy'
          case 'BROWSER_TARGET_NOT_FOUND': return []
        }
      }
      throw new Error('BROWSER_REFERENCE_UNAVAILABLE')
    }
  })
  handle(DESKTOP_IPC_CHANNELS.browserCheckReferences, (host, input) => {
    const { conversationId, referenceIds } = browserReferenceIdsInputSchema.parse(input)
    return referenceIds.every(id => host.runtime.isReferenceCurrent(id, conversationId))
  })
  handle(DESKTOP_IPC_CHANNELS.browserDiscardReferences, (host, input) => {
    const { conversationId, referenceIds } = browserReferenceIdsInputSchema.parse(input)
    return host.runtime.discardReferences(conversationId, referenceIds)
  })
  handle(DESKTOP_IPC_CHANNELS.browserRevokeSource, async (host, input) => {
    const source = browserSourceSchema.parse(input)
    await host.runtime.revokeSource(source)
  })
  handle(DESKTOP_IPC_CHANNELS.browserPickElement, async (host, input, event) => {
    if (event.senderFrame !== event.sender.mainFrame)
      throw new Error('Element picking requires the trusted main frame')
    const { sessionId, requestId } = browserPickInputSchema.parse(input)
    return browserPickResultSchema.parse(await host.pickElement(sessionId, requestId))
  })
  handle(DESKTOP_IPC_CHANNELS.browserCancelElementPick, (host, input, event) => {
    if (event.senderFrame !== event.sender.mainFrame)
      throw new Error('Element picking requires the trusted main frame')
    const { sessionId, requestId } = browserPickInputSchema.parse(input)
    host.cancelElementPick(sessionId, requestId)
  })
  handle(DESKTOP_IPC_CHANNELS.browserLocateElement, (host, input, event) => {
    if (event.senderFrame !== event.sender.mainFrame)
      throw new Error('Element location requires the trusted main frame')
    return host.locateElement(browserLocateElementInputSchema.parse(input))
  })
  handle(DESKTOP_IPC_CHANNELS.browserAttachGuest, (host, input, event) => {
    if (options.presentation)
      throw new Error('Browser pages are owned by the platform host')
    const { sessionId, webContentsId } = browserAttachGuestInputSchema.parse(input)
    const guest = webContents.fromId(webContentsId)
    if (
      !guest
      || guest.getType() !== 'webview'
      || guest.hostWebContents !== event.sender
    ) {
      throw new Error('Browser guest does not belong to the Desktop renderer')
    }
    const descriptor = host.getGuestDescriptor(sessionId)
    if (guest.session !== session.fromPartition(descriptor.partition))
      throw new Error('Browser guest does not belong to the requested session')
    host.attachGuest(sessionId, guest)
  })
  handle(DESKTOP_IPC_CHANNELS.browserCaptureScreenshot, async (host, input) => {
    const { sessionId, destination } = browserCaptureScreenshotInputSchema.parse(input)
    requireWorkbenchSurface(sessionId)
    const owner = () => options.presentation?.getContextWindow(sessionId) ?? options.getWindow()
    const window = owner()
    if (!window)
      throw new Error('Browser window is unavailable')
    return options.screenshots.capture(window, destination, async () => {
      const screenshot = await host.captureScreenshot(sessionId)
      requireWorkbenchSurface(sessionId)
      if (owner() !== window || window.isDestroyed())
        throw new Error('BROWSER_PRESENTATION_EXPIRED')
      return screenshot
    })
  })
  handle(DESKTOP_IPC_CHANNELS.browserCaptureScreenshotImage, async (host, input) => {
    const { sessionId } = browserSessionInputSchema.parse(input)
    requireWorkbenchSurface(sessionId)
    if (!options.screenshots.captureImage)
      throw new Error('Screenshot image capture is unavailable')
    const owner = () => options.presentation?.getContextWindow(sessionId) ?? options.getWindow()
    const window = owner()
    if (!window)
      throw new Error('Browser window is unavailable')
    return options.screenshots.captureImage(async () => {
      const screenshot = await host.captureScreenshot(sessionId)
      requireWorkbenchSurface(sessionId)
      if (owner() !== window || window.isDestroyed())
        throw new Error('BROWSER_PRESENTATION_EXPIRED')
      return screenshot
    })
  })
  handle(DESKTOP_IPC_CHANNELS.browserGetDataSummary, async () => browserDataSummarySchema.parse(await options.data.getSummary()))
  handle(DESKTOP_IPC_CHANNELS.browserListSiteData, async (_host, input) => (
    browserSiteDataSchema.array().parse(await options.data.listSiteData(browserSiteDataQuerySchema.parse(input)))
  ))
  handle(DESKTOP_IPC_CHANNELS.browserClearSiteData, async (_host, input) => (
    browserClearDataResultSchema.parse(await options.data.clearSiteData(browserClearSiteDataInputSchema.parse(input)))
  ))
  handle(DESKTOP_IPC_CHANNELS.browserClearData, async (_host, input) => (
    browserClearDataResultSchema.parse(await options.data.clear(browserClearDataInputSchema.parse(input)))
  ))
  handle(DESKTOP_IPC_CHANNELS.browserFindInPage, (host, input, event) => {
    if (event.senderFrame !== event.sender.mainFrame)
      throw new Error('DESKTOP_REQUIRED')
    const request = browserFindInputSchema.parse(input)
    requireWorkbenchSurface(request.sessionId)
    return host.findInPage(request)
  })
  handle(DESKTOP_IPC_CHANNELS.browserRespondToCertificate, (host, input, event) => {
    if (event.senderFrame !== event.sender.mainFrame)
      throw new Error('DESKTOP_REQUIRED')
    const request = browserCertificateResponseSchema.parse(input)
    requireWorkbenchSurface(request.sessionId)
    return host.respondToCertificate(request)
  })
  handle(DESKTOP_IPC_CHANNELS.browserSetDevToolsOpen, (host, input, event) => {
    if (event.senderFrame !== event.sender.mainFrame)
      throw new Error('Developer tools require the trusted main frame')
    const { sessionId, pageId, open } = browserSetDevToolsOpenInputSchema.parse(input)
    requireWorkbenchSurface(sessionId)
    host.setDevToolsOpen(sessionId, pageId, open)
  })
  handle(DESKTOP_IPC_CHANNELS.browserSetZoomFactor, async (host, input) => {
    const { sessionId, zoomFactor } = browserSetZoomFactorInputSchema.parse(input)
    requireWorkbenchSurface(sessionId)
    return desktopBrowserStateSchema.parse(await host.setZoomFactor(sessionId, zoomFactor))
  })
  handle(DESKTOP_IPC_CHANNELS.browserEnsureSession, (host, input) => {
    const { conversationId, tabId, manualTaskId } = browserEnsureSessionInputSchema.parse(input)
    return desktopBrowserStateSchema.parse(host.ensureSession(conversationId, tabId, manualTaskId))
  })
  handle(DESKTOP_IPC_CHANNELS.browserGoBack, (host, input) => {
    const { sessionId } = browserSessionInputSchema.parse(input)
    takeHumanControl(host, sessionId)
    host.goBack(sessionId)
  })
  handle(DESKTOP_IPC_CHANNELS.browserGoForward, (host, input) => {
    const { sessionId } = browserSessionInputSchema.parse(input)
    takeHumanControl(host, sessionId)
    host.goForward(sessionId)
  })
  handle(DESKTOP_IPC_CHANNELS.browserListDownloads, (host, input) => {
    const { sessionId } = browserDownloadListInputSchema.parse(input ?? {})
    return browserDownloadsSchema.parse(host.listDownloads(sessionId))
  })
  handle(DESKTOP_IPC_CHANNELS.browserDownloadAction, (host, input) => {
    const { sessionId, id, action } = browserDownloadActionSchema.parse(input)
    return host.actDownload(sessionId, id, action, async (target, record) => {
      if (action === 'retry') {
        if (sessionId)
          requireWorkbenchSurface(sessionId)
        return host.retryDownloadForTarget(sessionId, target, record)
      }
      if (action === 'copy-link' || action === 'copy-path') {
        clipboard.writeText(target)
        return true
      }
      if (!(await lstat(target)).isFile())
        return false
      if (action === 'open')
        return !(await shell.openPath(target))
      shell.showItemInFolder(target)
      return true
    })
  })
  handle(DESKTOP_IPC_CHANNELS.browserReadDownloadAttachment, async (host, input) => {
    const { id } = browserDownloadAttachmentInputSchema.parse(input)
    const entry = host.readDownloadAttachment(id)
    if (!entry)
      throw new Error('BROWSER_DOWNLOAD_UNAVAILABLE')
    const info = await lstat(entry.path)
    if (!info.isFile())
      throw new Error('BROWSER_DOWNLOAD_UNAVAILABLE')
    if (info.size > BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT)
      throw new Error('ATTACHMENT_TOO_LARGE')
    const file = await open(entry.path, 'r')
    try {
      const opened = await file.stat()
      if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size)
        throw new Error('BROWSER_DOWNLOAD_UNAVAILABLE')
      const bytes = new Uint8Array(info.size)
      let offset = 0
      while (offset < bytes.byteLength) {
        const { bytesRead } = await file.read(bytes, offset, bytes.byteLength - offset, offset)
        if (!bytesRead)
          throw new Error('BROWSER_DOWNLOAD_UNAVAILABLE')
        offset += bytesRead
      }
      const after = await file.stat()
      if (after.size !== info.size || after.mtimeMs !== info.mtimeMs || host.readDownloadAttachment(id)?.path !== entry.path)
        throw new Error('BROWSER_DOWNLOAD_UNAVAILABLE')
      return { name: entry.filename, mimeType: inferFileMimeType(entry.filename), bytes }
    }
    finally {
      await file.close()
    }
  })
  handle(DESKTOP_IPC_CHANNELS.browserClearDownloads, (host, input) => {
    host.clearDownloads(browserDownloadListInputSchema.parse(input ?? {}).sessionId)
  })
  handle(DESKTOP_IPC_CHANNELS.browserDownloadDirectory, async (host, input) => {
    const action = browserDownloadDirectoryActionSchema.parse(input)
    if (action === 'default')
      return app.getPath('downloads')
    const directory = host.downloads.directory
    if (action === 'open') {
      if (!isAbsolute(directory) || !(await stat(directory)).isDirectory() || await shell.openPath(directory))
        throw new Error('BROWSER_DOWNLOAD_DIRECTORY_UNAVAILABLE')
      return directory
    }
    const window = options.getWindow()
    if (!window)
      throw new Error('DESKTOP_REQUIRED')
    const result = await dialog.showOpenDialog(window, {
      properties: ['openDirectory', 'createDirectory'],
      ...(isAbsolute(directory) ? { defaultPath: directory } : {}),
    })
    if (result.canceled)
      return null
    const selected = result.filePaths[0]
    if (!selected || !writableDownloadDirectory(selected))
      throw new Error('BROWSER_DOWNLOAD_DIRECTORY_UNAVAILABLE')
    return selected
  })
  handle(DESKTOP_IPC_CHANNELS.browserListGuests, host => (
    desktopBrowserGuestDescriptorsSchema.parse(host.listGuests())
  ))
  handle(DESKTOP_IPC_CHANNELS.browserRevealAgentPage, (host, input) => (
    desktopBrowserStateSchema.parse(host.revealAgentPage(browserPageIdentitySchema.parse(input)))
  ))
  handle(DESKTOP_IPC_CHANNELS.browserNavigate, async (host, input) => {
    const { sessionId, url } = browserNavigateInputSchema.parse(input)
    takeHumanControl(host, sessionId)
    return desktopBrowserStateSchema.parse(await host.navigateFromAddress(sessionId, url))
  })
  handle(DESKTOP_IPC_CHANNELS.browserOpenArtifact, async (host, input) => {
    const { artifactId, sessionId } = browserOpenArtifactInputSchema.parse(input)
    const conversationId = host.getState(sessionId).conversationId
    if (!conversationId)
      throw new Error('Artifact previews require a conversation browser session')
    const entry = await options.resolveArtifactEntry({ artifactId, conversationId })
    takeHumanControl(host, sessionId)
    return desktopBrowserStateSchema.parse(await host.openLocalFile(sessionId, entry))
  })
  handle(DESKTOP_IPC_CHANNELS.browserChooseHtml, async (host, input, event) => {
    const { sessionId, path } = browserChooseHtmlInputSchema.parse(input)
    const window = options.getWindow()
    if (!window || event.senderFrame !== event.sender.mainFrame || !isAbsolute(path))
      throw new Error('BROWSER_PERMISSION_DENIED')
    const independentPage = () => {
      requireWorkbenchSurface(sessionId)
      const state = host.getState(sessionId)
      if (state.conversationId || state.owner || state.workState || state.controller !== 'human' || host.manualTabTask(sessionId))
        throw new Error('BROWSER_PERMISSION_DENIED')
      return state
    }
    const state = independentPage()
    const selection = await dialog.showOpenDialog(options.presentation?.getContextWindow(sessionId) ?? window, {
      defaultPath: path,
      properties: ['openFile'],
      filters: [{ name: 'HTML', extensions: ['html', 'htm'] }],
    })
    if (selection.canceled)
      return null
    const [entryPath] = selection.filePaths
    const current = independentPage()
    if (!entryPath || resolve(path) !== entryPath || current.pageId !== state.pageId || current.documentVersion !== state.documentVersion || current.controlEpoch !== state.controlEpoch)
      throw new Error('BROWSER_PERMISSION_DENIED')
    takeHumanControl(host, sessionId)
    return desktopBrowserStateSchema.parse(await host.openLocalFile(sessionId, { entryPath, rootPath: dirname(entryPath), entryOnly: true }))
  })
  handle(DESKTOP_IPC_CHANNELS.browserOpenFile, async (host, input) => {
    const { target, sessionId } = browserOpenFileInputSchema.parse(input)
    const checkFileOwner = () => {
      const state = host.getState(sessionId)
      if (state.owner || state.workState || state.controller !== 'human' || target.conversationId !== (state.conversationId ?? host.manualTabTask(sessionId)))
        throw new Error('File links require their owning conversation browser session')
    }
    checkFileOwner()
    const entry = await options.resolveFileEntry(target)
    checkFileOwner()
    takeHumanControl(host, sessionId)
    return desktopBrowserStateSchema.parse(await host.openLocalFile(sessionId, entry))
  })
  handle(DESKTOP_IPC_CHANNELS.browserOpenExternal, async (host, input) => {
    const { sessionId } = browserSessionInputSchema.parse(input)
    const { url, profileMode } = host.getState(sessionId)
    if (profileMode === 'incognito' || url === 'about:blank')
      return false
    if (url.startsWith('file:')) {
      const error = await shell.openPath(fileURLToPath(url))
      if (error)
        throw new Error(error)
      return true
    }
    await shell.openExternal(url)
    return true
  })
  handle(DESKTOP_IPC_CHANNELS.browserReload, async (host, input) => {
    const { sessionId } = browserSessionInputSchema.parse(input)
    takeHumanControl(host, sessionId)
    await host.reload(sessionId)
  })
  handle(DESKTOP_IPC_CHANNELS.browserSetProfileMode, async (host, input) => {
    const { profileMode, sessionId } = browserSetProfileModeInputSchema.parse(input)
    takeHumanControl(host, sessionId)
    return desktopBrowserStateSchema.parse(await host.setProfileMode(sessionId, profileMode))
  })
  handle(DESKTOP_IPC_CHANNELS.browserSetManualTabTask, (host, input) => {
    const { sessionId, conversationId } = browserManualTabTaskInputSchema.parse(input)
    host.setManualTabTask(sessionId, conversationId)
  })
  handle(DESKTOP_IPC_CHANNELS.browserSetSurface, (host, input) => {
    host.setSurface(browserSetSurfaceInputSchema.parse(input))
  })
  handle(DESKTOP_IPC_CHANNELS.browserStop, (host, input) => {
    const { sessionId } = browserSessionInputSchema.parse(input)
    takeHumanControl(host, sessionId)
    host.stop(sessionId)
  })
  handle(DESKTOP_IPC_CHANNELS.browserShowFileInFolder, (host, input) => {
    const { sessionId } = browserSessionInputSchema.parse(input)
    const { url } = host.getState(sessionId)
    if (!url.startsWith('file:'))
      return false
    shell.showItemInFolder(fileURLToPath(url))
    return true
  })
  handle(DESKTOP_IPC_CHANNELS.browserPasswords, async (host, input, event) => {
    const passwords = options.passwords
    const result = passwordCommandSchema.safeParse(input)
    if (event.senderFrame !== event.sender.mainFrame || !result.success)
      throw new Error('BROWSER_PASSWORD_UNAVAILABLE')
    try {
      if (passwords) {
        if (result.data.action !== 'reveal')
          return await passwords.execute(host, result.data)
        const focused = () => event.sender.isFocused() && event.sender.focusedFrame === event.senderFrame
        if (!focused())
          return { result: 'expired' }
        const reply = await passwords.execute(host, result.data)
        return focused() ? reply : { result: 'expired' }
      }
      if (result.data.action !== 'respond' || result.data.reply.choice !== 'input')
        throw new Error('BROWSER_PASSWORD_UNAVAILABLE')
      const { sessionId, requestId, reply } = result.data.reply
      return await host.respondToPassword(sessionId, requestId, reply) ? 'ok' : 'expired'
    }
    catch {
      throw new Error('BROWSER_PASSWORD_UNAVAILABLE')
    }
  })
  handle(DESKTOP_IPC_CHANNELS.browserRespondToPassword, (host, input, event) => {
    if (event.senderFrame !== event.sender.mainFrame)
      return false
    const response = browserPasswordResponseSchema.safeParse(input)
    if (!response.success)
      return false
    const { sessionId, requestId, password } = response.data
    return host.respondToPassword(sessionId, requestId, password)
  })
  handle(DESKTOP_IPC_CHANNELS.browserReturnControl, (host, input) => {
    const { sessionId, controlEpoch } = browserReturnControlInputSchema.parse(input)
    requireWorkbenchSurface(sessionId)
    return desktopBrowserStateSchema.parse(host.returnToAgent(sessionId, controlEpoch))
  })
  handle(DESKTOP_IPC_CHANNELS.browserTakeControl, (host, input) => {
    const { sessionId } = browserSessionInputSchema.parse(input)
    return desktopBrowserStateSchema.parse(takeHumanControl(host, sessionId))
  })
  handle(DESKTOP_IPC_CHANNELS.browserClose, (host, input) => {
    const { sessionId } = browserSessionInputSchema.parse(input)
    return host.close(sessionId)
  })

  return () => {
    for (const channel of registeredChannels)
      ipcMain.removeHandler(channel)
  }
}

function requireBrowserHost(host: BrowserHost | null): BrowserHost {
  if (!host)
    throw new Error('Browser host is unavailable')
  return host
}
