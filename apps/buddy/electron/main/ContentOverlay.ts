import type { BrowserWindow, BrowserWindowConstructorOptions, MouseInputEvent, Rectangle, WebContents } from 'electron'
import type { ContentOverlayRegion } from '../shared/contentWindowPlacement'
import { View, WebContentsView } from 'electron'

const layers = new WeakMap<BrowserWindow, ContentOverlay>()

function contains(rect: Rectangle, x: number, y: number, radius = 0) {
  if (x < rect.x || x >= rect.x + rect.width || y < rect.y || y >= rect.y + rect.height)
    return false
  const r = Math.min(radius, rect.width / 2, rect.height / 2)
  const dx = Math.max(rect.x + r - x, x - (rect.x + rect.width - r), 0)
  const dy = Math.max(rect.y + r - y, y - (rect.y + rect.height - r), 0)
  return dx * dx + dy * dy <= r * r
}

export class ContentOverlay {
  #regions: ContentOverlayRegion[] = []
  readonly contents: WebContents
  readonly #view: WebContentsView
  readonly #clip = new View()
  readonly #host: BrowserWindow
  readonly #dismiss: () => void
  readonly #release: () => void

  static forWindow(host: BrowserWindow) {
    return layers.get(host)
  }

  constructor(host: BrowserWindow, options: BrowserWindowConstructorOptions, dismiss: () => void, release: () => void) {
    this.#host = host
    this.#dismiss = dismiss
    this.#release = release
    this.#view = new WebContentsView(options)
    const contents = this.#view.webContents
    this.contents = contents
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-attach-webview', event => event.preventDefault())
    contents.on('will-frame-navigate', event => event.preventDefault())
    contents.on('will-redirect', event => event.preventDefault())
    contents.on('before-mouse-event', (event, input) => {
      if (input.type !== 'mouseDown' || !this.#clip.getVisible())
        return
      const zoom = contents.getZoomFactor()
      if (this.#regions.some(rect => contains(rect, input.x / zoom, input.y / zoom, rect.radius)))
        return
      event.preventDefault()
      this.dismiss()
      this.#passThrough(input)
    })
    contents.once('destroyed', this.dispose)
    contents.setZoomMode('isolated')
    this.#view.setBackgroundColor('#00000000')
    this.#clip.setBackgroundColor('#00000000')
    this.#clip.setVisible(false)
    this.#clip.addChildView(this.#view)
    host.contentView.addChildView(this.#clip)
    layers.set(host, this)
    host.on('resize', this.#resize)
    host.on('blur', this.dismiss)
    host.on('hide', this.dismiss)
    host.once('closed', this.dispose)
    this.#resize()
  }

  readonly #resize = () => {
    const { width, height } = this.#host.getContentBounds()
    const current = this.#view.getBounds()
    if (current.width === width && current.height === height)
      return
    this.dismiss()
    this.#clip.setBounds({ x: 0, y: 0, width, height })
    this.#view.setBounds({ x: 0, y: 0, width, height })
    this.contents.setZoomFactor(this.#host.webContents.getZoomFactor())
  }

  raise() {
    if (this.#clip.getVisible())
      this.#host.contentView.addChildView(this.#clip)
  }

  readonly dismiss = () => {
    if (this.#clip.getVisible()) {
      this.layout([])
      this.#dismiss()
    }
  }

  // Electron clips a view to one rectangle. Only the gaps between menus and
  // their shadows need explicit routing. The rest of the window stays native.
  #passThrough(input: MouseInputEvent) {
    const { x, y } = input
    for (const clip of this.#host.contentView.children.toReversed()) {
      if (clip === this.#clip || !clip.getVisible())
        continue
      const bounds = clip.getBounds()
      if (!contains(bounds, x, y))
        continue
      const page = clip.children[0]
      if (page instanceof WebContentsView && page.getVisible() && !page.webContents.isDestroyed()) {
        const offset = page.getBounds()
        page.webContents.focus()
        page.webContents.sendInputEvent({ ...input, x: x - bounds.x - offset.x, y: y - bounds.y - offset.y })
        return
      }
    }
    this.#host.webContents.focus()
    this.#host.webContents.sendInputEvent(input)
  }

  layout(regions: ContentOverlayRegion[]): void {
    const host = this.#host
    if (host.isDestroyed() || this.contents.isDestroyed())
      return
    this.#regions = regions
    if (!regions.length) {
      if (this.contents.isFocused() && host.isFocused())
        host.webContents.focus()
      this.#clip.setVisible(false)
      return
    }
    const zoom = host.webContents.getZoomFactor()
    if (this.contents.getZoomFactor() !== zoom)
      this.contents.setZoomFactor(zoom)
    const { width, height } = host.getContentBounds()
    const shadow = 10
    const x = Math.max(0, Math.floor((Math.min(...regions.map(rect => rect.x)) - shadow) * zoom))
    const y = Math.max(0, Math.floor((Math.min(...regions.map(rect => rect.y)) - shadow) * zoom))
    const right = Math.min(width, Math.ceil((Math.max(...regions.map(rect => rect.x + rect.width)) + shadow) * zoom))
    const bottom = Math.min(height, Math.ceil((Math.max(...regions.map(rect => rect.y + rect.height)) + shadow) * zoom))
    if (right <= x || bottom <= y)
      return this.layout([])
    this.#clip.setBounds({ x, y, width: right - x, height: bottom - y })
    this.#view.setBounds({ x: -x, y: -y, width, height })
    if (!this.#clip.getVisible()) {
      host.contentView.addChildView(this.#clip)
      this.#clip.setVisible(true)
    }
  }

  readonly dispose = () => {
    const host = this.#host
    if (layers.get(host) !== this)
      return
    layers.delete(host)
    this.#release()
    host.off('resize', this.#resize)
    host.off('blur', this.dismiss)
    host.off('hide', this.dismiss)
    host.off('closed', this.dispose)
    if (!host.isDestroyed())
      host.contentView.removeChildView(this.#clip)
    if (!this.contents.isDestroyed())
      this.contents.close()
  }
}
