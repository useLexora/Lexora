import type { BrowserWindow } from 'electron'
import type { ContentWindowDragSession } from '../../shared/desktopApi'
import { EventEmitter } from 'node:events'
import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DESKTOP_IPC_CHANNELS as channels } from '../../shared/desktopApi'
import { installContentWindowDragPreview, isWindowInDragPreview } from '../contentWindowDragPreview'
import { observeContentWindowPlacement, supportsWindowPosition } from '../contentWindowPlacement'

let extraWindows: BrowserWindow[] = []
const workArea = { x: -100, y: 0, width: 1100, height: 800 }
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => extraWindows },
  app: { commandLine: { getSwitchValue: () => 'x11' } },
  screen: { getAllDisplays: () => [{ workArea }], getDisplayNearestPoint: () => ({ workArea }) },
}))

function fixture() {
  const window = (x: number, focused = false) => Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => true,
    isFocused: () => focused,
    isFullScreen: () => false,
    isMaximized: (): boolean => false,
    unmaximize: vi.fn(),
    maximize: vi.fn(),
    isAlwaysOnTop: (): boolean => false,
    getNormalBounds: () => ({ x, y: 0, width: 500, height: 370 }),
    setBounds: vi.fn(),
    setPosition: vi.fn(),
    setIgnoreMouseEvents: vi.fn(),
    setAlwaysOnTop: vi.fn(),
    setOpacity: vi.fn(),
    setShape: vi.fn(),
    moveTop: vi.fn(),
    showInactive: vi.fn(),
    show: vi.fn(),
    hide: vi.fn(),
    focus: vi.fn(),
    getBounds: () => ({ x, y: 0, width: 420, height: 350 }),
    getContentBounds: () => ({ x, y: 20, width: 420, height: 330 }),
    webContents: Object.assign(new EventEmitter(), { getZoomFactor: () => 1.25, ipc: { handle: vi.fn() } }),
  })
  const a = window(-100, true)
  const b = window(260)
  const event = { senderFrame: {} }
  const { dispose, takePreview } = installContentWindowDragPreview(a as unknown as BrowserWindow, (e) => {
    if (e.senderFrame !== event.senderFrame)
      throw new Error('Untrusted')
    return e.senderFrame
  }, () => [['main', a as unknown as BrowserWindow], ['child', b as unknown as BrowserWindow]])
  const handlers = new Map(a.webContents.ipc.handle.mock.calls.map(([channel, handler]) => [channel, handler]))
  const begin = (geometry: unknown = { width: 520, height: 380, grabX: 40, grabY: 10 }, kind: unknown = null) => handlers.get(channels.contentWindowBeginDragPreview)(event, geometry, kind) as ContentWindowDragSession | null
  const attach = (ticket: string, name: unknown, point: unknown, sender = event) => handlers.get(channels.contentWindowAttachDragWindow)(sender, ticket, name, point)
  const update = (ticket: string, point: unknown, docked = false, dockTargetName?: string, sender = event) => handlers.get(channels.contentWindowUpdateDragPreview)(sender, ticket, point, docked, dockTargetName)
  const end = (ticket: string, point?: unknown, name?: string, commit = false) => handlers.get(channels.contentWindowEndDragPreview)(event, ticket, point, name, commit)
  return { begin, attach, update, end, a, b, event, dispose, takePreview }
}

beforeEach(() => {
  extraWindows = []
  vi.useFakeTimers()
})
afterEach(() => vi.useRealTimers())

describe('content drag placement capability', () => {
  it('admits Windows, macOS, and identifiable X11 backends but not native Wayland or unknown/headless backends', () => {
    const wayland = { DISPLAY: ':1', WAYLAND_DISPLAY: 'wayland-1', XDG_SESSION_TYPE: 'wayland' }
    expect(supportsWindowPosition('darwin', '', {})).toBe(true)
    expect(supportsWindowPosition('win32', '', {})).toBe(true)
    expect(supportsWindowPosition('linux', 'x11', wayland)).toBe(true)
    expect(supportsWindowPosition('linux', '', { DISPLAY: ':1' })).toBe(true)
    for (const ozone of ['', 'auto', 'wayland', 'headless'])
      expect(supportsWindowPosition('linux', ozone, wayland)).toBe(false)
    expect(supportsWindowPosition('linux', '', {})).toBe(false)
    expect(supportsWindowPosition('linux', 'auto', { DISPLAY: ':1', WAYLAND_SOCKET: '3' })).toBe(false)
    expect(supportsWindowPosition('linux', 'headless', { DISPLAY: ':1' })).toBe(false)
    expect(supportsWindowPosition('freebsd', '', {})).toBe(false)
  })
})

describe('content drag preview tickets', () => {
  it('only the active task gesture reserves a preview, independently of the final window geometry', () => {
    const f = fixture()
    const s = f.begin(undefined, 'task')!
    expect(s.hosts.map(h => [h.name, h.contentBounds.y, h.zoomFactor])).toEqual([['main', 20, 1.25], ['child', 20, 1.25]])
    expect(s.previewName).toEqual(expect.any(String))
    expect(f.begin()).toBeNull()
    expect(fixture().begin()).toBeNull()
    expect(f.attach(s.ticket, 'child', { x: 700, y: 500 })).toBe(false)
    expect(() => f.update(s.ticket, null, false, undefined, { senderFrame: {} })).toThrow('Untrusted')
    expect(f.end(s.ticket, { x: 999, y: 760 })).toEqual({ x: 480, y: 420, width: 520, height: 380 })
    const next = f.begin()!
    expect(next).not.toHaveProperty('previewName')
    expect(f.takePreview(s.previewName!)).toBeUndefined()
    expect(f.end(s.ticket)).toBeNull()
    expect(f.end(next.ticket, { x: 999, y: 760 })).not.toBeNull()
  })

  it('clears a host that became always-on-top while the preview was active', () => {
    const f = fixture()
    const s = f.begin(undefined, 'task')!
    f.a.isAlwaysOnTop = () => true
    expect(f.end(s.ticket)).toBeNull()
    expect(f.a.setAlwaysOnTop).toHaveBeenLastCalledWith(false)
  })

  it('keeps a host that was already always-on-top when the preview started', () => {
    const f = fixture()
    f.a.isAlwaysOnTop = () => true
    const s = f.begin(undefined, 'task')!
    expect(f.end(s.ticket)).toBeNull()
    expect(f.a.setAlwaysOnTop).not.toHaveBeenCalled()
  })

  it('moves only the reusable task window at its original grab point, retaining its size and position on a non-target release', () => {
    const f = fixture()
    f.a.isFocused = () => false
    f.b.isFocused = () => true
    const point = { x: 490, y: 125 }
    const card = f.begin(undefined, 'task')!
    expect(f.attach(card.ticket, 'child', point)).toBe(false)
    f.end(card.ticket)
    const s = f.begin({ width: 420, height: 280, grabX: 20, grabY: 18, windowAnchor: { name: 'child', point: { x: 340, y: 40 } } }, 'task-window')!
    expect(s.previewName).toBeUndefined()
    expect(f.attach(s.ticket, 'child', point)).toBe(true)
    expect(f.b.setBounds).toHaveBeenLastCalledWith({ x: 410, y: 85, width: 420, height: 350 })
    f.update(s.ticket, null, true, 'main')
    f.update(s.ticket, { x: 200, y: 120 })
    expect(f.b.setPosition).toHaveBeenLastCalledWith(120, 80)
    expect(f.end(s.ticket, { x: 210, y: 130 }, undefined, true)).toEqual({ x: 130, y: 90, width: 420, height: 350 })
    expect(f.b.setPosition).toHaveBeenLastCalledWith(130, 90)
    expect(f.a.focus).not.toHaveBeenCalled()
    expect(f.b.setBounds).toHaveBeenCalledTimes(1)
  })

  it('publishes the native placement after the drag guard clears even if the window stopped moving before release', () => {
    const f = fixture()
    f.a.isFocused = () => false
    f.b.isFocused = () => true
    const win = f.b as unknown as BrowserWindow
    const publish = vi.fn()
    observeContentWindowPlacement(win, 'child', (change) => {
      if (!isWindowInDragPreview(win))
        publish(change)
    })
    const s = f.begin({ width: 420, height: 280, grabX: 20, grabY: 18, windowAnchor: { name: 'child', point: { x: 340, y: 40 } } }, 'task-window')!
    const point = { x: 490, y: 125 }
    expect(f.attach(s.ticket, 'child', point)).toBe(true)
    const bounds = { x: 410, y: 85, width: 420, height: 350 }
    f.b.getNormalBounds = () => bounds
    f.b.emit('move')
    vi.advanceTimersByTime(500)
    expect(publish).not.toHaveBeenCalled()
    expect(f.end(s.ticket, point, undefined, true)).toEqual(bounds)
    expect(publish.mock.calls).toEqual([[{ name: 'child', bounds }]])
  })

  it('restores both normal bounds and maximization after Escape or renderer loss, but not a normal reposition', () => {
    const f = fixture()
    f.a.isFocused = () => false
    f.b.isFocused = () => true
    f.b.isMaximized = () => true
    const point = { x: 790, y: 425 }
    const start = () => {
      const s = f.begin({ width: 420, height: 280, grabX: 20, grabY: 18, windowAnchor: { name: 'child', point: { x: 340, y: 40 } } }, 'task-window')!
      expect(f.attach(s.ticket, 'child', point)).toBe(true)
      return s
    }
    for (const cancel of [() => f.b.webContents.emit('render-process-gone'), () => f.b.webContents.emit('before-input-event', {}, { type: 'keyDown', key: 'Escape' })]) {
      const first = start()
      f.update(first.ticket, null, true, 'main')
      cancel()
      expect(f.b.setBounds).toHaveBeenLastCalledWith(f.b.getNormalBounds())
      expect(f.b.maximize).toHaveBeenCalledOnce()
      f.b.maximize.mockClear()
      expect(f.end(first.ticket, point, undefined, true)).toBeNull()
    }
    const next = start()
    expect(f.end(next.ticket, point, undefined, true)).toMatchObject({ width: 500, height: 370 })
    expect(f.b.unmaximize).toHaveBeenCalledTimes(3)
    expect(f.b.maximize).not.toHaveBeenCalled()
  })

  it('does not accept bitmap payloads or arbitrary window kinds', () => {
    const f = fixture()
    for (const input of ['context', {}, { kind: 'task', width: 420, pixels: new Uint8Array(4) }])
      expect(f.begin(undefined, input)).toBeNull()
  })

  it('attaches compact preview bounds, hides detached previews on dock, raises dock target for self-drag, and expands/restores on commit or cancel', () => {
    const f = fixture()
    const s1 = f.begin({ width: 360, height: 240, grabX: 100, grabY: 18, commitWidth: 600, commitHeight: 500, commitGrabX: 150, commitGrabY: 18 }, null)!
    expect(f.attach(s1.ticket, 'main', { x: 780, y: 410 })).toBe(false)
    expect(f.attach(s1.ticket, 'child', { x: 780, y: 410 })).toBe(true)
    expect(f.b.setBounds).toHaveBeenCalledWith({ x: 640, y: 392, width: 360, height: 240 })
    expect(f.b.setIgnoreMouseEvents).toHaveBeenCalledWith(true)
    expect(f.b.setAlwaysOnTop).toHaveBeenCalledWith(true)
    f.update(s1.ticket, null, true, 'main')
    expect(f.b.hide).toHaveBeenCalled()
    expect(f.end(s1.ticket, { x: 780, y: 410 }, undefined, true)).toEqual({ x: 400, y: 300, width: 600, height: 500 })
    expect(f.b.setBounds).toHaveBeenLastCalledWith({ x: 400, y: 300, width: 600, height: 500 })
    expect(f.b.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false)
    expect(f.b.setAlwaysOnTop).toHaveBeenLastCalledWith(false)
    expect(f.b.focus).toHaveBeenCalled()

    f.a.isFocused = () => false
    f.b.isFocused = () => true
    f.b.setBounds.mockClear()
    f.a.moveTop.mockClear()
    f.b.moveTop.mockClear()
    const s2 = f.begin({ width: 360, height: 240, grabX: 100, grabY: 18 }, null)!
    expect(f.attach(s2.ticket, 'child', { x: 780, y: 410 })).toBe(true)
    expect(f.b.setBounds).toHaveBeenLastCalledWith({ x: 640, y: 392, width: 360, height: 240 })
    f.update(s2.ticket, null, true, 'main')
    if (process.platform === 'linux')
      expect(f.b.setShape).toHaveBeenLastCalledWith([{ x: 0, y: 0, width: 1, height: 1 }])
    else
      expect(f.b.setOpacity).toHaveBeenLastCalledWith(0)
    expect(f.a.moveTop).toHaveBeenCalledTimes(1)
    f.update(s2.ticket, { x: 790, y: 420 }, false)
    if (process.platform === 'linux')
      expect(f.b.setShape).toHaveBeenLastCalledWith([])
    else
      expect(f.b.setOpacity).toHaveBeenLastCalledWith(1)
    expect(f.b.moveTop).toHaveBeenCalledTimes(1)
    expect(f.end(s2.ticket)).toBeNull()
    expect(f.b.setBounds).toHaveBeenLastCalledWith({ x: 260, y: 0, width: 420, height: 350 })
    expect(f.a.setBounds).not.toHaveBeenCalled()

    f.b.setBounds.mockClear()
    const s3 = f.begin({ width: 360, height: 240, grabX: 100, grabY: 18 }, null)!
    expect(f.attach(s3.ticket, 'child', { x: 780, y: 410 })).toBe(true)
    expect(f.end(s3.ticket, { x: 780, y: 410 }, undefined, true)).toEqual({ x: 580, y: 392, width: 420, height: 350 })
    expect(f.b.setBounds).toHaveBeenLastCalledWith({ x: 580, y: 392, width: 420, height: 350 })
  })

  it('rejects stale, overlapping, nonclient or unknown host placement, and admits unique client area targets', () => {
    const f = fixture()
    for (const [point, name] of [
      [{ x: -50, y: 100 }, undefined],
      [{ x: -50, y: 100 }, 'child'],
      [{ x: 270, y: 100 }, 'child'],
      [{ x: 350, y: 10 }, 'child'],
      [{ x: 800, y: 450 }, 'other-owner'],
      [{ x: 30000, y: 450 }, undefined],
    ] as const)
      expect(f.end(f.begin()!.ticket, point, name)).toBeNull()
    expect(f.end(f.begin()!.ticket, { x: 270, y: 100 }, 'main')).not.toBeNull()
    f.b.isAlwaysOnTop = () => true
    expect(f.end(f.begin()!.ticket, { x: 270, y: 100 }, 'child')).not.toBeNull()
    expect(f.end(f.begin()!.ticket, { x: 480, y: 160 }, 'child')).toEqual({ x: 440, y: 150, width: 520, height: 380 })
    const { ticket } = f.begin()!
    f.b.getBounds = () => ({ x: 700, y: 0, width: 300, height: 350 })
    expect(f.end(ticket, { x: 480, y: 160 }, 'child')).toBeNull()
  })

  it('does not detach a task over a newly visible, unregistered Lexora window', () => {
    const f = fixture()
    const s = f.begin(undefined, 'task')!
    const blocker = fixture().b
    blocker.getBounds = () => ({ x: 700, y: 400, width: 200, height: 200 })
    extraWindows = [blocker as unknown as BrowserWindow]
    expect(f.end(s.ticket, { x: 750, y: 450 })).toBeNull()
  })

  it('refuses malformed geometry or nonfocused sources; escape, source loss, timeout and owner disposal invalidate the ticket', () => {
    const f = fixture()
    expect(() => f.begin({ width: 20, height: 300, grabX: 21, grabY: 10 })).toThrow()
    f.a.isFocused = () => false
    expect(f.begin()).toBeNull()
    f.a.isFocused = () => true
    for (const terminate of [() => f.a.webContents.emit('before-input-event', {}, { type: 'keyDown', key: 'Escape' }), () => f.a.emit('blur'), () => f.a.emit('closed'), () => vi.advanceTimersByTime(120_000), f.dispose]) {
      const { ticket, previewName } = f.begin(undefined, 'task')!
      terminate()
      expect(f.takePreview(previewName!)).toBeUndefined()
      expect(f.end(ticket, { x: 900, y: 400 })).toBeNull()
    }
    const { ticket, previewName } = f.begin(undefined, 'task')!
    expect(() => f.end(ticket, { x: Infinity, y: 4 })).toThrow()
    expect(f.takePreview(previewName!)).toBeUndefined()
  })
})
