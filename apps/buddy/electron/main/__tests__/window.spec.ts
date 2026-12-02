import type { ThemePreview } from '../../../shared/theme/themeApi'
import type { DesktopEnvironment } from '../app/typing'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { describe, expect, it, vi } from 'vitest'
import { ThemeService } from '../../../platform/themes/ThemeService'
import { fallbackTheme } from '../../../shared/theme/resolveTheme'
import { DesktopWindowHost } from '../app/DesktopWindowHost'
import { registerThemeIpc } from '../themes/registerThemeIpc'
import { createDesktopWindow } from '../window'

const electron = vi.hoisted(() => {
  class FakeBrowserWindow {
    static instances: FakeBrowserWindow[] = []

    readonly hide = vi.fn()
    readonly isFullScreen = vi.fn(() => false)
    readonly setFullScreen = vi.fn()
    readonly loadURL = vi.fn().mockResolvedValue(undefined)
    readonly maximize = vi.fn()
    readonly removeMenu = vi.fn()
    readonly setBackgroundColor = vi.fn()
    readonly setTitle = vi.fn()
    readonly setTitleBarOverlay = vi.fn()
    readonly show = vi.fn()
    readonly webContents = {
      isDestroyed: () => false,
      on: vi.fn(),
      send: vi.fn(),
      session: {
        setPermissionCheckHandler: vi.fn(),
        setPermissionRequestHandler: vi.fn(),
      },
      setWindowOpenHandler: vi.fn(),
    }

    readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    readonly options: Record<string, unknown>

    constructor(options: Record<string, unknown>) {
      this.options = options
      FakeBrowserWindow.instances.push(this)
    }

    destroy() {
      this.emit('closed')
    }

    getNormalBounds() {
      return { height: 820, width: 1_280, x: 0, y: 0 }
    }

    isDestroyed(): boolean {
      return false
    }

    isMaximized(): boolean {
      return false
    }

    on(event: string, listener: (...args: unknown[]) => void): this {
      const listeners = this.listeners.get(event) ?? []
      listeners.push(listener)
      this.listeners.set(event, listeners)
      return this
    }

    once(event: string, listener: (...args: unknown[]) => void): this {
      return this.on(event, listener)
    }

    emit(event: string, ...args: unknown[]): void {
      for (const listener of this.listeners.get(event) ?? [])
        listener(...args)
    }
  }

  return { FakeBrowserWindow }
})

vi.mock('electron', () => ({
  BrowserWindow: electron.FakeBrowserWindow,
  app: { isPackaged: true },
  ipcMain: { handle: vi.fn(), off: vi.fn(), on: vi.fn(), removeHandler: vi.fn() },
  nativeTheme: { off: vi.fn(), on: vi.fn(), shouldUseDarkColors: true, themeSource: 'system' },
  screen: { getAllDisplays: () => [] },
  session: { defaultSession: { protocol: { handle: vi.fn(), unhandle: vi.fn() } } },
  Menu: {
    buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })),
  },
  shell: {
    openExternal: vi.fn(),
  },
}))

const defaultChrome = { colors: fallbackTheme('light').colors, controls: 'custom' } as const

describe('createDesktopWindow lifecycle', () => {
  it('hides to tray on ordinary close and lets a committed quit close the window', () => {
    let isQuitting = false
    const onHidden = vi.fn()
    createDesktopWindow({
      ...defaultChrome,
      appName: 'Lexora Buddy Dev',
      iconPath: '/tmp/icon.png',
      isQuitting: () => isQuitting,
      onHidden,
      rendererUrl: null,
    })
    const window = electron.FakeBrowserWindow.instances.at(-1)!
    expect(window.options.title).toBe('Lexora Buddy Dev')
    const pageTitleUpdate = { preventDefault: vi.fn() }
    window.emit('page-title-updated', pageTitleUpdate)
    expect(pageTitleUpdate.preventDefault).toHaveBeenCalledOnce()
    expect(window.setTitle).toHaveBeenCalledWith('Lexora Buddy Dev')
    const ordinaryClose = { preventDefault: vi.fn() }

    window.emit('close', ordinaryClose)

    expect(ordinaryClose.preventDefault).toHaveBeenCalledOnce()
    expect(window.hide).toHaveBeenCalledOnce()
    expect(onHidden).toHaveBeenCalledOnce()

    isQuitting = true
    const quittingClose = { preventDefault: vi.fn() }
    window.emit('close', quittingClose)

    expect(quittingClose.preventDefault).not.toHaveBeenCalled()
    expect(window.hide).toHaveBeenCalledOnce()
  })
})
describe('desktop font permissions', () => {
  it.each([null, 'http://localhost:1420'])('only allows local fonts from the trusted main frame (%s)', async (rendererUrl) => {
    const handle = createDesktopWindow({ ...defaultChrome, appName: 'Lexora', iconPath: '/tmp/icon.png', isQuitting: () => false, rendererUrl })
    const window = electron.FakeBrowserWindow.instances.at(-1)!
    const check = window.webContents.session.setPermissionCheckHandler.mock.calls[0]![0]
    const request = window.webContents.session.setPermissionRequestHandler.mock.calls[0]![0]
    const requestingUrl = rendererUrl ? `${rendererUrl}/#/settings/appearance` : 'lexora-app://renderer/index.html#/settings/appearance'
    const details = { isMainFrame: true, requestingUrl }
    const permits = (contents: unknown, permission: string, frame: { isMainFrame: boolean, requestingUrl?: string }) => {
      let granted: boolean | undefined
      request(contents, permission, (value: boolean) => granted = value, frame)
      return [check(contents, permission, '', frame), granted]
    }

    expect(permits(window.webContents, 'local-fonts', details)).toEqual([false, false])
    await handle.load()
    expect(permits(window.webContents, 'local-fonts', details)).toEqual([true, true])
    expect(permits(window.webContents, 'media', details)).toEqual([false, false])
    expect(permits(null, 'local-fonts', details)).toEqual([false, false])
    expect(permits({}, 'local-fonts', details)).toEqual([false, false])
    expect(permits(window.webContents, 'local-fonts', { ...details, isMainFrame: false })).toEqual([false, false])
    for (const url of [undefined, '', 'https://example.com', 'lexora-extension://plugin/index.html', `${requestingUrl.split('#')[0]}?other=1`])
      expect(permits(window.webContents, 'local-fonts', { ...details, requestingUrl: url })).toEqual([false, false])
  })
})

describe('desktop window theme', () => {
  const bindings = { isQuitting: () => false, onHidden() {}, onWindowCreated() {}, onRecoveryExhausted() {} }
  function createHost(platform: NodeJS.Platform) {
    return new DesktopWindowHost({
      paths: { appName: 'Lexora' },
      isSmokeTest: true,
      events: { publish() {} },
      windowStateAvailable: false,
    } as unknown as DesktopEnvironment, platform)
  }

  it('uses the active dark palette when opening and rebuilding the Windows overlay, and restores it after preview', async () => {
    const host = createHost('win32')
    const service = new ThemeService(await createTemporaryDirectory('lexora-window-theme-'), async () => {})
    await service.initialize({ id: 'system' }, true)
    const original = service.snapshot.active.colors
    const detach = registerThemeIpc(service, () => host.window, colors => host.setThemeColors(colors))
    try {
      await host.initialize(bindings)
      const first = electron.FakeBrowserWindow.instances.at(-1)!
      expect(first.options).toMatchObject({
        backgroundColor: original.canvas,
        titleBarStyle: 'hidden',
        titleBarOverlay: { color: '#00000000', symbolColor: original.muted, height: 31 },
      })
      expect(first.options.frame).toBeUndefined()
      expect(first.setBackgroundColor.mock.calls).toEqual([])

      const archive = {
        schemaVersion: 1,
        label: 'Night',
        appearance: 'dark',
        document: { schemaVersion: 1, colors: { canvas: original.canvas, muted: '#96adce' } },
      } as const
      const preview = await service.request('desktop', { action: 'beginPreview', archive }) as ThemePreview
      expect(first.setTitleBarOverlay).toHaveBeenLastCalledWith(expect.objectContaining({ symbolColor: '#96adce' }))

      const colors = { canvas: '#26485b33', muted: '#80ceabcc' }
      await service.request('desktop', { action: 'updatePreview', ...preview, archive: { ...archive, document: { schemaVersion: 1, colors } } })
      expect(first.setBackgroundColor.mock.calls.map(([color]) => color)).toEqual([original.canvas, 'rgba(38, 72, 91, 0.2)'])
      expect(first.setTitleBarOverlay).toHaveBeenLastCalledWith(expect.objectContaining({ symbolColor: 'rgba(128, 206, 171, 0.8)' }))

      host.close()
      await host.initialize(bindings)
      const rebuilt = electron.FakeBrowserWindow.instances.at(-1)!
      expect(rebuilt.options).toMatchObject({
        backgroundColor: 'rgba(38, 72, 91, 0.2)',
        titleBarOverlay: { symbolColor: 'rgba(128, 206, 171, 0.8)' },
      })
      await service.request('desktop', { action: 'cancelPreview', token: preview.token })
      expect(rebuilt.setBackgroundColor.mock.calls).toEqual([[original.canvas]])
      expect(rebuilt.setTitleBarOverlay).toHaveBeenLastCalledWith(expect.objectContaining({ symbolColor: original.muted }))
    }
    finally {
      host.close()
      detach()
      await service.dispose()
    }
  })

  it('uses native macOS traffic lights and leaves fullscreen before hiding', async () => {
    const host = createHost('darwin')
    const colors = fallbackTheme('dark').colors
    host.setThemeColors(colors)
    const onHidden = vi.fn()
    await host.initialize({ ...bindings, onHidden })
    const window = electron.FakeBrowserWindow.instances.at(-1)!
    expect(window.options.titleBarStyle).toBe('hidden')
    expect(window.options.titleBarOverlay).toEqual({ height: 32 })
    expect(window.options.frame).toBeUndefined()
    host.setThemeColors({ ...colors, canvas: '#374753' })
    expect(window.setBackgroundColor).toHaveBeenCalledWith('#374753')
    expect(window.setTitleBarOverlay).not.toHaveBeenCalled()

    window.isFullScreen.mockReturnValue(true)
    const event = { preventDefault: vi.fn() }
    window.emit('close', event)
    window.emit('close', event)
    expect(event.preventDefault).toHaveBeenCalledTimes(2)
    expect(window.setFullScreen.mock.calls).toEqual([[false]])
    expect(window.hide).not.toHaveBeenCalled()
    window.emit('leave-full-screen')
    expect(window.hide).toHaveBeenCalledOnce()
    expect(onHidden).toHaveBeenCalledOnce()
    host.close()
  })

  it('keeps Linux controls frameless while applying the theme canvas', async () => {
    const host = createHost('linux')
    const colors = fallbackTheme('dark').colors
    host.setThemeColors(colors)
    await host.initialize(bindings)
    const window = electron.FakeBrowserWindow.instances.at(-1)!
    expect(window.options).toMatchObject({ frame: false, backgroundColor: colors.canvas })
    expect(window.options.titleBarStyle).toBeUndefined()
    expect(window.options.titleBarOverlay).toBeUndefined()
    host.setThemeColors({ ...colors, canvas: '#374753' })
    expect(window.setBackgroundColor.mock.calls).toEqual([['#374753']])
    expect(window.setTitleBarOverlay.mock.calls).toEqual([])
    host.close()
  })
})
