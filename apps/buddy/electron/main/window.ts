import type { BrowserWindowConstructorOptions } from 'electron'
import type { DesktopWindowControls } from '../shared/desktopWindowControls'
import type { DesktopWindowPlacement } from './desktopWindowState'
import type { DesktopWindowColors } from './windowAppearance'
import { join } from 'node:path'
import { BrowserWindow, Menu, shell } from 'electron'
import { DESKTOP_IPC_CHANNELS, WORKBENCH_DOCUMENT_ARGUMENT } from '../shared/desktopApi'
import { installContentWindows, updateContentWindowsAppearance } from './contentWindows'
import { createDesktopContextMenuTemplate } from './desktopContextMenu'
import { desktopRendererDocumentUrl, isAllowedExternalUrl, isAllowedRendererNavigation } from './security/navigationPolicy'
import { microphoneAllowed } from './speech/microphonePermission'
import { applyWindowFrameAppearance, desktopWindowFrame, electronThemeColor, readDesktopWindowState } from './windowAppearance'

export { readDesktopWindowState } from './windowAppearance'

export interface CreateDesktopWindowOptions {
  appName: string
  iconPath: string
  isQuitting: () => boolean
  onHidden?: () => void
  onPlacementChanged?: (placement: DesktopWindowPlacement) => void
  placement?: DesktopWindowPlacement | null
  rendererUrl: string | null
  colors: DesktopWindowColors
  controls: DesktopWindowControls
  showOnReady?: boolean
}

export interface DesktopWindowHandle {
  load: () => Promise<void>
  window: BrowserWindow
}

export function createDesktopWindow(options: CreateDesktopWindowOptions): DesktopWindowHandle {
  const rendererDocument = desktopRendererDocumentUrl(options.rendererUrl)
  const windowOptions: BrowserWindowConstructorOptions = {
    width: options.placement?.width ?? 1280,
    height: options.placement?.height ?? 820,
    x: options.placement?.x,
    y: options.placement?.y,
    minWidth: 980,
    minHeight: 640,
    autoHideMenuBar: true,
    backgroundColor: electronThemeColor(options.colors.canvas),
    ...desktopWindowFrame(options.controls, options.colors),
    icon: options.iconPath,
    show: false,
    title: options.appName,
    webPreferences: {
      devTools: true,
      preload: join(__dirname, '../preload/index.cjs'),
      additionalArguments: [`${WORKBENCH_DOCUMENT_ARGUMENT}${rendererDocument}`],
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: true,
      allowRunningInsecureContent: false,
    },
  }
  const window = new BrowserWindow(windowOptions)
  window.on('page-title-updated', (event) => {
    event.preventDefault()
    window.setTitle(options.appName)
  })
  let trustedRendererUrl = ''
  window.webContents.session.setPermissionCheckHandler((webContents, permission, _origin, details) => {
    return (permission === 'local-fonts' || (permission === 'media' && details.mediaType === 'audio' && microphoneAllowed(window.webContents.id)))
      && webContents === window.webContents
      && details.isMainFrame
      && isAllowedRendererNavigation(details.requestingUrl ?? '', trustedRendererUrl)
  })
  window.webContents.session.setPermissionRequestHandler((webContents, permission, callback, details) => {
    callback((permission === 'local-fonts' || (permission === 'media' && 'mediaTypes' in details && details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio' && microphoneAllowed(window.webContents.id)))
      && webContents === window.webContents
      && details.isMainFrame
      && isAllowedRendererNavigation(details.requestingUrl, trustedRendererUrl))
  })
  window.removeMenu()

  const publishWindowState = () => {
    if (!window.webContents.isDestroyed()) {
      window.webContents.send(
        DESKTOP_IPC_CHANNELS.windowStateChanged,
        readDesktopWindowState(window),
      )
    }
  }
  let placementTimer: ReturnType<typeof setTimeout> | null = null
  const publishPlacement = () => {
    if (!options.onPlacementChanged)
      return
    if (placementTimer)
      clearTimeout(placementTimer)
    placementTimer = setTimeout(() => {
      placementTimer = null
      if (window.isDestroyed())
        return
      options.onPlacementChanged?.({
        ...window.getNormalBounds(),
        maximized: window.isMaximized(),
      })
    }, 250)
  }

  window.on('maximize', publishWindowState)
  window.on('unmaximize', publishWindowState)
  window.on('maximize', publishPlacement)
  window.on('move', publishPlacement)
  window.on('resize', publishPlacement)
  window.on('unmaximize', publishPlacement)
  window.once('closed', () => {
    if (placementTimer)
      clearTimeout(placementTimer)
  })

  const hideToTray = () => {
    window.hide()
    options.onHidden?.()
  }
  let hideAfterFullscreen = false
  window.on('close', (event) => {
    if (options.isQuitting())
      return

    event.preventDefault()
    if (hideAfterFullscreen)
      return
    if (options.controls === 'macos-traffic-lights' && window.isFullScreen()) {
      hideAfterFullscreen = true
      window.once('leave-full-screen', () => {
        hideAfterFullscreen = false
        if (!window.isDestroyed() && !options.isQuitting())
          hideToTray()
      })
      window.setFullScreen(false)
      return
    }
    hideToTray()
  })

  window.once('ready-to-show', () => {
    if (options.placement?.maximized)
      window.maximize()
    if (options.showOnReady !== false)
      window.show()
  })

  installContentWindows(window, rendererDocument, options.isQuitting, { controls: options.controls, colors: options.colors, iconPath: options.iconPath })

  window.webContents.on('will-navigate', (event, url) => {
    if (isAllowedRendererNavigation(url, trustedRendererUrl))
      return

    event.preventDefault()
    if (isAllowedExternalUrl(url))
      void shell.openExternal(url)
  })

  window.webContents.on('context-menu', (_event, params) => {
    const template = createDesktopContextMenuTemplate({
      isEditable: params.isEditable,
      selectionText: params.selectionText,
    })
    if (template.length > 0)
      Menu.buildFromTemplate(template).popup({ window })
  })

  return {
    window,
    async load() {
      trustedRendererUrl = rendererDocument
      await window.loadURL(`${trustedRendererUrl}#/tasks`)
    },
  }
}

export function applyDesktopWindowAppearance(window: BrowserWindow, colors: DesktopWindowColors, controls: DesktopWindowControls): void {
  applyWindowFrameAppearance(window, colors, controls)
  updateContentWindowsAppearance(window, colors, controls)
}
