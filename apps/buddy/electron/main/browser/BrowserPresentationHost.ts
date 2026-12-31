import type { BrowserWindow as ElectronWindow, MenuItemConstructorOptions, WebContents } from 'electron'
import type { DesktopBrowserGuestDescriptor, DesktopBrowserMovePresentationInput, DesktopBrowserPresentationInput, DesktopBrowserState } from '../../../shared/browser/browserDesktopApi'
import type { BrowserFindInput, BrowserFindResult, BrowserPageCommand } from '../../../shared/browser/browserPageTools'
import type { DetachedNavigation } from './DetachedBrowserWindow'
import { randomUUID } from 'node:crypto'
import process from 'node:process'
import { BrowserWindow, Menu, View, WebContentsView } from 'electron'
import { canDetachBrowserPage, canKeepBrowserPageDetached } from '../../../shared/browser/browserDesktopApi'
import { ContentOverlay } from '../ContentOverlay'
import { supportsWindowPosition } from '../contentWindowPlacement'
import { browserPagePreferences } from './BrowserSecurityPolicy'
import { DetachedBrowserWindow } from './DetachedBrowserWindow'

type PagePresentation
  = | { kind: 'detached', shell: DetachedBrowserWindow }
    | { kind: 'context', window: ElectronWindow, unbind: () => void }

interface OwnedPage {
  sessionId: string
  contents: WebContents
  view: WebContentsView
  clip: View
  needsMappedCompositor: boolean
  parent: ElectronWindow | null
  presentation: PagePresentation | null
  revision: number
  generation: number
}

interface PresentationOptions {
  resolveContextWindow?: (owner: ElectronWindow, nativeName: string) => ElectronWindow | null
  locationsChanged: () => void
  language: () => 'en-US' | 'zh-CN'
  navigate: (sessionId: string, pageId: string, action: DetachedNavigation) => void
  find?: (input: BrowserFindInput) => Promise<BrowserFindResult | null>
  closePage: (sessionId: string, pageId: string) => void
}

export class BrowserPresentationHost {
  readonly #pages = new Map<string, OwnedPage>()
  #parking: ElectronWindow | null = null
  #window: ElectronWindow | null = null
  #token: string | null = null
  #unbind: (() => void) | null = null
  readonly #setSurface: (sessionId: string, visible: boolean) => void
  readonly #options?: PresentationOptions

  constructor(setSurface: (sessionId: string, visible: boolean) => void, options?: PresentationOptions) {
    this.#setSurface = setSurface
    this.#options = options
  }

  createPage(descriptor: DesktopBrowserGuestDescriptor, webContents?: WebContents): WebContents {
    if (this.#pages.has(descriptor.sessionId))
      throw new Error('Browser page already exists')
    this.#parking ??= new BrowserWindow({ show: false, width: 1280, height: 800, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } })
    const needsMappedCompositor = !!descriptor.owner?.turn && !webContents && process.platform === 'linux' && !supportsWindowPosition()
    const webPreferences = browserPagePreferences(descriptor.partition)
    if (needsMappedCompositor)
      webPreferences.focusOnNavigation = false
    const view = new WebContentsView({ ...(webContents && { webContents }), webPreferences })
    const clip = new View()
    clip.addChildView(view)
    clip.setBounds({ x: 0, y: 0, width: 1280, height: 800 })
    view.setBounds({ x: 0, y: 0, width: 1280, height: 800 })
    const page: OwnedPage = { sessionId: descriptor.sessionId, contents: view.webContents, view, clip, needsMappedCompositor, parent: null, presentation: null, revision: 0, generation: 0 }
    this.#park(page)
    this.#pages.set(page.sessionId, page)
    page.contents.once('destroyed', () => {
      if (this.#pages.get(page.sessionId) !== page)
        return
      this.#pages.delete(page.sessionId)
      this.#unbindContext(page)
      this.#place(page, null)
      if (this.#releaseDetached(page)) {
        this.#setSurface(page.sessionId, false)
        this.#options?.locationsChanged()
      }
    })
    return page.contents
  }

  pageShortcut(sessionId: string, command: BrowserPageCommand, send: () => void): void {
    const page = this.#pages.get(sessionId)
    const target = page && this.#visibleWindow(page)
    if (!page || !target)
      return
    if (page.presentation?.kind === 'detached') {
      page.presentation.shell.shortcut(command)
      return
    }
    if (command === 'address' || command === 'find')
      target.webContents.focus()
    send()
  }

  showPageMenu(sessionId: string, build: (getPage: () => WebContents | null) => MenuItemConstructorOptions[]): void {
    const page = this.#pages.get(sessionId)
    const window = page && this.#visibleWindow(page)
    if (!page || !window)
      return
    const generation = page.generation
    const items = build(() => this.#pages.get(sessionId) === page && this.#visibleWindow(page) === window && page.generation === generation
      && !page.contents.isDestroyed()
      ? page.contents
      : null)
    if (page.presentation?.kind === 'detached')
      items.push({ type: 'separator' }, ...page.presentation.shell.windowItems())
    Menu.buildFromTemplate(items).popup({ window })
  }

  dismissOverlay(sessionId: string) {
    const page = this.#pages.get(sessionId)
    const host = page && this.#visibleWindow(page)
    if (host)
      ContentOverlay.forWindow(host)?.dismiss()
  }

  bindWindow(window: ElectronWindow): void {
    if (window === this.#window)
      return
    this.detachWindow()
    this.#window = window
    for (const page of this.#pages.values()) {
      if (page.parent === this.#parking)
        this.#park(page)
    }
    const contents = window.webContents
    const invalidate = () => this.#revoke()
    const rendererGone = () => {
      invalidate()
      for (const page of this.#pages.values())
        this.#returnDetached(page)
    }
    const closed = () => this.detachWindow()
    const navigation = (_event: unknown, _url: string, inPlace: boolean, mainFrame: boolean) => {
      if (mainFrame && !inPlace)
        invalidate()
    }
    const closing = (event: { defaultPrevented: boolean }) => {
      if (!event.defaultPrevented)
        this.detachWindow()
    }
    const resumeParkedPages = () => {
      if (window.isDestroyed() || !window.isVisible() || window.isMinimized())
        return
      // A Wayland guest created under an unmapped host can stay stalled after
      // remapping. Reapply only its existing unthrottled policy, never show it.
      for (const page of this.#pages.values()) {
        if (page.needsMappedCompositor && page.parent === window && !page.clip.getVisible()
          && !page.contents.isDestroyed() && !page.contents.getBackgroundThrottling()) {
          page.contents.setBackgroundThrottling(false)
        }
      }
    }
    window.on('show', resumeParkedPages)
    window.on('restore', resumeParkedPages)
    window.on('close', closing)
    window.once('closed', closed)
    contents.on('did-start-navigation', navigation)
    contents.on('render-process-gone', rendererGone)
    this.#unbind = () => {
      window.off('show', resumeParkedPages)
      window.off('restore', resumeParkedPages)
      window.off('close', closing)
      window.off('closed', closed)
      contents.off('did-start-navigation', navigation)
      contents.off('render-process-gone', rendererGone)
    }
  }

  acquire(window: ElectronWindow): string {
    if (this.#window !== window || window.isDestroyed())
      throw new Error('DESKTOP_REQUIRED')
    this.#revoke()
    this.#token = randomUUID()
    return this.#token
  }

  getDetachedSessions(): string[] {
    return [...this.#pages.values()].filter(page => page.presentation?.kind === 'detached').map(page => page.sessionId)
  }

  getContextWindow(sessionId: string): ElectronWindow | null {
    const presentation = this.#pages.get(sessionId)?.presentation
    return presentation?.kind === 'context' ? presentation.window : null
  }

  isDetached(sessionId: string): boolean {
    return this.#pages.get(sessionId)?.presentation?.kind === 'detached'
  }

  move(window: ElectronWindow, state: DesktopBrowserState, destination: DesktopBrowserMovePresentationInput['destination']): void {
    if (this.#window !== window || window.isDestroyed())
      throw new Error('DESKTOP_REQUIRED')
    const page = this.#pages.get(state.sessionId)
    if (!page || page.contents.isDestroyed())
      throw new Error('BROWSER_PAGE_FAILED')
    if (destination === 'main') {
      this.#returnDetached(page)
      return
    }
    if (page.presentation?.kind === 'detached') {
      const { shell } = page.presentation
      if (shell.pageId !== state.pageId || !canKeepBrowserPageDetached(state)) {
        this.#returnDetached(page)
        throw new Error('BROWSER_PRESENTATION_UNAVAILABLE')
      }
      shell.focus()
      return
    }
    if (destination === 'focus')
      return
    const options = this.#options
    if (!options || page.presentation || !canDetachBrowserPage(state))
      throw new Error('BROWSER_PRESENTATION_UNAVAILABLE')
    this.#openDetached(page, state, options)
  }

  #openDetached(page: OwnedPage, state: DesktopBrowserState, options: PresentationOptions): void {
    const detached: DetachedBrowserWindow = new DetachedBrowserWindow(state, {
      contents: page.contents,
      language: options.language,
      layout: (bounds) => {
        page.clip.setBounds(bounds)
        page.view.setBounds({ ...bounds, x: 0, y: 0 })
      },
      find: input => current() && options.find ? options.find(input) : Promise.resolve(null),
      navigate: (action) => {
        if (current())
          options.navigate(state.sessionId, state.pageId, action)
      },
      visibilityChanged: (visible) => {
        if (current())
          this.#setSurface(page.sessionId, visible)
      },
      closePage: () => {
        if (current())
          options.closePage(state.sessionId, state.pageId)
      },
      returnToMain: () => {
        if (!current())
          return
        this.#returnDetached(page)
        const main = this.#window
        if (main && !main.isDestroyed()) {
          if (main.isMinimized())
            main.restore()
          main.show()
          main.focus()
        }
      },
    })
    function current() {
      return page.presentation?.kind === 'detached' && page.presentation.shell === detached
    }
    page.generation++
    page.presentation = { kind: 'detached', shell: detached }
    try {
      this.#place(page, detached.window)
      detached.focus()
    }
    catch (error) {
      this.#returnDetached(page)
      throw error
    }
    options.locationsChanged()
  }

  updateState(state: DesktopBrowserState): void {
    const page = this.#pages.get(state.sessionId)
    if (page?.presentation?.kind === 'detached') {
      const { shell } = page.presentation
      if (shell.pageId !== state.pageId || !canKeepBrowserPageDetached(state))
        this.#returnDetached(page)
      else
        shell.update(state)
    }
    else if (!state.visible && !page?.presentation) {
      this.hide(state.sessionId)
    }
  }

  sessionClosed(sessionId: string): void {
    const page = this.#pages.get(sessionId)
    if (page) {
      this.#unbindContext(page)
      this.#park(page)
      if (this.#releaseDetached(page))
        this.#options?.locationsChanged()
    }
  }

  present(window: ElectronWindow, input: DesktopBrowserPresentationInput): Promise<string | null> {
    if (this.#window !== window || window.isDestroyed() || this.#token !== input.presentationId)
      throw new Error('BROWSER_PRESENTATION_EXPIRED')
    const page = this.#pages.get(input.sessionId)
    if (!page || page.contents.isDestroyed())
      throw new Error('BROWSER_PAGE_FAILED')
    if (page.presentation?.kind === 'detached') {
      if (input.visible && !input.previewOnly)
        throw new Error('BROWSER_PRESENTATION_UNAVAILABLE')
      return Promise.resolve(null)
    }
    const revision = input.revision ?? 0
    if (revision < page.revision)
      throw new Error('BROWSER_PRESENTATION_EXPIRED')
    const target = input.nativeName ? this.#options?.resolveContextWindow?.(window, input.nativeName) : window
    if (!target || target.isDestroyed())
      throw new Error('BROWSER_PRESENTATION_UNAVAILABLE')
    if (!input.visible && !input.occluded && !input.previewOnly && page.presentation?.kind === 'context' && page.presentation.window !== target)
      return Promise.resolve(null)
    page.revision = revision
    if (input.previewOnly) {
      const generation = page.generation
      return page.contents.capturePage(undefined, { stayHidden: true }).then(snapshot =>
        !snapshot.isEmpty() && this.#token === input.presentationId && this.#pages.get(input.sessionId) === page && page.generation === generation && page.revision === revision
          ? snapshot.toDataURL()
          : null,
      ).catch(() => null)
    }
    if (target !== window && (input.visible || input.occluded))
      this.#bindContext(page, target)
    else
      this.#unbindContext(page)
    if (!input.visible && !input.occluded) {
      this.#park(page)
      this.#setSurface(input.sessionId, false)
      return Promise.resolve(null)
    }
    const zoom = target.webContents.getZoomFactor()
    const rounded = (value: number) => Math.round(value * zoom)
    const { bounds, clip } = input
    const content = target.getContentBounds()
    const x = Math.max(0, rounded(clip.x))
    const y = Math.max(0, rounded(clip.y))
    const width = Math.min(rounded(clip.width), content.width - x)
    const height = Math.min(rounded(clip.height), content.height - y)
    if (width <= 0 || height <= 0) {
      this.hide(input.sessionId)
      throw new Error('BROWSER_PRESENTATION_UNAVAILABLE')
    }
    page.clip.setBounds({ x, y, width, height })
    page.view.setBounds({ x: rounded(bounds.x) - x, y: rounded(bounds.y) - y, width: Math.max(1, rounded(bounds.width)), height: Math.max(1, rounded(bounds.height)) })
    this.#place(page, target, input.visible)
    this.#setSurface(input.sessionId, this.#targetVisible(page))
    return Promise.resolve(null)
  }

  hide(sessionId: string): void {
    const page = this.#pages.get(sessionId)
    if (!page || page.presentation?.kind === 'detached')
      return
    this.#unbindContext(page)
    this.#park(page)
    this.#setSurface(sessionId, false)
  }

  #targetVisible(page: OwnedPage): boolean {
    if (page.presentation?.kind !== 'context')
      return true
    const { window } = page.presentation
    return !window.isDestroyed() && window.isVisible() && !window.isMinimized()
  }

  #unbindContext(page: OwnedPage): void {
    if (page.presentation?.kind !== 'context')
      return
    page.presentation.unbind()
    page.presentation = null
    page.generation++
  }

  #bindContext(page: OwnedPage, target: ElectronWindow): void {
    if (this.getContextWindow(page.sessionId) === target)
      return
    this.#unbindContext(page)
    for (const other of this.#pages.values()) {
      if (this.getContextWindow(other.sessionId) === target)
        this.hide(other.sessionId)
    }
    const release = () => this.hide(page.sessionId)
    const visibility = () => this.#setSurface(page.sessionId, this.#targetVisible(page))
    const contents = target.webContents
    target.on('closed', release)
    target.on('close', release)
    contents.on('render-process-gone', release)
    target.on('hide', visibility)
    target.on('minimize', visibility)
    target.on('restore', visibility)
    target.on('show', visibility)
    page.presentation = { kind: 'context', window: target, unbind() {
      target.off('closed', release)
      target.off('close', release)
      contents.off('render-process-gone', release)
      target.off('hide', visibility)
      target.off('minimize', visibility)
      target.off('restore', visibility)
      target.off('show', visibility)
    } }
  }

  #park(page: OwnedPage) {
    // Unmapped Wayland windows stop receiving compositor frames, even without throttling.
    if (page.needsMappedCompositor && this.#window && !this.#window.isDestroyed()) {
      page.clip.setBounds({ x: 0, y: 0, width: 0, height: 0 })
      this.#place(page, this.#window, false)
      return
    }
    this.#place(page, this.#parking)
  }

  #visibleWindow(page: OwnedPage): ElectronWindow | null {
    const { parent } = page
    return parent && parent !== this.#parking && !parent.isDestroyed() && page.clip.getVisible() ? parent : null
  }

  #place(page: OwnedPage, next: ElectronWindow | null, visible = true): void {
    const previous = page.parent
    if (previous === next && page.clip.getVisible() === visible)
      return
    const owner = this.#visibleWindow(page)
    if (owner && !page.contents.isDestroyed() && page.contents.isFocused() && owner.isFocused())
      owner.webContents.focus()
    if (previous !== next && previous && !previous.isDestroyed())
      previous.contentView.removeChildView(page.clip)
    if (!next || next.isDestroyed()) {
      page.parent = null
      return
    }
    page.clip.setVisible(visible)
    if (previous !== next) {
      next.contentView.addChildView(page.clip)
      ContentOverlay.forWindow(next)?.raise()
      page.parent = next
    }
  }

  #releaseDetached(page: OwnedPage): boolean {
    if (page.presentation?.kind !== 'detached')
      return false
    const { shell } = page.presentation
    page.presentation = null
    page.generation++
    shell.dispose()
    return true
  }

  #returnDetached(page: OwnedPage): void {
    if (page.presentation?.kind !== 'detached')
      return
    this.#park(page)
    this.#releaseDetached(page)
    this.#setSurface(page.sessionId, false)
    this.#options?.locationsChanged()
  }

  detachWindow(): void {
    this.#window = null
    this.#revoke()
    for (const page of this.#pages.values())
      this.#returnDetached(page)
    this.#unbind?.()
    this.#unbind = null
  }

  dispose(): void {
    this.detachWindow()
    for (const page of this.#pages.values()) {
      this.#place(page, null)
      if (!page.contents.isDestroyed())
        page.contents.close({ waitForBeforeUnload: false })
    }
    this.#pages.clear()
    this.#parking?.destroy()
    this.#parking = null
  }

  #revoke(): void {
    this.#token = null
    for (const page of this.#pages.values()) {
      page.revision = 0
      this.hide(page.sessionId)
    }
  }
}
