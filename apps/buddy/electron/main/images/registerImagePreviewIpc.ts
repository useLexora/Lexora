import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import process from 'node:process'
import { app, ipcMain } from 'electron'
import { z } from 'zod'
import { currentPlatform } from '../../../platform/currentPlatform'
import { DESKTOP_IPC_CHANNELS } from '../../shared/desktopApi'
import { resolveDesktopWindowControls } from '../../shared/desktopWindowControls'
import { assertTrustedSender } from '../ipc'
import { desktopRendererDocumentUrl, isAllowedRendererNavigation, resolveDevelopmentRendererUrl } from '../security/navigationPolicy'
import { createImagePreviewWindow } from './imagePreviewWindow'

const sessionSchema = z.uuidv4()

export function registerImagePreviewIpc(getWindow: () => BrowserWindow | null): () => void {
  if (resolveDesktopWindowControls(currentPlatform.id) !== 'windows-overlay')
    return () => {}

  const renderer = desktopRendererDocumentUrl(resolveDevelopmentRendererUrl(process.env.ELECTRON_RENDERER_URL, app.isPackaged))
  const previewUrl = new URL('/image-preview.html', renderer).href
  let active: { owner: BrowserWindow, sessionId: string, preview: ReturnType<typeof createImagePreviewWindow> } | undefined
  function trustedOwner(event: IpcMainInvokeEvent) {
    const owner = getWindow()
    assertTrustedSender(event, owner)
    const frame = event.senderFrame
    if (!owner || owner.isDestroyed() || !frame || frame.detached || !isAllowedRendererNavigation(frame.url, renderer))
      throw new Error('Untrusted Desktop IPC sender')
    return owner
  }

  ipcMain.handle(DESKTOP_IPC_CHANNELS.windowOpenImagePreview, async (event, input: unknown) => {
    const owner = trustedOwner(event)
    const sessionId = sessionSchema.parse(input)
    if (active)
      throw new Error('Image preview already open')
    const preview = createImagePreviewWindow(owner, `${previewUrl}#${sessionId}`)
    active = { owner, sessionId, preview }
    try {
      await preview.closed
    }
    finally {
      active = undefined
    }
  })
  ipcMain.handle(DESKTOP_IPC_CHANNELS.windowCloseImagePreview, async (event, input: unknown) => {
    const owner = trustedOwner(event)
    const sessionId = sessionSchema.parse(input)
    if (active?.owner === owner && active.sessionId === sessionId) {
      active.preview.close()
      await active.preview.closed
    }
  })
  return () => {
    ipcMain.removeHandler(DESKTOP_IPC_CHANNELS.windowOpenImagePreview)
    ipcMain.removeHandler(DESKTOP_IPC_CHANNELS.windowCloseImagePreview)
    active?.preview.release()
  }
}
