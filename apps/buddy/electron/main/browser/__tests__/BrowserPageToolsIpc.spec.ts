import type { IpcMainInvokeEvent } from 'electron'
import type { RegisterBrowserDesktopIpcOptions } from '../registerBrowserDesktopIpc'
import { expect, it, onTestFinished, vi } from 'vitest'
import { DESKTOP_IPC_CHANNELS } from '../../../shared/desktopApi'
import { registerBrowserDesktopIpc } from '../registerBrowserDesktopIpc'
import { createFixture } from './browserHostFixture'

const handlers = vi.hoisted(() => new Map<string, (event: IpcMainInvokeEvent, input: unknown) => Promise<unknown>>())
vi.mock('electron', () => ({
  ipcMain: {
    handle: (name: string, handler: (event: IpcMainInvokeEvent, input: unknown) => Promise<unknown>) => handlers.set(name, handler),
    removeHandler: (name: string) => handlers.delete(name),
  },
}))

it('keeps find IPC on the trusted workbench surface and blocks private URLs before shell handoff', async () => {
  const { host } = createFixture()
  onTestFinished(() => host.dispose())
  const { sessionId, pageId } = host.ensureSession(null, 'incognito:private')
  await host.navigate(sessionId, 'https://source.test/private')
  host.setSurface({ sessionId, visible: true })
  const webContents = { mainFrame: {} }
  const event = { sender: webContents, senderFrame: webContents.mainFrame } as unknown as IpcMainInvokeEvent
  let detached = false
  const dispose = registerBrowserDesktopIpc({
    getHost: () => host,
    getWindow: () => ({ webContents }),
    presentation: { getDetachedSessions: () => detached ? [sessionId] : [] },
  } as unknown as RegisterBrowserDesktopIpcOptions)
  onTestFinished(dispose)
  const find = handlers.get(DESKTOP_IPC_CHANNELS.browserFindInPage)!
  const request = { sessionId, pageId, documentVersion: host.getState(sessionId).documentVersion, action: 'open' }
  await expect(find({ ...event, senderFrame: null }, request)).rejects.toThrow('Untrusted Desktop IPC sender')
  await expect(find(event, { ...request, text: 'unexpected' })).rejects.toThrow()
  await expect(find(event, request)).resolves.toBeNull()
  await expect(handlers.get(DESKTOP_IPC_CHANNELS.browserOpenExternal)!(event, { sessionId })).resolves.toBe(false)
  detached = true
  await expect(find(event, request)).rejects.toThrow('BROWSER_PRESENTATION_DETACHED')
})
