import type { BrowserWindowConstructorOptions, IpcMainInvokeEvent, WebFrameMain } from 'electron'
import type { ContentWindowKind, ContentWindowPlacement } from '../shared/desktopApi'
import type { DesktopWindowControls } from '../shared/desktopWindowControls'
import type { DesktopWindowColors } from './windowAppearance'
import { randomUUID } from 'node:crypto'
import { BrowserWindow, shell } from 'electron'
import { contentOverlayRegionsSchema, contentWindowOpenOptionsSchema, contentWindowPlacementSchema } from '../shared/contentWindowPlacement'
import { DESKTOP_IPC_CHANNELS } from '../shared/desktopApi'
import { ContentOverlay } from './ContentOverlay'
import { installContentWindowDragPreview, isWindowInDragPreview } from './contentWindowDragPreview'
import { contentWindowBounds, observeContentWindowPlacement, supportsWindowPosition } from './contentWindowPlacement'
import { holdKwinDropWindowTitle, prepareKwinTaskDrop, supportsKwinTaskDrag } from './kwinTaskDrag'
import { isAllowedExternalUrl, isAllowedRendererNavigation, matchesExtensionViewUrl } from './security/navigationPolicy'
import { applyWindowFrameAppearance, desktopWindowFrame, electronThemeColor, readDesktopWindowState } from './windowAppearance'

interface Reservation {
  expires: number
  frame: WebFrameMain
  kind: ContentWindowKind
  placement?: ContentWindowPlacement
  inactive?: boolean
  kwinDrop?: boolean
}
interface ContentWindow { kind: ContentWindowKind, window: BrowserWindow, released: boolean }
export interface ContentWindowAppearance {
  controls: DesktopWindowControls
  colors: DesktopWindowColors
  iconPath?: string
}
interface OwnerState {
  windows: Map<string, ContentWindow>
  appearance: ContentWindowAppearance
  rendererDocument: string
  validViewUrl?: (url: string) => boolean
}

const stateByOwner = new WeakMap<BrowserWindow, OwnerState>()
const defaultAppearance: ContentWindowAppearance = {
  controls: 'custom',
  colors: { canvas: '#ffffff', muted: '#6b7280' },
}

export function resolveContentWindow(owner: BrowserWindow, name: string, kind?: ContentWindowKind): BrowserWindow | null {
  const entry = stateByOwner.get(owner)?.windows.get(name)
  return entry && (!kind || entry.kind === kind) && !entry.released && !entry.window.isDestroyed() ? entry.window : null
}

export function resolveContextContentWindow(owner: BrowserWindow, name: string) {
  return resolveContentWindow(owner, name, 'context')
}

export function bindExtensionViewNavigation(owner: BrowserWindow, validViewUrl: (url: string) => boolean) {
  const state = stateByOwner.get(owner)
  if (!state)
    throw new Error('Content windows are not installed')
  state.validViewUrl = validViewUrl
  return () => {
    if (state.validViewUrl === validViewUrl)
      delete state.validViewUrl
  }
}

export function resolveExtensionViewFrame(owner: BrowserWindow, url: string) {
  const state = stateByOwner.get(owner)
  if (!state?.validViewUrl?.(url) || owner.isDestroyed() || owner.webContents.isDestroyed())
    return null
  const main = owner.webContents.mainFrame
  if (main.detached || !isAllowedRendererNavigation(main.url, state.rendererDocument))
    return null
  let match: { window: BrowserWindow, frame: WebFrameMain } | null = null
  const children = Array.from(state.windows.keys(), name => resolveContextContentWindow(owner, name))
  for (const window of [owner, ...children]) {
    if (!window || window.webContents.isDestroyed() || window.webContents.mainFrame.detached)
      continue
    for (const frame of window.webContents.mainFrame.frames) {
      if (frame.detached || !matchesExtensionViewUrl(frame.url, url))
        continue
      if (match)
        return null
      match = { window, frame }
    }
  }
  return match
}

export function updateContentWindowsAppearance(owner: BrowserWindow, colors: DesktopWindowColors, controls: DesktopWindowControls): void {
  const state = stateByOwner.get(owner)
  if (!state)
    return
  state.appearance = { ...state.appearance, colors, controls }
  for (const { window } of state.windows.values()) {
    if (!window.isDestroyed())
      applyWindowFrameAppearance(window, colors, controls)
  }
}

function focusWindow(window: BrowserWindow) {
  if (window.isMinimized())
    window.restore()
  window.show()
  window.focus()
}

function createIsolatedChild(options: BrowserWindowConstructorOptions, allowFrame?: (window: BrowserWindow, url: string) => boolean) {
  const child = new BrowserWindow(options)
  child.removeMenu()
  child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  child.webContents.on('will-attach-webview', event => event.preventDefault())
  child.webContents.on('will-frame-navigate', (event) => {
    if (event.isMainFrame === false && allowFrame?.(child, event.url))
      return
    event.preventDefault()
  })
  child.webContents.on('will-redirect', event => event.preventDefault())
  return child
}

export function installContentWindows(
  owner: BrowserWindow,
  rendererDocument: string,
  isQuitting: () => boolean,
  initialAppearance: ContentWindowAppearance = defaultAppearance,
) {
  const contents = owner.webContents
  const windows = new Map<string, ContentWindow>()
  type Ticket = Reservation | { overlay: BrowserWindow, frame: WebFrameMain, expires: number }
  const reservations = new Map<string, Ticket>()
  const overlays = new Map<string, ContentOverlay>()
  const state: OwnerState = { windows, rendererDocument, appearance: { ...initialAppearance } }
  stateByOwner.set(owner, state)
  const assertOwner = (event: IpcMainInvokeEvent) => {
    if (event.sender !== contents || !event.senderFrame || event.senderFrame !== contents.mainFrame || !isAllowedRendererNavigation(event.senderFrame.url, rendererDocument))
      throw new Error('Untrusted content window sender')
    return event.senderFrame
  }
  const resolveChild = (event: IpcMainInvokeEvent, name: unknown) => {
    assertOwner(event)
    const entry = typeof name === 'string' ? windows.get(name) : undefined
    if (!entry || entry.window.isDestroyed())
      throw new Error('Content window is not available')
    return entry
  }
  const dragPreview = installContentWindowDragPreview(owner, assertOwner, () => [
    ['main', owner],
    ...Array.from(windows, ([name, child]) => [name, child.window] as const),
  ])
  function reserve(ticket: Ticket) {
    const now = performance.now()
    for (const [key, ticket] of reservations) {
      if (ticket.expires <= now)
        reservations.delete(key)
    }
    if (reservations.size >= 32)
      throw new Error('Too many pending content windows')
    const name = `lexora-content-${randomUUID()}`
    reservations.set(name, ticket)
    return name
  }
  contents.ipc.handle(DESKTOP_IPC_CHANNELS.contentOverlayReserve, (event, name: unknown) => {
    const frame = assertOwner(event)
    const overlay = name === 'main' ? owner : typeof name === 'string' && resolveContextContentWindow(owner, name)
    if (!overlay || ContentOverlay.forWindow(overlay))
      throw new Error('Overlay host is unavailable')
    return reserve({ overlay, frame, expires: performance.now() + 5000 })
  })
  contents.ipc.handle(DESKTOP_IPC_CHANNELS.contentOverlayLayout, (event, name: unknown, regions: unknown) => {
    assertOwner(event)
    if (typeof name === 'string')
      overlays.get(name)?.layout(contentOverlayRegionsSchema.parse(regions))
  })
  contents.ipc.handle(DESKTOP_IPC_CHANNELS.contentWindowReserve, (event, kind: unknown, placement: unknown, options?: unknown) => {
    const frame = assertOwner(event)
    if (kind !== 'task' && kind !== 'context' && kind !== 'terminal')
      throw new Error('Invalid content window kind')
    const bounds = contentWindowPlacementSchema.optional().parse(placement)
    const { inactive, dropInOpener } = contentWindowOpenOptionsSchema.parse(options ?? {})
    const ticket: Reservation = { kind, placement: bounds, inactive, frame, expires: performance.now() + 5000 }
    const name = reserve(ticket)
    if (dropInOpener && kind === 'task' && !inactive && !supportsWindowPosition() && supportsKwinTaskDrag() && windows.size === 0 && owner.isFocused()) {
      return prepareKwinTaskDrop(name, dropInOpener, contents.getZoomFactor()).catch(() => false).then((ready) => {
        ticket.kwinDrop = ready
        return name
      })
    }
    return name
  })
  contents.ipc.handle(DESKTOP_IPC_CHANNELS.contentWindowFocus, (event, name: unknown) => {
    assertOwner(event)
    const window = name === 'main' ? owner : typeof name === 'string' ? windows.get(name)?.window : undefined
    if (!window || window.isDestroyed())
      throw new Error('Content window is not available')
    focusWindow(window)
  })
  contents.ipc.handle(DESKTOP_IPC_CHANNELS.contentWindowGetState, (event, name: unknown) => {
    return readDesktopWindowState(resolveChild(event, name).window)
  })
  contents.ipc.handle(DESKTOP_IPC_CHANNELS.contentWindowMinimize, (event, name: unknown) => {
    resolveChild(event, name).window.minimize()
  })
  contents.ipc.handle(DESKTOP_IPC_CHANNELS.contentWindowToggleMaximize, (event, name: unknown) => {
    const child = resolveChild(event, name).window
    if (child.isMaximized())
      child.unmaximize()
    else
      child.maximize()
    return readDesktopWindowState(child)
  })
  contents.ipc.handle(DESKTOP_IPC_CHANNELS.contentWindowRelease, (event, name: unknown) => {
    const entry = resolveChild(event, name)
    entry.released = true
    entry.window.close()
  })
  // Electron 不提供发起 frame；票据只交给已校验的主文档，子文档初始化后立即清空 DOM window.name。
  contents.setWindowOpenHandler(({ url, frameName, features, disposition, postBody }) => {
    const ticket = dragPreview.takePreview(frameName) ?? reservations.get(frameName)
    if (!ticket) {
      if (isAllowedExternalUrl(url))
        void shell.openExternal(url)
      return { action: 'deny' }
    }
    reservations.delete(frameName)
    if (url !== 'about:blank' || features !== '' || postBody || (disposition !== 'foreground-tab' && disposition !== 'new-window') || ticket.expires <= performance.now()
      || ticket.frame !== contents.mainFrame || !isAllowedRendererNavigation(contents.mainFrame.url, rendererDocument)) {
      return { action: 'deny' }
    }
    if ('overlay' in ticket) {
      const host = ticket.overlay
      if (host.isDestroyed() || ContentOverlay.forWindow(host))
        return { action: 'deny' }
      return {
        action: 'allow',
        overrideBrowserWindowOptions: { show: false, transparent: true, backgroundColor: '#00000000', webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, webviewTag: false, devTools: false } },
        createWindow(options) {
          const overlay = new ContentOverlay(host, options, () => {
            if (!contents.isDestroyed())
              contents.send(DESKTOP_IPC_CHANNELS.contentOverlayDismiss, frameName)
          }, () => overlays.delete(frameName))
          overlays.set(frameName, overlay)
          return overlay.contents
        },
      }
    }
    const { controls, colors, iconPath } = state.appearance
    const windowOptions: BrowserWindowConstructorOptions = 'preview' in ticket
      ? ticket.preview.options
      : {
          ...contentWindowBounds(owner, ticket.kind, ticket.placement),
          minWidth: 320,
          minHeight: 240,
          backgroundColor: electronThemeColor(colors.canvas),
          ...desktopWindowFrame(controls, colors),
          ...(iconPath ? { icon: iconPath } : {}),
          title: ticket.kwinDrop ? frameName : owner.getTitle(),
        }
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        ...windowOptions,
        modal: false,
        show: false,
        autoHideMenuBar: true,
        webPreferences: { ...windowOptions.webPreferences, contextIsolation: true, devTools: false, nodeIntegration: false, sandbox: true, webSecurity: true, webviewTag: false, allowRunningInsecureContent: false },
      },
      createWindow(options) {
        if ('preview' in ticket)
          return ticket.preview.open(() => createIsolatedChild(options))
        const child = createIsolatedChild(options, (window, url) => resolveContextContentWindow(owner, frameName) === window && state.validViewUrl?.(url) === true)
        if (ticket.kwinDrop)
          holdKwinDropWindowTitle(child, frameName, owner.getTitle())
        const entry = { kind: ticket.kind, window: child, released: false }
        windows.set(frameName, entry)
        const publishState = () => {
          if (!contents.isDestroyed() && windows.has(frameName) && !child.isDestroyed())
            contents.send(DESKTOP_IPC_CHANNELS.contentWindowStateChanged, { name: frameName, state: readDesktopWindowState(child) })
        }
        child.on('maximize', publishState)
        child.on('unmaximize', publishState)
        child.on('close', (event) => {
          if (entry.released || isQuitting())
            return
          event.preventDefault()
          if (!contents.isDestroyed())
            contents.send(DESKTOP_IPC_CHANNELS.contentWindowCloseRequested, frameName)
        })
        child.once('ready-to-show', () => {
          if (child.isDestroyed() || ticket.inactive)
            return
          child.show()
        })
        child.once('closed', () => windows.delete(frameName))
        observeContentWindowPlacement(child, frameName, (change) => {
          if (!contents.isDestroyed() && windows.has(frameName) && !isWindowInDragPreview(child))
            contents.send(DESKTOP_IPC_CHANNELS.contentWindowPlacement, change)
        })
        return child.webContents
      },
    }
  })
  const reset = () => {
    for (const overlay of overlays.values()) overlay.dispose()
    overlays.clear()
    dragPreview.dispose()
    reservations.clear()
    for (const { window } of windows.values()) {
      if (!window.isDestroyed())
        window.destroy()
    }
    windows.clear()
  }
  contents.on('did-start-navigation', (event) => {
    if (event.isMainFrame && !event.isSameDocument) {
      dragPreview.dispose()
      reservations.clear()
    }
  })
  contents.on('did-navigate', reset)
  contents.on('render-process-gone', reset)
  contents.once('destroyed', dragPreview.dispose)
  owner.once('closed', reset)
}
