import type { ContextPanelApi } from '../../../shared/context-panel/contextPanel'
import type { WorkbenchStateApi } from '../../../shared/workbench/workbenchState'
import type { ContentWindowsApi, DesktopClipboardApi, DesktopCommandsApi, DesktopWindowApi } from '../../shared/desktopWorkbenchApi'
import type { ImagePreviewApi } from '../../shared/imagePreview'
import { ipcRenderer, webUtils } from 'electron'
import { DESKTOP_IPC_CHANNELS } from '../../shared/desktopIpc'
import { resolveDesktopWindowControls } from '../../shared/desktopWindowControls'
import { subscribe } from '../subscribe'

export function createContentWindowsApi(): ContentWindowsApi {
  return Object.freeze<ContentWindowsApi>({
    reserveOverlay: owner => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.contentOverlayReserve, owner),
    layoutOverlay: (ticket, regions) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.contentOverlayLayout, ticket, regions),
    onOverlayDismiss: listener => subscribe(DESKTOP_IPC_CHANNELS.contentOverlayDismiss, listener),
    verifyTaskReturn: (source, release, target, enter) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.contentWindowVerifyTaskReturn, source, { ...release }, target, { ...enter }),
    supportsCursorPreview: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.contentWindowSupportsCursorPreview),
    supportsDragPlacement: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.contentWindowSupportsDragPlacement),
    beginDragPreview: (geometry, kind) => kind === null || kind === 'task' || kind === 'task-window' || kind === 'task-cursor' || kind === 'task-native'
      ? ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.contentWindowBeginDragPreview, { ...geometry }, kind)
      : Promise.resolve(null),
    waitForCursorDragPreview: ticket => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.contentWindowWaitForCursorDragPreview, ticket),
    attachDragWindow: (ticket, name, point) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.contentWindowAttachDragWindow, ticket, name, { ...point }),
    updateDragPreview: (ticket, point, docked, dockTargetName) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.contentWindowUpdateDragPreview, ticket, point && { ...point }, docked === true, typeof dockTargetName === 'string' ? dockTargetName : undefined),
    endDragPreview: (ticket, point, overName, commit) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.contentWindowEndDragPreview, ticket, point && { ...point }, overName, commit === true),
    reserve: (kind, placement, options) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.contentWindowReserve, kind, placement && { ...placement }, options && { inactive: options.inactive === true, dropInOpener: options.dropInOpener && { ...options.dropInOpener } }),
    focus: name => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.contentWindowFocus, name),
    getState: name => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.contentWindowGetState, name),
    minimize: name => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.contentWindowMinimize, name),
    toggleMaximize: name => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.contentWindowToggleMaximize, name),
    onStateChanged: listener => subscribe(DESKTOP_IPC_CHANNELS.contentWindowStateChanged, listener),
    onPlacement: listener => subscribe(DESKTOP_IPC_CHANNELS.contentWindowPlacement, listener),
    onCloseRequested: listener => subscribe(DESKTOP_IPC_CHANNELS.contentWindowCloseRequested, listener),
    release: name => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.contentWindowRelease, name),
  })
}

export function createWorkbenchStateApi(): WorkbenchStateApi {
  return Object.freeze<WorkbenchStateApi>({
    read: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.workbenchRead),
    write: (state, options) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.workbenchWrite, state, options),
  })
}

export function createContextPanelApi(): ContextPanelApi {
  return Object.freeze<ContextPanelApi>({
    getState: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.contextPanelGetState),
    execute: command => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.contextPanelExecute, {
      action: command.action,
      source: command.source ? { ...command.source } : null,
      ...(command.action === 'open' ? { target: command.target ? { kind: command.target.kind, source: { ...command.target.source } } : null } : {}),
    }),
    onStateChanged: listener => subscribe(DESKTOP_IPC_CHANNELS.contextPanelStateChanged, listener),
  })
}

export function createImagePreviewApi(): ImagePreviewApi {
  return Object.freeze<ImagePreviewApi>({
    open: (token, src, name, windowName) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.imagePreviewOpen, { token, src, name, windowName }),
    release: token => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.imagePreviewRelease, token),
    save: (token, png) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.imagePreviewSave, { token, png }),
  })
}

export function createClipboardApi(): DesktopClipboardApi {
  return Object.freeze<DesktopClipboardApi>({
    writeImage: png => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.clipboardWriteImage, { png }),
    getFilePath: file => webUtils.getPathForFile(file),
    writeText: (text, html) => ipcRenderer.invoke(
      DESKTOP_IPC_CHANNELS.clipboardWriteText,
      { text, ...(html === undefined ? {} : { html }) },
    ),
  })
}

export function createCommandsApi(): DesktopCommandsApi {
  return Object.freeze<DesktopCommandsApi>({
    execute: commandId => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.commandExecute, commandId),
  })
}

export function createWindowApi(platform: NodeJS.Platform): DesktopWindowApi {
  return Object.freeze<DesktopWindowApi>({
    controls: resolveDesktopWindowControls(platform),
    closeImagePreview: (sessionId, windowName) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.windowCloseImagePreview, sessionId, windowName),
    getState: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.windowGetState),
    minimize: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.windowMinimize),
    onStateChanged: listener => subscribe(DESKTOP_IPC_CHANNELS.windowStateChanged, listener),
    openImagePreview: (sessionId, windowName) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.windowOpenImagePreview, sessionId, windowName),
    toggleMaximize: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.windowToggleMaximize),
  })
}
