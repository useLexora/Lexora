import type { BrowserWindow, BrowserWindowConstructorOptions, Input, IpcMainInvokeEvent, Point, Rectangle, WebFrameMain } from 'electron'
import type { ContentWindowDragGeometry, ContentWindowDragHost, ContentWindowDragSession } from '../shared/contentWindowPlacement'
import { randomUUID } from 'node:crypto'
import process from 'node:process'
import { BrowserWindow as ElectronWindow, screen } from 'electron'
import { TASK_DRAG_CARD, taskDragCardPosition } from '../shared/contentWindowDragBadge'
import { contentWindowDragGeometrySchema, contentWindowDragPointSchema, frontmostDragHost } from '../shared/contentWindowPlacement'
import { DESKTOP_IPC_CHANNELS } from '../shared/desktopApi'
import { flushContentWindowPlacement, supportsWindowPosition } from './contentWindowPlacement'
import { captureKwinTaskCard, showKwinTaskPreview, supportsKwinCursorPreview, supportsKwinTaskDrag, verifyKwinTaskReturn } from './kwinTaskDrag'

type NamedWindow = readonly [name: string, window: BrowserWindow]

function contains(bounds: Rectangle, point: Point) {
  return point.x >= bounds.x && point.x < bounds.x + bounds.width && point.y >= bounds.y && point.y < bounds.y + bounds.height
}

function dragPixelMapping(source: BrowserWindow): ContentWindowDragSession['pixelMapping'] {
  if (process.platform !== 'win32')
    return undefined
  const displays = screen.getAllDisplays()
  if (displays.length < 2)
    return undefined
  const sourceScale = screen.getDisplayMatching(source.getBounds()).scaleFactor
  if (displays.every(display => display.scaleFactor === sourceScale))
    return undefined
  const { x, y } = screen.dipToScreenRect(source, source.getContentBounds())
  return {
    sourceOrigin: { x, y },
    sourceScale,
    displays: displays.map(({ bounds, scaleFactor }) => ({
      bounds,
      origin: screen.dipToScreenPoint({ x: bounds.x, y: bounds.y }),
      scale: scaleFactor,
    })),
  }
}

interface PlacementBox {
  width: number
  height: number
  grabX: number
  grabY: number
}

function placementBounds(box: PlacementBox, point: Point): Rectangle | null {
  const area = screen.getDisplayNearestPoint(point).workArea
  if (!contains(area, point))
    return null
  const width = Math.min(area.width, Math.max(320, box.width))
  const height = Math.min(area.height, Math.max(240, box.height))
  const x = point.x - Math.min(box.grabX, width - 1)
  const y = point.y - Math.min(box.grabY, height - 1)
  return {
    width,
    height,
    x: Math.max(area.x, Math.min(x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(y, area.y + area.height - height)),
  }
}

function previewBox(geometry: ContentWindowDragGeometry, attached?: AttachedDragWindow): PlacementBox {
  if (attached?.windowBox)
    return attached.windowBox
  if (attached?.isSource) {
    const width = Math.min(geometry.width, attached.commitSize.width)
    const height = Math.min(geometry.height, attached.commitSize.height)
    return {
      width,
      height,
      grabX: Math.min(geometry.grabX, width - 1),
      grabY: Math.min(geometry.grabY, height - 1),
    }
  }
  return {
    width: geometry.width,
    height: geometry.height,
    grabX: geometry.grabX,
    grabY: geometry.grabY,
  }
}

function commitBox(geometry: ContentWindowDragGeometry, attached?: AttachedDragWindow): PlacementBox {
  if (attached?.windowBox)
    return attached.windowBox
  if (attached?.isSource) {
    const { width, height } = attached.commitSize
    return {
      width,
      height,
      grabX: Math.min(geometry.commitGrabX ?? geometry.grabX, width - 1),
      grabY: Math.min(geometry.commitGrabY ?? geometry.grabY, height - 1),
    }
  }
  const width = geometry.commitWidth ?? geometry.width
  const height = geometry.commitHeight ?? geometry.height
  return {
    width,
    height,
    grabX: Math.min(geometry.commitGrabX ?? geometry.grabX, width - 1),
    grabY: Math.min(geometry.commitGrabY ?? geometry.grabY, height - 1),
  }
}

const dragSessionLifetime = 120_000

class TaskDragPreview {
  readonly name = `lexora-drag-${randomUUID()}`
  readonly #size: { width: number, height: number }
  readonly #zoom: number
  #window?: BrowserWindow
  #disposed = false
  #point: Point | null = null
  #position?: Point

  constructor(zoom: number) {
    this.#zoom = zoom
    this.#size = { width: Math.round(TASK_DRAG_CARD.width * zoom), height: Math.round(TASK_DRAG_CARD.height * zoom) }
  }

  owns(window: BrowserWindow) {
    return window === this.#window
  }

  get options(): BrowserWindowConstructorOptions {
    return {
      title: 'Lexora drag preview',
      ...this.#size,
      useContentSize: true,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      focusable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      resizable: false,
      roundedCorners: false,
      hiddenInMissionControl: true,
      webPreferences: { zoomFactor: this.#zoom },
    }
  }

  open(create: () => BrowserWindow) {
    if (this.#disposed || this.#window)
      throw new Error('Drag preview is no longer available')
    const window = create()
    this.#window = window
    try {
      window.setIgnoreMouseEvents(true)
      window.webContents.setZoomFactor(this.#zoom)
      window.webContents.once('render-process-gone', () => this.dispose())
      this.update(this.#point)
      return window.webContents
    }
    catch (error) {
      this.dispose()
      throw error
    }
  }

  update(point: Point | null) {
    this.#point = point
    const window = this.#window
    if (!window || window.isDestroyed())
      return
    const area = point && screen.getDisplayNearestPoint(point).workArea
    if (!area || !point || !contains(area, point)) {
      if (window.isVisible())
        window.hide()
      return
    }
    const { x, y } = taskDragCardPosition(point, this.#zoom)
    if (x !== this.#position?.x || y !== this.#position.y) {
      window.setPosition(x, y)
      this.#position = { x, y }
    }
    if (!window.isVisible())
      window.showInactive()
  }

  dispose() {
    this.#disposed = true
    if (this.#window && !this.#window.isDestroyed()) {
      this.#window.setAlwaysOnTop(false)
      this.#window.destroy()
    }
  }
}

interface AttachedDragWindow {
  name: string
  window: BrowserWindow
  isSource: boolean
  wasMaximized: boolean
  windowBox?: PlacementBox
  initialBounds: Rectangle
  commitSize: { width: number, height: number }
  lastBounds?: Rectangle
  docked: boolean
  raisedDockTarget?: string
  onClosed: () => void
}

let previewOwner: BrowserWindow | undefined
const activeDragWindows = new WeakSet<BrowserWindow>()

export function isWindowInDragPreview(win: BrowserWindow): boolean {
  return activeDragWindows.has(win)
}

function concealDragSource(win: BrowserWindow, concealed: boolean) {
  if (process.platform === 'linux') {
    // Keep X11 pointer capture without depending on compositor opacity.
    win.setShape(concealed ? [{ x: 0, y: 0, width: 1, height: 1 }] : [])
  }
  else {
    win.setOpacity(concealed ? 0 : 1)
  }
}

function safeMoveTop(win: BrowserWindow) {
  if (!win.isDestroyed() && typeof win.moveTop === 'function')
    win.moveTop()
}

export function installContentWindowDragPreview(
  owner: BrowserWindow,
  assertOwner: (event: IpcMainInvokeEvent) => WebFrameMain,
  getWindows: () => NamedWindow[],
) {
  const visibleWindows = () => getWindows().filter(([, w]) => !w.isDestroyed() && w.isVisible() && !w.isMinimized())
  const snapshot = ([name, w]: NamedWindow): ContentWindowDragHost => ({ name, bounds: w.getBounds(), contentBounds: w.getContentBounds(), zoomFactor: w.webContents.getZoomFactor(), focused: w.isFocused(), alwaysOnTop: w.isAlwaysOnTop() })
  const sample = (preview?: TaskDragPreview): ContentWindowDragHost[] => {
    const windows = visibleWindows()
    const known = new Set(windows.map(([, w]) => w))
    const blockers = ElectronWindow.getAllWindows().filter(w => !known.has(w) && !preview?.owns(w) && !w.isDestroyed() && w.isVisible() && !w.isMinimized())
    return [...windows.map(snapshot), ...blockers.map(w => ({ ...snapshot([`other:${w.id}`, w]), blocker: true }))]
  }
  let active: {
    frame: WebFrameMain
    ticket: string
    source: BrowserWindow
    geometry: ContentWindowDragGeometry
    hosts: ContentWindowDragHost[]
    preview?: TaskDragPreview
    cursor?: { lifetime: AbortController, showing?: Promise<boolean> }
    pendingPreviewName?: string
    expires: number
    attached?: AttachedDragWindow
    cleanup: () => void
  } | undefined

  const releaseAttached = (restoreBounds: boolean, focusOnCommit = false) => {
    const attached = active?.attached
    if (!attached)
      return
    active!.attached = undefined
    const win = attached.window
    activeDragWindows.delete(win)
    if (!win.isDestroyed()) {
      win.off('closed', attached.onClosed)
      if (attached.isSource && attached.docked)
        concealDragSource(win, false)
      if (!attached.isSource) {
        win.setIgnoreMouseEvents(false)
        win.setAlwaysOnTop(false)
      }
      if (restoreBounds && attached.isSource) {
        win.setBounds(attached.initialBounds)
        if (attached.wasMaximized)
          win.maximize()
        safeMoveTop(win)
      }
      else if (focusOnCommit) {
        if (typeof win.setFocusable === 'function')
          win.setFocusable(true)
        if (!win.isVisible())
          win.show()
        win.focus()
      }
    }
  }

  // Windows can promote a host window to topmost while a topmost drag preview is open;
  // clear that leftover state for hosts that were not topmost when the session started.
  const restoreHostTopmost = (hosts: readonly ContentWindowDragHost[]) => {
    const current = new Map(getWindows())
    for (const host of hosts) {
      if (host.alwaysOnTop)
        continue
      const win = current.get(host.name)
      if (win && !win.isDestroyed() && win.isAlwaysOnTop())
        win.setAlwaysOnTop(false)
    }
  }

  const dispose = (restoreAttached = true) => {
    const session = active
    if (!session)
      return
    releaseAttached(restoreAttached, false)
    active = undefined
    session.cleanup()
    previewOwner = undefined
    session.cursor?.lifetime.abort()
    session.preview?.dispose()
    restoreHostTopmost(session.hosts)
  }

  const matches = (event: IpcMainInvokeEvent, ticket: unknown) => {
    const frame = assertOwner(event)
    return active && active.frame === frame && active.ticket === ticket ? active : null
  }

  const moveAttached = (session: NonNullable<typeof active>, point: Point | null, docked: boolean, dockTargetName?: string) => {
    const attached = session.attached
    if (!attached || attached.window.isDestroyed())
      return
    const win = attached.window
    if (docked) {
      const enteredDock = !attached.docked
      attached.docked = true
      if (!attached.isSource) {
        if (win.isVisible())
          win.hide()
      }
      else {
        if (enteredDock)
          concealDragSource(win, true)
        if (!attached.windowBox && dockTargetName && attached.raisedDockTarget !== dockTargetName) {
          const target = getWindows().find(([key]) => key === dockTargetName)?.[1]
          if (target && !target.isDestroyed() && target !== win) {
            safeMoveTop(target)
            attached.raisedDockTarget = dockTargetName
          }
        }
      }
      return
    }
    if (!point) {
      if (!attached.isSource) {
        if (win.isVisible())
          win.hide()
      }
      else if (attached.docked) {
        attached.docked = false
        attached.raisedDockTarget = undefined
        concealDragSource(win, false)
      }
      return
    }
    const bounds = placementBounds(previewBox(session.geometry, attached), point)
    if (!bounds)
      return
    if (attached.docked) {
      attached.docked = false
      if (attached.isSource)
        concealDragSource(win, false)
      if (attached.raisedDockTarget) {
        attached.raisedDockTarget = undefined
        safeMoveTop(win)
      }
    }
    if (!attached.lastBounds || attached.lastBounds.width !== bounds.width || attached.lastBounds.height !== bounds.height) {
      win.setBounds(bounds)
      attached.lastBounds = bounds
    }
    else if (attached.lastBounds.x !== bounds.x || attached.lastBounds.y !== bounds.y) {
      win.setPosition(bounds.x, bounds.y)
      attached.lastBounds = bounds
    }
    if (!win.isVisible())
      win.showInactive()
  }

  const ipc = owner.webContents.ipc
  ipc.handle(DESKTOP_IPC_CHANNELS.contentWindowVerifyTaskReturn, (event, sourceName: unknown, release: unknown, targetName: unknown, enter: unknown) => {
    assertOwner(event)
    if (supportsWindowPosition() || !supportsKwinTaskDrag() || sourceName === targetName)
      return false
    const windows = visibleWindows()
    const source = windows.find(([name]) => name === sourceName)?.[1]
    const target = windows.find(([name]) => name === targetName)?.[1]
    if (!source || !target)
      return false
    return verifyKwinTaskReturn(source, contentWindowDragPointSchema.parse(release), target, contentWindowDragPointSchema.parse(enter)).catch(() => false)
  })
  ipc.handle(DESKTOP_IPC_CHANNELS.contentWindowSupportsCursorPreview, (event) => {
    assertOwner(event)
    return !supportsWindowPosition() && supportsKwinCursorPreview()
  })
  ipc.handle(DESKTOP_IPC_CHANNELS.contentWindowSupportsDragPlacement, (event) => {
    assertOwner(event)
    return supportsWindowPosition()
  })
  ipc.handle(DESKTOP_IPC_CHANNELS.contentWindowBeginDragPreview, (event, input: unknown, kind: unknown): ContentWindowDragSession | Promise<ContentWindowDragSession | null> | null => {
    const frame = assertOwner(event)
    const geometry = contentWindowDragGeometrySchema.parse(input)
    const native = kind === 'task-native'
    const cursor = native || kind === 'task-cursor'
    const positionable = supportsWindowPosition()
    if (previewOwner || (cursor ? positionable || !supportsKwinTaskDrag() || (!native && getWindows().length !== 1) : !positionable))
      return null
    if (cursor !== Boolean(geometry.captureOrigin) || native !== Boolean(geometry.captureSource) || (!cursor && kind !== 'task' && kind !== 'task-window' && kind !== null))
      return null
    const entry = visibleWindows().find(([name, w]) => native ? name === geometry.captureSource : w.isFocused())
    if (!entry)
      return null
    const [sourceName, source] = entry
    const anchor = geometry.windowAnchor
    if (kind === 'task-window' ? !anchor || anchor.name !== sourceName || source === owner || !contains(source.getBounds(), anchor.point) : !!anchor)
      return null
    const hosts = cursor ? [] : sample()
    const pixelMapping = dragPixelMapping(source)
    const ticket = randomUUID()
    const preview = kind === 'task' ? new TaskDragPreview(source.webContents.getZoomFactor()) : undefined
    const contents = source.webContents
    const onKey = (_: unknown, input: Input) => {
      if (input.type === 'keyDown' && input.key === 'Escape')
        dispose(true)
    }
    const expires = performance.now() + dragSessionLifetime
    const expiry = setTimeout(dispose, dragSessionLifetime, true)
    const onAbort = () => dispose(true)
    if (!native)
      source.once('blur', onAbort)
    source.once('closed', onAbort)
    contents.on('before-input-event', onKey)
    contents.once('render-process-gone', onAbort)
    contents.once('destroyed', onAbort)
    const cleanup = () => {
      clearTimeout(expiry)
      source.off('blur', onAbort)
      source.off('closed', onAbort)
      contents.off('before-input-event', onKey)
      contents.off('render-process-gone', onAbort)
      contents.off('destroyed', onAbort)
    }
    active = { frame, ticket, source, geometry, hosts, cursor: cursor ? { lifetime: new AbortController() } : undefined, preview, pendingPreviewName: preview?.name, expires, cleanup }
    previewOwner = owner
    const session = { ticket, hosts, pixelMapping, ...(preview && { previewName: preview.name }) }
    if (!active.cursor || !geometry.captureOrigin)
      return session
    const { signal } = active.cursor.lifetime
    const zoom = source.webContents.getZoomFactor()
    return captureKwinTaskCard(source, geometry.captureOrigin, zoom).then((png) => {
      if (!active?.cursor || active.ticket !== ticket)
        return null
      if (!png) {
        dispose()
        return null
      }
      active.cursor.showing = showKwinTaskPreview(zoom, png, dragSessionLifetime, signal, native).catch(() => false)
      return session
    })
  })
  ipc.handle(DESKTOP_IPC_CHANNELS.contentWindowWaitForCursorDragPreview, (event, ticket: unknown) => matches(event, ticket)?.cursor?.showing ?? false)
  ipc.handle(DESKTOP_IPC_CHANNELS.contentWindowAttachDragWindow, (event, ticket: unknown, name: unknown, input: unknown) => {
    const session = matches(event, ticket)
    if (!session || session.cursor || typeof name !== 'string' || name === 'main')
      return false
    const target = getWindows().find(([key]) => key === name)?.[1]
    if (!target || target.isDestroyed() || target === owner || target.isFullScreen() || session.preview || (session.geometry.windowAnchor && target !== session.source))
      return false
    const point = contentWindowDragPointSchema.parse(input)
    if (session.attached?.window === target) {
      moveAttached(session, point, false)
      return true
    }
    releaseAttached(true, false)
    const isSource = target === session.source
    const current = target.getBounds()
    const wasMaximized = target.isMaximized()
    const initialBounds = wasMaximized ? target.getNormalBounds() : current
    const commitSize = { width: initialBounds.width, height: initialBounds.height }
    const start = session.geometry.windowAnchor?.point
    const windowBox = start && {
      ...commitSize,
      grabX: Math.max(0, Math.min(commitSize.width - 1, Math.round((start.x - current.x) * commitSize.width / current.width))),
      grabY: Math.max(0, Math.min(commitSize.height - 1, start.y - current.y)),
    }
    const attached: AttachedDragWindow = {
      name,
      window: target,
      isSource,
      wasMaximized,
      windowBox,
      initialBounds,
      commitSize,
      docked: false,
      onClosed: () => {
        activeDragWindows.delete(target)
        if (session.attached?.window === target)
          session.attached = undefined
      },
    }
    const bounds = placementBounds(previewBox(session.geometry, attached), point)
    if (!bounds)
      return false
    activeDragWindows.add(target)
    if (!isSource) {
      target.setIgnoreMouseEvents(true)
      target.setAlwaysOnTop(true)
    }
    session.attached = attached
    if (wasMaximized)
      target.unmaximize()
    target.setBounds(bounds)
    attached.lastBounds = bounds
    if (!isSource && !target.isVisible())
      target.showInactive()
    target.once('closed', attached.onClosed)
    return true
  })
  ipc.handle(DESKTOP_IPC_CHANNELS.contentWindowUpdateDragPreview, (event, ticket: unknown, input: unknown, docked?: unknown, dockTargetName?: unknown) => {
    const session = matches(event, ticket)
    if (!session)
      return
    if (session.cursor)
      return
    const point = input === null ? null : contentWindowDragPointSchema.parse(input)
    const targetName = typeof dockTargetName === 'string' ? dockTargetName : undefined
    session.preview?.update(docked === true ? null : point)
    if (session.attached) {
      moveAttached(session, point, docked === true, targetName)
      return
    }
    if (!session.preview && docked === true && targetName) {
      const target = getWindows().find(([key]) => key === targetName)?.[1]
      if (target && !target.isDestroyed() && target !== session.source)
        safeMoveTop(target)
    }
  })
  ipc.handle(DESKTOP_IPC_CHANNELS.contentWindowEndDragPreview, (event, ticket: unknown, input?: unknown, overName?: unknown, commit?: unknown) => {
    const session = matches(event, ticket)
    if (!session)
      return null
    let committed = false
    let movedTaskWindow: BrowserWindow | undefined
    try {
      if (input === undefined || session.cursor)
        return null
      const point = contentWindowDragPointSchema.parse(input)
      const attached = session.attached
      const hits = sample(session.preview).filter(host => host.name !== attached?.name && contains(host.bounds, point))
      const target = frontmostDragHost(hits)
      const initial = target && session.hosts.find(h => h.name === target.name)
      const allowed = overName === undefined
        ? !hits.length
        : target && initial && target.name === overName && contains(target.contentBounds, point)
          && target.zoomFactor === initial.zoomFactor && target.contentBounds.x === initial.contentBounds.x && target.contentBounds.y === initial.contentBounds.y
          && target.contentBounds.width === initial.contentBounds.width && target.contentBounds.height === initial.contentBounds.height
      const bounds = placementBounds(commitBox(session.geometry, attached), point)
      if (attached?.windowBox) {
        moveAttached(session, bounds ? point : null, false)
        movedTaskWindow = attached.window
        committed = true
        return commit === true || allowed ? bounds ?? attached.lastBounds ?? null : null
      }
      if (!allowed || !bounds)
        return null
      if (attached && commit === true && !attached.window.isDestroyed()) {
        attached.window.setBounds(bounds)
        committed = true
        releaseAttached(false, true)
      }
      return bounds
    }
    finally {
      dispose(!committed)
      if (movedTaskWindow)
        flushContentWindowPlacement(movedTaskWindow)
    }
  })
  return {
    dispose: () => dispose(true),
    takePreview(name: string) {
      if (!active?.preview || name !== active.pendingPreviewName)
        return undefined
      active.pendingPreviewName = undefined
      return { frame: active.frame, expires: active.expires, preview: active.preview }
    },
  }
}
