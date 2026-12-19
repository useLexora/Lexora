import type { BrowserWindow, IpcMainInvokeEvent, WebContentsDidStartNavigationEventParams } from 'electron'
import type { DesktopNetwork } from '../network/DesktopNetwork'
import type { PreviewReader } from './ImagePreviewSession'
import { randomUUID } from 'node:crypto'
import { open, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { dialog, ipcMain } from 'electron'
import { z } from 'zod'
import { DESKTOP_IPC_CHANNELS } from '../../shared/desktopApi'
import { clipboardWriteImageInputSchema } from '../../shared/desktopClipboard'
import { canExportPreviewPng } from '../../shared/imagePreview'
import { resolveContentWindow } from '../contentWindows'
import { assertTrustedSender } from '../ipc'
import { imageFileName, ImagePreviewSession } from './ImagePreviewSession'
import { remoteImageReader } from './remoteImage'

const tokenSchema = z.uuidv4()
const saveSchema = z.object({ token: tokenSchema, png: clipboardWriteImageInputSchema.shape.png.optional() }).strict()
const openSchema = z.object({ token: tokenSchema, src: z.string().min(1).max(32768), name: z.string().max(4096).optional(), windowName: z.string().optional() }).strict()

export type ImagePreviewSessions = Map<BrowserWindow, { session: ImagePreviewSession, dispose: () => void }>

export function registerImageSessionIpc(getWindow: () => BrowserWindow | null, sessions: ImagePreviewSessions, local: PreviewReader, network: DesktopNetwork) {
  const remote = remoteImageReader(network)
  const load: PreviewReader = (url, signal) => url.protocol === 'https:' ? remote(url, signal) : local(url, signal)
  function sessionFor(window: BrowserWindow) {
    const existing = sessions.get(window)
    if (existing)
      return existing.session
    const session = new ImagePreviewSession()
    const page = window.webContents
    function onNavigation(event: WebContentsDidStartNavigationEventParams) {
      if (event.isMainFrame && !event.isSameDocument)
        reset()
    }
    function reset() {
      page.off('destroyed', reset)
      page.off('render-process-gone', reset)
      page.off('did-start-navigation', onNavigation)
      session.release()
      sessions.delete(window)
    }
    page.once('destroyed', reset)
    page.once('render-process-gone', reset)
    page.on('did-start-navigation', onNavigation)
    sessions.set(window, { session, dispose: reset })
    return session
  }
  function findSession(token: string) {
    for (const [window, { session }] of sessions) {
      if (session.token === token)
        return { window, session }
    }
  }
  function trustedWindow(event: IpcMainInvokeEvent) {
    const window = getWindow()
    assertTrustedSender(event, window)
    if (!window || window.isDestroyed())
      throw new Error('Image preview unavailable')
    return window
  }
  ipcMain.handle(DESKTOP_IPC_CHANNELS.imagePreviewOpen, (event, input: unknown) => {
    const main = trustedWindow(event)
    const { token, src, name, windowName } = openSchema.parse(input)
    const window = windowName ? resolveContentWindow(main, windowName) : main
    if (!window)
      throw new Error('Image preview window unavailable')
    return sessionFor(window).open(token, src, name, load)
  })
  ipcMain.handle(DESKTOP_IPC_CHANNELS.imagePreviewRelease, (event, input: unknown) => {
    trustedWindow(event)
    const token = tokenSchema.parse(input)
    findSession(token)?.session.release(token)
  })
  ipcMain.handle(DESKTOP_IPC_CHANNELS.imagePreviewSave, async (event, input: unknown) => {
    trustedWindow(event)
    const { token, png } = saveSchema.parse(input)
    const active = findSession(token)
    if (!active)
      throw new Error('Image preview expired')
    const { window, session } = active
    const snapshot = session.current(token)
    if (png && !canExportPreviewPng(snapshot))
      throw new Error('Only SVG previews support PNG export')
    const defaultPath = png ? imageFileName(snapshot.name, 'image/png') : snapshot.name
    const result = await dialog.showSaveDialog(window, { defaultPath, properties: ['showOverwriteConfirmation', 'createDirectory'] })
    if (result.canceled || !result.filePath)
      return 'cancelled'
    if (session.current(token) !== snapshot)
      throw new Error('Image preview changed')
    const temporary = join(dirname(result.filePath), `.lexora-${randomUUID()}.tmp`)
    const file = await open(temporary, 'wx', 0o600)
    try {
      try {
        await file.writeFile(png ?? snapshot.image.stream())
      }
      finally {
        await file.close()
      }
      if (session.current(token) !== snapshot)
        throw new Error('Image preview changed')
      await rename(temporary, result.filePath)
    }
    catch (error) {
      await unlink(temporary).catch(() => {})
      throw error
    }
    return 'saved'
  })
  return () => {
    for (const { dispose } of sessions.values()) dispose()
    ipcMain.removeHandler(DESKTOP_IPC_CHANNELS.imagePreviewOpen)
    ipcMain.removeHandler(DESKTOP_IPC_CHANNELS.imagePreviewRelease)
    ipcMain.removeHandler(DESKTOP_IPC_CHANNELS.imagePreviewSave)
  }
}
