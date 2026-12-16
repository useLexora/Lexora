import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from 'electron'
import type { ImagePreviewSession } from './ImagePreviewSession'
import { randomUUID } from 'node:crypto'
import { open, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { dialog, ipcMain, net } from 'electron'
import { z } from 'zod'
import { DESKTOP_IPC_CHANNELS } from '../../shared/desktopApi'
import { assertTrustedSender } from '../ipc'

const tokenSchema = z.uuidv4()
const openSchema = z.object({ token: tokenSchema, src: z.string().min(1).max(32768), name: z.string().max(4096).optional() }).strict()

export function registerImageSessionIpc(getWindow: () => BrowserWindow | null, session: ImagePreviewSession) {
  let owner: WebContents | undefined
  function reset() {
    owner?.off('destroyed', reset)
    owner?.off('render-process-gone', reset)
    owner?.off('did-start-loading', reset)
    owner = undefined
    session.release()
  }
  function trustedWindow(event: IpcMainInvokeEvent) {
    const window = getWindow()
    assertTrustedSender(event, window)
    if (!window || window.isDestroyed())
      throw new Error('Image preview unavailable')
    return window
  }
  ipcMain.handle(DESKTOP_IPC_CHANNELS.imagePreviewOpen, (event, input: unknown) => {
    trustedWindow(event)
    const { token, src, name } = openSchema.parse(input)
    reset()
    owner = event.sender
    owner.once('destroyed', reset)
    owner.once('render-process-gone', reset)
    owner.once('did-start-loading', reset)
    return session.open(token, src, name, (url, signal) => net.fetch(url.href, { signal, cache: 'no-store', redirect: 'error' }))
  })
  ipcMain.handle(DESKTOP_IPC_CHANNELS.imagePreviewRelease, (event, input: unknown) => {
    trustedWindow(event)
    session.release(tokenSchema.parse(input))
  })
  ipcMain.handle(DESKTOP_IPC_CHANNELS.imagePreviewSave, async (event, input: unknown) => {
    const window = trustedWindow(event)
    const token = tokenSchema.parse(input)
    const snapshot = session.current(token)
    const result = await dialog.showSaveDialog(window, { defaultPath: snapshot.name, properties: ['showOverwriteConfirmation', 'createDirectory'] })
    if (result.canceled || !result.filePath)
      return 'cancelled'
    if (session.current(token) !== snapshot)
      throw new Error('Image preview changed')
    const temporary = join(dirname(result.filePath), `.lexora-${randomUUID()}.tmp`)
    const file = await open(temporary, 'wx', 0o600)
    try {
      try {
        await file.writeFile(snapshot.image.stream())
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
    reset()
    ipcMain.removeHandler(DESKTOP_IPC_CHANNELS.imagePreviewOpen)
    ipcMain.removeHandler(DESKTOP_IPC_CHANNELS.imagePreviewRelease)
    ipcMain.removeHandler(DESKTOP_IPC_CHANNELS.imagePreviewSave)
  }
}
