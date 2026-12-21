import type { DownloadItem } from 'electron'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { localTransports } from '../../../../platform/ipc/localTransport'
import { DEFAULT_BROWSER_PREFERENCES } from '../../../../shared/browser/browserPreferences'
import { DESKTOP_IPC_CHANNELS } from '../../../shared/desktopApi'
import { BrowserScreenshotService } from '../BrowserScreenshotService'

const electronMock = vi.hoisted(() => {
  const notifications: Array<{
    options: { title: string, body: string, silent?: boolean }
    clickListeners: Array<() => void>
    show: ReturnType<typeof vi.fn<() => void>>
  }> = []
  return {
    notifications,
    showItemInFolder: vi.fn(),
    clipboardWrite: vi.fn(),
    showSaveDialog: vi.fn(),
    reset() {
      notifications.length = 0
      this.showItemInFolder.mockReset()
      this.clipboardWrite.mockReset()
      this.showSaveDialog.mockReset()
    },
  }
})

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  class View {
    children: View[] = []
    bounds = { x: 0, y: 0, width: 0, height: 0 }
    addChildView(view: View) {
      this.removeChildView(view)
      this.children.push(view)
    }

    removeChildView(view: View) { this.children = this.children.filter(child => child !== view) }
    setBounds(bounds: typeof this.bounds) { this.bounds = bounds }
    getBounds() { return this.bounds }
  }
  class Contents extends EventEmitter {
    destroyed = false
    isDestroyed() { return this.destroyed }
    isFocused() { return false }
    focus() {}
    setWindowOpenHandler() {}
    getZoomFactor() { return 1 }
    capturePage() { return Promise.resolve({ isEmpty: () => false, toPNG: () => new Uint8Array(), toDataURL: () => '' }) }
    close() {
      this.destroyed = true
      this.emit('destroyed')
    }
  }
  class BrowserWindow extends EventEmitter {
    static getAllWindows() { return [] }
    readonly contentView = new View()
    readonly webContents = new Contents()
    setMenu() {}
    isDestroyed() { return false }
    isVisible() { return false }
    isMinimized() { return false }
    getContentBounds() { return { x: 0, y: 0, width: 800, height: 600 } }
    close() {}
    destroy() {}
  }
  class WebContentsView {
    readonly webContents = new Contents()
    setBounds() {}
  }
  class MockNotification {
    static isSupported() {
      return true
    }

    readonly #entry: {
      options: { title: string, body: string, silent?: boolean }
      clickListeners: Array<() => void>
      show: ReturnType<typeof vi.fn<() => void>>
    }

    constructor(options: { title: string, body: string, silent?: boolean }) {
      this.#entry = { options, clickListeners: [], show: vi.fn() }
      electronMock.notifications.push(this.#entry)
    }

    on(event: string, listener: () => void) {
      if (event === 'click')
        this.#entry.clickListeners.push(listener)
    }

    show() {
      this.#entry.show()
    }
  }
  return {
    app: { getPath: () => tmpdir() },
    BrowserWindow,
    clipboard: { write: electronMock.clipboardWrite },
    ClipboardItem: class {
      readonly data: Record<string, Blob>
      constructor(data: Record<string, Blob>) {
        this.data = data
      }
    },
    dialog: { showSaveDialog: electronMock.showSaveDialog },
    Menu: { setApplicationMenu: () => {} },
    nativeTheme: {},
    Notification: MockNotification,
    screen: { getDisplayMatching: () => ({ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }) },
    shell: { showItemInFolder: electronMock.showItemInFolder },
    View,
    WebContentsView,
  }
})

vi.mock('../BrowserPresentationHost', () => ({
  BrowserPresentationHost: class {
    bindWindow() {}
    detachWindow() {}
    acquire() { return 'pres-1' }
    present() { return null }
    move() {}
    getContextWindow() { return null }
    getDetachedSessions() { return [] }
    isDetached() { return false }
    dismissOverlay() {}
    createPage() { return undefined }
    sessionClosed() {}
    updateState() {}
    dispose() {}
  },
}))

const { BrowserIntegration } = await import('../BrowserIntegration')

function createDownloadItem(filename: string, url = 'https://example.com/file.pdf') {
  const events = new EventEmitter()
  let savePath = ''
  return Object.assign(events, {
    getURL: () => url,
    getURLChain: () => [url],
    getFilename: () => filename,
    getTotalBytes: () => 128,
    getReceivedBytes: () => 128,
    getCurrentBytesPerSecond: () => 0,
    setSaveDialogOptions: () => {},
    setSavePath: (path: string) => { savePath = path },
    getSavePath: () => savePath,
    pause: () => {},
    resume: () => {},
    isPaused: () => false,
    cancel: () => {},
  }) as unknown as DownloadItem
}

describe.skipIf(process.platform !== 'linux')('browser download notifications and screenshot capture', () => {
  afterEach(() => {
    electronMock.reset()
  })

  it('shows filename and reveals folder on click for regular downloads, while keeping incognito notifications private', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'browser-integration-dl-'))
    const socket = join(dir, 'adapter.sock')
    const sent: Array<{ channel: string, args: unknown[] }> = []
    let focused = false
    const integration = new BrowserIntegration({
      endpoint: localTransports.unix(socket),
      getPreferences: () => ({ ...DEFAULT_BROWSER_PREFERENCES, downloadDirectory: dir, askDownloadLocation: false, notifyDownloadComplete: true }),
      notificationsEnabled: () => true,
      getLanguage: () => 'zh-CN',
    })
    integration.bindWindow({
      isFocused: () => focused,
      isDestroyed: () => false,
      on: () => {},
      off: () => {},
      once: () => {},
      webContents: {
        isDestroyed: () => false,
        isCrashed: () => false,
        on: () => {},
        off: () => {},
        send: (channel: string, ...args: unknown[]) => { sent.push({ channel, args }) },
      },
      webContentsOnce: () => {},
    } as never)
    try {
      await integration.startAdapter()
      const host = integration.host!
      const regularState = host.ensureSession('conv-1')
      const incognitoState = host.ensureSession(null, 'incognito:tab-1')

      const regItem = createDownloadItem('invoice.pdf')
      host.downloads.start(regularState.sessionId, regItem, { profileMode: 'default', conversationId: 'conv-1' })
      await writeFile(regItem.getSavePath(), 'pdf')
      regItem.emit('done', {}, 'completed')

      expect(electronMock.notifications).toHaveLength(1)
      expect(electronMock.notifications[0]!.options.body).toContain('invoice.pdf')
      expect(electronMock.notifications[0]!.clickListeners).toHaveLength(1)
      electronMock.notifications[0]!.clickListeners[0]!()
      await vi.waitFor(() => expect(electronMock.showItemInFolder).toHaveBeenCalledWith(regItem.getSavePath()))

      const incItem = createDownloadItem('private-secret.pdf')
      host.downloads.start(incognitoState.sessionId, incItem, { profileMode: 'incognito' })
      await writeFile(incItem.getSavePath(), 'secret')
      incItem.emit('done', {}, 'completed')

      expect(electronMock.notifications).toHaveLength(2)
      expect(electronMock.notifications[1]!.options.body).toBe('下载完成')
      expect(electronMock.notifications[1]!.options.body).not.toContain('private-secret.pdf')
      expect(electronMock.notifications[1]!.clickListeners).toHaveLength(0)

      focused = true
      sent.length = 0
      const regFocused = createDownloadItem('focused.txt')
      host.downloads.start(regularState.sessionId, regFocused, { profileMode: 'default' })
      await writeFile(regFocused.getSavePath(), 'ok')
      regFocused.emit('done', {}, 'completed')
      expect(sent.some(entry => entry.channel === DESKTOP_IPC_CHANNELS.browserDownloadsChanged && entry.args[0] === 'focused.txt')).toBe(true)

      sent.length = 0
      const incFocused = createDownloadItem('secret-focused.txt')
      host.downloads.start(incognitoState.sessionId, incFocused, { profileMode: 'incognito' })
      await writeFile(incFocused.getSavePath(), 'ok')
      incFocused.emit('done', {}, 'completed')
      expect(sent.some(entry => entry.channel === DESKTOP_IPC_CHANNELS.browserDownloadsChanged && entry.args[0] === undefined)).toBe(true)
      expect(sent.some(entry => entry.args.includes('secret-focused.txt'))).toBe(false)

      const failedRegular = createDownloadItem('retryable.zip', 'https://example.com/retryable.zip')
      host.downloads.start(regularState.sessionId, failedRegular, { profileMode: 'default' })
      failedRegular.emit('done', {}, 'interrupted')
      const failedEntry = host.listDownloads(regularState.sessionId).find(d => d.filename === 'retryable.zip')!
      expect(host.actDownload(incognitoState.sessionId, failedEntry.id, 'retry', () => true)).toBe(false)
      expect(host.actDownload(regularState.sessionId, failedEntry.id, 'retry', url => url === 'https://example.com/retryable.zip')).toBe(true)
    }
    finally {
      await integration.stopAdapter()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('captures PNG image buffers for draft import without regressing file save or clipboard copy', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'browser-screenshot-'))
    const service = new BrowserScreenshotService()
    const bytes = new Uint8Array([137, 80, 78, 71])
    try {
      const image = await service.captureImage(async () => ({ bytes, title: 'Example / Report?' }))
      expect(image).toEqual({ name: 'Example Report.png', mimeType: 'image/png', bytes })

      expect(await service.capture({} as never, 'clipboard', async () => ({ bytes, title: 'Copy' }))).toBe('copied')
      expect(electronMock.clipboardWrite).toHaveBeenCalledOnce()

      const targetFile = join(dir, 'saved.png')
      electronMock.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: targetFile })
      expect(await service.capture({} as never, 'file', async () => ({ bytes, title: 'Save' }))).toBe('saved')
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
