import type { ContentOverlayRegion, ContentWindowDragGeometry, ContentWindowDragMode, ContentWindowDragPoint, ContentWindowDragSession, ContentWindowOpenOptions, ContentWindowPlacement } from './contentWindowPlacement'
import type { DesktopCommandId } from './desktopCommands'
import type { DesktopWindowControls } from './desktopWindowControls'

export type ContentWindowKind = 'task' | 'context' | 'terminal'
export interface ContentWindowPlacementChange { name: string, bounds: ContentWindowPlacement }

export interface DesktopWindowState {
  isMaximized: boolean
}

export interface ContentWindowsApi {
  reserveOverlay: (owner: string) => Promise<string>
  layoutOverlay: (ticket: string, regions: ContentOverlayRegion[]) => Promise<void>
  onOverlayDismiss: (listener: (ticket: string) => void) => () => void
  verifyTaskReturn: (source: string, release: ContentWindowDragPoint, target: string, enter: ContentWindowDragPoint) => Promise<boolean>
  supportsCursorPreview: () => Promise<boolean>
  supportsDragPlacement: () => Promise<boolean>
  beginDragPreview: (geometry: ContentWindowDragGeometry, kind: ContentWindowDragMode) => Promise<ContentWindowDragSession | null>
  waitForCursorDragPreview: (ticket: string) => Promise<boolean>
  attachDragWindow: (ticket: string, name: string, point: ContentWindowDragPoint) => Promise<boolean>
  updateDragPreview: (ticket: string, point: ContentWindowDragPoint | null, docked?: boolean, dockTargetName?: string) => Promise<void>
  endDragPreview: (ticket: string, point?: ContentWindowDragPoint, overName?: string, commit?: boolean) => Promise<ContentWindowPlacement | null>
  reserve: (kind: ContentWindowKind, placement?: ContentWindowPlacement, options?: ContentWindowOpenOptions) => Promise<string>
  focus: (name: string) => Promise<void>
  getState: (name: string) => Promise<DesktopWindowState>
  minimize: (name: string) => Promise<void>
  toggleMaximize: (name: string) => Promise<DesktopWindowState>
  onStateChanged: (listener: (change: { name: string, state: DesktopWindowState }) => void) => () => void
  onPlacement: (listener: (change: ContentWindowPlacementChange) => void) => () => void
  onCloseRequested: (listener: (name: string) => void) => () => void
  release: (name: string) => Promise<void>
}

export interface DesktopWindowApi {
  readonly controls: DesktopWindowControls
  closeImagePreview: (sessionId: string, windowName?: string) => Promise<void>
  getState: () => Promise<DesktopWindowState>
  minimize: () => Promise<void>
  onStateChanged: (listener: (state: DesktopWindowState) => void) => () => void
  openImagePreview: (sessionId: string, windowName?: string) => Promise<void>
  toggleMaximize: () => Promise<DesktopWindowState>
}

export interface DesktopClipboardApi {
  getFilePath: (file: File) => string
  writeText: (text: string, html?: string) => Promise<void>
  writeImage: (png: Uint8Array) => Promise<void>
}

export interface DesktopCommandsApi {
  execute: (commandId: DesktopCommandId) => Promise<void>
}
