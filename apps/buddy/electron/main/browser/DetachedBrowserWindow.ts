import type { MenuItemConstructorOptions, Rectangle, WebContents } from 'electron'
import type { DesktopBrowserState } from '../../../shared/browser/browserDesktopApi'
import process from 'node:process'
import { BrowserWindow, Menu } from 'electron'

export type DetachedNavigation = 'back' | 'forward' | 'reload'
type Language = 'en-US' | 'zh-CN'

interface DetachedWindowOptions {
  contents: WebContents
  language: () => Language
  layout: (bounds: Rectangle) => void
  navigate: (action: DetachedNavigation) => void
  visibilityChanged: (visible: boolean) => void
  returnToMain: () => void
  closePage: () => void
}

const labels = {
  'en-US': { browser: 'Browser', back: 'Back', forward: 'Forward', reload: 'Reload', return: 'Return to main window' },
  'zh-CN': { browser: '浏览器', back: '后退', forward: '前进', reload: '刷新', return: '收回主窗口' },
} as const

export class DetachedBrowserWindow {
  readonly window = new BrowserWindow({
    show: false,
    width: 1024,
    height: 720,
    minWidth: 320,
    minHeight: 240,
    fullscreenable: false,
    title: 'Lexora',
    webPreferences: { partition: 'lexora-browser-shell', sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false, devTools: false, navigateOnDragDrop: false },
  })

  readonly pageId: string
  readonly #options: DetachedWindowOptions
  #state: DesktopBrowserState
  #menuKey = ''
  #visible: boolean | null = null
  #disposed = false

  constructor(state: DesktopBrowserState, options: DetachedWindowOptions) {
    this.#options = options
    this.pageId = state.pageId
    this.#state = state
    const window = this.window
    try {
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      window.webContents.on('will-frame-navigate', event => event.preventDefault())
      window.on('page-title-updated', event => event.preventDefault())
      window.on('resize', this.#layout)
      window.on('focus', this.#updateMenu)
      window.on('minimize', () => this.#setVisible(false))
      window.on('hide', () => this.#setVisible(false))
      window.on('restore', this.#syncVisibility)
      window.on('show', this.#syncVisibility)
      window.on('close', (event) => {
        event.preventDefault()
        options.closePage()
      })
      window.once('closed', options.returnToMain)
      window.webContents.once('render-process-gone', options.returnToMain)
      options.contents.on('context-menu', this.#popup)
      window.on('app-command', (event, command) => {
        if (command !== 'browser-backward' && command !== 'browser-forward')
          return
        event.preventDefault()
        this.#navigate(command === 'browser-backward' ? 'back' : 'forward')
      })
      this.update(state)
    }
    catch (error) {
      this.dispose()
      throw error
    }
  }

  update(state: DesktopBrowserState): void {
    this.#state = state
    const title = `Lexora — ${new URL(state.url).origin}`
    if (this.window.getTitle() !== title)
      this.window.setTitle(title)
    this.#updateMenu()
  }

  #navigate(action: DetachedNavigation): void {
    if (!this.#disposed)
      this.#options.navigate(action)
  }

  #items(): MenuItemConstructorOptions[] {
    const text = labels[this.#options.language()]
    return [
      { label: text.back, enabled: this.#state.canGoBack, click: () => this.#navigate('back') },
      { label: text.forward, enabled: this.#state.canGoForward, click: () => this.#navigate('forward') },
      { label: text.reload, click: () => this.#navigate('reload') },
      { type: 'separator' },
      { label: text.return, click: () => !this.#disposed && this.#options.returnToMain() },
    ]
  }

  readonly #updateMenu = (): void => {
    if (process.platform === 'darwin' || this.#disposed)
      return
    const language = this.#options.language()
    const key = `${language}:${this.#state.canGoBack}:${this.#state.canGoForward}`
    if (this.#menuKey === key)
      return
    this.#menuKey = key
    this.window.setMenu(Menu.buildFromTemplate([{ label: labels[language].browser, submenu: this.#items() }]))
  }

  readonly #popup = (): void => {
    if (!this.#disposed)
      Menu.buildFromTemplate(this.#items()).popup({ window: this.window })
  }

  readonly #layout = (): void => {
    const { width, height } = this.window.getContentBounds()
    this.#options.layout({ x: 0, y: 0, width, height })
  }

  #setVisible(visible: boolean): void {
    if (this.#disposed || this.#visible === visible)
      return
    this.#visible = visible
    this.#options.visibilityChanged(visible)
  }

  readonly #syncVisibility = (): void => {
    if (!this.#disposed && !this.window.isDestroyed())
      this.#setVisible(this.window.isVisible() && !this.window.isMinimized())
  }

  focus(): void {
    if (this.window.isMinimized())
      this.window.restore()
    this.#layout()
    this.window.show()
    this.#syncVisibility()
    this.window.focus()
    this.#options.contents.focus()
  }

  dispose(): void {
    this.#disposed = true
    this.#options.contents.off('context-menu', this.#popup)
    if (!this.window.isDestroyed()) {
      this.window.off('closed', this.#options.returnToMain)
      this.window.webContents.off('render-process-gone', this.#options.returnToMain)
      this.window.destroy()
    }
  }
}
