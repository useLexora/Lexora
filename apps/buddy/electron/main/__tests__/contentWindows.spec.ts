import type { BrowserWindow, HandlerDetails, WindowOpenHandlerResponse } from 'electron'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { DESKTOP_IPC_CHANNELS } from '../../shared/desktopApi'
import { contextWindowsOf, setContentWindowFrameNavigationPolicy } from '../contentWindowRegistry'
import { installContentWindows } from '../contentWindows'

const workArea = { x: 0, y: 0, width: 1920, height: 1080 }
class PreviewWindow extends EventEmitter {
  static created: PreviewWindow[] = []
  static getAllWindows() { return PreviewWindow.created }
  readonly webContents = Object.assign(new EventEmitter(), { setZoomFactor: vi.fn(), setWindowOpenHandler: vi.fn() })
  readonly setPosition = vi.fn()
  readonly setIgnoreMouseEvents = vi.fn()
  visible = false
  destroyed = false

  constructor() {
    super()
    PreviewWindow.created.push(this)
  }

  removeMenu() {}
  showInactive() { this.visible = true }
  hide() { this.visible = false }
  isVisible() { return this.visible }
  isDestroyed() { return this.destroyed }
  destroy() {
    this.destroyed = true
    this.emit('closed')
  }
}
vi.mock('electron', () => ({
  get BrowserWindow() { return PreviewWindow },
  app: { commandLine: { getSwitchValue: () => 'x11' } },
  screen: { getAllDisplays: () => [{ workArea }], getDisplayMatching: () => ({ workArea }), getDisplayNearestPoint: () => ({ workArea }) },
  shell: { openExternal: vi.fn() },
}))

function fixture() {
  const document = 'lexora-app://renderer/index.html'
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame: { url: `${document}#/tasks` },
    getZoomFactor: () => 1.25,
    ipc: { handle: vi.fn() },
    setWindowOpenHandler: vi.fn<(callback: (details: HandlerDetails) => WindowOpenHandlerResponse) => void>(),
  })
  const bounds = { x: 0, y: 0, width: 900, height: 600 }
  const owner = Object.assign(new EventEmitter(), {
    webContents,
    getBounds: () => bounds,
    getContentBounds: () => bounds,
    getTitle: () => 'Workbench',
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => true,
    isFocused: () => true,
    isAlwaysOnTop: () => false,
  })
  installContentWindows(owner as unknown as BrowserWindow, document, () => false)
  onTestFinished(() => {
    owner.emit('closed')
  })
  const event = { sender: webContents, senderFrame: webContents.mainFrame }
  const channels = new Map(webContents.ipc.handle.mock.calls.map(([channel, handler]) => [channel, handler]))
  const reserve = channels.get(DESKTOP_IPC_CHANNELS.contentWindowReserve)!
  const focus = channels.get(DESKTOP_IPC_CHANNELS.contentWindowFocus)!
  const handler = webContents.setWindowOpenHandler.mock.calls[0]![0]
  const open = (name: string, details: Partial<HandlerDetails> = {}) => handler({
    url: 'about:blank',
    features: '',
    frameName: name,
    disposition: 'foreground-tab',
    referrer: { url: '', policy: 'default' },
    ...details,
  })
  const begin = () => channels.get(DESKTOP_IPC_CHANNELS.contentWindowBeginDragPreview)!(event, { width: 720, height: 540, grabX: 100, grabY: 12 }, 'task') as { ticket: string, previewName: string }
  const update = (ticket: string, point: { x: number, y: number } | null, docked = false) => channels.get(DESKTOP_IPC_CHANNELS.contentWindowUpdateDragPreview)!(event, ticket, point, docked)
  const end = (ticket: string, point?: { x: number, y: number }) => channels.get(DESKTOP_IPC_CHANNELS.contentWindowEndDragPreview)!(event, ticket, point)
  return { owner, event, webContents, open, reserve, focus, channels, begin, update, end }
}

afterEach(() => {
  PreviewWindow.created.length = 0
  vi.useRealTimers()
})

describe('workbench content window admission', () => {
  it('only reserves and focuses for the owner WebContents, exact document and main frame', () => {
    const f = fixture()
    for (const event of [{ ...f.event, sender: {} }, { ...f.event, senderFrame: { ...f.event.senderFrame } }, { ...f.event, senderFrame: null }]) {
      expect(() => f.reserve(event, 'task')).toThrow('Untrusted')
      expect(() => f.focus(event, 'main')).toThrow('Untrusted')
      for (const channel of [DESKTOP_IPC_CHANNELS.contentWindowRelease, DESKTOP_IPC_CHANNELS.contentWindowGetState, DESKTOP_IPC_CHANNELS.contentWindowMinimize, DESKTOP_IPC_CHANNELS.contentWindowToggleMaximize, DESKTOP_IPC_CHANNELS.contentWindowSupportsDragPlacement, DESKTOP_IPC_CHANNELS.contentWindowBeginDragPreview, DESKTOP_IPC_CHANNELS.contentWindowWaitForCursorDragPreview, DESKTOP_IPC_CHANNELS.contentWindowAttachDragWindow, DESKTOP_IPC_CHANNELS.contentWindowUpdateDragPreview, DESKTOP_IPC_CHANNELS.contentWindowEndDragPreview])
        expect(() => f.channels.get(channel)!(event)).toThrow('Untrusted')
    }
    for (const name of ['main', 'unreserved', f.reserve(f.event, 'task')])
      expect(() => f.channels.get(DESKTOP_IPC_CHANNELS.contentWindowRelease)!(f.event, name)).toThrow('not available')
    f.webContents.mainFrame.url = 'about:blank'
    expect(() => f.reserve(f.event, 'context')).toThrow('Untrusted')
    expect(() => f.focus(f.event, 'main')).toThrow('Untrusted')
  })

  it('binds each ticket to its document and consumes it even when the request is invalid', () => {
    vi.useFakeTimers()
    const a = fixture()
    const b = fixture()
    const ticket = () => a.reserve(a.event, 'task') as string
    const name = ticket()
    expect(b.open(name).action).toBe('deny')
    expect(a.open(name).action).toBe('allow')
    expect(a.open(name).action).toBe('deny')
    for (const params of [{ features: 'width=400' }, { url: 'https://example.invalid/' }, { url: 'data:text/plain,blank' }, { disposition: 'background-tab' as const }]) {
      const invalid = ticket()
      expect(a.open(invalid, params).action).toBe('deny')
      expect(a.open(invalid).action).toBe('deny')
    }
    const expired = ticket()
    vi.advanceTimersByTime(5100)
    expect(a.open(expired).action).toBe('deny')
    const reloaded = ticket()
    a.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    expect(a.open(reloaded).action).toBe('deny')
    const crashed = ticket()
    a.webContents.emit('render-process-gone')
    expect(a.open(crashed).action).toBe('deny')
    expect(a.open('task').action).toBe('deny')
  })

  it('admits one isolated preview for this frame and keeps it outside the content-window registry', () => {
    const f = fixture()
    const { ticket, previewName } = f.begin()
    expect(PreviewWindow.created).toHaveLength(0)
    expect(fixture().open(previewName).action).toBe('deny')
    const admitted = f.open(previewName)
    expect(admitted.action).toBe('allow')
    expect(f.open(previewName).action).toBe('deny')
    expect(admitted.overrideBrowserWindowOptions).toMatchObject({
      width: 525,
      height: 350,
      useContentSize: true,
      frame: false,
      focusable: false,
      resizable: false,
      skipTaskbar: true,
      show: false,
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true, webviewTag: false, zoomFactor: 1.25 },
    })
    admitted.createWindow!({})
    const win = PreviewWindow.created[0]!
    expect(win.webContents.setWindowOpenHandler.mock.calls[0]![0]()).toEqual({ action: 'deny' })
    for (const name of ['will-frame-navigate', 'will-redirect', 'will-attach-webview']) {
      const preventDefault = vi.fn()
      win.webContents.emit(name, { preventDefault })
      expect(preventDefault).toHaveBeenCalledOnce()
    }
    expect(win.setIgnoreMouseEvents).toHaveBeenCalledWith(true)
    expect(win.webContents.setZoomFactor).toHaveBeenCalledWith(1.25)
    expect(() => f.focus(f.event, previewName)).toThrow('not available')
    expect(() => f.channels.get(DESKTOP_IPC_CHANNELS.contentWindowRelease)!(f.event, previewName)).toThrow('not available')
    const point = { x: 1000, y: 620 }
    f.update('stale', point)
    win.emit('ready-to-show')
    expect(win.visible).toBe(false)
    f.update(ticket, point)
    expect(win.setPosition).toHaveBeenCalledWith(Math.round(point.x - 118 * 1.25), Math.round(point.y - 18 * 1.25))
    expect(win.visible).toBe(true)
    f.update(ticket, point, true)
    expect(win.visible).toBe(false)
    f.update(ticket, point)
    f.update(ticket, null)
    expect(win.visible).toBe(false)
    f.update(ticket, point)
    expect(f.end(ticket, point)).toMatchObject({ width: 720, height: 540 })
    expect(win.destroyed).toBe(true)
  })

  it('consumes invalid preview requests and cannot create an admitted window after cancellation', () => {
    const f = fixture()
    for (const details of [{ url: 'https://example.invalid' }, { features: 'width=400' }, { disposition: 'background-tab' as const }]) {
      const { previewName, ticket } = f.begin()
      expect(f.open(previewName, details).action).toBe('deny')
      expect(f.open(previewName).action).toBe('deny')
      f.end(ticket)
    }
    const cancelled = f.begin()
    const admitted = f.open(cancelled.previewName)
    f.end(cancelled.ticket)
    expect(() => admitted.createWindow!({})).toThrow('no longer available')
    expect(PreviewWindow.created).toHaveLength(0)
    const late = f.begin()
    f.update(late.ticket, { x: 1000, y: 620 })
    f.update(late.ticket, null)
    f.open(late.previewName).createWindow!({})
    const win = PreviewWindow.created[0]!
    expect(win.visible).toBe(false)
    f.webContents.emit('render-process-gone')
    expect(win.destroyed).toBe(true)
    expect(f.end(late.ticket)).toBeNull()
  })

  it('destroys an opened preview and revokes the name on source/owner loss or timeout', () => {
    vi.useFakeTimers()
    const f = fixture()
    for (const terminate of [
      () => f.owner.emit('blur'),
      () => f.webContents.emit('before-input-event', {}, { type: 'keyDown', key: 'Escape' }),
      () => f.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }),
      () => vi.advanceTimersByTime(120_000),
      () => f.webContents.emit('destroyed'),
    ]) {
      const { previewName, ticket } = f.begin()
      f.update(ticket, { x: 1000, y: 620 })
      f.open(previewName).createWindow!({})
      const win = PreviewWindow.created.at(-1)!
      expect(win.visible).toBe(true)
      terminate()
      expect(win.destroyed).toBe(true)
      expect(f.open(previewName).action).toBe('deny')
      expect(f.end(ticket)).toBeNull()
    }
  })

  it('lets only registered context windows load registered extension view frames', () => {
    const f = fixture()
    const view = 'lexora-extension://token/__view.html'
    onTestFinished(setContentWindowFrameNavigationPolicy(url => url === view))
    f.open(f.reserve(f.event, 'context') as string).createWindow!({})
    const context = PreviewWindow.created.at(-1)!
    f.open(f.reserve(f.event, 'task') as string).createWindow!({})
    const task = PreviewWindow.created.at(-1)!
    const navigate = (win: PreviewWindow, params: { isMainFrame: boolean, url: string }) => {
      const preventDefault = vi.fn()
      win.webContents.emit('will-frame-navigate', { preventDefault, ...params })
      return preventDefault
    }
    expect(navigate(context, { isMainFrame: false, url: view })).not.toHaveBeenCalled()
    for (const params of [{ isMainFrame: true, url: view }, { isMainFrame: false, url: 'lexora-extension://other/__view.html' }, { isMainFrame: false, url: 'https://example.invalid/' }])
      expect(navigate(context, params)).toHaveBeenCalledOnce()
    expect(navigate(task, { isMainFrame: false, url: view })).toHaveBeenCalledOnce()
    for (const name of ['will-redirect', 'will-attach-webview']) {
      const preventDefault = vi.fn()
      context.webContents.emit(name, { preventDefault })
      expect(preventDefault).toHaveBeenCalledOnce()
    }
    expect(context.webContents.setWindowOpenHandler.mock.calls[0]![0]()).toEqual({ action: 'deny' })
    expect(contextWindowsOf(f.owner as unknown as BrowserWindow)).toEqual([context])
    context.destroy()
    expect(contextWindowsOf(f.owner as unknown as BrowserWindow)).toEqual([])
  })

  it('rejects malformed placement and falls back to visible bounds after display changes', () => {
    const f = fixture()
    for (const placement of [{ x: 1, width: 800, height: 600 }, { width: 1e12, height: 1 }, { width: 400.5, height: 2 }, { width: 600, height: 400, alwaysOnTop: true }])
      expect(() => f.reserve(f.event, 'task', placement)).toThrow()
    const options = (placement: unknown) => f.open(f.reserve(f.event, 'context', placement)).overrideBrowserWindowOptions
    expect(options({ x: 5600, y: 800, width: 900, height: 620 })).toMatchObject({ width: 900, height: 620 })
    expect(options({ x: 5600, y: 800, width: 900, height: 620 })).not.toHaveProperty('x')
    expect(options({ x: 800, y: 700, width: 1400, height: 700 })).toMatchObject({ x: 520, y: 380, width: 1400, height: 700 })
    expect(options({ width: 4000, height: 2500 })).toMatchObject({ width: workArea.width, height: workArea.height })
    expect(options({ width: 800, height: 600 })).toMatchObject({ frame: false })
  })
})
