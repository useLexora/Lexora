import type { MenuItemConstructorOptions, Rectangle, WebContents } from 'electron'
import type { DesktopBrowserState } from '../../../shared/browser/browserDesktopApi'
import type { BrowserFindInput, BrowserFindResult, BrowserPageCommand } from '../../../shared/browser/browserPageTools'
import process from 'node:process'
import { BrowserWindow, clipboard, dialog, Menu } from 'electron'
import { browserPageCommand } from '../../../shared/browser/browserPageTools'
import { browserMenuLabels } from './browserPageMenu'
import { browserNavigationTarget } from './BrowserSecurityPolicy'
import { DETACHED_TOOLBAR_HEIGHT, detachedBrowserToolbar } from './detachedBrowserToolbar'

export type DetachedNavigation = 'back' | 'forward' | 'reload' | 'stop'

interface DetachedWindowOptions {
  contents: WebContents
  language: () => keyof typeof browserMenuLabels
  layout: (bounds: Rectangle) => void
  navigate: (action: DetachedNavigation) => void
  find?: (input: BrowserFindInput) => Promise<BrowserFindResult | null>
  visibilityChanged: (visible: boolean) => void
  returnToMain: () => void
  closePage: () => void
}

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
  #toolbarHeight = 0
  #toolbarUrl = ''
  #finding = false
  #query = ''
  #revision = 0
  #countStyle?: string

  constructor(state: DesktopBrowserState, options: DetachedWindowOptions) {
    this.#options = options
    this.pageId = state.pageId
    this.#state = state
    const window = this.window
    try {
      const shell = window.webContents
      shell.setWindowOpenHandler(({ url }) => {
        if (url.startsWith('about:blank?') && shell.getURL() === this.#toolbarUrl) {
          queueMicrotask(() => {
            if (!this.#disposed)
              this.#toolbarAction(url)
          })
        }
        return { action: 'deny' }
      })
      shell.on('will-frame-navigate', event => event.preventDefault())
      shell.on('will-redirect', event => event.preventDefault())
      shell.on('before-input-event', (event, input) => {
        if (input.type !== 'keyDown' && input.type !== 'rawKeyDown')
          return
        const action = browserPageCommand(input.key, input, this.#finding)
        if (action) {
          event.preventDefault()
          if (!input.isAutoRepeat)
            this.shortcut(action)
        }
      })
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
      shell.once('render-process-gone', options.returnToMain)
      window.on('app-command', (event, command) => {
        if (command !== 'browser-backward' && command !== 'browser-forward')
          return
        event.preventDefault()
        this.#navigate(command === 'browser-backward' ? 'back' : 'forward')
      })
      this.update(state)
      this.#renderToolbar()
    }
    catch (error) {
      this.dispose()
      throw error
    }
  }

  #renderToolbar(): void {
    const finding = this.#finding
    const url = detachedBrowserToolbar(this.#options.language(), finding)
    this.#toolbarUrl = url
    void this.window.loadURL?.(url).then(() => {
      if (this.#disposed || finding !== this.#finding)
        return
      this.#toolbarHeight = DETACHED_TOOLBAR_HEIGHT
      this.#layout()
      if (finding)
        this.window.webContents.focus()
      else if (this.window.isFocused())
        this.#options.contents.focus()
    }).catch(() => {
      if (!this.#disposed && finding && this.#finding)
        this.#closeFind()
    })
  }

  #toolbarAction(url: string): void {
    switch (url) {
      case 'about:blank?back': return this.#navigate('back')
      case 'about:blank?forward': return this.#navigate('forward')
      case 'about:blank?reload': return this.#navigate('reload')
      case 'about:blank?address': return this.shortcut('address')
      case 'about:blank?return': return this.#options.returnToMain()
      case 'about:blank?close': return this.#closeFind()
    }
    if (this.#finding && url.startsWith('about:blank?q=')) {
      const params = new URL(url).searchParams
      const value = params.get('q') ?? ''
      if (value.length <= 2048)
        void this.#search(value, params.get('direction') === 'previous')
    }
  }

  shortcut(command: BrowserPageCommand): void {
    if (this.#disposed)
      return
    switch (command) {
      case 'reload': return this.#navigate('reload')
      case 'address': return void this.#showAddress().catch(() => {})
      case 'find':
        if (this.#finding) {
          this.window.webContents.focus()
          this.window.webContents.selectAll()
        }
        else if (this.#state.status === 'ready' && this.#options.find) {
          this.#finding = true
          void this.#options.find({ ...this.#identity(), action: 'open' }).catch(() => this.#closeFind())
          this.#renderToolbar()
        }
        return
      case 'close-find': return this.#closeFind()
      case 'find-next':
      case 'find-previous': return void this.#search(this.#query, command === 'find-previous')
    }
  }

  #identity() {
    return { sessionId: this.#state.sessionId, pageId: this.pageId, documentVersion: this.#state.documentVersion ?? 0 }
  }

  async #search(text: string, previous: boolean) {
    if (!this.#finding || !this.#options.find)
      return
    const revision = ++this.#revision
    const action = text !== this.#query ? 'search' : previous ? 'previous' : 'next'
    this.#query = text
    try {
      const page = this.#identity()
      const result = await this.#options.find(text ? { ...page, action, text } : { ...page, action: 'clear' })
      if (revision !== this.#revision)
        return
      const shell = this.window.webContents
      const count = result ? `${result.active}/${result.matches}` : ''
      const key = await shell.insertCSS(`output::after { content: "${count}" }`)
      if (this.#disposed)
        return
      if (revision !== this.#revision)
        return void shell.removeInsertedCSS(key).catch(() => {})
      const old = this.#countStyle
      this.#countStyle = key
      if (old)
        await shell.removeInsertedCSS(old)
    }
    catch {
      if (revision === this.#revision)
        this.#closeFind()
    }
  }

  #closeFind(): void {
    if (this.#disposed || !this.#finding)
      return
    this.#revision++
    this.#finding = false
    this.#query = ''
    this.#countStyle = undefined
    void this.#options.find?.({ ...this.#identity(), action: 'close' }).catch(() => {})
    this.#renderToolbar()
  }

  update(state: DesktopBrowserState): void {
    if (!state.visible || state.status !== 'ready' || state.documentVersion !== this.#state.documentVersion)
      this.#closeFind()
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

  async #showAddress(): Promise<void> {
    const text = browserMenuLabels[this.#options.language()]
    const url = browserNavigationTarget(this.#state.url)
    if (!url)
      return
    const { response } = await dialog.showMessageBox(this.window, {
      message: text.address,
      detail: url,
      buttons: [text.copyAddress, text.close],
      defaultId: 0,
      cancelId: 1,
    })
    if (!this.#disposed && response === 0 && this.#state.url === url)
      clipboard.writeText(url)
  }

  windowItems(): MenuItemConstructorOptions[] {
    const text = browserMenuLabels[this.#options.language()]
    return [
      { label: text.address, click: () => this.shortcut('address') },
      { label: text.return, click: () => !this.#disposed && this.#options.returnToMain() },
    ]
  }

  readonly #updateMenu = (): void => {
    if (process.platform === 'darwin' || this.#disposed)
      return
    const language = this.#options.language()
    const key = `${language}:${this.#state.canGoBack}:${this.#state.canGoForward}:${this.#state.status}`
    if (this.#menuKey === key)
      return
    this.#menuKey = key
    const text = browserMenuLabels[language]
    this.window.setMenu(Menu.buildFromTemplate([{ label: text.browser, submenu: [
      { label: text.back, enabled: this.#state.canGoBack, click: () => this.#navigate('back') },
      { label: text.forward, enabled: this.#state.canGoForward, click: () => this.#navigate('forward') },
      this.#state.status === 'loading' ? { label: text.stop, click: () => this.#navigate('stop') } : { label: text.reload, click: () => this.#navigate('reload') },
      { label: text.find, enabled: this.#state.status === 'ready', click: () => this.shortcut('find') },
      { type: 'separator' },
      ...this.windowItems(),
    ] }]))
  }

  readonly #layout = (): void => {
    const { width, height } = this.window.getContentBounds()
    this.#options.layout({ x: 0, y: this.#toolbarHeight, width, height: Math.max(1, height - this.#toolbarHeight) })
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
    this.#revision++
    if (!this.window.isDestroyed()) {
      this.window.off('closed', this.#options.returnToMain)
      this.window.webContents.off('render-process-gone', this.#options.returnToMain)
      this.window.destroy()
    }
  }
}
