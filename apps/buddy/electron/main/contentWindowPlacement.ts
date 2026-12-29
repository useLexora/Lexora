import type { BrowserWindow } from 'electron'
import type { ContentWindowKind, ContentWindowPlacement, ContentWindowPlacementChange } from '../shared/desktopApi'
import process from 'node:process'
import { app, screen } from 'electron'
import { isWindowPlacementVisible } from './desktopWindowState'

export function supportsWindowPosition(platform = process.platform, backend = app.commandLine.getSwitchValue('ozone-platform'), env = process.env): boolean {
  if (platform !== 'linux')
    return platform === 'win32' || platform === 'darwin'
  if (backend === 'x11')
    return true
  return (!backend || backend === 'auto') && Boolean(env.DISPLAY) && !env.WAYLAND_DISPLAY && !env.WAYLAND_SOCKET && env.XDG_SESSION_TYPE !== 'wayland'
}

export function contentWindowBounds(owner: BrowserWindow, kind: ContentWindowKind, placement?: ContentWindowPlacement): ContentWindowPlacement {
  const position = placement?.x !== undefined && placement.y !== undefined && supportsWindowPosition()
    ? { ...placement, x: placement.x, y: placement.y }
    : null
  const workArea = screen.getDisplayMatching(position ?? owner.getBounds()).workArea
  const width = Math.min(workArea.width, Math.max(320, placement?.width ?? (kind === 'task' ? 1040 : kind === 'terminal' ? 860 : 900)))
  const height = Math.min(workArea.height, Math.max(240, placement?.height ?? (kind === 'terminal' ? 560 : 720)))
  if (!position || !isWindowPlacementVisible(position, workArea))
    return { width, height }
  return {
    width,
    height,
    x: Math.max(workArea.x, Math.min(position.x, workArea.x + workArea.width - width)),
    y: Math.max(workArea.y, Math.min(position.y, workArea.y + workArea.height - height)),
  }
}

const placementObservers = new WeakMap<BrowserWindow, () => void>()

export function flushContentWindowPlacement(child: BrowserWindow) {
  placementObservers.get(child)?.()
}

export function observeContentWindowPlacement(child: BrowserWindow, name: string, publish: (change: ContentWindowPlacementChange) => void) {
  const positionAvailable = supportsWindowPosition()
  let timer: ReturnType<typeof setTimeout> | undefined
  const emit = () => {
    clearTimeout(timer)
    timer = undefined
    if (child.isDestroyed() || child.isMaximized() || child.isMinimized() || child.isFullScreen())
      return
    const { x, y, width, height } = child.getNormalBounds()
    publish({ name, bounds: positionAvailable ? { x, y, width, height } : { width, height } })
  }
  const schedule = () => {
    clearTimeout(timer)
    timer = setTimeout(emit, 200)
  }
  placementObservers.set(child, emit)
  child.on('move', schedule)
  child.on('resize', schedule)
  child.once('ready-to-show', schedule)
  child.once('closed', () => {
    clearTimeout(timer)
    placementObservers.delete(child)
  })
}
