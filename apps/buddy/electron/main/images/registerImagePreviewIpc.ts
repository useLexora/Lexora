import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import process from 'node:process'
import { app, ipcMain } from 'electron'
import { z } from 'zod'
import { currentPlatform } from '../../../platform/currentPlatform'
import { DESKTOP_IPC_CHANNELS } from '../../shared/desktopApi'
import { resolveDesktopWindowControls } from '../../shared/desktopWindowControls'
import { resolveContentWindow } from '../contentWindows'
import { assertTrustedSender } from '../ipc'
import { desktopRendererDocumentUrl, isAllowedRendererNavigation, resolveDevelopmentRendererUrl } from '../security/navigationPolicy'
import { createImagePreviewWindow } from './imagePreviewWindow'

const sessionSchema = z.uuidv4()

export function registerImagePreviewIpc(getWindow: () => BrowserWindow | null): () => void {
  if (resolveDesktopWindowControls(currentPlatform.id) !== 'windows-overlay')
    return () => {}

  const renderer = desktopRendererDocumentUrl(resolveDevelopmentRendererUrl(process.env.ELECTRON_RENDERER_URL, app.isPackaged))
  const previewUrl = new URL('/image-preview.html', renderer).href
  const active = new Map<BrowserWindow, { sessionId: string, preview: ReturnType<typeof createImagePreviewWindow> }>()
  function trustedOwner(event: IpcMainInvokeEvent, windowName: unknown) {
    const owner = getWindow()
    assertTrustedSender(event, owner)
    const frame = event.senderFrame
    if (!owner || owner.isDestroyed() || !frame || frame.detached || !isAllowedRendererNavigation(frame.url, renderer))
      throw new Error('Untrusted Desktop IPC sender')
    if (windowName === undefined)
      return owner
    const child = resolveContentWindow(owner, z.string().parse(windowName))
    if (!child)
      throw new Error('Image preview window unavailable')
    return child
  }

  ipcMain.handle(DESKTOP_IPC_CHANNELS.windowOpenImagePreview, async (event, input: unknown, windowName?: unknown) => {
    const owner = trustedOwner(event, windowName)
    const sessionId = sessionSchema.parse(input)
    if (active.has(owner))
      throw new Error('Image preview already open')
    const preview = createImagePreviewWindow(owner, `${previewUrl}#${sessionId}`)
    active.set(owner, { sessionId, preview })
    try {
      await preview.closed
    }
    finally {
      active.delete(owner)
    }
  })
  ipcMain.handle(DESKTOP_IPC_CHANNELS.windowCloseImagePreview, async (event, input: unknown, windowName?: unknown) => {
    const owner = trustedOwner(event, windowName)
    const sessionId = sessionSchema.parse(input)
    const current = active.get(owner)
    if (current?.sessionId === sessionId) {
      current.preview.close()
      await current.preview.closed
    }
  })
  return () => {
    ipcMain.removeHandler(DESKTOP_IPC_CHANNELS.windowOpenImagePreview)
    ipcMain.removeHandler(DESKTOP_IPC_CHANNELS.windowCloseImagePreview)
    for (const { preview } of active.values()) preview.release()
  }
}
