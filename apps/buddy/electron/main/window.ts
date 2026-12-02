import type { BrowserWindowConstructorOptions } from 'electron'
import type { ThemeColors } from '../../shared/theme/themeDocument'
import type { DesktopWindowState } from '../shared/desktopApi'
import type { DesktopWindowControls } from '../shared/desktopWindowControls'
import type { DesktopWindowPlacement } from './desktopWindowState'
import { join } from 'node:path'
import { BrowserWindow, Menu, shell } from 'electron'
import { DESKTOP_IPC_CHANNELS } from '../shared/desktopApi'
import { createDesktopContextMenuTemplate } from './desktopContextMenu'
import { isAllowedExternalUrl, isAllowedRendererNavigation } from './security/navigationPolicy'
import { microphoneAllowed } from './speech/microphonePermission'

type DesktopWindowColors = Pick<ThemeColors, 'canvas' | 'muted'>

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

function electronThemeColor(hex: string): string {
  if (hex.length !== 9)
    return hex
  const byte = (start: number) => Number.parseInt(hex.slice(start, start + 2), 16)
  return `rgba(${byte(1)}, ${byte(3)}, ${byte(5)}, ${byte(7) / 255})`
}

function windowsTitleBarOverlay(colors: DesktopWindowColors) {
  return { color: '#00000000', symbolColor: electronThemeColor(colors.muted), height: 31 }
}

function desktopWindowFrame(controls: DesktopWindowControls, colors: DesktopWindowColors): Pick<BrowserWindowConstructorOptions, 'frame' | 'titleBarStyle' | 'titleBarOverlay'> {
  switch (controls) {
    case 'windows-overlay': return { titleBarStyle: 'hidden', titleBarOverlay: windowsTitleBarOverlay(colors) }
    case 'macos-traffic-lights': return { titleBarStyle: 'hidden', titleBarOverlay: { height: 32 } }
    case 'custom': return { frame: false }
  }
}

export function createDesktopWindow(options: CreateDesktopWindowOptions): DesktopWindowHandle {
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

  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url))
      void shell.openExternal(url)

    return { action: 'deny' }
  })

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
      if (options.rendererUrl) {
        trustedRendererUrl = new URL('/', options.rendererUrl).toString()
        await window.loadURL(`${trustedRendererUrl}#/tasks`)
        return
      }

      trustedRendererUrl = 'lexora-app://renderer/index.html'
      await window.loadURL(`${trustedRendererUrl}#/tasks`)
    },
  }
}

export function applyDesktopWindowAppearance(window: BrowserWindow, colors: DesktopWindowColors, controls: DesktopWindowControls): void {
  window.setBackgroundColor(electronThemeColor(colors.canvas))
  if (controls === 'windows-overlay')
    window.setTitleBarOverlay(windowsTitleBarOverlay(colors))
}

export function readDesktopWindowState(window: BrowserWindow): DesktopWindowState {
  return {
    isMaximized: window.isMaximized(),
  }
}
