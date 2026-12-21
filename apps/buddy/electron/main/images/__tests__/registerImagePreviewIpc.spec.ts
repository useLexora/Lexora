import type { BrowserWindow, BrowserWindowConstructorOptions, IpcMainInvokeEvent } from 'electron'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { screen } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IMAGE_IPC } from '../../../../shared/images/imagePreferences'
import { DESKTOP_IPC_CHANNELS } from '../../../shared/desktopApi'
import { registerImagePreviewIpc } from '../registerImagePreviewIpc'

const native = vi.hoisted(() => ({
  platform: { id: 'win32' },
  app: { isPackaged: true },
  handlers: new Map<string, (event: IpcMainInvokeEvent, input: unknown) => Promise<void>>(),
  create: vi.fn<(options: BrowserWindowConstructorOptions) => Preview>(),
}))
vi.mock('../../../../platform/currentPlatform', () => ({ currentPlatform: native.platform }))
vi.mock('electron', async () => ({
  app: native.app,
  BrowserWindow: class {
    constructor(options: BrowserWindowConstructorOptions) { return native.create(options) }
  },
  ipcMain: {
    handle: (channel: string, handler: (event: IpcMainInvokeEvent, input: unknown) => Promise<void>) => native.handlers.set(channel, handler),
    removeHandler: (channel: string) => native.handlers.delete(channel),
  },
  screen: new (await import('node:events')).EventEmitter(),
}))

class Preview extends EventEmitter {
  readonly webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() })
  readonly removeMenu = vi.fn()
  readonly setContentBounds = vi.fn()
  readonly show = vi.fn()
  readonly load = Promise.withResolvers<void>()
  readonly loadURL = vi.fn(() => this.load.promise)
  destroyed = false
  isDestroyed() { return this.destroyed }
  destroy() {
    this.destroyed = true
    this.emit('closed')
  }
}

const productUrl = 'lexora-app://renderer/index.html#/tasks'
function ownerWindow(url = productUrl) {
  return Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { mainFrame: { url, detached: false }, session: {} }),
    getContentBounds: vi.fn(() => ({ x: 30, y: 50, width: 1024, height: 768 })),
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => true,
    focus: vi.fn(),
  })
}
function eventFor(owner: ReturnType<typeof ownerWindow>) {
  return { sender: owner.webContents, senderFrame: owner.webContents.mainFrame } as unknown as IpcMainInvokeEvent
}
function setup(url = productUrl) {
  const owner = ownerWindow(url)
  let current = owner
  const dispose = registerImagePreviewIpc(() => current as unknown as BrowserWindow)
  const event = eventFor(owner)
  const open = (id: unknown, sender = event) => native.handlers.get(DESKTOP_IPC_CHANNELS.windowOpenImagePreview)!(sender, id)
  const close = (id: unknown, sender = event) => native.handlers.get(DESKTOP_IPC_CHANNELS.windowCloseImagePreview)!(sender, id)
  const child = () => native.create.mock.results.at(-1)!.value!
  function switchOwner(next: typeof owner) {
    current = next
  }
  return { owner, event, open, close, child, dispose, switchOwner }
}

beforeEach(() => {
  native.platform.id = 'win32'
  native.app.isPackaged = true
  native.handlers.clear()
  native.create.mockReset().mockImplementation(() => new Preview())
})
afterEach(() => {
  vi.useRealTimers()
})

describe('windows native image preview', () => {
  it('covers the parent client area in DIPs across moves, maximization and display scale changes', async () => {
    const f = setup()
    const id = randomUUID()
    const opened = f.open(id)
    let settled = false
    void opened.then(() => {
      settled = true
    })
    const child = f.child()
    const options = native.create.mock.calls[0]![0]
    expect(options).toMatchObject({ ...f.owner.getContentBounds(), parent: f.owner, frame: false, thickFrame: false, modal: true, movable: true, roundedCorners: false, fullscreenable: false, show: false, skipTaskbar: true })
    expect(options.backgroundColor).toBe('#17181b')
    expect(options.webPreferences).toMatchObject({ session: f.owner.webContents.session, nodeIntegration: false, webviewTag: false, contextIsolation: true, sandbox: true, devTools: false, webSecurity: true, disableHtmlFullscreenWindowResize: true })
    expect(options.webPreferences?.preload).toBeUndefined()
    expect(child.removeMenu).toHaveBeenCalledOnce()
    expect(child.loadURL).toHaveBeenCalledExactlyOnceWith(`lexora-app://renderer/image-preview.html#${id}`)
    expect(child.show).not.toHaveBeenCalled()
    child.load.resolve()
    await Promise.resolve()
    expect(child.show).toHaveBeenCalledOnce()
    for (const [index, event] of ['move', 'resize', 'maximize', 'display-metrics-changed', 'unmaximize'].entries()) {
      const bounds = { x: -1536 + index, y: 20, width: 1440 - index, height: 860 }
      f.owner.getContentBounds.mockReturnValue(bounds)
      if (event === 'display-metrics-changed')
        screen.emit(event)
      else f.owner.emit(event)
      expect(child.setContentBounds).toHaveBeenLastCalledWith(bounds)
    }
    expect(settled).toBe(false)
    await f.close(id)
    await opened
    expect(child.destroyed).toBe(true)
    expect(f.owner.focus).toHaveBeenCalledOnce()
    expect(f.owner.listenerCount('resize')).toBe(0)
    expect(screen.listenerCount('display-metrics-changed')).toBe(0)
    expect(f.owner.webContents.listenerCount('did-start-navigation')).toBe(0)
    await f.close(id)
    expect(f.owner.focus).toHaveBeenCalledOnce()
    f.dispose()
    expect(native.handlers.size).toBe(0)
  })

  it('keeps previews from different owner windows open independently', async () => {
    const f = setup()
    const first = f.open(randomUUID())
    const mainPreview = f.child()
    const other = ownerWindow()
    f.switchOwner(other)
    const id = randomUUID()
    const second = f.open(id, eventFor(other))
    const otherPreview = f.child()
    await f.close(id, eventFor(other))
    await second
    expect(otherPreview.destroyed).toBe(true)
    expect(mainPreview.destroyed).toBe(false)
    f.dispose()
    await first
    expect(mainPreview.destroyed).toBe(true)
  })

  it('admits only the trusted owner document/main frame and UUIDv4 session, denying stale or foreign closes', async () => {
    const f = setup()
    const id = randomUUID()
    const other = ownerWindow()
    for (const action of [f.open, f.close]) {
      for (const invalid of [null, '../index.html', { id }, 'ffffffff-ffff-1fff-bfff-ffffffffffff'])
        await expect(action(invalid)).rejects.toThrow()
      await expect(action(id, eventFor(other))).rejects.toThrow('Untrusted')
      await expect(action(id, { ...f.event, senderFrame: {} } as IpcMainInvokeEvent)).rejects.toThrow('Untrusted')
      for (const invalid of ['lexora-app://renderer/image-preview.html', 'https://example.test/', 'lexora-app://renderer/index.html?other']) {
        f.owner.webContents.mainFrame.url = invalid
        await expect(action(id)).rejects.toThrow('Untrusted')
      }
      f.owner.webContents.mainFrame.url = productUrl
      f.owner.webContents.mainFrame.detached = true
      await expect(action(id)).rejects.toThrow('Untrusted')
      f.owner.webContents.mainFrame.detached = false
    }
    expect(native.create).not.toHaveBeenCalled()
    const opened = f.open(id)
    await expect(f.open(id)).rejects.toThrow('already open')
    await expect(f.open(randomUUID())).rejects.toThrow('already open')
    await f.close(randomUUID())
    f.switchOwner(other)
    await f.close(id, eventFor(other))
    expect(native.create).toHaveBeenCalledTimes(1)
    expect(f.child().destroyed).toBe(false)
    f.dispose()
    await opened
    expect(f.child().destroyed).toBe(true)
    expect(f.owner.focus).not.toHaveBeenCalled()
  })

  it.each(['hide', 'close', 'closed', 'render-process-gone', 'destroyed', 'navigation'])('releases an in-flight load on owner %s without resurrecting the child', async (reason) => {
    const f = setup()
    const opened = f.open(randomUUID())
    const child = f.child()
    if (reason === 'navigation') {
      f.owner.webContents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
      f.owner.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
      expect(child.destroyed).toBe(false)
      f.owner.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    }
    else if (reason === 'render-process-gone' || reason === 'destroyed') {
      f.owner.webContents.emit(reason)
    }
    else {
      f.owner.emit(reason)
    }
    await opened
    child.load.resolve()
    await Promise.resolve()
    expect(child.destroyed).toBe(true)
    expect(child.show).not.toHaveBeenCalled()
    expect(f.owner.focus).not.toHaveBeenCalled()
    f.dispose()
  })

  it.each(['load', 'http', 'timeout', 'crash', 'show'])('destroys the modal, rejects the open and admits a fresh preview after %s failure', async (reason) => {
    vi.useFakeTimers()
    const f = setup()
    const id = randomUUID()
    const opened = f.open(id)
    const failure = expect(opened).rejects.toThrow('Image preview unavailable')
    const child = f.child()
    if (reason === 'http') {
      child.webContents.emit('did-navigate', {}, `lexora-app://renderer/image-preview.html#${id}`, 404)
    }
    else if (reason === 'timeout') {
      await vi.advanceTimersByTimeAsync(15000)
    }
    else if (reason === 'crash') {
      child.webContents.emit('render-process-gone')
    }
    else if (reason === 'show') {
      child.show.mockImplementation(() => {
        throw new Error('cannot show')
      })
      child.load.resolve()
    }
    else {
      child.load.reject(new Error('load failed'))
    }
    await failure
    expect(child.destroyed).toBe(true)
    expect(f.owner.focus).toHaveBeenCalledOnce()
    const next = f.open(randomUUID())
    f.child().destroy()
    await next
    f.dispose()
  })

  it('loads the dev renderer origin with no popup, frame navigation, redirect or alternate document', async () => {
    native.app.isPackaged = false
    vi.stubEnv('ELECTRON_RENDERER_URL', 'http://127.0.0.1:1420/')
    const f = setup('http://127.0.0.1:1420/#/tasks')
    const id = randomUUID()
    const opened = f.open(id)
    const child = f.child()
    expect(child.loadURL).toHaveBeenCalledExactlyOnceWith(`http://127.0.0.1:1420/image-preview.html#${id}`)
    expect(child.webContents.setWindowOpenHandler.mock.calls[0]![0]({ url: 'https://example.test' })).toEqual({ action: 'deny' })
    for (const event of ['will-frame-navigate', 'will-redirect']) {
      const preventDefault = vi.fn()
      child.webContents.emit(event, { preventDefault, url: 'https://example.test/' })
      expect(preventDefault).toHaveBeenCalledOnce()
    }
    child.webContents.emit('did-navigate-in-page', {}, 'http://127.0.0.1:1420/index.html', true)
    await expect(opened).rejects.toThrow()
    expect(child.destroyed).toBe(true)
    f.dispose()
  })

  it.each(['linux', 'darwin'])('does not register the native preview IPC on %s', (platform) => {
    native.platform.id = platform
    registerImagePreviewIpc(() => null)()
    expect(native.handlers.size).toBe(0)
  })
})

it('keeps image preference handlers and preview commands on distinct IPC channels at desktop startup', () => {
  const channels = [...Object.values(IMAGE_IPC), ...Object.values(DESKTOP_IPC_CHANNELS)]
  expect(new Set(channels).size).toBe(channels.length)
})
